import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelLimited, type AgentName, type Ask } from '../src/agents/model.ts';
import type { Config } from '../src/config.ts';
import { openEventLog, readEvents } from '../src/log/events.ts';
import { eventPath, type Plan } from '../src/run.ts';
import { runShift } from '../src/shift.ts';
import { unreachableHosts, type NetworkRecovery } from '../src/tools/network.ts';
import { writeReports } from '../src/report/write.ts';
import { testPathFor, validateAttempt } from '../src/tools/allowlist.ts';
import { checkDiff, commitTests, ensureWorktree, getBase, git, pushBranch, remoteSha, syncRankingCheckout } from '../src/tools/git.ts';
import { SonarClient } from '../src/tools/sonar.ts';
import { installTarget, prepareStryker, runStryker, StrykerTimeoutError } from '../src/tools/stryker.ts';
import { localCoverage, runTests } from '../src/tools/tests.ts';
import { runTirion } from '../src/tools/tirion.ts';
import type { Counts, FileMeasures, MutantRef, MutationResult, SonarVerdict, Target } from '../src/types.ts';
import { liveServices, makeActions } from '../src/workflow/actions.ts';
import { steps, type State } from '../src/workflow/define.ts';
import { openLedger } from '../src/workflow/ledger.ts';
import { runTarget } from '../src/workflow/runner.ts';

vi.mock('../src/tools/allowlist.ts', () => ({ testPathFor: vi.fn(), validateAttempt: vi.fn() }));
vi.mock('../src/tools/git.ts', () => ({ checkDiff: vi.fn(), commitTests: vi.fn(), ensureWorktree: vi.fn(), getBase: vi.fn(), findCommit: vi.fn(),
  git: vi.fn(), pushBranch: vi.fn(), remoteSha: vi.fn(), syncRankingCheckout: vi.fn() }));
vi.mock('../src/tools/stryker.ts', async (importOriginal) => ({ ...await importOriginal<typeof import('../src/tools/stryker.ts')>(),
  installTarget: vi.fn(), prepareStryker: vi.fn(), runStryker: vi.fn() }));
vi.mock('../src/tools/tests.ts', () => ({ localCoverage: vi.fn(), runTests: vi.fn() }));
vi.mock('../src/tools/tirion.ts', () => ({ runTirion: vi.fn() }));

const testFile = 'test/calc.noctis.test.ts';
const file = 'src/calc.ts';
const forkUrl = 'https://github.com/example/project.git';
const key = (path: string, fn: string) => `${forkUrl.slice(0, -4)}@base:${path}#${fn}`;
const measure = (path: string, uncoveredLines = 5): FileMeasures => ({ file: path, uncoveredLines, cognitiveComplexity: 5, coverage: 40, ncloc: 12 });
const target: Target = { targetId: 't-fixture', key: key(file, 'clamp'), file, functionName: 'clamp', lines: [1, 1], baseSha: 'base',
  reason: 'Boundary behavior', sonar: { uncoveredLines: 5, cognitiveComplexity: 5, issues: 2 } };
const survivor: MutantRef = { id: 'remaining', line: 1, original: '>=', replacement: '>', mutator: 'Boundary', status: 'Survived' };
const counts = (killed: number): Counts => ({ killed, eligible: 4, score: killed / 4, timeout: 0, survived: 4 - killed,
  noCoverage: 0, ignored: 0, runtimeError: 0, compileError: 0 });
const mutation = (killed: number, survivors: MutantRef[] = [], caughtIds: string[] = []): MutationResult =>
  ({ fn: counts(killed), file: counts(killed), durationMs: 50, survivors, caughtIds });
