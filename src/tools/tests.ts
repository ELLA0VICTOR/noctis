import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { runProcess } from './process.ts';

const testTimeoutMs = 5 * 60_000;
const coverageTimeoutMs = 15 * 60_000;
const providerName = '@vitest/coverage-v8';

function vitestCli(cwd: string): string {
  return join(cwd, 'node_modules', 'vitest', 'vitest.mjs');
}

export async function runTests(worktree: string, testFile: string, repeats: number): Promise<'passed' | 'tests_fail' | 'tests_flaky'> {
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error('Test repeats must be a positive integer');
  const cwd = resolve(worktree);
  const file = resolve(cwd, testFile);
  let passes = 0;
  for (let attempt = 0; attempt < repeats; attempt++) {
    const result = await runProcess(process.execPath, [
      vitestCli(cwd), 'run', '--pool=forks', '--retry=0', '--passWithNoTests=false', file,
    ], { cwd, timeoutMs: testTimeoutMs });
    if (!result.timedOut && result.exitCode === 0) passes++;
  }
  return passes === repeats ? 'passed' : passes === 0 ? 'tests_fail' : 'tests_flaky';
}

async function installedVersion(manifest: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(manifest, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !('version' in parsed) || typeof parsed.version !== 'string') {
      throw new Error(`Missing version in ${manifest}`);
    }
    return parsed.version;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function prepareCoverageProvider(cwd: string): Promise<void> {
  const modules = join(cwd, 'node_modules');
  const version = await installedVersion(join(modules, 'vitest', 'package.json'));
  if (!version || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) {
    throw new Error('Target Vitest is not installed at a valid version; run npm ci first');
  }
  const provider = join(modules, providerName);
  const existing = await installedVersion(join(provider, 'package.json'));
  if (existing === version) return;
  if (existing !== undefined) throw new Error(`Target ${providerName} must match Vitest ${version}`);

  // Install into a private prefix inside ignored node_modules, not the target npm project.
  // Since this prefix is nested there, provider imports can still resolve the target's Vitest peer.
  const prefix = join(modules, '.noctis-coverage', version);
  const staged = join(prefix, 'node_modules', providerName);
  if (await installedVersion(join(staged, 'package.json')) !== version) {
    await mkdir(prefix, { recursive: true });
    const result = await runProcess('npm', [
      'install', '--prefix', prefix, '--no-save', '--package-lock=false', '--ignore-scripts',
      '--legacy-peer-deps', '--no-audit', '--no-fund', `${providerName}@${version}`,
    ], { cwd: prefix, timeoutMs: testTimeoutMs });
    if (result.timedOut || result.exitCode !== 0 || await installedVersion(join(staged, 'package.json')) !== version) {
      throw new Error(`Failed to install ${providerName}@${version} in target node_modules`);
    }
  }
  await mkdir(dirname(provider), { recursive: true });
  await symlink(staged, provider, 'junction');
}

export async function localCoverage(worktree: string, outputDir: string): Promise<number> {
  const cwd = resolve(worktree);
  const dir = resolve(outputDir);
  const reportFile = join(dir, 'lcov.info');
  await prepareCoverageProvider(cwd);
  await mkdir(dir, { recursive: true });
  await rm(reportFile, { force: true });
  const result = await runProcess(process.execPath, [
    vitestCli(cwd), 'run', '--pool=forks', '--passWithNoTests=false', '--coverage.enabled',
    '--coverage.provider=v8', '--coverage.include=src/**', '--coverage.reporter=lcovonly',
    '--coverage.clean=false', `--coverage.reportsDirectory=${dir}`,
  ], { cwd, timeoutMs: coverageTimeoutMs });
  if (result.timedOut) throw new Error('Target Vitest coverage run timed out');
  if (result.exitCode !== 0) throw new Error(`Target Vitest coverage run failed (exit ${result.exitCode})`);
  return summarizeLcov(await readFile(reportFile, 'utf8'), cwd);
}

function lcovCount(record: string, name: string): number | undefined {
  const value = new RegExp(`^${name}:(.*)$`, 'm').exec(record)?.[1];
  if (value === undefined) return undefined;
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count)) throw new Error(`Invalid LCOV ${name} count`);
  return count;
}

export function summarizeLcov(lcov: string, worktree: string): number {
  let hits = 0;
  let found = 0;
  for (const record of lcov.split(/^end_of_record\r?$/m)) {
    const file = /^SF:(.+)$/m.exec(record)?.[1];
    if (!file || !relative(worktree, resolve(worktree, file.replaceAll('\\', '/'))).startsWith(`src${sep}`)) continue;
    const linesFound = lcovCount(record, 'LF');
    const linesHit = lcovCount(record, 'LH');
    const branchesFound = lcovCount(record, 'BRF');
    const branchesHit = lcovCount(record, 'BRH');
    if (linesFound === undefined || linesHit === undefined || linesHit > linesFound
      || (branchesFound === undefined) !== (branchesHit === undefined)
      || (branchesHit ?? 0) > (branchesFound ?? 0)) {
      throw new Error('Invalid LCOV source coverage totals');
    }
    hits += linesHit + (branchesHit ?? 0);
    found += linesFound + (branchesFound ?? 0);
  }
  if (found === 0) throw new Error('LCOV report contains no coverable source lines or branches');
  // Sonar combines covered executable lines and covered branch outcomes, not per-file percentages.
  return 100 * hits / found;
}
