import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCommand, runCli } from '../src/cli.ts';
import { doctor } from '../src/doctor.ts';
import { writeReports } from '../src/report/write.ts';
import { loadPlan, pidRecord, runDirectory, runPass } from '../src/run.ts';
import { runShift } from '../src/shift.ts';

vi.mock('../src/doctor.ts', () => ({ doctor: vi.fn() }));
vi.mock('../src/report/write.ts', () => ({ writeReports: vi.fn() }));
vi.mock('../src/shift.ts', () => ({ runShift: vi.fn(), shiftDirectory: (root: string, id: string) => join(root, 'runs', id) }));
vi.mock('../src/run.ts', async (importOriginal) => ({ ...await importOriginal<typeof import('../src/run.ts')>(),
  runPass: vi.fn(), pidRecord: vi.fn(), loadPlan: vi.fn() }));

let root: string;
const out = { log: vi.fn(), error: vi.fn() };
const config = await (await import('node:fs/promises')).readFile('noctis.config.example.json', 'utf8');

beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), 'noctis-cli-'));
  await writeFile(join(root, 'noctis.config.json'), config);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe('CLI', () => {
  it.each([[['start', '../bad']], [['shift', '--hours', 'zero', '--id', 'night']], [['start', 'ok', '--max-targets', '11']], [['doctor', 'extra']], [['shift', '--resume', 'oops', 'extra']]])('rejects invalid usage %j', async (argv) => {
    expect(await runCli(argv, root, out)).toBe(2);
    expect(out.error).toHaveBeenCalledWith(expect.stringContaining('Usage: noctis'));
  });
  it('supports hours and a saved shift', async () => {
    expect(parseCommand(['shift', '--hours', '0.5', '--id', 'rehearsal'])).toEqual({ name: 'shift', id: 'rehearsal', hours: 0.5, resume: false });
    expect(parseCommand(['shift', '--resume', 'night1'])).toEqual({ name: 'shift', id: 'night1', resume: true });
    expect(parseCommand(['shift', '--id', 'default'])).toEqual({ name: 'shift', id: 'default', resume: false });
    vi.mocked(runShift).mockResolvedValue({ markdownPath: 'day.md', htmlPath: 'day.html' });
    expect(await runCli(['--noctis-lock-held', 'shift', '--hours', '0.5', '--id', 'night'], root, out)).toBe(0);
    expect(runShift).toHaveBeenCalledWith(root, expect.anything(), { id: 'night', hours: 0.5, resume: false });
    expect(out.log).toHaveBeenCalledWith('Morning Report: day.md');
  });
  it('loads the saved plan on resume and forces one target for drill', async () => {
    const plan = { id: 'prior', shift: 'night', maxTargets: 2, drill: false };
    vi.mocked(loadPlan).mockResolvedValue(plan);
    expect(await runCli(['--noctis-lock-held', 'resume', 'prior'], root, out)).toBe(0);
    expect(await runCli(['--noctis-lock-held', 'drill', 'demo'], root, out)).toBe(0);
    expect(await runCli(['--noctis-lock-held', 'start', 'next', '--max-targets', '3'], root, out)).toBe(0);
    expect(runPass).toHaveBeenNthCalledWith(1, root, expect.anything(), plan, true);
    expect(runPass).toHaveBeenNthCalledWith(2, root, expect.anything(), { id: 'demo', shift: 'demo', maxTargets: 1, drill: true }, false);
    expect(runPass).toHaveBeenNthCalledWith(3, root, expect.anything(), { id: 'next', shift: 'next', maxTargets: 3, drill: false }, false);
  });
  it('reports a shift or an individual pass and reports empty status without a checkpoint', async () => {
    vi.mocked(writeReports).mockResolvedValue({ markdownPath: 'report.md', htmlPath: 'report.html' });
    vi.mocked(loadPlan).mockResolvedValue({ id: 'night-p01', shift: 'night', maxTargets: 1, drill: false });
    const folder = join(root, 'runs', 'night');
    await mkdir(folder, { recursive: true });
    expect(await runCli(['report', 'night'], root, out)).toBe(0);
    expect(writeReports).toHaveBeenLastCalledWith(folder, 'night');
    expect(await runCli(['report', 'night-p01'], root, out)).toBe(0);
    expect(writeReports).toHaveBeenLastCalledWith(folder, 'night-p01', undefined, 'night-p01');
    expect(await runCli(['status', 'night-p01'], root, out)).toBe(0);
    expect(JSON.parse(String(out.log.mock.calls.at(-1)?.[0]))).toEqual({ run: 'night-p01', completed: [], next: null, tirionCalls: 0, last: null });
  });
  it('only signals the verified process, and an empty PID record never signals another process', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.mocked(pidRecord).mockResolvedValueOnce(null).mockResolvedValueOnce({ pid: 1234, startTicks: '600' });
    expect(await runCli(['kill', 'demo'], root, out)).toBe(3);
    expect(kill).not.toHaveBeenCalled();
    expect(await runCli(['kill', 'demo'], root, out)).toBe(0);
    expect(pidRecord).toHaveBeenCalledWith(runDirectory(root, 'demo'));
    expect(kill).toHaveBeenCalledExactlyOnceWith(1234, 'SIGKILL');
  });
  it('gives doctor, missing run and workflow failures distinct exit codes', async () => {
    vi.mocked(doctor).mockResolvedValue([{ name: 'Tirion', ok: false, detail: 'Not signed in' }]);
    expect(await runCli(['doctor'], root, out)).toBe(4);
    expect(out.log).toHaveBeenCalledWith('FAIL Tirion: Not signed in');
    vi.mocked(loadPlan).mockRejectedValue(Object.assign(Error('Not found'), { code: 'ENOENT' }));
    expect(await runCli(['status', 'missing'], root, out)).toBe(3);
    vi.mocked(runPass).mockRejectedValueOnce(Error('Failed pass'));
    expect(await runCli(['--noctis-lock-held', 'start', 'error'], root, out)).toBe(1);
    expect(out.error).toHaveBeenCalledWith('Failed pass');
  });
});