const before = mutation(1, [{ ...survivor, id: 'baseline', original: '<=' }, survivor]);
const first = mutation(2, [survivor]);
const final = mutation(3, [], [survivor.id]);
const initial = (): State => ({ input: { runId: 'fixture', slot: 1, drill: false, completed: [] }, attempts: 0 });
const selected = (): State => ({ ...initial(), target });
const written = (): State => ({ ...selected(), before, testFile, attempts: 1, sha: 'test-1' });
const publishable = (): State => ({ ...written(), first });

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'noctis-actions-')); vi.resetAllMocks(); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function fixture(publish: Config['publish'] = { pushBranches: true, sonarBranchAnalysis: true }) {
  const config: Config = {
    target: { repoPath: join(root, 'target'), forkUrl, remote: 'origin', mainBranch: 'main', sonarProjectKey: 'fixture-target',
      testCommand: 'npx vitest run', testGlobConvention: 'test' },
    noctis: { sonarProjectKey: 'fixture-noctis' },
    budgets: { tirionTimeoutSec: 15, maxTirionCallsPerTarget: 2, maxTargetsPerPass: 3, strykerTimeoutMin: 5, sonarWaitMin: 2, testRepeats: 3 },
    publish, shift: { hours: 1, passIntervalMin: 10 }, exclude: ['src/ignored.ts'],
  };
  await mkdir(join(config.target.repoPath, 'src'), { recursive: true });
  await writeFile(join(config.target.repoPath, file), 'export const clamp = (x: number) => Math.max(x, 0);\n');
  const log = await openEventLog(join(root, 'pass.jsonl'), 'fixture', 'fixture');
  const ledger = await openLedger(join(root, 'ledger.json'));
  const sonar = new SonarClient('', async () => { throw Error('Unexpected network request'); });
  const mainGate = vi.spyOn(sonar, 'mainGate').mockResolvedValue({ sha: 'base', status: 'OK' });
  const measures = vi.spyOn(sonar, 'measures').mockResolvedValue([measure(file)]);
  const issues = vi.spyOn(sonar, 'issues').mockResolvedValue(2);
  const verify = vi.spyOn(sonar, 'verifyBranch').mockRejectedValue(Error('Missing fixture verdict'));
  const roles: AgentName[] = [];
  const agentInput = vi.fn<(role: AgentName, input: unknown) => void>();
  const ask: Ask = async (role, _instructions, input, schema, fallback) => {
    roles.push(role);
    agentInput(role, input);
    return schema.parse(fallback);
  };
  vi.mocked(getBase).mockResolvedValue('base');
  vi.mocked(git).mockResolvedValue('base\n');
  vi.mocked(checkDiff).mockResolvedValue(true);
  vi.mocked(testPathFor).mockResolvedValue(testFile);
  vi.mocked(prepareStryker).mockResolvedValue('fake-stryker');
  vi.mocked(runStryker).mockResolvedValueOnce(before).mockResolvedValueOnce(first).mockResolvedValueOnce(final);
  vi.mocked(runTests).mockResolvedValue('passed');
  vi.mocked(validateAttempt).mockResolvedValue({ ok: true, paths: [testFile] });
  vi.mocked(commitTests).mockImplementation(async (_worktree, _target, _file, attempt) => `test-${attempt}`);
  vi.mocked(remoteSha).mockResolvedValue(null);
  vi.mocked(runTirion).mockImplementation(async ({ briefPath }) => ({ briefPath, tirionExit: 0, sessionId: 'fixture-session',
    filesChanged: [testFile], summary: 'Added a boundary test', status: 'completed' }));
  const pulls = { find: vi.fn<import('../src/tools/github.ts').GitHubPulls['find']>().mockResolvedValue(null),
    open: vi.fn<import('../src/tools/github.ts').GitHubPulls['open']>() };
  const verifyPull = vi.spyOn(sonar, 'verifyPullRequest').mockRejectedValue(Error('Missing fixture PR gate'));
  const services = { config, root, log, ledger, sonar, ask, done: new Set<string>(), pulls };
  return { ...services, actions: makeActions(services), mainGate, measures, issues, verify, verifyPull, roles, agentInput };
}

