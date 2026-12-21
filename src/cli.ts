#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { doctor } from './doctor.ts';
import { readEvents } from './log/events.ts';
import { safeError } from './log/redact.ts';
import { writeReports } from './report/write.ts';
import { eventPath, loadPlan, pidRecord, runDirectory, runPass, validId } from './run.ts';
import { runShift, shiftDirectory } from './shift.ts';
import { loadCheckpoint } from './workflow/checkpoint.ts';
import { workflowVersion } from './workflow/define.ts';

class UsageError extends Error {}
const usage = `Usage: noctis doctor | start <id> [--max-targets N] | drill <id> | kill <id>
       noctis resume <id> | status <id> | report <id>
       noctis shift [--hours H] --id <id> | shift --resume <id>`;
const single = new Set(['drill', 'kill', 'resume', 'status', 'report']);
type Command = { name: 'help' | 'doctor' } | { name: 'shift'; id: string; hours?: number; resume: boolean }
  | { name: 'start' | 'drill' | 'kill' | 'resume' | 'status' | 'report'; id: string; maxTargets?: number };

export function parseCommand(argv: string[]): Command {
  const [name, id, flag, value, ...rest] = argv;
  if (!name || name === '--help') return { name: 'help' };
  if (name === 'doctor' && !id) return { name };
  if (name === 'shift') {
    if (id === '--resume' && flag && validId(flag) && !value) return { name, id: flag, resume: true };
    if (id === '--id' && flag && validId(flag) && !value) return { name, id: flag, resume: false };
    if (id === '--hours' && flag && /^\d+(?:\.\d+)?$/.test(flag) && value === '--id' && rest.length === 1 && validId(rest[0]!)) {
      const hours = Number(flag);
      if (hours > 0 && hours <= 24) return { name, id: rest[0]!, hours, resume: false };
    }
  }
  if (id && validId(id) && !flag && single.has(name)) return { name: name as 'drill' | 'kill' | 'resume' | 'status' | 'report', id };
  if (name === 'start' && id && validId(id) && !rest.length) {
    if (!flag) return { name, id };
    if (flag === '--max-targets' && /^(?:[1-9]|10)$/.test(value ?? '')) return { name, id, maxTargets: Number(value) };
  }
  throw new UsageError(usage);
}

function runtimeEnv(root: string) {
  try { process.loadEnvFile(join(root, '.env')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function report(root: string, id: string) {
  const directory = shiftDirectory(root, id);
  if (await stat(directory).then((entry) => entry.isDirectory(), () => false)) return writeReports(directory, id);
  const plan = await loadPlan(root, id);
  return writeReports(shiftDirectory(root, plan.shift), id, undefined, id);
}

async function status(root: string, id: string) {
  const plan = await loadPlan(root, id);
  const events = await readEvents(eventPath(root, plan.shift, id));
  const checkpoint = await loadCheckpoint(runDirectory(root, id), workflowVersion).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  return { run: id, completed: checkpoint?.omega.completedNodeIds ?? [], next: checkpoint?.omega.nextNodeIds[0] ?? null,
    tirionCalls: events.filter(({ kind }) => kind === 'tirion.call').length, last: events.at(-1) ?? null };
}

export async function runCli(argv: string[], root = process.cwd(), out: Pick<Console, 'log' | 'error'> = console): Promise<number> {
  const locked = argv[0] === '--noctis-lock-held';
  let checking = false;
  try {
    const command = parseCommand(locked ? argv.slice(1) : argv);
    if (command.name === 'help') { out.log(usage); return 0; }
    if (command.name === 'doctor') {
      checking = true;
      runtimeEnv(root);
      const results = await doctor(root, await loadConfig(join(root, 'noctis.config.json')));
      for (const result of results) out.log(`${result.ok ? 'OK  ' : 'FAIL'} ${result.name}: ${result.detail}`);
      return results.every(({ ok }) => ok) ? 0 : 4;
    }
    if (!('id' in command)) return 2;
    const id = command.id;
    if (command.name === 'report') {
      runtimeEnv(root);
      const { markdownPath, htmlPath } = await report(root, id);
      out.log(markdownPath);
      out.log(htmlPath);
      return 0;
    }
    if (command.name === 'status') { out.log(JSON.stringify(await status(root, id), null, 2)); return 0; }
    if (command.name === 'kill') {
      const processInfo = await pidRecord(runDirectory(root, id));
      if (!processInfo) return 3;
      process.kill(processInfo.pid, 'SIGKILL');
      out.log(`Sent SIGKILL to Noctis run ${id} (PID ${processInfo.pid}).`);
      return 0;
    }
    if (!locked) {
      const lock = join(root, '.noctis');
      await mkdir(lock, { recursive: true, mode: 0o700 });
      const result = spawnSync('/usr/bin/flock', ['-n', '-E', '73', '-F', join(lock, 'runner.lock'), process.execPath,
        fileURLToPath(import.meta.url), '--noctis-lock-held', ...argv], { cwd: root, stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status === 73) out.error('Another Noctis run owns the workspace lock.');
      return result.signal === 'SIGKILL' ? 137 : result.status === 73 ? 1 : result.status ?? 1;
    }
    runtimeEnv(root);
    const config = await loadConfig(join(root, 'noctis.config.json'));
    if (command.name === 'shift') {
      const result = await runShift(root, config, { id, hours: command.hours ?? config.shift.hours, resume: command.resume });
      out.log(`Morning Report: ${result.markdownPath}`);
      return 0;
    }
    const plan = command.name === 'resume' ? await loadPlan(root, id)
      : { id, shift: id, maxTargets: command.name === 'drill' ? 1 : command.maxTargets ?? config.budgets.maxTargetsPerPass, drill: command.name === 'drill' };
    await runPass(root, config, plan, command.name === 'resume');
    return 0;
  } catch (error) {
    out.error(safeError(error));
    return checking ? 4 : error instanceof UsageError ? 2 : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 3 : 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await runCli(process.argv.slice(2));
