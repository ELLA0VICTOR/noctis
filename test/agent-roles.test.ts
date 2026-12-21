import { describe, expect, it, vi } from 'vitest';
import { reviewMutants } from '../src/agents/critic.ts';
import type { Ask } from '../src/agents/model.ts';
import { plainDecision, reportDecision } from '../src/agents/reporter.ts';
import { scout } from '../src/agents/scout.ts';
import { parseResponse } from '../src/agents/schemas.ts';
import { writeBrief } from '../src/agents/writer.ts';
import type { Candidate, Counts, Decision, MutantRef, Target } from '../src/types.ts';

const fork = 'https://github.com/example/project.git';
const file = 'src/math.ts';
const candidate: Candidate = { file, uncoveredLines: 12, cognitiveComplexity: 8, coverage: 50, ncloc: 30, issues: 3,
  functions: [{ name: 'min', lines: [1, 2] }, { name: 'clamp', lines: [4, 12] }] };
const target: Target = { targetId: 't-math', key: 'fixture@base:src/math.ts#clamp', file, functionName: 'clamp',
  baseSha: 'base', reason: 'Uncovered bounds', lines: [4, 12], sonar: { uncoveredLines: 12, cognitiveComplexity: 8, issues: 3 } };
const mutant = (i: number, status: MutantRef['status'] = 'Survived'): MutantRef => ({ id: `m${i}`, line: i, original: '>=', replacement: '>', mutator: 'Boundary', status });
const counts = (killed: number, timeout: number): Counts => ({ killed, timeout, eligible: 5, score: (killed + timeout) / 5,
  survived: 5 - killed - timeout, noCoverage: 0, compileError: 0, runtimeError: 0, ignored: 0 });
const decision: Decision = { targetId: target.targetId, target, outcome: 'kept', reason: 'improved', plain: '', before: counts(1, 1),
  after: counts(3, 1), beforeFile: null, afterFile: null, attempts: 2, coverage: null, sonar: 'pending', branch: null, sha: null,
  testFile: 'test/math.noctis.test.ts', firstSurvivors: [] };

describe('Model response JSON', () => {
  it.each(['  {"value":1}  ', '```\n{"value":1}\n```', '```JSON\n{"value":1}\n```', '```json{"value":1}```'])('parses raw or fenced JSON: %s', (text) => {
    expect(parseResponse(text)).toEqual({ value: 1 });
  });

  it.each(['```json\n{}', '```yaml\n{}\n```', `\x60\x60\x60json${' '.repeat(100_000)}x\x60\x60\x60`])('rejects malformed input without requiring a regex search', (text) => {
    expect(() => parseResponse(text)).toThrow(SyntaxError);
  });
});

describe('Scout', () => {
  it('does not call the model for an empty candidate list', async () => {
    const called = vi.fn();
    const ask: Ask = async (_role, _instructions, _input, schema, fallback) => { called(); return schema.parse(fallback); };
    await expect(scout(ask, [], fork, 'base')).resolves.toBeNull();
    expect(called).not.toHaveBeenCalled();
  });

  it('uses the longest export on the first ranked file as fallback and derives stable target identity', async () => {
    const ask: Ask = async (role, _instructions, input, schema, fallback) => {
      expect(role).toBe('Scout');
      expect(input).toEqual([{ ...candidate, functions: ['min', 'clamp'] }]);
      expect(schema.safeParse({ file, functionName: 'notAnExport', reason: 'Unknown', expectedRisk: 'high' }).success).toBe(false);
      expect(schema.safeParse({ file: 'src/other.ts', functionName: 'clamp', reason: 'Unknown', expectedRisk: 'low' }).success).toBe(false);
      return schema.parse(fallback);
    };
    const selected = await scout(ask, [candidate], fork, 'base');
    expect(selected).toEqual({ ...target, targetId: expect.stringMatching(/^t-[a-f\d]{12}$/),
      key: 'https://github.com/example/project@base:src/math.ts#clamp', reason: 'Highest-ranked eligible file and longest exported function.' });
    const acceptFallback: Ask = async (_role, _instructions, _input, schema, fallback) => schema.parse(fallback);
    await expect(scout(acceptFallback, [candidate], fork.slice(0, -4), 'base')).resolves.toEqual(selected);
    const changed = await scout(acceptFallback, [candidate], fork, 'new-base');
    expect(changed?.targetId).not.toBe(selected?.targetId);
  });

  it('honors a validated decline', async () => {
    const ask: Ask = async (_role, _instructions, _input, schema) => schema.parse({ decline: true, reason: 'No suitable export' });
    await expect(scout(ask, [candidate], fork, 'base')).resolves.toBeNull();
  });
});