describe('PR gate workflow', () => {
  const sha = 'a'.repeat(40);
  const pullRequest = { number: 17, url: 'https://github.com/example/project/pull/17', headSha: sha };

  it.each([['verified', 'kept', 'sonar_gate_passed'], ['failed', 'held', 'sonar_gate_failed'],
    ['pending', 'pending', 'sonar_gate_pending']] as const)('opens one PR and records %s as %s', async (status, outcome, reason) => {
    const f = await fixture({ pushBranches: true, sonarBranchAnalysis: false, sonarPullRequests: true });
    f.pulls.open.mockResolvedValue(pullRequest);
    const prepared = { ...publishable(), sha };
    const published = await f.actions.publish(prepared);
    expect(published.pullRequest).toEqual(pullRequest);
    expect(f.pulls.open).toHaveBeenCalledExactlyOnceWith('noctis/t-fixture', 'main', sha, 'Add mutation-tested coverage for clamp',
      expect.stringContaining('Stryker function: 1/4 killed'));
    expect(f.pulls.open.mock.calls[0]?.[4]).toContain('`fixture`');
    expect(localCoverage).not.toHaveBeenCalled();
    f.pulls.find.mockResolvedValue(pullRequest);
    f.verifyPull.mockResolvedValue({ status, coverage: null, detail: 'fixture',
      prGate: { status, conditions: status === 'failed' ? [{ metricKey: 'new_coverage', status: 'ERROR', actualValue: '20', errorThreshold: '80' }] : [] } });
    const checked = await f.actions.sonarCheck(published);
    expect(checked.verdict?.prGate?.status).toBe(status);
    expect(await f.actions.release(checked)).toMatchObject({ decision: { outcome, reason, pullRequest } });
    expect(f.log.entries.filter(({ kind }) => kind === 'pull_request.opened')).toHaveLength(1);
    expect(f.verify).not.toHaveBeenCalled();
  });

  it('reconciles a PR created just before a lost response and does not POST a second time', async () => {
    const f = await fixture({ pushBranches: true, sonarBranchAnalysis: false, sonarPullRequests: true });
    const prepared = { ...publishable(), sha };
    f.pulls.open.mockRejectedValue(Error('lost response'));
    await expect(f.actions.publish(prepared)).resolves.toMatchObject({ failure: 'publish_failed' });
    expect(f.ledger.get(`${target.key}:pull`)?.status).toBe('started');
    vi.mocked(remoteSha).mockResolvedValue(sha);
    f.pulls.find.mockResolvedValue(pullRequest);
    await expect(f.actions.publish(prepared)).resolves.toMatchObject({ pullRequest });
    expect(f.pulls.open).toHaveBeenCalledTimes(1);
    expect(pushBranch).toHaveBeenCalledTimes(1);
    expect(f.ledger.get(`${target.key}:pull`)?.status).toBe('done');
  });
});

describe('real Omega target workflow with fake target tools', () => {
  it.each(['verified', 'pending'] as const)('threads baseline, two writes, gates and %s Sonar evidence into the report', async (status) => {
    const f = await fixture();
    const verdict: SonarVerdict = { status, coverage: status === 'verified' ? { source: 'sonar', main: 40, branch: 60 } : null, detail: 'Fixture verdict' };
    f.verify.mockResolvedValue(verdict);
    const out = await runTarget(root, f.log, f.actions, initial().input);
    const id = out.target!.targetId;
    const directory = join(root, 'work', id);
    const worktree = join(directory, 'wt');
    const branch = `noctis/${id}`;
    expect(f.roles).toEqual(['Scout', 'Writer', 'Critic', 'Writer', 'Reporter']);
    expect(f.log.entries.filter(({ kind }) => kind === 'step.completed').map(({ step }) => step)).toEqual(steps);
    expect(ensureWorktree).toHaveBeenCalledTimes(2);
    expect(ensureWorktree).toHaveBeenCalledWith(f.config, worktree, branch, 'base');
    expect(installTarget).toHaveBeenCalledExactlyOnceWith(worktree);
    expect(prepareStryker).toHaveBeenCalledWith(join(root, 'tools'));
    expect(vi.mocked(runStryker).mock.calls.map(([args]) => args)).toEqual(['baseline', 'critic1', 'critic2'].map((phase) =>
      ({ binary: 'fake-stryker', target: out.target, worktree, outputDir: join(directory, phase), timeoutMs: 300_000 })));
    expect(vi.mocked(runTests).mock.calls).toEqual([[worktree, testFile, 3], [worktree, testFile, 3]]);
    await expect(readFile(join(directory, 'brief-1.md'), 'utf8')).resolves.toContain('"<="');
    const retryBrief = await readFile(join(directory, 'brief-2.md'), 'utf8');
    expect(retryBrief).toContain('Improve only the Noctis test file');
    expect(retryBrief).toContain('">="');
    expect(retryBrief).not.toContain('"<="');
    expect(runTirion).toHaveBeenCalledTimes(2);
    expect(localCoverage).not.toHaveBeenCalled();
    expect(pushBranch).toHaveBeenCalledExactlyOnceWith(f.config, worktree, branch, 'test-2');
    expect(f.verify).toHaveBeenCalledExactlyOnceWith({ project: 'fixture-target', mainBranch: 'main', branch, sha: 'test-2',
      testFile, waitMs: 120_000, pushedAt: out.pushedAt });
    expect(out.decision).toMatchObject({ outcome: 'kept', reason: 'improved', targetId: id, attempts: 2, branch, sha: 'test-2', testFile,
      sonar: status, coverage: verdict.coverage, firstSurvivors: [{ ...survivor, caughtByRetry: true }],
      plain: 'Kept: caught 1/4 before and 3/4 after (improved).' });
    expect(f.log.entries).toContainEqual(expect.objectContaining({ kind: `sonar.${status}`, target: id, data: verdict }));
    expect(f.log.entries.filter(({ kind }) => kind === 'decision')).toEqual([
      expect.objectContaining({ id: `decision:${id}`, target: id, data: out.decision }),
    ]);
  });
});

