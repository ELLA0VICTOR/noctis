import type { Decision } from '../types.ts';
import type { Ask } from './model.ts';
import { reporterSchema } from './schemas.ts';

export function plainDecision(decision: Pick<Decision, 'before' | 'after' | 'outcome' | 'reason'>) {
  const { before, after, outcome, reason } = decision;
  const label = reason === 'sonar_gate_passed' ? 'Ready to merge, Sonar-verified'
    : outcome === 'pending' ? 'Pending Sonar gate' : outcome === 'kept' ? 'Kept' : 'Held';
  return before && after
    ? `${label}: caught ${before.killed + before.timeout}/${before.eligible} before and ${after.killed + after.timeout}/${after.eligible} after (${reason}).`
    : `Held for daylight (${reason}).`;
}

export async function reportDecision(ask: Ask, decision: Decision) {
  const canonical = plainDecision(decision);
  const withPrefix = `Noctis ${canonical.charAt(0).toLowerCase()}${canonical.slice(1)}`;
  const answer = await ask('Reporter',
    'Return {sentence:string}. Choose one of the two supplied fully verified phrasings, without adding claims or altering numbers.',
    { choices: [canonical, withPrefix] }, reporterSchema.refine(({ sentence }) => sentence === canonical || sentence === withPrefix, 'Use a supplied evidence-only sentence.'),
    { sentence: canonical }, decision.targetId);
  return { ...decision, plain: answer.sentence };
}
