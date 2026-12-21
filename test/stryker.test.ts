import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProcess } from '../src/tools/process.ts';
import { installTarget, parseMutationReport, prepareStryker, runStryker, StrykerTimeoutError } from '../src/tools/stryker.ts';
import type { Target } from '../src/types.ts';

vi.mock('../src/tools/process.ts', () => ({ runProcess: vi.fn() }));
const run = vi.mocked(runProcess);
const success = { exitCode: 0, timedOut: false, stdout: '', stderr: '' };
const file = 'src/units.ts';
const target: Target = {
  file, functionName: 'formatG', lines: [105, 112], targetId: 'units', key: 'units',
  sonar: { uncoveredLines: 0, cognitiveComplexity: 0, issues: 0 }, reason: '', baseSha: 'base',
};
// Phase 0 report with only representative mutants and their exact source spans retained.
const fixture = JSON.parse(await readFile(new URL('./fixtures/units-mutation.json', import.meta.url), 'utf8')) as {
  files: { [file]: { source: string; mutants: Record<string, unknown>[] } };
};

describe('parseMutationReport', () => {
  it('counts the file and function separately and preserves variant identity and exact text', () => {
    const result = parseMutationReport(fixture, target, 123);
    expect(result.durationMs).toBe(123);
    expect(result.file).toMatchObject({ killed: 1, survived: 4, noCoverage: 3, eligible: 8, score: 1 / 8 });
    expect(result.fn).toMatchObject({ killed: 1, survived: 3, noCoverage: 3, eligible: 7, score: 1 / 7 });
    expect(result.caughtIds).toEqual(['89']);
    expect(result.survivors).toHaveLength(6);
    expect(result.survivors).toEqual(expect.arrayContaining([
      { id: '91', line: 106, status: 'Survived', original: 'value === 0', replacement: 'false', mutator: 'ConditionalExpression' },
      { id: '93', line: 106, status: 'NoCoverage', original: '"0"', replacement: '""', mutator: 'StringLiteral' },
      { id: '95', line: 108, status: 'Survived', original: 'exp < -4 || exp >= precision', replacement: 'false', mutator: 'ConditionalExpression' },
      { id: '96', line: 108, status: 'Survived', original: 'exp < -4 || exp >= precision', replacement: 'exp < -4 && exp >= precision', mutator: 'LogicalOperator' },
      { id: '104', line: 108, status: 'NoCoverage', original: '{\n    return value.toExponential(precision - 1).replace(/\\.?0+e/, "e");\n  }', replacement: '{}', mutator: 'BlockStatement' },
      { id: '106', line: 109, status: 'NoCoverage', original: '/\\.?0+e/', replacement: '/\\.0+e/', mutator: 'Regex' },
    ]));
  });

  it('keeps original CRLF and whitespace in a multi-line mutation', () => {
    const json = structuredClone(fixture);
    json.files[file].source = json.files[file].source.replaceAll('\n', '\r\n');
    const result = parseMutationReport(json, target, 0);
    expect(result.survivors.find((entry) => entry.id === '104')?.original).toContain('{\r\n    return');
  });

  it('does not treat a missing target or an incomplete mutant as a zero-score result', () => {
    expect(() => parseMutationReport(fixture, { ...target, file: 'src/other.ts' }, 0)).toThrow('file report');
    const json = structuredClone(fixture);
    json.files[file].mutants.push({ ...json.files[file].mutants[0], id: 'pending', status: 'Pending' });
    expect(() => parseMutationReport(json, target, 0)).toThrow('incomplete mutant');
  });
});

describe('Stryker tooling', () => {
  let dir: string;
  let worktree: string;
  let outputDir: string;
  const binary = '/managed/node_modules/.bin/stryker';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'noctis-stryker-'));
    worktree = join(dir, 'worktree');
    outputDir = join(dir, 'output');
    await mkdir(dirname(join(worktree, file)), { recursive: true });
    await mkdir(outputDir);
    await writeFile(join(worktree, file), fixture.files[file].source);
    run.mockReset();
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('runs npm ci for the target and propagates installation errors', async () => {
    run.mockResolvedValueOnce(success).mockResolvedValueOnce({ ...success, exitCode: 1 });
    await installTarget(worktree);
    expect(run).toHaveBeenCalledWith('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], expect.objectContaining({ cwd: worktree }));
    await expect(installTarget(worktree)).rejects.toThrow('exit 1');
  });

  it('installs both pinned packages in the managed directory and reuses their binary', async () => {
    const tools = join(dir, 'tools');
    const executable = join(tools, 'node_modules', '.bin', 'stryker');
    run.mockImplementation(async () => {
      await mkdir(dirname(executable), { recursive: true });
      await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
      for (const name of ['core', 'vitest-runner']) {
        const manifest = join(tools, 'node_modules', '@stryker-mutator', name, 'package.json');
        await mkdir(dirname(manifest), { recursive: true });
        await writeFile(manifest, '{"version":"10.2.0"}');
      }
      return success;
    });
    await expect(prepareStryker(tools)).resolves.toBe(executable);
    await expect(prepareStryker(tools)).resolves.toBe(executable);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('npm', expect.arrayContaining([
      'install', '--prefix', tools, '--no-save', '--package-lock=false',
      '@stryker-mutator/core@10.2.0', '@stryker-mutator/vitest-runner@10.2.0',
    ]), expect.objectContaining({ cwd: tools }));
  });

  it('writes the verified runner config and reads only a fresh report', async () => {
    const report = join(outputDir, 'mutation.json');
    await writeFile(report, 'stale');
    run.mockImplementation(async () => {
      await expect(access(report)).rejects.toMatchObject({ code: 'ENOENT' });
      await writeFile(report, JSON.stringify(fixture));
      return success;
    });
    const result = await runStryker({ binary, worktree, outputDir, target, timeoutMs: 500 });
    expect(result.fn.eligible).toBe(7);
    const configPath = join(outputDir, 'stryker.config.json');
    expect(run).toHaveBeenCalledWith(binary, ['run', configPath], { cwd: worktree, timeoutMs: 500 });
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toMatchObject({
      testRunner: 'vitest', plugins: ['@stryker-mutator/vitest-runner'],
      vitest: { related: true, pool: 'forks' }, mutate: [file], coverageAnalysis: 'perTest',
      reporters: ['json', 'clear-text'], jsonReporter: { fileName: report },
      timeoutMS: 10_000, concurrency: 2, cleanTempDir: true,
    });
  });

  it('throws the wall timeout type even if the process also returns a nonzero exit', async () => {
    run.mockResolvedValue({ ...success, exitCode: 143, timedOut: true });
    await expect(runStryker({ binary, worktree, outputDir, target, timeoutMs: 1 })).rejects.toBeInstanceOf(StrykerTimeoutError);
  });

  it('rejects a fresh report for different source text', async () => {
    run.mockImplementation(async () => {
      const report = structuredClone(fixture);
      report.files[file].source += '\n';
      await writeFile(join(outputDir, 'mutation.json'), JSON.stringify(report));
      return success;
    });
    await expect(runStryker({ binary, worktree, outputDir, target, timeoutMs: 500 })).rejects.toThrow('does not match');
  });
});
