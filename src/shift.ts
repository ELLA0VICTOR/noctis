import { mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { primaryModel } from './agents/model.ts';
import type { Config } from './config.ts';
import { openEventLog, readEvents, readOptional, type EventLog } from './log/events.ts';
import { safeError } from './log/redact.ts';
import { cleanHeld, decisionEvents, maintain } from './maintenance.ts';
import { writeReports } from './report/write.ts';
import { eventPath, procStart, runDirectory, runPass, type Plan } from './run.ts';
import { networkRecovery } from './tools/network.ts';
import { runProcess } from './tools/process.ts';
import { SonarClient } from './tools/sonar.ts';
import { atomicWrite } from './workflow/checkpoint.ts';
import { workflowVersion } from './workflow/define.ts';

const shiftSchema = z.object({ id: z.string(), startedAt: z.iso.datetime(), plannedEnd: z.iso.datetime(), intervalMs: z.number().int().positive() });
const wat = (timestamp: number) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'long',
}).format(timestamp);

export const shiftDirectory = (root: string, id: string) => join(root, 'runs', id);

export async function shiftEvents(directory: string) {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.jsonl')).sort((left, right) => left.localeCompare(right, 'en'));
  return (await Promise.all(names.map((name) => readEvents(join(directory, name))))).flat();
}

export async function writeMetadata(root: string, config: Config, log: EventLog) {
  const [gate, version] = await Promise.all([
    new SonarClient(process.env.SONAR_TOKEN?.trim() ?? '').mainGate(config.noctis.sonarProjectKey, 'main')
      .catch(() => ({ sha: null, status: 'unavailable' })),
    runProcess('tirion', ['--version'], { cwd: root, timeoutMs: 10_000 }).catch(() => null),
  ]);
  const omega = JSON.parse(await readOptional(join(root, 'node_modules', '@future-agi', 'omega-core', 'package.json')) || '{}') as { version?: string };
  await log.write({ kind: 'shift.metadata', data: { gateStatus: gate.status, gateSha: gate.sha, sonarProjectKey: config.noctis.sonarProjectKey,
    targetSonarProjectKey: config.target.sonarProjectKey, workflowVersion,
    tirionVersion: version?.exitCode === 0 ? version.stdout.trim().split('\n')[0] : null,
    omegaVersion: omega.version ?? null, model: primaryModel, forkUrl: config.target.forkUrl } });
}

export type ShiftOptions = { id: string; hours: number; resume: boolean };
const services = { now: Date.now, monotonic: () => performance.now(), pause: sleep, pass: runPass, maintain, cleanHeld, report: writeReports, metadata: writeMetadata };
type ShiftRuntime = Omit<typeof services, 'pause'> & { pause: (ms: number) => Promise<unknown>; probe?: (timeoutMs: number) => Promise<string[]> };

export async function runShift(root: string, config: Config, options: ShiftOptions, runtime: ShiftRuntime = services) {
  const { id, resume, hours } = options;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/.test(id) || !Number.isFinite(hours) || hours <= 0 || hours > 24) throw Error('Invalid shift ID or duration');
  const token = process.env.SONAR_TOKEN?.trim();
  if (!token || !process.env.GEMINI_API_KEY?.trim()) throw Error('SONAR_TOKEN and GEMINI_API_KEY are required');
  const sonar = new SonarClient(token);
  const directory = shiftDirectory(root, id);
  const privateDir = join(root, '.noctis', 'shifts', id);
  const statePath = join(privateDir, 'plan.json');
  const logPath = eventPath(root, id, 'shift');
  const now = runtime.now();
  const origin = runtime.monotonic();
  const elapsedClock = () => now + runtime.monotonic() - origin;
  if (!resume) {
    if (await stat(directory).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    })) throw Error('That report ID already exists; choose a new ID or --resume');
    await mkdir(join(root, '.noctis', 'shifts'), { recursive: true, mode: 0o700 });
    await mkdir(privateDir, { mode: 0o700 });
    await atomicWrite(statePath, JSON.stringify({ id, startedAt: new Date(now).toISOString(),
      plannedEnd: new Date(now + hours * 3_600_000).toISOString(), intervalMs: config.shift.passIntervalMin * 60_000 }));
  }
  const raw = await readOptional(statePath);
  if (!raw) throw Object.assign(Error('Shift plan not found'), { code: 'ENOENT' });
  const state = shiftSchema.parse(JSON.parse(raw));
  if (state.id !== id) throw Error('Mismatched shift identity');
  const log = await openEventLog(logPath, id, 'shift');
  if (log.entries.some(({ kind }) => kind === 'shift.ended')) return runtime.report(directory, id, config.target.forkUrl);
  return withShiftErrors(log, () => runLoop(root, config, id, resume, state, log, privateDir, directory, sonar, runtime, now, elapsedClock));
}

