import type { Counts, LineRange } from '../types.ts';

export const statusKeys = {
  Killed: 'killed',
  Timeout: 'timeout',
  Survived: 'survived',
  NoCoverage: 'noCoverage',
  CompileError: 'compileError',
  RuntimeError: 'runtimeError',
  Ignored: 'ignored',
} as const;

export type MutationStatus = keyof typeof statusKeys;
export type MutationLocation = {
  start: { line: number; column: number };
  end: { line: number; column: number };
};

export function countMutants(statuses: Iterable<MutationStatus>): Counts {
  const counts: Counts = {
    killed: 0, timeout: 0, survived: 0, noCoverage: 0, compileError: 0,
    runtimeError: 0, ignored: 0, eligible: 0, score: 0,
  };
  for (const status of statuses) counts[statusKeys[status]]++;
  const detected = counts.killed + counts.timeout;
  counts.eligible = detected + counts.survived + counts.noCoverage;
  counts.score = counts.eligible === 0 ? 0 : detected / counts.eligible;
  return counts;
}

export function inFunctionRange({ start, end }: MutationLocation, [first, last]: LineRange): boolean {
  // The AST line range is inclusive; the report's end position is exclusive.
  const lastAffectedLine = end.column === 1 && end.line > start.line ? end.line - 1 : end.line;
  return start.line >= first && lastAffectedLine <= last;
}