it('keeps a real Omega shift running after the worker disconnects, without replaying its write', async () => {
  const f = await fixture();
  vi.stubEnv('SONAR_TOKEN', 'test-token');
  vi.stubEnv('GEMINI_API_KEY', 'test-key');
  f.config.shift.passIntervalMin = 1;
  let tick = 0;
  let downUntil = 0;
  const fetcher = vi.fn<typeof fetch>(async () => {
    if (tick < downUntil) throw new TypeError('fetch failed', { cause: Error('ECONNRESET') });
    return new Response(null, { status: 404 });
  });
  const resolve = vi.fn<typeof import('node:dns/promises').lookup>().mockResolvedValue({ address: '192.0.2.1', family: 4 });
  vi.mocked(runTirion).mockImplementationOnce(async ({ briefPath }) => {
    downUntil = tick + 30_000;
    return { briefPath, tirionExit: 75, sessionId: null, filesChanged: [], summary: 'Disconnected', status: 'disconnected' };
  });
  vi.mocked(validateAttempt).mockResolvedValueOnce({ ok: false, paths: [] });
  const pass = vi.fn(async (_root: string, _config: Config, plan: Plan, _resume: boolean, network?: NetworkRecovery) => {
    const log = await openEventLog(eventPath(root, plan.shift, plan.id), plan.shift, plan.id);
    const actions = makeActions({ ...f, log, ...(network && { network }) });
    const out = await runTarget(root, log, actions, { ...initial().input, runId: plan.id });
    if (out.target) f.done.add(out.target.key);
  });
  const epoch = Date.parse('2026-12-22T20:30:00Z');
  const reports = await runShift(root, f.config, { id: 'drop', hours: 2 / 60, resume: false }, {
    now: () => epoch + tick, monotonic: () => tick, pause: async (ms) => { tick += ms; }, pass,
    maintain: async () => ({ rechecked: 0, reran: 0 }), cleanHeld: async () => undefined, report: writeReports,
    metadata: async () => undefined, probe: () => unreachableHosts(fetcher, resolve),
  });
  const events = await readEvents(eventPath(root, 'drop', 'shift'));
  expect(events.filter(({ kind }) => kind.startsWith('network.')).map(({ kind, data }) => [kind, data?.step, data?.waitedMs])).toEqual([
    ['network.waiting', 'write1', undefined], ['network.restored', 'write1', 45_000],
  ]);
  expect(events.filter(({ kind }) => kind === 'shift.pass.completed')).toHaveLength(2);
  expect(events.at(-1)).toMatchObject({ kind: 'shift.ended', data: { continuous: true } });
  expect(runTirion).toHaveBeenCalledTimes(1);
  expect(f.ledger.get(`${target.key}:tirion:1`)).toMatchObject({ status: 'done', result: { attempt: { tirionExit: 75 } } });
  const firstPass = await readEvents(eventPath(root, 'drop', 'drop-p01'));
  expect(firstPass.find(({ kind }) => kind === 'decision')?.data).toMatchObject({ outcome: 'held', reason: 'tirion_failed' });
  expect(await readFile(reports.markdownPath, 'utf8')).toContain('0.75 min waited · 1 drop');
});

