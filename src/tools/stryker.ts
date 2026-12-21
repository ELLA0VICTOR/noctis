import { constants } from 'node:fs';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { countMutants, inFunctionRange, statusKeys } from '../decide/score.ts';
import type { MutationLocation, MutationStatus } from '../decide/score.ts';
import type { MutantRef, MutationResult, Target } from '../types.ts';
import { runProcess } from './process.ts';

const version = '10.2.0';
const plugin = '@stryker-mutator/vitest-runner';
const packages = ['@stryker-mutator/core', plugin];
const installTimeoutMs = 5 * 60_000;

export class StrykerTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Stryker exceeded its ${timeoutMs} ms wall-clock limit`);
    this.name = 'StrykerTimeoutError';
  }
}

export async function installTarget(worktree: string): Promise<void> {
  const result = await runProcess('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], {
    cwd: resolve(worktree), timeoutMs: installTimeoutMs,
  });
  assertSuccess(result, 'Installing target dependencies (npm ci)');
}

export async function prepareStryker(toolsDir: string): Promise<string> {
  const cwd = resolve(toolsDir);
  const binary = join(cwd, 'node_modules', '.bin', 'stryker');
  if (await hasPinnedStryker(cwd, binary)) return binary;
  await mkdir(cwd, { recursive: true });
  const result = await runProcess('npm', [
    'install', '--prefix', cwd, '--no-save', '--package-lock=false', '--ignore-scripts',
    '--no-audit', '--no-fund', ...packages.map((name) => `${name}@${version}`),
  ], { cwd, timeoutMs: installTimeoutMs });
  assertSuccess(result, 'Installing managed Stryker tools');
  if (!await hasPinnedStryker(cwd, binary)) throw new Error('Pinned Stryker tools are not installed');
  return binary;
}

async function hasPinnedStryker(cwd: string, binary: string): Promise<boolean> {
  try {
    await access(binary, constants.X_OK);
    for (const name of packages) {
      const manifest: unknown = JSON.parse(await readFile(join(cwd, 'node_modules', name, 'package.json'), 'utf8'));
      if (!isRecord(manifest) || manifest.version !== version) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function assertSuccess(result: { exitCode: number; timedOut: boolean }, operation: string): void {
  if (result.timedOut) throw new Error(`${operation} timed out`);
  if (result.exitCode !== 0) throw new Error(`${operation} failed (exit ${result.exitCode})`);
}

type StrykerInput = {
  binary: string;
  worktree: string;
  outputDir: string;
  target: Target;
  timeoutMs: number;
};

export async function runStryker({ binary, worktree, outputDir, target, timeoutMs }: StrykerInput): Promise<MutationResult> {
  const file = targetPath(target);
  const cwd = resolve(worktree);
  const sourcePath = resolve(cwd, file);
  const source = await readFile(sourcePath, 'utf8');
  const dir = resolve(outputDir);
  const configPath = join(dir, 'stryker.config.json');
  const reportPath = join(dir, 'mutation.json');
  const config = {
    testRunner: 'vitest',
    plugins: [plugin],
    vitest: { related: true, pool: 'forks' },
    // Mutate the whole file so its score has a real denominator; scope function results in the parser.
    mutate: [file.replace(/[[\]*?{}()]/g, (char) => `[${char}]`)],
    coverageAnalysis: 'perTest',
    reporters: ['json', 'clear-text'],
    jsonReporter: { fileName: reportPath },
    concurrency: 2,
    timeoutMS: 10_000,
    tempDirName: join(dir, '.stryker-tmp'),
    cleanTempDir: true,
  };
  await mkdir(dir, { recursive: true });
  await rm(reportPath, { force: true });
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
  const started = performance.now();
  const result = await runProcess(binary, ['run', configPath], { cwd, timeoutMs });
  const durationMs = Math.round(performance.now() - started);
  if (result.timedOut) throw new StrykerTimeoutError(timeoutMs);
  assertSuccess(result, 'Stryker');
  const json: unknown = JSON.parse(await readFile(reportPath, 'utf8'));
  if (getFileReport(json, file).source !== source || await readFile(sourcePath, 'utf8') !== source) {
    throw new Error(`Stryker report source does not match the unchanged worktree file: ${file}`);
  }
  return parseMutationReport(json, target, durationMs);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function targetPath(target: Target): string {
  const file = posix.normalize(target.file.replaceAll('\\', '/'));
  if (posix.isAbsolute(file) || file === '..' || file.startsWith('../') || file === '.') {
    throw new Error('Stryker target must be a worktree-relative file');
  }
  const [first, last] = target.lines;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
    throw new Error('Invalid Stryker target line range');
  }
  return file;
}

function getFileReport(json: unknown, file: string): { source: string; mutants: unknown[] } {
  const files = isRecord(json) ? json.files : undefined;
  const report = isRecord(files) && Object.hasOwn(files, file) ? files[file] : undefined;
  if (!isRecord(report) || typeof report.source !== 'string' || !Array.isArray(report.mutants)) {
    throw new Error(`Missing or invalid Stryker file report: ${file}`);
  }
  return { source: report.source, mutants: report.mutants };
}

function isStatus(value: unknown): value is MutationStatus {
  return typeof value === 'string' && Object.hasOwn(statusKeys, value);
}

function isPosition(value: unknown): value is MutationLocation['start'] {
  return isRecord(value) && typeof value.line === 'number' && typeof value.column === 'number'
    && Number.isSafeInteger(value.line) && value.line > 0
    && Number.isSafeInteger(value.column) && value.column > 0;
}

// Store each line's start and exclusive end without altering the source text or its offsets.
function sourceLines(source: string): { start: number; end: number }[] {
  const lines = [];
  let start = 0;
  for (const match of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) {
    lines.push({ start, end: match.index });
    start = match.index + match[0].length;
  }
  lines.push({ start, end: source.length });
  return lines;
}

function offset(lines: ReturnType<typeof sourceLines>, { line, column }: MutationLocation['start']): number {
  const span = lines[line - 1];
  if (!span || span.start + column - 1 > span.end) throw new Error('Stryker position is outside the reported source');
  return span.start + column - 1;
}

export function parseMutationReport(json: unknown, target: Target, durationMs: number): MutationResult {
  const { source, mutants } = getFileReport(json, targetPath(target));
  const lines = sourceLines(source);
  const fileStatuses: MutationStatus[] = [];
  const fnStatuses: MutationStatus[] = [];
  const survivors: MutantRef[] = [];
  const caughtIds: string[] = [];
  const ids = new Set<string>();
  for (const mutant of mutants) {
    if (!isRecord(mutant) || typeof mutant.id !== 'string' || ids.has(mutant.id)
      || typeof mutant.mutatorName !== 'string' || typeof mutant.replacement !== 'string'
      || !isStatus(mutant.status) || !isRecord(mutant.location)
      || !isPosition(mutant.location.start) || !isPosition(mutant.location.end)) {
      throw new Error('Invalid or incomplete mutant in Stryker report');
    }
    const { id, mutatorName, status, replacement, location: { start, end } } = mutant;
    const from = offset(lines, start);
    const to = offset(lines, end);
    if (to < from) throw new Error('Invalid reversed Stryker mutation range');
    ids.add(id);
    fileStatuses.push(status);
    if (!inFunctionRange({ start, end }, target.lines)) continue;
    fnStatuses.push(status);
    if (status === 'Survived' || status === 'NoCoverage') {
      survivors.push({ id, line: start.line, original: source.slice(from, to), replacement, mutator: mutatorName, status });
    } else if (status === 'Killed' || status === 'Timeout') {
      caughtIds.push(id);
    }
  }
  return { file: countMutants(fileStatuses), fn: countMutants(fnStatuses), survivors, caughtIds, durationMs };
}
