import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rankCandidates } from '../src/decide/rank.ts';
import type { FileMeasures } from '../src/types.ts';

const pure = 'export function fn(x: number) { return x + 1; }\n';
let root: string;

function measured(file: string, uncoveredLines = 10, cognitiveComplexity = 3): FileMeasures {
  return { file, uncoveredLines, cognitiveComplexity, coverage: 45, ncloc: 30 };
}

async function fixture(file: string, text = pure): Promise<void> {
  const destination = join(root, file);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, text);
}

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'noctis-rank-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('deterministic TypeScript ranking', () => {
  it('sorts by uncovered lines times log2 complexity, then by path, independent of input order', async () => {
    const rows = [measured('src/z.ts', 10, 3), measured('src/last.ts', 100, 0),
      measured('src/a.ts', 5, 15), measured('top.ts', 22, 1), measured('src/Z.ts', 10, 3), measured('covered.ts', 0, 200)];
    await Promise.all(rows.map(({ file }) => fixture(file)));
    const expected = ['top.ts', 'src/Z.ts', 'src/a.ts', 'src/z.ts', 'src/last.ts'];
    for (const input of [rows, rows.toReversed()]) {
      const ranked = await rankCandidates(root, input, []);
      expect(ranked.map(({ file }) => file)).toEqual(expected);
      expect(ranked[0]).toEqual({ ...measured('top.ts', 22, 1), functions: [{ name: 'fn', lines: [1, 1] }] });
    }
  });

  it('returns no candidates for empty input without requiring a checkout', async () => {
    await expect(rankCandidates(join(root, 'no-checkout'), [], [])).resolves.toEqual([]);
  });

  it('includes exported implementations, arrows and local aliases with their real one-based line ranges', async () => {
    await fixture('src/functions.ts', [
      '// doc for overload',
      'export function convert(n: number): number;',
      'export function convert(n: number) {',
      '  return n + 1;',
      '}',
      'export const arrow = (n: number) => {',
      '  return n * 2;',
      '};',
      'const local = (function implementation(n: number) { return n; });',
      'export { local as renamed };',
      'export default local;',
      'export declare function noBody(): void;',
      'function privateFn() { return "not exported"; }',
      'export class NotAFunction { method() {} }',
      'export { other } from "./another.ts";',
      'export type { privateFn };',
      'export const otherValue = 1;',
    ].join('\n'));
    const ranked = await rankCandidates(root, [measured('src/functions.ts')], []);
    expect(ranked[0]?.functions).toEqual([
      { name: 'convert', lines: [3, 5] }, { name: 'arrow', lines: [6, 8] },
      { name: 'default', lines: [9, 9] }, { name: 'renamed', lines: [9, 9] },
    ]);
  });

  it('supports anonymous default and JSX implementations but skips malformed and nonlocal exports', async () => {
    await fixture('src/anonymous.ts', 'export default function () { return 1; }');
    await fixture('src/component.tsx', 'export default ((props: {label: string}) => <p>{props.label}</p>);');
    await fixture('src/barrel.ts', 'export { fn } from "./anonymous";');
    await fixture('src/malformed.ts', 'export function fn() {\n');
    const files = ['src/anonymous.ts', 'src/component.tsx', 'src/barrel.ts', 'src/malformed.ts'];
    const ranked = await rankCandidates(root, files.map(name => measured(name)), []);
    expect(ranked.map(({ file, functions }) => [file, functions])).toEqual([
      ['src/anonymous.ts', [{ name: 'default', lines: [1, 1] }]],
      ['src/component.tsx', [{ name: 'default', lines: [1, 1] }]],
    ]);
  });

  it('skips generated source, declaration and test files, non-TypeScript files and configured globs', async () => {
    const files = ['src/keep.ts', 'src/skip.glob.ts', 'excluded.ts', 'src/generated/nested.ts', 'src/mock.generated.ts',
      'src/types.d.ts', 'src/sample.spec.ts', 'tests/examples.ts', 'src/other.js', 'src/header.ts'];
    await Promise.all(files.map(file => fixture(file, file === 'src/header.ts' ? `/* This file is auto-generated. */\n${pure}` : pure)));
    const ranked = await rankCandidates(root, files.map(name => measured(name)), ['**/*.glob.ts', 'excluded.ts']);
    expect(ranked.map(({ file }) => file)).toEqual(['src/keep.ts']);
  });

  it('rejects repository escapes, symlinks, missing files and non-files', async () => {
    await fixture('keep.ts');
    await symlink(join(root, 'keep.ts'), join(root, 'link.ts'));
    await mkdir(join(root, 'directory.ts'));
    const files = ['keep.ts', 'link.ts', 'absent.ts', 'directory.ts', './keep.ts', 'src/../keep.ts', '../keep.ts',
      'src\\keep.ts', 'C:/keep.ts', join(root, 'keep.ts')];
    const ranked = await rankCandidates(root, files.map(name => measured(name)), []);
    expect(ranked.map(({ file }) => file)).toEqual(['keep.ts']);
  });

  it('rejects ambient effects anywhere in a candidate file and retains injected dependencies', async () => {
    const snippets = {
      'fs.ts': 'import { readFile } from "node:fs/promises"; export const read = () => readFile("x");',
      'require.ts': 'const fs = require("fs"); export const read = () => fs.readFileSync("x");',
      'dynamic.ts': 'export const load = () => import("node:net");',
      'timer.ts': 'const later = globalThis["setTimeout"]; export const fn = () => later(() => {}, 1);',
      'scheduler.ts': 'function sideEffect() { setInterval(() => {}, 1); } export const fn = () => 1;',
      'random.ts': 'const { random: rng } = Math; export const pick = () => rng();',
      'random-direct.ts': 'export const pick = () => Math.random();',
      'time.ts': 'export const now = () => new Date();',
      'fetch.ts': 'const request = fetch; export const load = () => request("https://example.com");',
      'injected.ts': [
        'import type { PathLike } from "node:fs";',
        'const doc = "@generated";',
        'export const pick = (rng: () => number) => Math.floor(rng() * 5);',
        'export const start = (setTimeout: (fn: () => void, ms: number) => void) => setTimeout(() => {}, 0);',
        'export const load = (fetch: (input: PathLike) => unknown) => fetch("fixture");',
        'export const request = (deps: {fetch: () => string}) => deps.fetch();',
        'export const time = (ms: number) => new Date(ms);',
      ].join('\n'),
      'scoped.ts': 'export const calculate = (Math: {random: () => number}) => Math.random();',
    };
    await Promise.all(Object.entries(snippets).map(([file, source]) => fixture(file, source)));
    const ranked = await rankCandidates(root, Object.keys(snippets).map(name => measured(name)), []);
    expect(ranked.map(({ file }) => file)).toEqual(['injected.ts', 'scoped.ts']);
  });
});
