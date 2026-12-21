import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.ts';
import { openEventLog } from '../src/log/events.ts';
import { validateAttempt } from '../src/tools/allowlist.ts';
import { changedPaths, commitTests, discardChanges, findCommit, pushBranch, remoteSha } from '../src/tools/git.ts';
import { runProcess } from '../src/tools/process.ts';
import { runTirion } from '../src/tools/tirion.ts';
import type { Target, TirionAttempt } from '../src/types.ts';
import { openLedger } from '../src/workflow/ledger.ts';
import { publishIdempotently, writeIdempotently } from '../src/workflow/reconcile.ts';

vi.mock('../src/tools/allowlist.ts', () => ({ validateAttempt: vi.fn() }));
vi.mock('../src/tools/git.ts', () => ({ changedPaths: vi.fn(), commitTests: vi.fn(), discardChanges: vi.fn(),
  findCommit: vi.fn(), pushBranch: vi.fn(), remoteSha: vi.fn() }));
vi.mock('../src/tools/process.ts', () => ({ runProcess: vi.fn() }));
vi.mock('../src/tools/tirion.ts', () => ({ runTirion: vi.fn() }));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

const target: Target = { targetId: 't-reconcile', key: 'fixture@base:src/calc.ts#sum', file: 'src/calc.ts',
  functionName: 'sum', lines: [1, 4], reason: 'Fixture', baseSha: 'a'.repeat(40),
  sonar: { uncoveredLines: 2, cognitiveComplexity: 10, issues: 0 } };
const testFile = 'tests/calc.noctis.test.ts';
const branch = `noctis/${target.targetId}`;
const tirionKey = `${target.key}:tirion:1`;
const commitKey = `${target.key}:commit:1`;
const pushKey = `${target.key}:push`;
const sha = 'b'.repeat(40);
const otherSha = 'c'.repeat(40);
const unknown = { failure: 'outcome_unknown_after_crash', result: null, sha: null };
let root: string;

function attempt(status: TirionAttempt['status'] = 'completed', tirionExit = 0): TirionAttempt {
  return { briefPath: join(root, 'brief-1.md'), tirionExit, sessionId: 'fixture', filesChanged: [testFile], summary: 'Fixture', status };
}