describe('Scout action', () => {
  it('filters completed and excluded exports, caps ranked Sonar lookups, and preserves evidence', async () => {
    const f = await fixture();
    const paths = Array.from({ length: 12 }, (_, i) => `src/rank-${i}.ts`);
    const skipped = ['src/already-done.ts', 'src/ignored.ts'];
    await Promise.all([...paths, ...skipped].map((path) => writeFile(join(f.config.target.repoPath, path), 'export const choose = () => 1;\n')));
    f.measures.mockResolvedValue([...paths.map((path, i) => measure(path, 40 - i)), ...skipped.map((path) => measure(path, 90))]);
    f.done.add(key(skipped[0]!, 'choose'));
    const state = initial();
    state.input.completed.push(key(paths[0]!, 'choose'));
    const out = await f.actions.scout(state);
    expect(f.measures).toHaveBeenCalledExactlyOnceWith('fixture-target', 'main');
    expect(f.issues.mock.calls).toEqual(paths.slice(1, 11).map((path) => ['fixture-target', 'main', path]));
    expect(out.target).toMatchObject({ file: paths[1], key: key(paths[1]!, 'choose'), functionName: 'choose', baseSha: 'base',
      sonar: { uncoveredLines: 39, cognitiveComplexity: 5, issues: 2 } });
  });

  it('declines when all eligible exports were already processed but propagates Sonar failures', async () => {
    const f = await fixture();
    f.done.add(target.key);
    await expect(f.actions.scout(initial())).resolves.toMatchObject({ failure: 'declined_by_scout' });
    expect(f.roles).toEqual([]);
    expect(f.issues).not.toHaveBeenCalled();
    f.measures.mockRejectedValueOnce(Error('Sonar unavailable'));
    await expect(f.actions.scout(initial())).rejects.toThrow('Sonar unavailable');
    f.measures.mockResolvedValueOnce([measure(file, 0)]);
    await expect(f.actions.scout(initial())).rejects.toThrow('No per-file uncovered-line measures');
  });

  it('syncs the checkout for ranking only after Sonar catches up to the fetched SHA', async () => {
    const f = await fixture();
    vi.mocked(git).mockResolvedValue('old-base');
    f.mainGate.mockResolvedValueOnce({ sha: 'old-base', status: 'OK' });
    await expect(f.actions.scout(initial())).rejects.toThrow('Waiting for coverage on the new target main SHA');
    expect(f.measures).not.toHaveBeenCalled();
    expect(syncRankingCheckout).not.toHaveBeenCalled();
    await expect(f.actions.scout(initial())).resolves.toMatchObject({ target: { baseSha: 'base' } });
    expect(syncRankingCheckout).toHaveBeenCalledExactlyOnceWith(f.config, 'base');
    expect(f.log.entries).toContainEqual(expect.objectContaining({ kind: 'target.base_changed', data: { before: 'old-base', after: 'base' } }));
  });

  it('logs model rate limiting as a Scout hold', async () => {
    const f = await fixture();
    f.agentInput.mockImplementationOnce(() => { throw new ModelLimited('Fixture limit'); });
    await expect(f.actions.scout(initial())).resolves.toMatchObject({ failure: 'model_rate_limited' });
    expect(f.log.entries).toContainEqual(expect.objectContaining({ kind: 'error', step: 'scout', data: { reason: 'model_rate_limited', message: 'Fixture limit' } }));
  });
});

