import { lstat } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { checkDiff, dedicatedWorktree, git, safeRepoPath, statusRecords } from './git.ts';

const testName = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const testDirs = new Set(['test', 'tests', '__tests__']);
const sourceDirs = new Set(['src', 'lib']);

export async function testPathFor(worktree: string, file: string, convention: string): Promise<string> {
  if (!safeRepoPath(file)) throw new Error('Unsafe target source path');
  const stem = posix.basename(file, posix.extname(file));
  const newName = `${stem}.noctis.test.ts`;
  if (convention !== 'auto') {
    if (!safeRepoPath(convention)) throw new Error('Unsafe configured test directory');
    return posix.join(convention, newName);
  }
  const candidates = (await git(worktree, ['ls-files', '-z'])).split('\0').filter((path) =>
    safeRepoPath(path) && testName.test(path) && !path.endsWith('.noctis.test.ts'));
  const sourceDir = posix.dirname(file);
  const relativeDir = sourceDir.split('/');
  if (sourceDirs.has(relativeDir[0] ?? '')) relativeDir.shift();
  const score = (path: string) => {
    const dir = posix.dirname(path);
    const exact = posix.basename(path).replace(testName, '') === stem;
    const parts = dir.split('/');
    const inTestDir = parts.some((part) => testDirs.has(part));
    const mirrored = relativeDir.length > 0 && (dir === relativeDir.join('/') || dir.endsWith(`/${relativeDir.join('/')}`));
    if (dir === sourceDir && exact) return 0;
    if (exact && inTestDir && mirrored) return 1;
    if (exact && inTestDir) return 2;
    if (exact) return 3;
    if (dir === sourceDir) return 4;
    if (inTestDir && mirrored) return 5;
    return inTestDir ? 6 : 7;
  };
  candidates.sort((a, b) => score(a) - score(b) || a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
  const choice = candidates[0];
  return posix.join(choice && score(choice) < 7 ? posix.dirname(choice) : sourceDir, newName);
}

async function isOrdinaryLocalFile(worktree: string, path: string): Promise<boolean> {
  let current = resolve(worktree);
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    try {
      const stat = await lstat(current);
      if (index === parts.length - 1) return stat.isFile() && stat.nlink === 1;
      if (!stat.isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
}

export async function validateAttempt(worktree: string, testPath: string, attempt: 1 | 2): Promise<{ ok: boolean; paths: string[] }> {
  const records = await statusRecords(worktree);
  const paths = [...new Set(records.map(({ path }) => path))];
  const only = records[0];
  if (records.length !== 1 || only?.path !== testPath || !safeRepoPath(testPath)
    || !await isOrdinaryLocalFile(worktree, testPath)) return { ok: false, paths };

  if (attempt === 1) {
    if (!['??', 'A ', 'AM'].includes(only.state) || await git(worktree, ['ls-tree', '-z', 'HEAD', '--', testPath])) {
      return { ok: false, paths };
    }
  } else {
    if (![' M', 'M ', 'MM'].includes(only.state)) return { ok: false, paths };
    const { baseSha } = await dedicatedWorktree(worktree);
    if (!await checkDiff(worktree, baseSha, testPath)) return { ok: false, paths };
  }

  if (only.state !== '??') {
    const staged = await git(worktree, ['ls-files', '--stage', '-z', '--', testPath]);
    const tab = staged.indexOf('\t');
    if (tab < 0 || !/^100(?:644|755) [a-f\d]+ 0$/.test(staged.slice(0, tab)) || staged.slice(tab + 1) !== `${testPath}\0`) {
      return { ok: false, paths };
    }
  }
  return { ok: true, paths };
}
