import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { cleanHeld, maintain } from '../src/maintenance.ts';
import { openEventLog, readEvents } from '../src/log/events.ts';
import { eventPath, loadPlan, procStart, runPass } from '../src/run.ts';
import { dedicatedWorktree, git } from '../src/tools/git.ts';
import type { SonarClient } from '../src/tools/sonar.ts';
import { runTests } from '../src/tools/tests.ts';
import { saveCheckpoint } from '../src/workflow/checkpoint.ts';
import { workflowVersion } from '../src/workflow/define.ts';
import { runTarget } from '../src/workflow/runner.ts';

vi.mock('../src/workflow/runner.ts', () => ({ runTarget: vi.fn() }));
vi.mock('../src/tools/git.ts', () => ({ dedicatedWorktree: vi.fn(), git: vi.fn() }));
vi.mock('../src/tools/tests.ts', () => ({ runTests: vi.fn() }));
const config = await loadConfig('noctis.config.example.json');
const plan = { id: 'shift-p01', shift: 'shift', maxTargets: 2, drill: false };
const sha = 'a'.repeat(40);
const targetId = 't-a1234567890b';
const target = { targetId, key: `fork@${sha}:src/a.ts#fn`, file: 'src/a.ts', functionName: 'fn', lines: [1, 8] as [number, number],
  sonar: { uncoveredLines: 8, cognitiveComplexity: 10, issues: 0 }, reason: 'fixture', baseSha: sha };
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'noctis-pass-'));
  vi.resetAllMocks();
  vi.stubEnv('SONAR_TOKEN', 'fixture-sonar-credential');
  vi.stubEnv('GEMINI_API_KEY', 'fixture-gemini-credential');
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

it('saves the pass plan, starts each target once and treats an already ended pass as complete', async () => {
  vi.mocked(runTarget).mockImplementation(async (_dir, _log, _actions, input) => ({ input: input!, attempts: 1, target }));
  await runPass(root, config, plan, false);
  expect(await loadPlan(root, plan.id)).toEqual(plan);
  expect(await procStart(process.pid)).toMatch(/^\d+$/);
  expect(vi.mocked(runTarget).mock.calls.map(([, , , input]) => input?.completed)).toEqual([[], [target.key]]);
  expect((await readEvents(eventPath(root, plan.shift, plan.id))).map(({ kind }) => kind)).toEqual(['pass.started', 'pass.ended']);
  await runPass(root, config, plan, true);
  expect(runTarget).toHaveBeenCalledTimes(2);
});

it('resumes the saved slot, then advances without repeating earlier work', async () => {
  vi.mocked(runTarget).mockImplementationOnce(async (directory, _log, _actions, input) => {
    const time = new Date().toISOString();
    await saveCheckpoint(directory, { runId: plan.id, workflowVersion, savedAt: time,
      omega: { id: 'cp-first', phase: 'after_superstep', superstep: 4, createdAt: time, completedNodeIds: ['write1', 'gate1'],
        scheduledNodeIds: ['gate1'], matchedEdgeIds: [], nextNodeIds: ['critic1'], state: { input } } });
    throw Error('simulated interruption');
  }).mockImplementation(async (_dir, _log, _actions, input) => ({ input: input!, attempts: 1, target }));
  await expect(runPass(root, config, plan, false)).rejects.toThrow('simulated interruption');
  await runPass(root, config, plan, true);
  expect(vi.mocked(runTarget).mock.calls.map(([, , , input]) => input?.slot ?? 'resume')).toEqual([1, 'resume', 2]);
  expect((await readEvents(eventPath(root, plan.shift, plan.id))).filter(({ kind }) => kind === 'pass.started')).toHaveLength(1);
});

