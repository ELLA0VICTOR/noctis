import { join } from 'node:path';
import { parse } from 'node:path';
import { z } from 'zod';
import type { Config } from './config.ts';
import { safeError } from './log/redact.ts';
import { getBase } from './tools/git.ts';
import { runProcess } from './tools/process.ts';
import { SonarClient } from './tools/sonar.ts';
import { prepareStryker } from './tools/stryker.ts';

export const nodeSupported = (version: string) => {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  return major !== undefined && minor !== undefined && (major > 22 || major === 22 && minor >= 18);
};

const doctorEnvelope = z.object({ data: z.object({ checks: z.array(z.object({ name: z.string(), status: z.string() })) }) });

type Probe = { name: string; ok: boolean; detail: string };

export async function doctor(root: string, config: Config): Promise<Probe[]> {
  const check = async (name: string, probe: () => Promise<string>): Promise<Probe> => {
    try { return { name, ok: true, detail: await probe() }; }
    catch (error) { return { name, ok: false, detail: safeError(error) }; }
  };
  return Promise.all([
    check('Node', async () => {
      if (!nodeSupported(process.version)) throw Error('Node 22.18 or newer is required');
      return process.version;
    }),
    check('Tirion subscription', async () => {
      const result = await runProcess('tirion', ['doctor', '--json', '--no-update-check', '--only', 'provider'], { cwd: root, timeoutMs: 30_000 });
      const parsed = doctorEnvelope.safeParse(JSON.parse(result.stdout));
      if (result.exitCode || !parsed.success || !parsed.data.data.checks.some(({ name, status }) => /^provider:/.test(name) && status === 'ok')) {
        throw Error('No usable Tirion sign-in; run tirion auth login --setup from the WSL terminal');
      }
      return 'Provider check passed';
    }),
    check('Required Tirion sandbox', async () => {
      const result = await runProcess('tirion', ['doctor', '--linux-sandbox'], { cwd: root, timeoutMs: 30_000 });
      if (result.exitCode) throw Error('Required sandbox check failed; use the WSL host terminal and check tirion doctor --linux-sandbox');
      return 'Filesystem and network isolation available';
    }),
    check('Gemini', async () => {
      if (!process.env.GEMINI_API_KEY?.trim()) throw Error('GEMINI_API_KEY is missing');
      return 'Free-tier key present (not printed)';
    }),
    ...(config.publish.sonarPullRequests ? [check('GitHub PR access', async () => {
      const result = await runProcess('gh', ['auth', 'status', '--hostname', 'github.com'], { cwd: root, timeoutMs: 20_000 });
      if (result.exitCode) throw Error('Sign in to GitHub with gh auth login before enabling Sonar PR gating');
      return 'GitHub CLI authentication available';
    })] : []),
    check('Sonar', async () => {
      const token = process.env.SONAR_TOKEN?.trim();
      if (!token) throw Error('SONAR_TOKEN is missing');
      const sonar = new SonarClient(token);
      const result = await sonar.measures(config.target.sonarProjectKey, config.target.mainBranch);
      if (!result.some(({ uncoveredLines, coverage }) => uncoveredLines > 0 || coverage > 0)) throw Error('Target has no coverage-bearing Sonar analysis');
      return `${result.length} files from the target main analysis`;
    }),
    check('Target', async () => `Clean fork checkout; main ${String(await getBase(config)).slice(0, 12)}`),
    check('Stryker', async () => `${parse(await prepareStryker(join(root, '.noctis', 'tools'))).base} 10.2.0`),
  ]);
}
