import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.ts';
import type { Target } from '../types.ts';
import { redactProcessOutput, runProcessBytes, selectEnv } from './process.ts';
import { NetworkError } from './network.ts';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const oid = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
const branchName = /^noctis\/[A-Za-z0-9][A-Za-z0-9_-]*$/;
const githubUrl = /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class GitError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

export async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await runProcessBytes('git', [
    '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.file.allow=always',
    ...args,
  ], { cwd, timeoutMs: 60_000, env: {
    ...selectEnv(['HOME', 'PATH', 'USER', 'LOGNAME', 'TMPDIR', 'XDG_CONFIG_HOME']),
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0',
  } });
  if (result.timedOut && ['fetch', 'push', 'ls-remote'].includes(args[0] ?? '')) throw new NetworkError('Remote Git request timed out');
  if (result.exitCode !== 0) {
    const detail = redactProcessOutput(result.stderr.bytes.toString('utf8')).trim().slice(0, 2000);
    throw new GitError(result.exitCode, `Git ${args[0] ?? 'command'} failed (${result.exitCode})${detail ? `: ${detail}` : ''}`);
  }
  if (result.stdout.overflow) throw new Error('Git output exceeded the capture limit');
  try {
    return decoder.decode(result.stdout.bytes);
  } catch {
    throw new Error('Git output was not valid UTF-8');
  }
}

const statusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none'];
export async function statusRecords(worktree: string): Promise<{ state: string; path: string }[]> {
  const output = await git(worktree, statusArgs);
  if (output && !output.endsWith('\0')) throw new Error('Incomplete Git status');
  return output.split('\0').slice(0, -1).map((row) => {
    if (row.length < 4 || row[2] !== ' ') throw new Error('Malformed Git status');
    return { state: row.slice(0, 2), path: row.slice(3) };
  });
}

export async function changedPaths(worktree: string): Promise<string[]> {
  return [...new Set((await statusRecords(worktree)).map(({ path }) => path))];
}

export function safeRepoPath(path: string): boolean {
  const forbidden = (char: string) => char === '\\' || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127;
  return !Array.from(path).some(forbidden) && path.split('/').every((part) => part && !/^(?:\.|\.\.|\.git)$/i.test(part));
}

const line = (value: string) => value.endsWith('\n') ? value.slice(0, -1) : value;
const nestedIn = (parent: string, path: string) => {
  const diff = relative(parent, path);
  return !diff || (!isAbsolute(diff) && diff !== '..' && !diff.startsWith(`..${sep}`));
};
const info = async (cwd: string, option: string) => line(await git(cwd, ['rev-parse', '--path-format=absolute', option]));