async function inputs() {
  const worktree = join(root, 'worktree');
  return {
    target, testFile, branch, attempt: 1 as const, worktree, directory: root,
    brief: vi.fn(async () => 'Write fixture tests.\n'),
    ledger: await openLedger(join(root, 'ledger.json')),
    log: await openEventLog(join(root, 'events.jsonl'), 'shift', 'run'),
    config: {
      target: { repoPath: worktree, forkUrl: join(root, 'bare.git'), remote: 'origin', mainBranch: 'main',
        sonarProjectKey: 'fixture', testCommand: 'npx vitest run', testGlobConvention: 'auto' },
      noctis: { sonarProjectKey: 'entry' },
      budgets: { tirionTimeoutSec: 30, maxTirionCallsPerTarget: 2, maxTargetsPerPass: 1, strykerTimeoutMin: 1, sonarWaitMin: 1, testRepeats: 3 },
      shift: { hours: 7, passIntervalMin: 15 }, publish: { pushBranches: true, sonarBranchAnalysis: false }, exclude: [],
    } satisfies Config,
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), 'noctis-reconcile-'));
  vi.mocked(findCommit).mockResolvedValue(null);
  vi.mocked(commitTests).mockResolvedValue(sha);
  vi.mocked(validateAttempt).mockResolvedValue({ ok: true, paths: [testFile] });
  vi.mocked(runTirion).mockResolvedValue(attempt());
  vi.mocked(runProcess).mockResolvedValue({ exitCode: 0, timedOut: false, stdout: '', stderr: '' });
  vi.mocked(changedPaths).mockResolvedValue([]);
  vi.mocked(remoteSha).mockResolvedValue(null);
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('Tirion write reconciliation', () => {
  it.each(['started', 'done'] as const)('reuses a trailer commit with a %s Tirion record', async (status) => {
    const input = await inputs();
    await input.ledger.start(tirionKey);
    if (status === 'done') {
      await input.ledger.done(tirionKey, { attempt: attempt() });
      await input.ledger.start(commitKey);
    }
    vi.mocked(findCommit).mockResolvedValue(sha);

    const resumed = await inputs();
    expect(await writeIdempotently(resumed)).toEqual({ failure: null, result: status === 'done' ? attempt() : null, sha });
    expect(resumed.ledger.get(tirionKey)?.status).toBe('done');
    expect(resumed.ledger.get(commitKey)).toMatchObject({ status: 'done', result: { sha } });
    expect(resumed.log.entries).toContainEqual(expect.objectContaining({ kind: 'reconcile', data: { reason: 'reused_commit', attempt: 1 } }));
    expect(findCommit).toHaveBeenCalledWith(resumed.worktree, target, 1);
    expect(runTirion).not.toHaveBeenCalled();
    expect(commitTests).not.toHaveBeenCalled();
  });

  it('does not recreate a recorded commit that can no longer be found', async () => {
    const input = await inputs();
    await input.ledger.start(tirionKey);
    await input.ledger.done(tirionKey, { attempt: attempt() });
    await input.ledger.start(commitKey);
    await input.ledger.done(commitKey, { sha });
    expect(await writeIdempotently(input)).toEqual(unknown);
    expect(input.log.entries.at(-1)?.data?.reason).toBe('recorded_commit_missing');
    expect(runTirion).not.toHaveBeenCalled();
    expect(commitTests).not.toHaveBeenCalled();
  });

  it('resumes after a commit failure without another call to Tirion', async () => {
    const input = await inputs();
    vi.mocked(commitTests).mockRejectedValueOnce(new Error('fixture commit failure'));
    await expect(writeIdempotently(input)).rejects.toThrow('fixture commit failure');
    expect(input.ledger.get(tirionKey)).toMatchObject({ status: 'done', result: { attempt: attempt() } });
    expect(input.ledger.get(commitKey)?.status).toBe('started');
    expect(await readFile(attempt().briefPath, 'utf8')).toBe('Write fixture tests.\n');

    const resumed = await inputs();
    expect(await writeIdempotently({ ...resumed, pauseUntil: Date.now() + 60_000 })).toEqual({ failure: null, result: attempt(), sha });
    expect(resumed.log.entries.at(-1)?.data?.reason).toBe('reused_tirion_result');
    expect(resumed.ledger.get(commitKey)).toMatchObject({ status: 'done', result: { sha } });
    expect(resumed.brief).not.toHaveBeenCalled();
    expect(runTirion).toHaveBeenCalledTimes(1);
  });

  it.each(['invalid record', 'edits no longer allowed'])('holds a done record with %s', async (scenario) => {
    const input = await inputs();
    await input.ledger.start(tirionKey);
    await input.ledger.done(tirionKey, { attempt: scenario === 'invalid record' ? {} : attempt() });
    vi.mocked(validateAttempt).mockResolvedValue({ ok: false, paths: [] });
    expect(await writeIdempotently(input)).toEqual(unknown);
    expect(runTirion).not.toHaveBeenCalled();
    expect(commitTests).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'worker still owns the lock', exitCode: 1, repeats: 0, paths: [testFile] },
    { label: 'already repeated', exitCode: 0, repeats: 1, paths: [testFile] },
    { label: 'no leftover edits', exitCode: 0, repeats: 0, paths: [] },
  ])('does not rerun a started call when $label', async ({ exitCode, repeats, paths }) => {
    const input = await inputs();
    await input.ledger.start(tirionKey, {}, repeats);
    vi.mocked(runProcess).mockResolvedValueOnce({ exitCode, timedOut: false, stdout: '', stderr: '' });
    vi.mocked(changedPaths).mockResolvedValueOnce(paths);
    expect(await writeIdempotently(input)).toEqual(unknown);
    expect(runProcess).toHaveBeenCalledWith('flock', ['-n', join(root, 'tirion.lock'), 'true'], { cwd: root, timeoutMs: 1000 });
    expect(input.log.entries.at(-1)?.data?.reason).toBe('outcome_unknown_after_crash');
    expect(discardChanges).not.toHaveBeenCalled();
    expect(runTirion).not.toHaveBeenCalled();
  });

  it('cleans partial edits and repeats a started call once after a crash', async () => {
    const input = await inputs();
    await input.ledger.start(tirionKey);
    vi.mocked(changedPaths).mockResolvedValueOnce([testFile]);
    vi.mocked(runTirion).mockImplementationOnce(async () => {
      expect(discardChanges).toHaveBeenCalledExactlyOnceWith(input.worktree);
      expect(input.ledger.get(tirionKey)).toMatchObject({ status: 'started', repeats: 1 });
      return attempt();
    });
    expect(await writeIdempotently(input)).toEqual({ failure: null, result: attempt(), sha });
    expect(runTirion).toHaveBeenCalledTimes(1);
    expect(input.log.entries.map(({ kind, data }) => [kind, data?.reason ?? data?.crashRepeat])).toEqual([
      ['reconcile', 'tirion_repeated_after_crash'], ['tirion.call', true], ['tirion.result', undefined],
    ]);
  });

  it('retries a disconnected call after 60 seconds only when there are no edits', async () => {
    const input = await inputs();
    vi.mocked(runTirion).mockResolvedValueOnce(attempt('disconnected', 75));
    expect(await writeIdempotently(input)).toEqual({ failure: null, result: attempt(), sha });
    expect(delay).toHaveBeenCalledExactlyOnceWith(60_000);
    expect(runTirion).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runTirion).mock.calls.map(([call]) => call.stderrPath)).toEqual([
      join(root, 'tirion-1.stderr'), join(root, 'tirion-1-retry.stderr'),
    ]);
    expect(input.ledger.get(tirionKey)).toMatchObject({ status: 'done', repeats: 1 });
  });

  it('discards an allowlist violation and reuses the hold on resume', async () => {
    const input = await inputs();
    const paths = [testFile, target.file];
    vi.mocked(validateAttempt).mockResolvedValueOnce({ ok: false, paths });
    const held = { failure: 'allowlist_violation', result: { ...attempt(), filesChanged: paths }, sha: null };
    expect(await writeIdempotently(input)).toEqual(held);
    expect(discardChanges).toHaveBeenCalledExactlyOnceWith(input.worktree);
    expect(input.log.entries.at(-1)).toMatchObject({ kind: 'allowlist.violation', data: { paths } });
    expect(input.ledger.get(tirionKey)).toMatchObject({ status: 'done', result: { failure: 'allowlist_violation' } });
    expect(await writeIdempotently(await inputs())).toEqual(held);
    expect(runTirion).toHaveBeenCalledTimes(1);
    expect(commitTests).not.toHaveBeenCalled();
  });

  it.each([
    ['usage_error', 2, 'tirion_failed'], ['unavailable', 1, 'tirion_unavailable'], ['disconnected', 75, 'tirion_failed'],
  ] as const)('holds and persists worker status %s', async (status, exit, failure) => {
    const input = await inputs();
    const result = attempt(status, exit);
    vi.mocked(runTirion).mockResolvedValueOnce(result);
    vi.mocked(changedPaths).mockResolvedValueOnce([testFile]);
    const held = { failure, result, sha: null };
    expect(await writeIdempotently(input)).toEqual(held);
    if (status === 'usage_error') {
      expect(input.log.entries.at(-1)).toMatchObject({ kind: 'error', data: { code: 'tirion_usage_error', exit } });
    }
    expect(await writeIdempotently(await inputs())).toEqual(held);
    expect(runTirion).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
    expect(commitTests).not.toHaveBeenCalled();
  });

  it('does not start a worker while a usage-limit pause is active', async () => {
    const input = await inputs();
    const pauseUntil = Date.now() + 60_000;
    expect(await writeIdempotently({ ...input, pauseUntil })).toEqual({ failure: 'tirion_unavailable', result: null, sha: null });
    expect(input.log.entries.at(-1)).toMatchObject({ kind: 'tirion.paused', data: { until: new Date(pauseUntil).toISOString() } });
    expect(input.ledger.get(tirionKey)).toBeUndefined();
    expect(input.brief).not.toHaveBeenCalled();
    expect(runTirion).not.toHaveBeenCalled();
  });

  it('treats a completed worker that made no edits as failed', async () => {
    const input = await inputs();
    vi.mocked(validateAttempt).mockResolvedValueOnce({ ok: false, paths: [] });
    expect(await writeIdempotently(input)).toEqual({ failure: 'tirion_failed', sha: null, result: {
      ...attempt('failed'), filesChanged: [], summary: 'Tirion did not change the required test file.',
    } });
    expect(commitTests).not.toHaveBeenCalled();
  });
});

