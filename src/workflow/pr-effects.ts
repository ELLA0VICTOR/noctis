import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { EventLog } from '../log/events.ts';
import { safeJson } from '../log/redact.ts';
import type { GitHubPulls, PullRequest } from '../tools/github.ts';
import type { SonarClient } from '../tools/sonar.ts';
import { isNetworkError } from '../tools/network.ts';
import type { Counts, SonarVerdict, Target } from '../types.ts';
import type { Ledger } from './ledger.ts';

export type Pulls = Pick<GitHubPulls, 'find' | 'open'>;
type Effect = { ledger: Ledger; log: EventLog; pulls: Pulls; branch: string; base: string; target: Target };
const savedPull = z.object({ number: z.number().int().positive(), url: z.url(), headSha: z.string().regex(/^[a-f0-9]{40}$/) });
const savedGate = z.object({
  status: z.enum(['verified', 'failed']), coverage: z.null(), detail: z.string(),
  prGate: z.object({ status: z.enum(['verified', 'failed']), analysisId: z.string().optional(), conditions: z.array(z.object({
    metricKey: z.string(), status: z.string(), actualValue: z.string().optional(), errorThreshold: z.string().optional(), comparator: z.string().optional(),
  })) }),
});

const score = (value: Counts) => `${value.killed}/${value.eligible} killed (${value.timeout} timed out; ${(value.score * 100).toFixed(1)}% mutation score)`;

export async function openPullOnce(effect: Effect, sha: string, runId: string, before: { fn: Counts; file: Counts }, after: typeof before) {
  const { ledger, log, target, branch, base, pulls } = effect;
  const key = `${target.key}:pull`;
  const previous = ledger.get(key);
  if (previous && previous.result.sha !== sha) throw Error('Pull request ledger head does not match the tested revision');
  if (!previous) await ledger.start(key, { sha });

  // Query the exact head/base even after a lost POST response or a crash before ledger.done.
  const existing = await pulls.find(branch, base, sha);
  const remembered = savedPull.safeParse(previous?.result.pullRequest).data;
  if (previous?.status === 'done' && (!existing || !remembered || remembered.number !== existing.number || remembered.url !== existing.url)) {
    throw Error('Recorded pull request no longer resolves to the tested head');
  }
  const name = target.functionName.replace(/[^\p{L}\p{N}.$_:-]/gu, ' ').trim().slice(0, 100) || 'target function';
  const title = `Add mutation-tested coverage for ${name}`;
  const body = [
    'Adds a test for a function selected by Noctis. Noctis never merges pull requests.', '',
    `Noctis run: \`${runId}\`.`, '',
    `Stryker function: ${score(before.fn)} → ${score(after.fn)}.`,
    `Stryker file: ${score(before.file)} → ${score(after.file)}.`,
  ].join('\n');
  const pullRequest = existing ?? await pulls.open(branch, base, sha, title, body);
  if (previous?.status !== 'done') await ledger.done(key, { sha, pullRequest });
  await log.write({ kind: 'pull_request.opened', id: `pull:${target.targetId}`, target: target.targetId, data: { pullRequest, reused: Boolean(existing) } });
  return pullRequest;
}

export function pendingPull(detail: string): SonarVerdict {
  return { status: 'pending', coverage: null, detail, prGate: { status: 'pending', conditions: [] } };
}

export async function waitForPull(effect: Effect, pullRequest: PullRequest, sonar: Pick<SonarClient, 'verifyPullRequest'>,
  project: string, waitMs: number, drill?: string, throwNetwork = false): Promise<SonarVerdict> {
  const { target, ledger, log, branch, base, pulls } = effect;
  const { number, headSha } = pullRequest;
  const key = `${target.key}:sonar-pr:${number}:${headSha}`;
  const previous = ledger.get(key);
  if (!previous) await ledger.start(key, { number, sha: headSha });
  const startedAt = Date.parse((previous ?? ledger.get(key))!.startedAt);
  const matches = async () => {
    const current = await pulls.find(branch, base, headSha).catch((error: unknown) => {
      if (throwNetwork && isNetworkError(error)) throw error;
      return null;
    });
    return current?.number === number && current.url === pullRequest.url;
  };
  if (!await matches()) return pendingPull('Cannot verify that the pull request is still open at the tested head');
  const saved = savedGate.safeParse(previous?.result.verdict).data;
  if (previous?.status === 'done' && saved) return saved;
  const input = { project, pullRequest: number, sha: headSha, ...(throwNetwork && { throwNetwork }) };
  await log.write({ kind: 'sonar.wait.started', id: `sonar-wait:${target.targetId}`, target: target.targetId, data: { pullRequest, startedAt: new Date(startedAt).toISOString() } });
  if (drill && !previous) {
    const initial = await sonar.verifyPullRequest({ ...input, waitMs: 0 });
    if (initial.status === 'pending') {
      await log.write({ kind: 'drill.pause', target: target.targetId, step: 'sonarCheck', data: { next: 'sonarCheck', pullRequest } });
      console.log(`DRILL: kill now with noctis kill ${drill}`);
      await sleep(60_000);
    }
  }
  const remaining = Math.max(0, waitMs - Math.max(0, Date.now() - startedAt));
  const result = await sonar.verifyPullRequest({ ...input, waitMs: remaining });
  if (result.status === 'pending') return result;
  if (!await matches()) return pendingPull('The pull request head changed while reading the Sonar gate');
  if (!savedGate.safeParse(result).success || result.prGate?.status !== result.status) return pendingPull('Sonar did not return a terminal PR gate');
  if (previous?.status !== 'done') await ledger.done(key, { number, sha: headSha, verdict: z.json().parse(JSON.parse(safeJson(result))) });
  return result;
}