it('rechecks exact pending evidence and retests the registered kept worktree only when asked', async () => {
  const log = await openEventLog(eventPath(root, plan.shift, plan.id), plan.shift, plan.id);
  const branch = `noctis/${targetId}`;
  const path = join(root, '.noctis', 'work', targetId, 'wt');
  await log.write({ kind: 'branch.published', target: targetId, data: { pushedAt: '2026-12-21T21:30:00.000Z' } });
  await log.write({ kind: 'decision', target: targetId, data: { targetId, target, outcome: 'kept', sonar: 'pending', testFile: 'test/a.noctis.test.ts', branch, sha } });
  const verifyBranch = vi.fn<SonarClient['verifyBranch']>().mockResolvedValue({ status: 'verified', coverage: null, detail: 'fixture scan' });
  const sonar = { verifyBranch } as unknown as SonarClient;
  vi.mocked(dedicatedWorktree).mockResolvedValue({ path, common: '/fixture/.git', branch, baseSha: sha });
  vi.mocked(runTests).mockResolvedValue('tests_flaky');
  expect(await maintain(root, config, sonar, log.entries, log, false)).toEqual({ rechecked: 1, reran: 0 });
  expect(verifyBranch).toHaveBeenCalledWith(expect.objectContaining({ branch, sha, waitMs: 0, pushedAt: '2026-12-21T21:30:00.000Z' }));
  expect(await maintain(root, config, sonar, log.entries, log)).toEqual({ rechecked: 0, reran: 1 });
  expect(runTests).toHaveBeenCalledWith(path, 'test/a.noctis.test.ts', 3);
  expect(log.entries.at(-1)).toMatchObject({ kind: 'maintenance.tests', data: { result: 'tests_flaky' } });
});

it('rechecks a pending PR at its exact head on a later pass, then uses the terminal ledger result', async () => {
  const log = await openEventLog(eventPath(root, plan.shift, plan.id), plan.shift, plan.id);
  const branch = `noctis/${targetId}`;
  const pullRequest = { number: 11, headSha: sha, url: 'https://github.com/ELLA0VICTOR/vpype-js/pull/11' };
  await log.write({ kind: 'decision', target: targetId, data: { targetId, target, outcome: 'pending', sonar: 'pending', testFile: 'test/a.noctis.test.ts', branch, sha, pullRequest } });
  const verifyPullRequest = vi.fn<SonarClient['verifyPullRequest']>().mockResolvedValue({ status: 'verified', coverage: null,
    detail: 'fixture scan', prGate: { status: 'verified', analysisId: 'analysis', conditions: [] } });
  const sonar = { verifyPullRequest } as unknown as SonarClient;
  const pulls = { find: vi.fn().mockResolvedValue(pullRequest), open: vi.fn() };
  expect(await maintain(root, config, sonar, log.entries, log, false, pulls)).toEqual({ rechecked: 1, reran: 0 });
  expect(verifyPullRequest).toHaveBeenCalledExactlyOnceWith({ project: config.target.sonarProjectKey, pullRequest: 11, sha, waitMs: 0 });
  expect(log.entries.at(-1)).toMatchObject({ kind: 'sonar.rechecked', data: { prGate: { status: 'verified' } } });
  expect(await maintain(root, config, sonar, log.entries, log, false, pulls)).toEqual({ rechecked: 0, reran: 0 });
  expect(pulls.open).not.toHaveBeenCalled();
});

it('cleans only held, registered worktrees and logs a mismatched owner rather than removing it', async () => {
  const log = await openEventLog(eventPath(root, plan.shift, plan.id), plan.shift, plan.id);
  const branch = `noctis/${targetId}`;
  const path = join(root, '.noctis', 'work', targetId, 'wt');
  await log.write({ kind: 'decision', target: targetId, data: { targetId, target, outcome: 'held' } });
  vi.mocked(dedicatedWorktree).mockResolvedValueOnce({ path, common: '/fixture/.git', branch: 'main', baseSha: sha });
  await cleanHeld(root, config, log.entries, log);
  expect(git).not.toHaveBeenCalled();
  expect(log.entries.at(-1)).toMatchObject({ kind: 'error', data: { code: 'cleanup_held_failed' } });
  vi.mocked(dedicatedWorktree).mockResolvedValueOnce({ path, common: '/fixture/.git', branch, baseSha: sha });
  await cleanHeld(root, config, log.entries, log);
  expect(git).toHaveBeenCalledWith(config.target.repoPath, ['worktree', 'remove', '--', path]);
  expect(log.entries.at(-1)).toMatchObject({ kind: 'maintenance.cleaned', target: targetId });
});