describe('push reconciliation', () => {
  it('starts and records a single push and preserves its timestamp on resume', async () => {
    const input = await inputs();
    const published = await publishIdempotently(input, sha);
    expect(pushBranch).toHaveBeenCalledExactlyOnceWith(input.config, input.worktree, branch, sha);
    expect(input.ledger.get(pushKey)).toMatchObject({ status: 'done', result: { pushedSha: sha, pushedAt: published.pushedAt } });
    vi.mocked(remoteSha).mockResolvedValue(sha);
    const resumed = await inputs();
    expect(await publishIdempotently(resumed, sha)).toEqual(published);
    expect(pushBranch).toHaveBeenCalledTimes(1);
    expect(resumed.log.entries.at(-1)?.data).toEqual({ reason: 'remote_sha_matches', sha });
  });

  it('recovers a push accepted by the remote before the result was recorded', async () => {
    const input = await inputs();
    vi.mocked(pushBranch).mockRejectedValueOnce(new Error('fixture acknowledgement lost'));
    await expect(publishIdempotently(input, sha)).rejects.toThrow('fixture acknowledgement lost');
    const started = input.ledger.get(pushKey);
    expect(started).toMatchObject({ status: 'started', result: { sha } });
    vi.mocked(remoteSha).mockResolvedValue(sha);
    const resumed = await inputs();
    expect(await publishIdempotently(resumed, sha)).toEqual({ sha, pushedAt: started?.startedAt });
    expect(resumed.ledger.get(pushKey)).toMatchObject({ status: 'done', result: { pushedSha: sha, pushedAt: started?.startedAt } });
    expect(pushBranch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'ledger SHA differs', recorded: otherSha, remote: null, done: false },
    { label: 'remote SHA differs', recorded: null, remote: otherSha, done: false },
    { label: 'a completed remote branch disappeared', recorded: sha, remote: null, done: true },
  ])('refuses to push when $label', async ({ recorded, remote, done }) => {
    const input = await inputs();
    if (recorded) await input.ledger.start(pushKey, { sha: recorded });
    if (done) await input.ledger.done(pushKey, { pushedSha: sha });
    const prior = input.ledger.get(pushKey);
    vi.mocked(remoteSha).mockResolvedValueOnce(remote);
    await expect(publishIdempotently(input, sha)).rejects.toThrow(/unexpected remote state/);
    expect(pushBranch).not.toHaveBeenCalled();
    expect(input.ledger.get(pushKey)).toEqual(prior);
  });
});
