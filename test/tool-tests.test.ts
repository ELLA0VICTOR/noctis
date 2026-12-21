import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProcess } from '../src/tools/process.ts';
import { localCoverage, runTests, summarizeLcov } from '../src/tools/tests.ts';

vi.mock('../src/tools/process.ts', { spy: true });
const actual = await vi.importActual<typeof import('../src/tools/process.ts')>('../src/tools/process.ts');
const cli = 'node_modules/vitest/vitest.mjs';
const vitest = 'node_modules/vitest/package.json';
const provider = 'node_modules/@vitest/coverage-v8';
const version = '4.0.0';
const prefix = `node_modules/.noctis-coverage/${version}`;
const staged = `${prefix}/${provider}`;
const sourceReport = 'SF:src/calc.ts\nLF:5\nLH:2\nBRF:4\nBRH:1\nend_of_record\n';
let root: string;
let worktree: string;
let output: string;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(runProcess).mockImplementation((command, args, options) => {
    if (command !== process.execPath || args[0] !== join(worktree, cli)) {
      throw new Error(`Unexpected fixture command: ${command}`);
    }
    return actual.runProcess(command, args, options);
  });
  root = await mkdtemp(join(tmpdir(), 'noctis-tests-'));
  worktree = join(root, 'worktree');
  output = join(root, 'coverage reports');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function fixture(file: string, contents: string) {
  const path = join(worktree, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

async function manifest(path: string, value = version) {
  await fixture(path, JSON.stringify({ version: value }));
}

const outputReport = 'lcov.info';
const coverageCli = `import { existsSync, writeFileSync } from 'node:fs';
const reportFlag = '--coverage.reportsDirectory=';
const dir = process.argv.find(arg => arg.startsWith(reportFlag)).slice(reportFlag.length);
const output = dir + '/lcov.info';
if (existsSync(output)) throw new Error('stale coverage report');
writeFileSync(output, ${JSON.stringify(sourceReport)});
`;

const processResult = (exitCode: number, timedOut = false) => ({ exitCode, timedOut, stdout: '', stderr: '' });

describe('repeated target tests', () => {
  it.each([
    { exits: [0, 0, 0], verdict: 'passed' },
    { exits: [1, 1, 1], verdict: 'tests_fail' },
    { exits: [1, 0, 1], verdict: 'tests_flaky' },
  ])('reports $verdict after all repetitions', async ({ exits, verdict }) => {
    await fixture(cli, `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const invocationLog = 'invocations.jsonl';
const count = existsSync(invocationLog) ? readFileSync(invocationLog, 'utf8').trimEnd().split('\\n').length : 0;
appendFileSync(invocationLog, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exitCode = ${JSON.stringify(exits)}[count] ?? 99;
`);
    const testFile = 'test with spaces/calc.noctis.test.ts';
    expect(await runTests(worktree, testFile, exits.length)).toBe(verdict);
    const written = await readFile(join(worktree, 'invocations.jsonl'), 'utf8');
    expect(written.trimEnd().split('\n').map((line) => JSON.parse(line))).toEqual(exits.map(() => [
      'run', '--pool=forks', '--retry=0', '--passWithNoTests=false', join(worktree, testFile),
    ]));
  });

  it.each([0, -1, 1.5, Infinity])('rejects an invalid repeat count (%s) before running anything', async (count) => {
    await expect(runTests(worktree, 'test/calc.noctis.test.ts', count)).rejects.toThrow('positive integer');
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('counts a timed-out run as a failure even if its exit status is zero', async () => {
    vi.mocked(runProcess).mockResolvedValueOnce(processResult(0, true)).mockResolvedValueOnce(processResult(0));
    expect(await runTests(worktree, 'test/calc.noctis.test.ts', 2)).toBe('tests_flaky');
  });
});

describe('source LCOV aggregation', () => {
  it('combines line and branch outcomes, skipping non-source and out-of-tree paths', () => {
    const lcov = [
      sourceReport,
      `SF:${join(worktree, 'src/extra.ts')}\r\nLF:1\r\nLH:1\r\nend_of_record\r\n`,
      'SF:src\\nested\\calc.ts\nLF:6\nLH:1\nend_of_record\n',
      ...['test/calc.test.ts', 'src-adjacent/foo.ts', '../src/external.ts'].map((file) => `SF:${file}\nLF:ignored\nend_of_record\n`),
    ].join('');
    expect(summarizeLcov(lcov, worktree)).toBe(31.25); // (2 + 1 + 1 + 1) / (5 + 4 + 1 + 6)
  });

  it.each(['LF:-1\nLH:0', 'LF:9007199254740992\nLH:0', 'LF:1', 'LH:1', 'LF:1\nLH:2',
    'LF:1\nLH:1\nBRF:1', 'LF:1\nLH:1\nBRF:1\nBRH:2'])('rejects invalid source counts (%j)', (counts) => {
    expect(() => summarizeLcov(`SF:src/calc.ts\n${counts}\nend_of_record\n`, worktree)).toThrow(/Invalid LCOV/);
  });

  it.each(['', 'SF:src/calc.ts\nLF:0\nLH:0\nend_of_record\n'])('rejects a report without coverable source outcomes', (report) => {
    expect(() => summarizeLcov(report, worktree)).toThrow('no coverable source lines or branches');
  });
});

describe('target coverage runner', () => {
  it('uses a matching provider and regenerates the LCOV report with the expected CLI options', async () => {
    await manifest(vitest);
    await manifest(`${provider}/package.json`);
    await fixture(cli, coverageCli);
    await mkdir(output);
    await writeFile(join(output, outputReport), 'stale report');

    expect(await localCoverage(worktree, output)).toBeCloseTo(100 / 3);
    expect(await readFile(join(output, outputReport), 'utf8')).toBe(sourceReport);
    expect(runProcess).toHaveBeenCalledExactlyOnceWith(process.execPath, [
      join(worktree, cli), 'run', '--pool=forks', '--passWithNoTests=false', '--coverage.enabled', '--coverage.provider=v8',
      '--coverage.include=src/**', '--coverage.reporter=lcovonly', '--coverage.clean=false', `--coverage.reportsDirectory=${output}`,
    ], { cwd: worktree, timeoutMs: 900_000 });
  });

  it.each(['already staged', 'simulated install'])('links a provider that is %s without modifying target manifests', async (scenario) => {
    await manifest(vitest);
    await fixture(cli, coverageCli);
    const packageJson = '{"private":true}\n';
    await fixture('package.json', packageJson);
    if (scenario === 'already staged') {
      await manifest(`${staged}/package.json`);
    } else {
      vi.mocked(runProcess).mockImplementationOnce(async () => {
        await manifest(`${staged}/package.json`);
        return processResult(0);
      });
    }
    expect(await localCoverage(worktree, output)).toBeCloseTo(100 / 3);
    expect(await readlink(join(worktree, provider))).toBe(join(worktree, staged));
    expect(await readFile(join(worktree, 'package.json'), 'utf8')).toBe(packageJson);
    const installs = vi.mocked(runProcess).mock.calls.filter(([command]) => command === 'npm');
    const absolutePrefix = join(worktree, prefix);
    expect(installs).toEqual(scenario === 'already staged' ? [] : [['npm', [
      'install', '--prefix', absolutePrefix, '--no-save', '--package-lock=false', '--ignore-scripts', '--legacy-peer-deps',
      '--no-audit', '--no-fund', `@vitest/coverage-v8@${version}`,
    ], { cwd: absolutePrefix, timeoutMs: 300_000 }]]);
  });

  it.each([undefined, 'latest'])('requires a valid installed Vitest version (%s)', async (value) => {
    if (value !== undefined) await manifest(vitest, value);
    await expect(localCoverage(worktree, output)).rejects.toThrow('not installed at a valid version');
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('rejects a mismatched installed provider', async () => {
    await manifest(vitest);
    await manifest(`${provider}/package.json`, '0.0.1');
    await expect(localCoverage(worktree, output)).rejects.toThrow(`must match Vitest ${version}`);
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('rejects an installed manifest with no version', async () => {
    await fixture(vitest, '{}');
    await expect(localCoverage(worktree, output)).rejects.toThrow('Missing version');
    expect(runProcess).not.toHaveBeenCalled();
  });

  it.each([processResult(1), processResult(0, true), processResult(0)])('rejects an unsuccessful provider setup (%j)', async (result) => {
    await manifest(vitest);
    vi.mocked(runProcess).mockResolvedValueOnce(result); // Even exit 0 needs the staged manifest.
    await expect(localCoverage(worktree, output)).rejects.toThrow('Failed to install @vitest/coverage-v8');
    expect(runProcess).toHaveBeenCalledTimes(1);
  });

  it.each([
    { result: processResult(0, true), error: 'timed out' },
    { result: processResult(17), error: 'failed (exit 17)' },
  ])('rejects a coverage run that $error', async ({ result, error }) => {
    await manifest(vitest);
    await manifest(`${provider}/package.json`);
    vi.mocked(runProcess).mockResolvedValueOnce(result);
    await expect(localCoverage(worktree, output)).rejects.toThrow(error);
  });
});