async function withShiftErrors<T>(log: EventLog, run: () => Promise<T>) {
  const detached = new Set<Promise<void>>();
  function reportAsyncError(source: string, error: unknown) {
    const write = log.write({ kind: 'error', data: { source, message: safeError(error) } })
      .catch(() => { console.error(`Could not persist shift ${source} event`); });
    detached.add(write);
    void write.then(() => { detached.delete(write); });
  }
  const rejected = (reason: unknown) => { reportAsyncError('unhandledRejection', reason); };
  const uncaught = (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => { reportAsyncError(origin, error); };
  process.on('unhandledRejection', rejected);
  process.on('uncaughtException', uncaught);
  try { return await run(); }
  finally {
    process.off('unhandledRejection', rejected);
    process.off('uncaughtException', uncaught);
    await Promise.all(detached);
  }

}

async function runLoop(root: string, config: Config, id: string, resume: boolean, state: z.infer<typeof shiftSchema>, log: EventLog,
  privateDir: string, directory: string, sonar: SonarClient, runtime: ShiftRuntime, now: number, elapsedClock: () => number) {
  await atomicWrite(join(privateDir, 'pid'), JSON.stringify({ pid: process.pid, startTicks: await procStart(process.pid) }));
  await log.write({ kind: 'shift.started', id: 'shift:started', data: { ...state, wat: wat(Date.parse(state.startedAt)), plannedEndWat: wat(Date.parse(state.plannedEnd)) } });
  if (resume) await log.write({ kind: 'shift.resumed', data: { continuous: false, wat: wat(now) } });
  if (!log.entries.some(({ kind }) => kind === 'shift.metadata')) await runtime.metadata(root, config, log);
  const stop = Date.parse(state.plannedEnd);
  const start = Date.parse(state.startedAt);
  const network = networkRecovery(log, elapsedClock, runtime.pause, runtime.probe, stop);
  const passes = log.entries.filter(({ kind }) => kind === 'shift.pass');
  const last = passes.at(-1);
  const unfinished = last && !log.entries.some(({ kind, data }) => ['shift.pass.completed', 'pass.failed'].includes(kind) && data?.pass === last.data?.pass);
  let index = passes.length + (unfinished ? 0 : 1);
  while (elapsedClock() < stop || unfinished && index === passes.length) {
    const pass = `${id}-p${String(index).padStart(2, '0')}`;
    const plan: Plan = { id: pass, shift: id, maxTargets: config.budgets.maxTargetsPerPass, drill: false };
    try {
      await log.write({ kind: 'shift.pass', id: `shift:pass:${index}`, data: { pass, index, wat: wat(runtime.now()) } });
      if (!await network({ pass })) throw Error('Connectivity did not recover within the wait window');
      const resumePass = Boolean(unfinished && index === passes.length && await readOptional(join(runDirectory(root, pass), 'plan.json')));
      await runtime.pass(root, config, plan, resumePass, (context) => network({ ...context, pass }));
      const events = await readEvents(eventPath(root, id, pass));
      const considered = decisionEvents(events).length;
      // Scout always re-reads main measures. Recheck pending analyses on every pass,
      // and re-test kept branches when no fresh target could be selected.
      const maintenance = await runtime.maintain(root, config, sonar, await shiftEvents(directory), log, !considered);
      await log.write({ kind: 'shift.pass.completed', data: { pass, considered, ...maintenance } });
    } catch (error) {
      await log.write({ kind: 'pass.failed', data: { pass, message: safeError(error) } });
    }
    const target = Math.min(stop, start + state.intervalMs * index++);
    const remaining = Math.ceil(target - elapsedClock());
    if (remaining > 0) await runtime.pause(remaining);
  }
  const events = await shiftEvents(directory);
  await runtime.cleanHeld(root, config, events, log);
  await runtime.metadata(root, config, log);
  const decisions = decisionEvents(events);
  const rechecked = new Map(events.filter(({ kind, target }) => kind === 'sonar.rechecked' && target)
    .map(({ target, data }) => [target, data?.status]));
  const outcomes = decisions.map(({ targetId, outcome }) => {
    if (outcome !== 'pending') return outcome;
    const status = rechecked.get(targetId);
    return status === 'verified' ? 'kept' : status === 'failed' ? 'held' : 'pending';
  });
  const kept = outcomes.filter((outcome) => outcome === 'kept').length;
  const pending = outcomes.filter((outcome) => outcome === 'pending').length;
  const ended = runtime.now();
  await log.write({ kind: 'shift.ended', id: 'shift:ended', data: { endedAt: new Date(ended).toISOString(), wat: wat(ended),
    durationMs: Math.max(0, Math.round(elapsedClock() - start)), continuous: !log.entries.some(({ kind }) => kind === 'shift.resumed'), passes: index - 1,
    kept, held: decisions.length - kept - pending, ...(pending > 0 && { pending }) } });
  return runtime.report(directory, id, config.target.forkUrl);
}
