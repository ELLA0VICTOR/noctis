import { describe, expect, it } from 'vitest';
import { countMutants, inFunctionRange } from '../src/decide/score.ts';

describe('mutation score', () => {
  it('counts detected and undetected eligible statuses, and reports exclusions separately', () => {
    expect(countMutants([
      'Killed', 'Killed', 'Timeout', 'Survived', 'NoCoverage', 'NoCoverage',
      'CompileError', 'RuntimeError', 'Ignored',
    ])).toEqual({
      killed: 2, timeout: 1, survived: 1, noCoverage: 2,
      compileError: 1, runtimeError: 1, ignored: 1, eligible: 6, score: 0.5,
    });
  });

  it('returns a finite zero without eligible mutants', () => {
    expect(countMutants(['CompileError', 'Ignored'])).toMatchObject({ eligible: 0, score: 0 });
    expect(countMutants([])).toMatchObject({ eligible: 0, score: 0 });
  });
});

it.each([
  [5, 8, 2, true],
  [5, 9, 1, true],
  [8, 8, 4, true],
  [8, 9, 2, false],
  [4, 6, 1, false],
  [9, 9, 1, false],
] as const)('checks inclusive AST lines against mutation %i–%i:%i', (start, end, column, expected) => {
  expect(inFunctionRange({ start: { line: start, column: 1 }, end: { line: end, column } }, [5, 8])).toBe(expected);
});
