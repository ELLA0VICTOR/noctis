import type { MutantRef, Target } from '../types.ts';
import type { Ask } from './model.ts';
import { criticSchema } from './schemas.ts';
import { shortMutants } from './writer.ts';

export async function reviewMutants(ask: Ask, target: Target, after: MutantRef[]) {
  const reachable = shortMutants(after.filter(({ status }) => status === 'Survived'));
  const ids = new Set(reachable.map(({ id }) => id));
  const result = await ask('Critic',
    'Decide whether reachable surviving mutants merit one retry; ignore uncovered mutants and do not lower the acceptance threshold. Return {retry:boolean,mutantIds:[string],brief:string}. Use only supplied IDs.',
    { function: target.functionName, reachable }, criticSchema.refine(({ retry, mutantIds }) => retry
      ? mutantIds.length > 0 && mutantIds.every((id) => ids.has(id)) : mutantIds.length === 0, 'Retry only supplied reachable IDs.'),
    { retry: ids.size > 0, mutantIds: [...ids], brief: 'Cover the remaining reachable changes.' }, target.targetId);
  return { retry: result.retry, survivorsTargeted: reachable.filter(({ id }) => result.mutantIds.includes(id)), brief: result.brief };
}