describe('mutation and write guards', () => {
  it('short-circuits held states before doing any target work', async () => {
    const f = await fixture();
    const state = { ...publishable(), failure: 'tests_fail' as const };
    for (const step of ['baseline', 'prepare', 'write1', 'gate1', 'critic1', 'write2', 'critic2', 'publish', 'sonarCheck'] as const) {
      await expect(f.actions[step](state)).resolves.toBe(state);
    }
    expect(ensureWorktree).not.toHaveBeenCalled();
    expect(checkDiff).not.toHaveBeenCalled();
    expect(runStryker).not.toHaveBeenCalled();
    expect(f.log.entries).toEqual([]);
  });

  it('distinguishes a baseline setup failure from a Stryker timeout and logs both', async () => {
    const f = await fixture();
    vi.mocked(installTarget).mockRejectedValueOnce(Error('Install failed'));
    await expect(f.actions.baseline(selected())).resolves.toMatchObject({ failure: 'baseline_failed' });
    expect(runStryker).not.toHaveBeenCalled();
    vi.mocked(prepareStryker).mockRejectedValueOnce(new StrykerTimeoutError(5));
    await expect(f.actions.baseline(selected())).resolves.toMatchObject({ failure: 'stryker_timeout' });
    expect(f.log.entries.map(({ kind, step, target: id, data }) => [kind, step, id, data?.reason])).toEqual([
      ['error', 'baseline', target.targetId, 'baseline_failed'], ['error', 'baseline', target.targetId, 'stryker_timeout'],
    ]);
  });

  it('holds an unsafe prepare and does not run a second writer without targeted evidence', async () => {
    const f = await fixture();
    vi.mocked(testPathFor).mockRejectedValueOnce(Error('Unsafe path'));
    await expect(f.actions.prepare(selected())).resolves.toMatchObject({ failure: 'allowlist_violation' });
    const state = written();
    await expect(f.actions.write2(state)).resolves.toBe(state);
    await expect(f.actions.critic2(state)).resolves.toBe(state);
    expect(runTirion).not.toHaveBeenCalled();
    expect(runStryker).not.toHaveBeenCalled();
  });

  it('preserves an unavailable Tirion result and pauses a subsequent target before contacting Tirion', async () => {
    const f = await fixture();
    vi.mocked(runTirion).mockResolvedValueOnce({ briefPath: 'unused', tirionExit: 75, sessionId: null,
      filesChanged: [], summary: 'Unavailable', status: 'unavailable' });
    const prepared = await f.actions.prepare(await f.actions.baseline(selected()));
    const state = await f.actions.write1(prepared);
    expect(state).toMatchObject({ attempts: 1, failure: 'tirion_unavailable' });
    expect(state.sha).toBeUndefined();
    await expect(f.actions.gate1(state)).resolves.toBe(state);
    expect(commitTests).not.toHaveBeenCalled();
    expect(runTests).not.toHaveBeenCalled();
    const next = { ...prepared, target: { ...target, targetId: 't-next', key: key(file, 'next') } };
    await expect(f.actions.write1(next)).resolves.toMatchObject({ failure: 'tirion_unavailable' });
    expect(runTirion).toHaveBeenCalledTimes(1);
    expect(f.log.entries).toContainEqual(expect.objectContaining({ kind: 'tirion.paused', target: 't-next' }));
  });

  it('holds when writing the brief fails in the scratch directory', async () => {
    const f = await fixture();
    const prepared = await f.actions.prepare(await f.actions.baseline(selected()));
    const directory = join(root, 'work', target.targetId);
    await rm(directory, { recursive: true });
    await writeFile(directory, 'scratch directory was replaced');
    await expect(f.actions.write1(prepared)).resolves.toMatchObject({ attempts: 0, failure: 'tirion_failed' });
    expect(runTirion).not.toHaveBeenCalled();
    expect(f.log.entries).toContainEqual(expect.objectContaining({ kind: 'error', step: 'write1', data: expect.objectContaining({ reason: 'tirion_failed' }) }));
  });

  it('does not run tests if the committed diff exceeds the allowlist', async () => {
    const f = await fixture();
    vi.mocked(checkDiff).mockResolvedValueOnce(false);
    await expect(f.actions.gate1(written())).resolves.toMatchObject({ failure: 'allowlist_violation' });
    expect(checkDiff).toHaveBeenCalledExactlyOnceWith(join(root, 'work', target.targetId, 'wt'), 'base', testFile);
    expect(runTests).not.toHaveBeenCalled();
  });

  it.each(['tests_fail', 'tests_flaky'] as const)('stops the retry before mutation when the test gate returns %s', async (result) => {
    const f = await fixture();
    vi.mocked(runTests).mockResolvedValueOnce(result);
    await expect(f.actions.critic2({ ...publishable(), attempts: 2 })).resolves.toMatchObject({ failure: result });
    expect(runStryker).not.toHaveBeenCalled();
    expect(f.log.entries).toContainEqual(expect.objectContaining({ kind: 'test.result', data: { result, repeats: 3 } }));
  });

  it.each(['drill', 'budget', 'unreachable'] as const)('does not retry when blocked by %s', async (guard) => {
    const f = await fixture();
    const state = written();
    state.input.drill = guard === 'drill';
    if (guard === 'budget') f.config.budgets.maxTirionCallsPerTarget = 1;
    const evidence = guard === 'unreachable' ? mutation(2, [{ ...survivor, status: 'NoCoverage' }]) : first;
    vi.mocked(runStryker).mockReset().mockResolvedValue(evidence);
    const reviewed = await f.actions.critic1(state);
    expect(reviewed.first).toEqual(evidence);
    expect(reviewed.retry).toBeUndefined();
    await expect(f.actions.write2(reviewed)).resolves.toBe(reviewed);
    expect(runTirion).not.toHaveBeenCalled();
  });

  it('keeps first-pass evidence if the critic is throttled and handles retry mutation failures', async () => {
    const f = await fixture();
    vi.mocked(runStryker).mockReset().mockResolvedValueOnce(first).mockRejectedValueOnce(Error('Mutation failed'));
    f.agentInput.mockImplementationOnce(() => { throw new ModelLimited('Fixture limit'); });
    await expect(f.actions.critic1(written())).resolves.toMatchObject({ first, failure: 'model_rate_limited' });
    await expect(f.actions.critic2({ ...publishable(), attempts: 2 })).resolves.toMatchObject({ first, failure: 'no_improvement' });
  });
});

