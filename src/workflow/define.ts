import { defineWorkflow, tool, toolStep, workflowEdge } from '@future-agi/omega-core';
import type { JsonValue } from '@future-agi/omega-core';
import type { Decision, HoldReason, MutantRef, MutationResult, SonarVerdict, Target } from '../types.ts';
import { safeJson } from '../log/redact.ts';

export const workflowVersion = 'bw-3';
export const steps = ['scout', 'baseline', 'prepare', 'write1', 'gate1', 'critic1', 'write2', 'critic2', 'publish', 'sonarCheck', 'release', 'report'] as const;
export type Step = typeof steps[number];
export type RunInput = { runId: string; slot: number; drill: boolean; sonarDrill?: boolean; completed: string[] };
export type State = {
  input: RunInput;
  target?: Target;
  failure?: HoldReason;
  before?: MutationResult;
  first?: MutationResult;
  final?: MutationResult;
  retry?: MutantRef[];
  testFile?: string;
  sha?: string;
  pushedAt?: string;
  verdict?: SonarVerdict;
  pullRequest?: import('../tools/github.ts').PullRequest;
  decision?: Decision;
  attempts: number;
};
export type Actions = Record<Step, (state: State) => Promise<State>>;

export function makeWorkflow(input: RunInput, actions: Actions, onStep: (step: Step, state: State) => void) {
  const linearEdges = steps.slice(1).flatMap((step, index) => {
    const from = steps[index]!;
    return from === 'critic1' || from === 'publish' ? [] : [workflowEdge(from, step)];
  });
  const route = (from: Step, to: Step) => workflowEdge(from, to, { condition: { path: 'output.content.next', equals: to } });
  return defineWorkflow({
    name: 'Noctis target', version: workflowVersion,
    steps: steps.map((step) => toolStep(step, tool({
      name: `noctis_${step}`, description: `Noctis ${step}`,
      inputSchema: { type: 'object', additionalProperties: true },
      execute: async (args): Promise<JsonValue> => {
        const state: State = step === 'scout' ? { input, attempts: 0 } : (args as { content: State }).content;
        onStep(step, state);
        const output = await actions[step](state);
        const next = step === 'critic1' ? (!output.failure && output.retry?.length ? 'write2' : 'publish')
          : step === 'publish' ? (!output.failure && output.pushedAt && !output.verdict ? 'sonarCheck' : 'release') : undefined;
        return JSON.parse(safeJson({ ...output, next }));
      },
    }))),
    edges: [...linearEdges, route('critic1', 'write2'), route('critic1', 'publish'), route('publish', 'sonarCheck'), route('publish', 'release')],
    entryNodeIds: ['scout'], outputNodeId: 'report',
  });
}
