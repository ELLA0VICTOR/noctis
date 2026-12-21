import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  AgentWorkflowRunner,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  workflowEdge,
} from '@future-agi/omega-core';
import { agent, createOmega } from '@future-agi/omega-sdk';
import { loadCheckpoint, saveCheckpoint } from '../src/workflow/checkpoint.ts';

const workflowVersion = 'phase0-1';
const flashLite = 'google:gemini-3.1-flash-lite';
const runInput = 'Pick a color: amber or violet. This is a checkpoint demonstration.';

async function runChild(mode: 'start' | 'resume', directory: string, live: boolean) {
  const log = async (event: Record<string, unknown>) => {
    await appendFile(join(directory, 'events.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`, { mode: 0o600 });
  };
  const model = live ? flashLite : 'echo';
  const key = live ? process.env.GEMINI_API_KEY?.trim() : undefined;
  if (live && !key) throw new Error('Live proof requires GEMINI_API_KEY');
  let attempted = false;
  const providers = key ? [chatCompletionsModel({
    id: model,
    model: model.slice('google:'.length),
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: key,
    retry: false,
    fetch: async (input, init) => {
      if (attempted) throw new Error('The proof allows exactly one model call per child');
      attempted = true;
      await log({ kind: 'model.call', model, mode });
      let response: Response;
      try {
        response = await fetch(input, { ...init, redirect: 'error' });
      } catch (error) {
        await log({ kind: 'model.result', model, mode, status: 'transport_error' });
        throw error;
      }
      await log({ kind: response.status === 429 ? 'model.rate_limited' : 'model.result', model, mode, status: response.status });
      return response;
    },
  })] : [];
  const scout = agent({ name: 'Proof Scout', model, instructions: 'Pick one of the two colors in the input. Answer with only that color.', tools: [] });
  const reporter = agent({ name: 'Proof Reporter', model, instructions: 'Report the color chosen by the previous agent in one short sentence.', tools: [] });
  const { workflow } = defineWorkflow({
    name: 'Noctis checkpoint proof', version: workflowVersion,
    steps: [agentStep('first', scout), agentStep('second', reporter)],
    edges: [workflowEdge('first', 'second')],
    entryNodeIds: ['first'], outputNodeId: 'second',
  });
  const { runtime } = createOmega({ providers, agents: [scout, reporter] });
  const runner = new AgentWorkflowRunner({
    runtime, agents: [scout.spec, reporter.spec],
    onEvent: async ({ kind, nodeId, checkpoint, workflowRunId }) => {
      if (kind === 'workflow.step.started' || kind === 'workflow.step.finished') {
        await log({ kind, nodeId, workflowRunId });
      }
      if (kind !== 'workflow.checkpointed' || !checkpoint) return;
      await saveCheckpoint(directory, { runId: workflowRunId, workflowVersion, savedAt: new Date().toISOString(), omega: checkpoint });
      await log({ kind, workflowRunId, completed: checkpoint.completedNodeIds, next: checkpoint.nextNodeIds });
      if (mode === 'start' && checkpoint.nextNodeIds[0] === 'second') {
        console.log('CHECKPOINT_READY');
        await delay(60_000);
        throw new Error('Parent did not deliver SIGKILL during the proof window');
      }
    },
  });
  let result;
  if (mode === 'start') {
    result = await runner.run(workflow, { input: runInput });
  } else {
    const saved = await loadCheckpoint(directory, workflowVersion);
    assert.deepEqual(saved.omega.completedNodeIds, ['first']);
    assert.deepEqual(saved.omega.nextNodeIds, ['second']);
    assert.equal(saved.omega.state.input, runInput);
    await log({ kind: 'resume.started', workflowRunId: saved.runId });
    result = await runner.resume(workflow, { input: runInput }, { checkpoint: saved.omega, runId: saved.runId });
  }
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.steps.map(({ nodeId }) => nodeId), ['first', 'second']);
  if (live) {
    const color = /\b(amber|violet)\b/i.exec(JSON.stringify(result.steps[0]?.output ?? null))?.[0];
    assert.ok(color, 'Scout did not choose a color');
    assert.ok(new RegExp(`\\b${color}\\b`, 'i').test(JSON.stringify(result.output)), 'Reporter did not match the Scout color');
  }
}

async function verify(live: boolean) {
  await mkdir('.noctis', { recursive: true });
  const directory = await mkdtemp('.noctis/checkpoint-proof-');
  const execChild = (mode: 'start' | 'resume') => spawn(process.execPath, [
    fileURLToPath(import.meta.url), mode, directory, ...(live ? ['--gemini'] : []),
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  const first = execChild('start');
  first.stdout.setEncoding('utf8');
  let ready = '';
  first.stdout.on('data', (data: string) => {
    ready += data;
    if (ready.includes('CHECKPOINT_READY\n')) first.kill('SIGKILL');
  });
  const wait = (child: ReturnType<typeof execChild>) => new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(await wait(first), { code: null, signal: 'SIGKILL' });
  const second = execChild('resume');
  second.stdout.resume();
  assert.deepEqual(await wait(second), { code: 0, signal: null });
  const lines = (await readFile(join(directory, 'events.jsonl'), 'utf8')).trimEnd().split('\n');
  const events = lines.map((line) => JSON.parse(line));
  const starts = events.filter((event) => event.kind === 'workflow.step.started');
  assert.deepEqual(starts.map((event) => event.nodeId), ['first', 'second']);
  assert.notEqual(starts[0].workflowRunId, starts[1].workflowRunId);
  const calls = events.filter((event) => event.kind === 'model.call');
  assert.deepEqual(calls.map(({ mode, model }) => [mode, model]), live ? [['start', flashLite], ['resume', flashLite]] : []);
  console.log(`Omega ${live ? flashLite : 'built-in echo (no external model)'}: SIGKILL confirmed; first and second each ran once.`);
  console.log(join(directory, 'events.jsonl'));
}

const [, , mode, directory] = process.argv;
const live = process.argv.includes('--gemini');
if ((mode === 'start' || mode === 'resume') && directory) await runChild(mode, directory, live);
else await verify(live);
