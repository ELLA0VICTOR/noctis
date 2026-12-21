import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fallbackModel, modelPolicy, primaryModel } from '../src/agents/model.ts';
import { decide } from '../src/decide/release.ts';
import { openEventLog, readEvents } from '../src/log/events.ts';
import { loadCheckpoint } from '../src/workflow/checkpoint.ts';
import { steps, workflowVersion, type Actions } from '../src/workflow/define.ts';
import { openLedger } from '../src/workflow/ledger.ts';
import { runTarget } from '../src/workflow/runner.ts';
import type { Counts, HoldReason, MutationResult, Target } from '../src/types.ts';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'noctis-workflow-')); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const target: Target = { targetId: 't-one', key: 'fixture@base:src/calc.ts#sum', file: 'src/calc.ts', functionName: 'sum', lines: [1, 4],
  reason: 'Fixture evidence', baseSha: 'base', sonar: { uncoveredLines: 2, cognitiveComplexity: 10, issues: 0 } };
const counts = (killed: number, eligible: number): Counts => ({ killed, eligible, score: killed / eligible, timeout: 0,
  survived: eligible - killed, noCoverage: 0, ignored: 0, runtimeError: 0, compileError: 0 });
const mutation = (killed: number, eligible: number): MutationResult => ({ fn: counts(killed, eligible), file: counts(killed, eligible), durationMs: 100, survivors: [] });
const evidence = { id: 'demo-1', target, failure: null, before: mutation(1, 3), first: mutation(2, 3), final: null,
  verdict: { status: 'local' as const, coverage: { source: 'local-coverage' as const, main: 60, branch: 70 }, detail: 'Fixture' },
  attempts: 1, branch: null, sha: null, testFile: 'test/calc.noctis.test.ts' };

describe('release', () => {
  it('keeps an actual mutation gain with coverage evidence', () => {
    expect(decide(evidence)).toMatchObject({ outcome: 'kept', reason: 'improved', before: { killed: 1 }, after: { killed: 2 } });
  });
  it('holds when a higher ratio came from fewer eligible mutants', () => {
    const decision = decide({ ...evidence, before: mutation(1, 4), first: mutation(2, 2) });
    expect(decision).toMatchObject({ outcome: 'held', reason: 'no_improvement' });
  });
  it.each<HoldReason>(['declined_by_scout', 'baseline_failed', 'tests_flaky', 'tests_fail', 'allowlist_violation', 'tirion_failed',
    'tirion_unavailable', 'stryker_timeout', 'outcome_unknown_after_crash', 'sonar_failed', 'publish_failed', 'model_rate_limited'])('preserves hold reason %s', (reason) => {
    expect(decide({ ...evidence, failure: reason })).toMatchObject({ outcome: 'held', reason });
  });
  it('holds without Sonar evidence and allows clearly pending branch verification', () => {
    expect(decide({ ...evidence, verdict: null }).reason).toBe('sonar_failed');
    expect(decide({ ...evidence, verdict: { status: 'pending', coverage: null, detail: 'fixture' } })).toMatchObject({ outcome: 'kept', sonar: 'pending' });
  });
});

describe('persistence', () => {
  it('continues sequence after a torn last line and does not duplicate a report event', async () => {
    const path = join(root, 'demo.jsonl');
    vi.stubEnv('SONAR_TOKEN', 'test-only-sensitive-value');
    const log = await openEventLog(path, 'demo', 'demo');
    await log.write({ id: 'line1', kind: 'decision', data: { detail: process.env.SONAR_TOKEN } });
    const prior = await readFile(path, 'utf8');
    expect(prior).not.toContain(process.env.SONAR_TOKEN);
    await writeFile(path, `${prior}{"partial":`);
    const resumed = await openEventLog(path, 'demo', 'demo');
    await Promise.all([resumed.write({ id: 'line1', kind: 'decision' }), resumed.write({ kind: 'resume.started' }), resumed.write({ kind: 'pass.ended' })]);
    expect((await readEvents(path)).map(({ seq, kind }) => [seq, kind])).toEqual([[1, 'decision'], [2, 'resume.started'], [3, 'pass.ended']]);
  });
  it('recovers the ledger started/done state across owners', async () => {
    const path = join(root, 'private', 'ledger.json');
    const ledger = await openLedger(path);
    await expect(ledger.done('push', {})).rejects.toThrow(/never started/);
    await ledger.start('push', { sha: 'current' });
    const resumed = await openLedger(path);
    expect(resumed.get('push')).toMatchObject({ status: 'started', result: { sha: 'current' } });
    await resumed.done('push', { pushedSha: 'current' });
    expect((await openLedger(path)).get('push')).toMatchObject({ status: 'done', result: { pushedSha: 'current' } });
  });
  it.each([true, false])('threads state through Omega with retry and Sonar requested: %s', async (optional) => {
    const log = await openEventLog(join(root, 'demo.jsonl'), 'demo', 'demo');
    const played: string[] = [];
    const actions: Partial<Actions> = {};
    for (const step of steps) actions[step] = async (state) => {
      expect(state.input.runId).toBe('demo');
      played.push(step);
      if (step === 'critic1' && optional) return { ...state, retry: [{ id: '1', line: 1, original: '+', replacement: '-', mutator: 'Arithmetic', status: 'Survived' }] };
      if (step === 'publish' && optional) return { ...state, pushedAt: '2026-12-21T00:00:00Z' };
      return step === 'release' ? { ...state, decision: decide(evidence) } : state;
    };
    const out = await runTarget(root, log, actions as Actions, { runId: 'demo', slot: 1, drill: false, completed: [] });
    const expected = optional ? steps : steps.filter((step) => !['write2', 'critic2', 'sonarCheck'].includes(step));
    expect(played).toEqual(expected);
    expect(out.decision?.outcome).toBe('kept');
    const saved = await loadCheckpoint(root, workflowVersion);
    expect(saved.omega).toMatchObject({ phase: 'finished', completedNodeIds: expected });
    expect(log.entries.filter(({ kind }) => kind === 'checkpoint.saved').map(({ data }) => data?.nextStep)).toEqual([...expected.slice(1), null, null]);
  });
});

it('uses only the allowed fallback after a real 429 and keeps calls below both caps', () => {
  const now = Date.now();
  const recent = new Date(now - 1000).toISOString();
  const event = { kind: 'model.rate_limited', ts: recent, data: { model: primaryModel, status: 429 } };
  expect(modelPolicy([], now)).toBe(primaryModel);
  expect(modelPolicy([event], now)).toBe(fallbackModel);
  expect(modelPolicy([event], now + 600_000)).toBe(primaryModel);
  expect(() => modelPolicy(Array.from({ length: 9 }, () => ({ kind: 'model.call', ts: recent })), now)).toThrow(/budget/);
  expect(() => modelPolicy(Array.from({ length: 249 }, () => ({ kind: 'model.call', ts: new Date(now - 120_000).toISOString() })), now)).toThrow(/budget/);
});
