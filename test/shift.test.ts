import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { openEventLog, readEvents } from '../src/log/events.ts';
import { cleanHeld, maintain } from '../src/maintenance.ts';
import { writeReports } from '../src/report/write.ts';
import { eventPath, runDirectory, runPass, type Plan } from '../src/run.ts';
import { runShift } from '../src/shift.ts';

let root: string;
const id = 'night-test';
const start = Date.parse('2026-12-21T20:30:00Z');
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'noctis-shift-'));
  vi.stubEnv('GEMINI_API_KEY', 'unused-in-fixture');
  vi.stubEnv('SONAR_TOKEN', 'unused-sonar-fixture');
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

function clock() {
  let tick = 0;
  let nudge = 0;
  const pause = vi.fn(async (ms: number) => { tick += ms; });
  const pass = vi.fn<typeof runPass>(async (path, _config, plan) => {
    const log = await openEventLog(eventPath(path, plan.shift, plan.id), plan.shift, plan.id);
    await log.write({ kind: 'pass.started' });
    await log.write({ kind: 'pass.ended', data: { decisions: 0 } });
    tick += 21_000;
  });
  const metadata = vi.fn(async (_root: string, _config: unknown, log: Awaited<ReturnType<typeof openEventLog>>) => {
    await log.write({ kind: 'shift.metadata', data: { gateStatus: 'OK', gateSha: 'fixture-sha', workflowVersion: 'test' } });
  });
  return { scheduler: { now: () => start + tick + nudge, monotonic: () => tick, pause: pause as unknown as typeof import('node:timers/promises').setTimeout,
    pass, maintain, cleanHeld, report: writeReports, metadata, probe: async () => [] as string[] }, jump: (ms: number) => { nudge += ms; }, pause, pass, metadata };
}

const config = () => loadConfig('noctis.config.example.json');

describe('shift scheduling', () => {
  it('runs actual pass callbacks at each boundary, records empty maintenance, then writes both reports', async () => {
    const time = clock();
    const result = await runShift(root, await config(), { id, hours: 0.5, resume: false }, time.scheduler);
    expect(time.pass.mock.calls.map(([, , plan, resumed]) => [plan.id, resumed])).toEqual([['night-test-p01', false], ['night-test-p02', false]]);
    expect(time.pause.mock.calls).toEqual([[879_000], [879_000]]);
    const events = await readEvents(eventPath(root, id, 'shift'));
    expect(events.filter(({ kind }) => kind === 'shift.pass.completed').map(({ data }) => data?.considered)).toEqual([0, 0]);
    expect(events.at(-1)).toMatchObject({ kind: 'shift.ended', data: { durationMs: 1_800_000, passes: 2, continuous: true, kept: 0, held: 0 } });
    expect(await readFile(result.markdownPath, 'utf8')).toContain('Noctis');
    expect(await readFile(result.htmlPath, 'utf8')).toMatch(/^<!doctype html>/i);
    await expect(runShift(root, await config(), { id, hours: 0.5, resume: false }, time.scheduler)).rejects.toThrow(/already exists/);
  });
  it('logs a failed pass, starts the next pass, and enforces elapsed duration across a wall-clock adjustment', async () => {
    const time = clock();
    time.pass.mockImplementationOnce(async () => {
      time.jump(90 * 60_000);
      throw Error('transient fixture failure');
    });
    await runShift(root, await config(), { id, hours: 0.5, resume: false }, time.scheduler);
    const events = await readEvents(eventPath(root, id, 'shift'));
    expect(events.find(({ kind }) => kind === 'pass.failed')).toMatchObject({ data: { pass: 'night-test-p01', message: 'transient fixture failure' } });
    expect(time.pass).toHaveBeenCalledTimes(2);
    expect(events.at(-1)?.data?.durationMs).toBe(1_800_000);
  });
  it('continues the interrupted pass without claiming continuity or duplicating its start', async () => {
    const dir = join(root, '.noctis', 'shifts', id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'plan.json'), JSON.stringify({ id, startedAt: new Date(start).toISOString(),
      plannedEnd: new Date(start + 1_800_000).toISOString(), intervalMs: 900_000 }));
    const pass = `${id}-p01`;
    await mkdir(runDirectory(root, pass), { recursive: true });
    await writeFile(join(runDirectory(root, pass), 'plan.json'), JSON.stringify({ id: pass, shift: id, maxTargets: 1, drill: false } satisfies Plan));
    const log = await openEventLog(eventPath(root, id, 'shift'), id, 'shift');
    await log.write({ kind: 'shift.pass', id: 'shift:pass:1', data: { pass, index: 1 } });
    const time = clock();
    const options = { id, hours: 7, resume: true };
    await runShift(root, await config(), options, time.scheduler);
    expect(time.pass.mock.calls.map(([, , plan, resumed]) => [plan.id, resumed])).toEqual([[pass, true], [`${id}-p02`, false]]);
    const entries = await readEvents(eventPath(root, id, 'shift'));
    expect(entries.filter(({ kind }) => kind === 'shift.pass')).toHaveLength(2);
    expect(entries.some(({ kind }) => kind === 'shift.resumed')).toBe(true);
    expect(entries.at(-1)?.data?.continuous).toBe(false);
    await runShift(root, await config(), options, time.scheduler);
    expect(time.pass).toHaveBeenCalledTimes(2);
  });
  it('rejects malformed and missing shift plans before creating pass activity', async () => {
    const time = clock();
    await expect(runShift(root, await config(), { id: '../bad', hours: 1, resume: false }, time.scheduler)).rejects.toThrow(/Invalid shift/);
    await expect(runShift(root, await config(), { id, hours: 1, resume: true }, time.scheduler)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(time.pass).not.toHaveBeenCalled();
  });
});