async function statIfPresent(path: string) {
  try { return await lstat(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function primary(config: Config): Promise<string> {
  const root = await realpath(config.target.repoPath);
  if (root === await realpath(projectRoot) || !(await statIfPresent(join(root, '.git')))?.isDirectory()
    || await info(root, '--show-toplevel') !== root || await info(root, '--git-dir') !== await info(root, '--git-common-dir')) {
    throw new Error('Target must be a distinct primary Git checkout');
  }
  return root;
}

function sameForkUrl(a: string, b: string) {
  if (githubUrl.test(a) && githubUrl.test(b)) return a.replace(/\.git$/, '') === b.replace(/\.git$/, '');
  // Config loaded from disk only allows GitHub HTTPS; exact absolute paths support local fixtures.
  return isAbsolute(a) && resolve(a) === a && a === b;
}

async function verifiedFork(config: Config, root: string): Promise<string> {
  const { remote, forkUrl } = config.target;
  if (!/^[A-Za-z0-9][\w-]*$/.test(remote) || /[\r\n\0]/u.test(forkUrl)) throw new Error('Invalid fork configuration');
  for (const flags of [[], ['--push']]) {
    const urls = line(await git(root, ['remote', 'get-url', ...flags, '--all', remote])).split('\n');
    if (urls.length !== 1 || !sameForkUrl(forkUrl, urls[0] ?? '')) throw new Error('Git remote does not match the configured fork URL');
  }
  return remote;
}

export async function getBase(config: Config): Promise<string> {
  const root = await primary(config);
  if ((await statusRecords(root)).length) throw new Error('Target checkout must be clean');
  const remote = await verifiedFork(config, root);
  const { mainBranch } = config.target;
  const trackingRef = `refs/remotes/${remote}/${mainBranch}`;
  await git(root, ['check-ref-format', `refs/heads/${mainBranch}`]);
  await git(root, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', remote, `+refs/heads/${mainBranch}:${trackingRef}`]);
  return (await git(root, ['rev-parse', '--verify', `${trackingRef}^{commit}`])).trim();
}

export async function syncRankingCheckout(config: Config, sha: string) {
  const root = await primary(config);
  const head = line(await git(root, ['rev-parse', 'HEAD']));
  if (head === sha) return;
  const branch = line(await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']));
  if (!['HEAD', config.target.mainBranch].includes(branch) || (await statusRecords(root)).length
    || !oid.test(sha) || !await isAncestor(root, head, sha)) throw Error('Target checkout cannot safely follow the fetched main SHA');
  // Leave the fork’s local main ref untouched: a clean detached checkout tracks the exact evidence base.
  await git(root, ['switch', '--detach', sha]);
}

function requireBranch(branch: string) {
  if (!branchName.test(branch)) throw new Error('Only dedicated noctis/<targetId> branches are allowed');
}

async function isAncestor(worktree: string, ancestor: string, tip: string): Promise<boolean> {
  if (!oid.test(ancestor)) return false;
  try {
    await git(worktree, ['merge-base', '--is-ancestor', ancestor, tip]);
    return true;
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return false;
    throw error;
  }
}

async function safeDestination(path: string): Promise<void> {
  if (await statIfPresent(path)) {
    if (await realpath(path) !== path) throw new Error('Worktree path cannot traverse a symbolic link');
  } else {
    await safeDestination(dirname(path));
  }
}

interface Ownership { path: string; common: string; branch: string; baseSha: string }
const marker = 'noctis-worktree.json';

async function linkedWorktree(path: string) {
  if (!(await statIfPresent(join(path, '.git')))?.isFile() || await info(path, '--show-toplevel') !== path) {
    throw new Error('Expected a linked Git worktree');
  }
  const common = await realpath(await info(path, '--git-common-dir'));
  const gitDir = await realpath(await info(path, '--git-dir'));
  if (dirname(gitDir) !== join(common, 'worktrees')
    || await realpath(line(await readFile(join(gitDir, 'gitdir'), 'utf8'))) !== join(path, '.git')
    || common === join(await realpath(projectRoot), '.git')) throw new Error('Not a dedicated target Git worktree');
  const branch = line(await git(path, ['symbolic-ref', '--short', 'HEAD']));
  requireBranch(branch);
  return { path, common, branch, markerPath: join(gitDir, marker) };
}

async function readOwnership(link: Awaited<ReturnType<typeof linkedWorktree>>): Promise<Ownership | null> {
  const stat = await statIfPresent(link.markerPath);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error('Invalid Noctis worktree marker');
  const owner = JSON.parse(await readFile(link.markerPath, 'utf8')) as Partial<Ownership> | null;
  const { path, common, branch } = link;
  if (owner?.path !== path || owner.common !== common || owner.branch !== branch
    || !owner.baseSha || !oid.test(owner.baseSha)) throw new Error('Invalid Noctis worktree marker');
  return { path, common, branch, baseSha: owner.baseSha };
}

export async function dedicatedWorktree(worktree: string): Promise<Ownership> {
  const link = await linkedWorktree(await realpath(worktree));
  const owner = await readOwnership(link);
  if (!owner) throw new Error('Worktree is not registered as a dedicated Noctis worktree');
  if (!await isAncestor(owner.path, owner.baseSha, 'HEAD')) throw new Error('Worktree no longer descends from its recorded base');
  return owner;
}

export async function ensureWorktree(config: Config, worktree: string, branch: string, baseSha: string): Promise<void> {
  requireBranch(branch);
  if (branch === config.target.mainBranch || !oid.test(baseSha)) throw new Error('Invalid worktree branch or base');
  const root = await primary(config);
  await verifiedFork(config, root);
  const path = resolve(worktree);
  const noctis = await realpath(projectRoot);
  if (nestedIn(root, path) || (nestedIn(noctis, path) && !nestedIn(join(noctis, '.noctis', 'work'), path))) {
    throw new Error('Worktree path overlaps a primary checkout');
  }
  await safeDestination(path);
  if (line(await git(root, ['rev-parse', '--verify', `${baseSha}^{commit}`])) !== baseSha) throw new Error('Invalid worktree base commit');
  if (!await statIfPresent(path)) {
    await mkdir(dirname(path), { recursive: true });
    await git(root, ['worktree', 'add', '--no-track', '-b', branch, '--', path, baseSha]);
  }
  const link = await linkedWorktree(path);
  if (link.common !== await info(root, '--git-common-dir') || link.branch !== branch
    || !await isAncestor(path, baseSha, 'HEAD')) throw new Error('Existing worktree does not match the requested fork, branch and base');
  const owner = await readOwnership(link);
  if (owner) {
    if (owner.baseSha !== baseSha) throw new Error('Existing worktree has a different recorded base');
  } else {
    // Recover a crash after worktree add only if the new branch still points to the requested base.
    if (line(await git(path, ['rev-parse', 'HEAD'])) !== baseSha) throw new Error('Unregistered worktree advanced beyond the requested base');
    await writeFile(link.markerPath, JSON.stringify({ path, common: link.common, branch, baseSha }), { flag: 'wx', mode: 0o600 });
  }
}

export async function ordinaryTrackedFile(worktree: string, tree: string, path: string): Promise<boolean> {
  if (!safeRepoPath(path)) return false;
  const entry = await git(worktree, ['ls-tree', '-z', tree, '--', path]);
  const tab = entry.indexOf('\t');
  return tab >= 0 && /^100(?:644|755) blob [a-f\d]+$/.test(entry.slice(0, tab)) && entry.slice(tab + 1) === `${path}\0`;
}

async function committedPaths(worktree: string, baseSha: string, tip: string) {
  return git(worktree, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', baseSha, tip, '--']);
}

export async function checkDiff(worktree: string, baseSha: string, testPath: string): Promise<boolean> {
  if (!safeRepoPath(testPath) || !await isAncestor(worktree, baseSha, 'HEAD')) return false;
  return await committedPaths(worktree, baseSha, 'HEAD') === `A\0${testPath}\0`
    && await ordinaryTrackedFile(worktree, 'HEAD', testPath);
}

export async function discardChanges(worktree: string): Promise<void> {
  const { path } = await dedicatedWorktree(worktree);
  await git(path, ['reset', '--hard', 'HEAD']);
  await git(path, ['clean', '-fd', '--']);
  if ((await statusRecords(path)).length) throw new Error('Worktree still has changes after cleanup');
}

function trailer(target: Target, attempt: 1 | 2) {
  if (!target.key || ['[', ']', '\r', '\n', '\0'].some((character) => target.key.includes(character))) {
    throw new Error('Invalid target commit key');
  }
  return `[bw:${target.key}:${attempt}]`;
}

async function targetWorktree(worktree: string, target: Target) {
  const owner = await dedicatedWorktree(worktree);
  if (owner.branch !== `noctis/${target.targetId}` || owner.baseSha !== target.baseSha) {
    throw new Error('Target does not match the dedicated worktree');
  }
  return owner;
}

export async function findCommit(worktree: string, target: Target, attempt: 1 | 2): Promise<string | null> {
  const { path, baseSha } = await targetWorktree(worktree, target);
  const suffix = ` ${trailer(target, attempt)}`;
  const output = await git(path, ['log', '--first-parent', '-z', '--format=%H%x00%s', `${baseSha}..HEAD`, '--']);
  const parts = output.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const hash = parts[i];
    if (hash && oid.test(hash) && parts[i + 1]?.endsWith(suffix)) return hash;
  }
  return null;
}

export async function commitTests(worktree: string, target: Target, testPath: string, attempt: 1 | 2): Promise<string> {
  const { path, baseSha } = await targetWorktree(worktree, target);
  const { validateAttempt } = await import('./allowlist.ts');
  if (['\r', '\n', '\0', '[bw:'].some((part) => target.file.includes(part) || target.functionName.includes(part))) {
    throw new Error('Invalid target commit subject');
  }
  const message = `test(${target.file}): noctis tests for ${target.functionName} ${trailer(target, attempt)}`;
  const head = line(await git(path, ['rev-parse', 'HEAD']));
  const expected = attempt === 1 ? baseSha : await findCommit(path, target, 1);
  if (head !== expected || !(await validateAttempt(path, testPath, attempt)).ok) throw new Error('Changes do not match the test allowlist');
  await git(path, ['add', '--', testPath]);
  if (!(await validateAttempt(path, testPath, attempt)).ok) throw new Error('Staged changes do not match the test allowlist');
  const [name, email] = await Promise.all(['user.name', 'user.email'].map((key) => git(projectRoot, ['config', '--get', key])));
  if (!name?.trim() || !email?.trim()) throw Error('Configure the Noctis repository Git author before running');
  await git(path, ['-c', `user.name=${name.trim()}`, '-c', `user.email=${email.trim()}`, 'commit', '--no-verify', '--no-gpg-sign', '-m', message]);
  if (!await checkDiff(path, baseSha, testPath)) throw new Error('Committed changes do not match the test allowlist');
  return line(await git(path, ['rev-parse', 'HEAD']));
}

export async function remoteSha(config: Config, branch: string): Promise<string | null> {
  requireBranch(branch);
  const root = await primary(config);
  const remote = await verifiedFork(config, root);
  const ref = `refs/heads/${branch}`;
  let output: string;
  try {
    output = line(await git(root, ['ls-remote', '--exit-code', '--refs', '--', remote, ref]));
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 2) return null;
    throw error;
  }
  const [sha, name] = output.split('\t');
  if (!sha || !oid.test(sha) || name !== ref || output !== `${sha}\t${ref}`) throw new Error('Unexpected remote ref response');
  return sha;
}

export async function pushBranch(config: Config, worktree: string, branch: string, sha: string): Promise<void> {
  requireBranch(branch);
  const root = await primary(config);
  const remote = await verifiedFork(config, root);
  const { path, baseSha, common, branch: currentBranch } = await dedicatedWorktree(worktree);
  if (branch === config.target.mainBranch || common !== await info(root, '--git-common-dir') || currentBranch !== branch
    || !oid.test(sha) || line(await git(path, ['rev-parse', 'HEAD'])) !== sha) throw new Error('Refusing to push an unexpected worktree or ref');
  const delta = await committedPaths(path, baseSha, sha);
  const parts = delta.split('\0');
  const testPath = parts[1];
  if (parts[0] !== 'A' || parts.length !== 3 || !testPath?.endsWith('.noctis.test.ts') || !await checkDiff(path, baseSha, testPath)) {
    throw new Error('Refusing to push changes outside the test allowlist');
  }
  const commits = (await git(path, ['rev-list', '--parents', '--reverse', `${baseSha}..${sha}`])).trim().split('\n');
  if (commits.length > 2) throw new Error('Unexpected worktree commit history');
  let parent = baseSha;
  for (const [index, commit] of commits.entries()) {
    const [tip, expectedParent] = commit.split(' ');
    if (!tip || !oid.test(tip) || expectedParent !== parent || commit !== `${tip} ${parent}`
      || await committedPaths(path, parent, tip) !== `${index === 0 ? 'A' : 'M'}\0${testPath}\0`
      || !await ordinaryTrackedFile(path, tip, testPath)) throw new Error('Unexpected worktree commit history');
    parent = tip;
  }
  // Verify the worktree's effective URLs separately (worktree-specific config is possible).
  await verifiedFork(config, path);
  await git(path, ['push', '--no-verify', '--recurse-submodules=no', '--', remote, `${sha}:refs/heads/${branch}`]);
}
