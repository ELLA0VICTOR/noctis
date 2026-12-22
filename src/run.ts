import { mkdir, readdir, rmdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { openEventLog, readEvents, readOptional } from './log/events.ts';
import { liveServices, makeActions } from './workflow/actions.ts';
import { atomicWrite, loadCheckpoint } from './workflow/checkpoint.ts';
import { workflowVersion } from './workflow/define.ts';
import { openLedger } from './workflow/ledger.ts';
import { runTarget } from './workflow/runner.ts';

export function validId(id: string): boolean { return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}$/.test(id); }
export const runDirectory = (root: string, id: string) => join(root, '.noctis', 'runs', id);
export const eventPath = (root: string, shift: string, id: string) => join(root, 'runs', shift, `${id}.jsonl`);
export type Plan = { id: string; shift: string; maxTargets: number; drill: boolean };

export async function procStart(pid: number): Promise<string | null> {
  const stat = await readOptional(`/proc/${pid}/stat`);
  if (!stat) return null;
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
}

export async function pidRecord(directory: string) {
  const raw = await readOptional(join(directory, 'pid'));
  if (!raw) return null;
  const { pid, startTicks, id } = JSON.parse(raw) as { pid: number; startTicks: string; id: string };
  if (!Number.isSafeInteger(pid) || pid < 2 || !/^\d+$/.test(startTicks) || !validId(id) || !directory.endsWith(`/${id}`)) return null;
  const argv = (await readOptional(`/proc/${pid}/cmdline`)).split('\0');
  if (!argv[1]?.endsWith('/src/cli.ts') && argv[1] !== 'src/cli.ts') return null;
  if (argv[2] !== '--noctis-lock-held' || !['start', 'drill', 'resume'].includes(argv[3] ?? '') || argv[4] !== id) return null;
  return await procStart(pid) === startTicks ? { pid, startTicks } : null;
}

export async function loadPlan(root: string, id: string): Promise<Plan> {
  const plan: Plan = JSON.parse(await readFile(join(runDirectory(root, id), 'plan.json'), 'utf8'));
  if (plan.id !== id || !validId(plan.shift) || !Number.isInteger(plan.maxTargets) || plan.maxTargets < 1 || plan.maxTargets > 10) throw Error('Invalid saved run plan');
  return plan;
}

async function previousRuns(root: string) {
  const done = new Set<string>();
  let tirionPauseUntil = 0;
  const runs = join(root, 'runs');
  for (const directory of await readdir(runs, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const path = join(runs, directory.name);
    for (const file of await readdir(path)) {
      if (!file.endsWith('.jsonl')) continue;
      for (const event of await readEvents(join(path, file))) {
        const target = event.data?.target;
        if (event.kind === 'decision' && target && typeof target === 'object' && !Array.isArray(target) && typeof target.key === 'string') done.add(target.key);
        if (event.kind === 'tirion.result' && event.data?.status === 'unavailable') {
          tirionPauseUntil = Math.max(tirionPauseUntil, Date.parse(event.ts) + 30 * 60_000);
        }
      }
    }
  }
  return { done, tirionPauseUntil };
}

export async function runPass(root: string, config: Config, plan: Plan, resume: boolean, network?: import('./tools/network.ts').NetworkRecovery) {
  const directory = runDirectory(root, plan.id);
  if (!resume) {
    await mkdir(join(root, '.noctis', 'runs'), { recursive: true, mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    try { await atomicWrite(join(directory, 'plan.json'), JSON.stringify(plan)); }
    catch (error) { await rmdir(directory).catch(() => undefined); throw error; }
  }
  const path = eventPath(root, plan.shift, plan.id);
  const log = await openEventLog(path, plan.shift, plan.id);
  if (log.entries.some(({ kind }) => kind === 'pass.ended')) return;
  await atomicWrite(join(directory, 'pid'), JSON.stringify({ pid: process.pid, startTicks: await procStart(process.pid), id: plan.id }));
  await log.write({ kind: 'pass.started', id: 'pass:started' });
  const { done: completed, tirionPauseUntil } = await previousRuns(root);
  const ledger = await openLedger(join(root, '.noctis', 'ledger.json'));
  const actions = makeActions({ ...liveServices(config, log, ledger, join(root, '.noctis'), join(root, 'runs', plan.shift), completed, network), tirionPauseUntil });
  const checkpoint = resume ? await loadCheckpoint(directory, workflowVersion).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }) : null;
  let slot = 1;
  if (checkpoint) {
    const value = checkpoint.omega.state.input;
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.slot !== 'number' || value.runId !== plan.id) throw Error('Invalid checkpoint run identity');
    slot = value.slot;
    if (checkpoint.omega.phase !== 'finished') await runTarget(directory, log, actions, null);
    slot++;
  }
  const stopEarly = () => log.entries.some(({ kind, data }) => kind === 'decision' && data?.target === null && data.reason === 'declined_by_scout');
  for (; slot <= plan.maxTargets && !stopEarly(); slot++) {
    const state = await runTarget(directory, log, actions, { runId: plan.id, slot, drill: plan.drill,
      ...(plan.drill && config.publish.sonarPullRequests && { sonarDrill: true }), completed: [...completed] });
    if (state.target) completed.add(state.target.key);
  }
  await log.write({ kind: 'pass.ended', id: 'pass:ended', data: { decisions: log.entries.filter(({ kind }) => kind === 'decision').length } });
}