describe('publication and evidence reporting', () => {
  it('never publishes without improvement or after detecting a forbidden change', async () => {
    const f = await fixture();
    const noGain = { ...publishable(), final: before };
    await expect(f.actions.publish(noGain)).resolves.toBe(noGain);
    expect(checkDiff).not.toHaveBeenCalled();
    vi.mocked(checkDiff).mockResolvedValueOnce(false);
    await expect(f.actions.publish(publishable())).resolves.toMatchObject({ failure: 'allowlist_violation' });
    expect(localCoverage).not.toHaveBeenCalled();
    expect(pushBranch).not.toHaveBeenCalled();
  });

  it('labels local-only coverage without pushing or calling branch analysis', async () => {
    const f = await fixture({ pushBranches: false, sonarBranchAnalysis: true });
    vi.mocked(localCoverage).mockResolvedValueOnce(50).mockResolvedValueOnce(65);
    const published = await f.actions.publish(publishable());
    const directory = join(root, 'work', target.targetId);
    const coverage = { source: 'local-coverage', main: 50, branch: 65 };
    expect(published.verdict).toMatchObject({ status: 'local', coverage });
    expect(installTarget).toHaveBeenCalledExactlyOnceWith(f.config.target.repoPath);
    expect(vi.mocked(localCoverage).mock.calls).toEqual([
      [f.config.target.repoPath, join(directory, 'coverage-main')], [join(directory, 'wt'), join(directory, 'coverage-branch')],
    ]);
    await expect(f.actions.sonarCheck(published)).resolves.toBe(published);
    const released = await f.actions.release(published);
    expect(released.decision).toMatchObject({ outcome: 'kept', sonar: 'local', branch: null, coverage });
    expect(f.verify).not.toHaveBeenCalled();
    expect(pushBranch).not.toHaveBeenCalled();
  });

  it('requires a local coverage gain before pushing when Sonar branch analysis is off', async () => {
    const f = await fixture({ pushBranches: true, sonarBranchAnalysis: false });
    vi.mocked(localCoverage).mockResolvedValueOnce(50).mockResolvedValueOnce(50);
    await expect(f.actions.publish(publishable())).resolves.toMatchObject({ failure: 'sonar_failed', verdict: { status: 'failed',
      coverage: { source: 'local-coverage', main: 50, branch: 50 } } });
    expect(pushBranch).not.toHaveBeenCalled();
    vi.mocked(localCoverage).mockResolvedValueOnce(50).mockResolvedValueOnce(75);
    vi.mocked(pushBranch).mockRejectedValueOnce(Error('Push failed'));
    await expect(f.actions.publish(publishable())).resolves.toMatchObject({ failure: 'publish_failed', verdict: { status: 'local' } });
    expect(f.log.entries.map(({ kind }) => kind)).toEqual(['coverage.result', 'coverage.result', 'error']);
    expect(f.verify).not.toHaveBeenCalled();
  });

  it('does not compare local coverage against a checkout that changed after baseline', async () => {
    const f = await fixture({ pushBranches: false, sonarBranchAnalysis: false });
    vi.mocked(git).mockResolvedValueOnce('new-base');
    await expect(f.actions.publish(publishable())).resolves.toMatchObject({ failure: 'sonar_failed' });
    expect(installTarget).not.toHaveBeenCalled();
    expect(localCoverage).not.toHaveBeenCalled();
    expect(f.log.entries).toContainEqual(expect.objectContaining({ kind: 'error', step: 'publish',
      data: { reason: 'sonar_failed', message: 'Main checkout changed since the baseline' } }));
  });

  it('reports no-target and already-throttled outcomes without calling the model', async () => {
    const f = await fixture();
    for (const [state, id, reason] of [
      [initial(), 'fixture-1', 'declined_by_scout'],
      [{ ...selected(), failure: 'model_rate_limited' as const }, target.targetId, 'model_rate_limited'],
    ] as const) {
      const out = await f.actions.report(await f.actions.release(state));
      expect(out.decision).toMatchObject({ targetId: id, outcome: 'held', reason, plain: `Held for daylight (${reason}).` });
    }
    expect(f.roles).toEqual([]);
    expect(f.log.entries.map(({ id }) => id)).toEqual(['decision:fixture-1', `decision:${target.targetId}`]);
  });

  it('falls back to a held decision on reporter throttling without swallowing unexpected failures', async () => {
    const f = await fixture();
    await expect(f.actions.report(selected())).rejects.toThrow('Reporter called before release');
    const released = await f.actions.release({ ...publishable(), verdict: { status: 'pending', coverage: null, detail: 'No analysis yet' } });
    expect(released.decision?.outcome).toBe('kept');
    f.agentInput.mockImplementationOnce(() => { throw Error('Unexpected reporter failure'); });
    await expect(f.actions.report(released)).rejects.toThrow('Unexpected reporter failure');
    expect(f.log.entries).toEqual([]);
    f.agentInput.mockImplementationOnce(() => { throw new ModelLimited('Fixture limit'); });
    const out = await f.actions.report(released);
    expect(out.decision).toMatchObject({ outcome: 'held', reason: 'model_rate_limited', sonar: 'pending',
      plain: 'Held: caught 1/4 before and 2/4 after (model_rate_limited).' });
    expect(f.log.entries).toHaveLength(1);
  });
});

it('requires both live service environment settings without making a request', async () => {
  const { config, log, ledger, done } = await fixture();
  vi.stubEnv('SONAR_TOKEN', undefined);
  vi.stubEnv('GEMINI_API_KEY', 'fixture');
  expect(() => liveServices(config, log, ledger, root, root, done)).toThrow('SONAR_TOKEN and GEMINI_API_KEY are required');
  vi.stubEnv('SONAR_TOKEN', 'fixture');
  vi.stubEnv('GEMINI_API_KEY', ' ');
  expect(() => liveServices(config, log, ledger, root, root, done)).toThrow('SONAR_TOKEN and GEMINI_API_KEY are required');
  vi.stubEnv('GEMINI_API_KEY', 'fixture');
  expect(liveServices(config, log, ledger, root, root, done)).toMatchObject({ sonar: expect.any(SonarClient), ask: expect.any(Function), done });
});
