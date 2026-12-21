import { AgentWorkflowRunner, createOmega } from '@future-agi/omega-core';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { EventLog } from '../log/events.ts';
import { safeError } from '../log/redact.ts';
import { loadCheckpoint, saveCheckpoint } from './checkpoint.ts';
import { makeWorkflow, type Actions, type RunInput, type State, type Step, workflowVersion } from './define.ts';

const inputSchema = z.object({ runId: z.string(), slot: z.number().int().positive(), drill: z.boolean(), sonarDrill: z.boolean().optional(), completed: z.array(z.string()) });

export async function runTarget(directory: string, log: EventLog, actions: Actions, initial: RunInput | null) {
  const previous = initial ? null : await loadCheckpoint(directory, workflowVersion);
  const { sonarDrill, ...savedInput } = initial ?? inputSchema.parse(previous?.omega.state.input);
  const input: RunInput = { ...savedInput, ...(sonarDrill && { sonarDrill }) };
  let active: { step: Step; state: State } | undefined;
  const { workflow, tools } = makeWorkflow(input, actions, (step, state) => { active = { step, state }; });
  const { runtime } = createOmega({ tools });
  const runner = new AgentWorkflowRunner({ runtime, journal: false, onEvent: async (event) => {
    const target = active?.state.target?.targetId;
    const detail = { ...(event.nodeId && { step: event.nodeId }), ...(target && { target }) };
    if (event.kind === 'workflow.step.started') await log.write({ kind: 'step.started', ...detail });
    if (event.kind === 'workflow.step.finished') await log.write({ kind: 'step.completed', ...detail });
    if (event.kind !== 'workflow.checkpointed' || !event.checkpoint) return;
    const omega = event.checkpoint;
    await saveCheckpoint(directory, { runId: input.runId, savedAt: new Date().toISOString(), workflowVersion, omega });
    await log.write({ kind: 'checkpoint.saved', ...detail, data: { omegaRunId: event.workflowRunId, slot: input.slot,
      completedSteps: omega.completedNodeIds, nextStep: omega.nextNodeIds[0] ?? null, phase: omega.phase } });
    if (!previous && input.drill && !input.sonarDrill && omega.nextNodeIds[0] === 'critic1' && active?.state.target) {
      const wrote = active.state.sha && log.entries.some((entry) => entry.kind === 'tirion.call' && entry.target === target);
      if (wrote) {
        await log.write({ kind: 'drill.pause', ...detail, data: { completed: omega.completedNodeIds, next: 'critic1' } });
        console.log(`DRILL: kill now with noctis kill ${input.runId}`);
        await delay(60_000);
      }
    }
  } });
  if (previous) {
    await log.write({ kind: 'resume.started', data: { checkpointId: previous.omega.id, slot: input.slot, next: previous.omega.nextNodeIds[0] ?? null } });
    await log.write({ kind: 'reconcile', data: { reason: 'resume_from_checkpoint', completed: previous.omega.completedNodeIds } });
  }
  const result = previous
    ? await runner.resume(workflow, { input }, { checkpoint: previous.omega })
    : await runner.run(workflow, { input });
  if (result.status !== 'succeeded') {
    const last = result.steps.at(-1);
    const message = safeError(last?.error ?? `Omega workflow ${result.status}`);
    await log.write({ kind: 'step.failed', ...(last && { step: last.nodeId }), data: { message } });
    throw Error(message);
  }
  const output = (result.output as { content?: State } | undefined)?.content;
  if (!output?.decision) throw Error('Omega completed without a decision');
  return output;
}
