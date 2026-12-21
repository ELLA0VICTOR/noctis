import { createHash } from 'node:crypto';
import type { Candidate, Target } from '../types.ts';
import type { Ask } from './model.ts';
import { scoutSchema } from './schemas.ts';

export async function scout(ask: Ask, candidates: Candidate[], forkUrl: string, baseSha: string): Promise<Target | null> {
  const first = candidates[0];
  const longest = first?.functions.toSorted((a, b) => (b.lines[1] - b.lines[0]) - (a.lines[1] - a.lines[0]))[0];
  if (!first || !longest) return null;
  const fallback = { file: first.file, functionName: longest.name, reason: 'Highest-ranked eligible file and longest exported function.', expectedRisk: 'medium' as const };
  const choices = scoutSchema.refine((value) => 'decline' in value || candidates.some(({ file, functions }) =>
    value.file === file && functions.some(({ name }) => name === value.functionName)), 'Choose an eligible file and exported function from the list.');
  const selection = await ask('Scout',
    'Select the riskiest listed deterministic export based on uncovered lines and complexity. Return {file,functionName,reason,expectedRisk:"low"|"medium"|"high"}, or {decline:true,reason}.',
    candidates.map(({ functions, ...file }) => ({ ...file, functions: functions.slice(0, 10).map(({ name }) => name) })), choices, fallback);
  if ('decline' in selection) return null;
  const file = candidates.find(({ file }) => file === selection.file)!;
  const fn = file.functions.find(({ name }) => name === selection.functionName)!;
  const key = `${forkUrl.replace(/\.git$/, '')}@${baseSha}:${file.file}#${fn.name}`;
  return { targetId: `t-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`, key, file: file.file,
    functionName: fn.name, lines: fn.lines, reason: selection.reason, baseSha,
    sonar: { uncoveredLines: file.uncoveredLines, cognitiveComplexity: file.cognitiveComplexity, issues: file.issues } };
}
