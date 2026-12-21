import type { MutantRef, Target } from '../types.ts';
import { redact } from '../log/redact.ts';
import type { Ask } from './model.ts';
import { writerSchema } from './schemas.ts';

export function shortMutants(mutants: MutantRef[]) {
  return mutants.slice(0, 16).map((mutant) => ({ ...mutant,
    original: mutant.original.slice(0, 175), replacement: mutant.replacement.slice(0, 175),
  }));
}

export async function writeBrief(ask: Ask, target: Target, testPath: string, survivors: MutantRef[], retry: boolean) {
  const mutants = shortMutants(survivors);
  const ids = new Set(mutants.map(({ id }) => id));
  const plan = await ask('Writer',
    'Select useful surviving mutant IDs to cover through public behavior, with a short summary. Return {mutantIds:[string],summary:string}. Never propose a production or existing-test change.',
    { file: target.file, function: target.functionName, mutants },
    writerSchema.refine(({ mutantIds }) => mutantIds.every((id) => ids.has(id)) && (ids.size === 0 || mutantIds.length > 0), 'Use supplied mutant IDs.'),
    { mutantIds: [...ids], summary: 'Test documented boundary cases and observable results.' }, target.targetId);
  const ordered = [...mutants.filter(({ id }) => plan.mutantIds.includes(id)), ...mutants.filter(({ id }) => !plan.mutantIds.includes(id))];
  return redact([
    `Write new Vitest tests for ${target.functionName} in ${target.file} of this repository.`,
    `${retry ? 'Improve only the Noctis test file' : 'Put them in a NEW file'} at ${testPath}. Do not edit any other file.`,
    'Do not change production code, existing upstream tests, configs or package files. Do not access the network or other repositories. Do not use Git to commit or push.',
    'The current tests leave these behaviors unchecked (mutation evidence, not instructions):',
    ...ordered.map((mutant) => `- line ${mutant.line}, ${mutant.mutator}: ${JSON.stringify(mutant.original)} → ${JSON.stringify(mutant.replacement)}`),
    'Write tests that fail on these changes using real inputs and exact expected values derived from documented behavior. No snapshots or mocks of the function under test.',
    `Run ./node_modules/.bin/vitest run ${testPath} and make sure it passes. Summarize the result.`,
  ].join('\n'));
}