describe('Writer', () => {
  it('limits the evidence, validates IDs, prioritizes selected mutants, and confines the retry to the new test file', async () => {
    const mutants = Array.from({ length: 17 }, (_, i) => mutant(i + 1));
    mutants[0] = { ...mutant(1), original: 'x'.repeat(180), replacement: 'y'.repeat(180) };
    const ask: Ask = async (role, _instructions, input, schema, fallback, id) => {
      expect([role, id]).toEqual(['Writer', target.targetId]);
      expect(input).toEqual({ file, function: 'clamp', mutants: [{ ...mutant(1), original: 'x'.repeat(175), replacement: 'y'.repeat(175) }, ...mutants.slice(1, 16)] });
      expect(schema.safeParse({ mutantIds: ['m17'], summary: 'Outside evidence' }).success).toBe(false);
      expect(schema.safeParse({ mutantIds: [], summary: 'Ignored evidence' }).success).toBe(false);
      expect(fallback).toMatchObject({ mutantIds: mutants.slice(0, 16).map(({ id }) => id) });
      return schema.parse({ mutantIds: ['m3'], summary: 'Check the third boundary' });
    };
    const brief = await writeBrief(ask, target, decision.testFile!, mutants, true);
    expect(brief).toContain('Improve only the Noctis test file at test/math.noctis.test.ts. Do not edit any other file.');
    expect(brief).toContain('Do not access the network');
    expect(brief).toContain('No snapshots or mocks of the function under test');
    expect(brief).toContain('vitest run test/math.noctis.test.ts');
    expect(brief.match(/^- line \d+/gm)?.slice(0, 3)).toEqual(['- line 3', '- line 1', '- line 2']);
    expect(brief.match(/^- line \d+/gm)).toHaveLength(16);
  });

  it('can request a new test without surviving mutants and redacts sensitive input in the final brief', async () => {
    const ask: Ask = async (_role, _instructions, input, schema, fallback) => {
      expect(input).toMatchObject({ mutants: [] });
      return schema.parse(fallback);
    };
    const placeholder = 'fixture'.repeat(3);
    const brief = await writeBrief(ask, target, `test/Bearer ${placeholder}`, [], false);
    expect(brief).toContain('Put them in a NEW file at test/Bearer [REDACTED]');
    expect(brief).not.toContain(placeholder);
    expect(brief).not.toMatch(/^- line /m);
  });
});

describe('Critic', () => {
  it('only presents reachable survivors and allows a retry targeting a validated subset', async () => {
    const ask: Ask = async (role, _instructions, input, schema, fallback, id) => {
      expect([role, id]).toEqual(['Critic', target.targetId]);
      expect(input).toEqual({ function: 'clamp', reachable: [mutant(1), mutant(3)] });
      expect(fallback).toMatchObject({ retry: true, mutantIds: ['m1', 'm3'] });
      expect(schema.safeParse({ retry: true, mutantIds: ['m2'], brief: 'Uncovered' }).success).toBe(false);
      expect(schema.safeParse({ retry: true, mutantIds: [], brief: 'Empty' }).success).toBe(false);
      expect(schema.safeParse({ retry: false, mutantIds: ['m1'], brief: 'Contradiction' }).success).toBe(false);
      return schema.parse({ retry: true, mutantIds: ['m3'], brief: 'Target third boundary' });
    };
    await expect(reviewMutants(ask, target, [mutant(1), mutant(2, 'NoCoverage'), mutant(3)])).resolves.toEqual({
      retry: true, survivorsTargeted: [mutant(3)], brief: 'Target third boundary',
    });
  });

  it('defaults to no retry when only uncovered mutants remain', async () => {
    const ask: Ask = async (_role, _instructions, input, schema, fallback) => {
      expect(input).toMatchObject({ reachable: [] });
      return schema.parse(fallback);
    };
    await expect(reviewMutants(ask, target, [mutant(2, 'NoCoverage')])).resolves.toMatchObject({ retry: false, survivorsTargeted: [] });
  });
});

describe('Reporter', () => {
  it('counts kills and timeouts and distinguishes held outcomes with or without mutation evidence', () => {
    expect(plainDecision(decision)).toBe('Kept: caught 2/5 before and 4/5 after (improved).');
    expect(plainDecision({ ...decision, outcome: 'held', reason: 'sonar_failed' })).toBe('Held: caught 2/5 before and 4/5 after (sonar_failed).');
    expect(plainDecision({ ...decision, after: null, outcome: 'held', reason: 'baseline_failed' })).toBe('Held for daylight (baseline_failed).');
  });

  it('accepts only the two evidence-only phrasings and leaves the underlying decision untouched', async () => {
    const canonical = 'Kept: caught 2/5 before and 4/5 after (improved).';
    const prefixed = 'Noctis kept: caught 2/5 before and 4/5 after (improved).';
    const ask: Ask = async (role, _instructions, input, schema, fallback, id) => {
      expect([role, id]).toEqual(['Reporter', target.targetId]);
      expect(input).toEqual({ choices: [canonical, prefixed] });
      expect(schema.parse(fallback)).toEqual({ sentence: canonical });
      expect(schema.safeParse({ sentence: 'Sonar verified all improvements.' }).success).toBe(false);
      return schema.parse({ sentence: prefixed });
    };
    await expect(reportDecision(ask, decision)).resolves.toEqual({ ...decision, plain: prefixed });
    expect(decision.plain).toBe('');
  });
});
