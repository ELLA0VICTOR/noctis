import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testPathFor, validateAttempt } from '../src/tools/allowlist.ts';
import { changedPaths, checkDiff, commitTests, dedicatedWorktree, discardChanges, ensureWorktree, findCommit, git, getBase, pushBranch, remoteSha, safeRepoPath } from '../src/tools/git.ts';
import { runTirion } from '../src/tools/tirion.ts';
import type { Config } from '../src/config.ts';
import type { Target } from '../src/types.ts';

let root: string, fork: string, clone: string, worktree: string, sha: string, config: Config;
const targetId = 't-safety';
const branch = `noctis/${targetId}`;
const testFile = 'tests/calc.noctis.test.ts';
const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];

function target(): Target {
  return { targetId, key: 'fixture@base:src/calc.ts#add', file: 'src/calc.ts', functionName: 'add', lines: [1, 1],
    reason: 'Fixture', baseSha: sha, sonar: { uncoveredLines: 1, cognitiveComplexity: 0, issues: 0 } };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'noctis-git-'));
  vi.stubEnv('HOME', root);
  vi.stubEnv('XDG_CONFIG_HOME', join(root, '.config'));
  await writeFile(join(root, '.gitconfig'), '[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n');
  fork = join(root, 'fork.git');
  clone = join(root, 'clone');
  worktree = join(root, 'work', 'wt');
  await git(root, ['init', '--bare', '-b', 'main', fork]);
  await git(root, ['clone', fork, clone]);
  await Promise.all(['src', 'tests'].map((dir) => mkdir(join(clone, dir))));
  await writeFile(join(clone, 'src/calc.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  await writeFile(join(clone, 'tests/calc.test.ts'), '// fixture existing test\n');
  await git(clone, ['add', '--', 'src', 'tests']);
  await git(clone, [...identity, 'commit', '-m', 'initial']);
  await git(clone, ['push', 'origin', 'main']);
  config = { target: { repoPath: clone, forkUrl: fork, remote: 'origin', mainBranch: 'main', sonarProjectKey: 'target', testCommand: 'npx vitest run', testGlobConvention: 'auto' },
    noctis: { sonarProjectKey: 'entry' }, budgets: { tirionTimeoutSec: 30, maxTirionCallsPerTarget: 2, maxTargetsPerPass: 1, strykerTimeoutMin: 1, sonarWaitMin: 1, testRepeats: 3 },
    shift: { hours: 7, passIntervalMin: 15 }, publish: { pushBranches: true, sonarBranchAnalysis: false }, exclude: [] };
  sha = await getBase(config);
  await ensureWorktree(config, worktree, branch, sha);
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

describe('Git worktree containment', () => {
  it('registers a worktree once and pushes only the named new test file', async () => {
    await ensureWorktree(config, worktree, branch, sha);
    expect(await dedicatedWorktree(worktree)).toMatchObject({ branch, baseSha: sha });
    expect(await remoteSha(config, branch)).toBeNull();
    expect(await testPathFor(worktree, 'src/calc.ts', 'auto')).toBe(testFile);
    await writeFile(join(worktree, testFile), '// test fixture\n');
    expect(await validateAttempt(worktree, testFile, 1)).toMatchObject({ ok: true, paths: [testFile] });
    await git(worktree, ['add', '--', testFile]);
    await git(worktree, [...identity, 'commit', '-m', 'test fixture']);
    const added = (await git(worktree, ['rev-parse', 'HEAD'])).trim();
    expect(await checkDiff(worktree, sha, testFile)).toBe(true);
    await pushBranch(config, worktree, branch, added);
    expect(await remoteSha(config, branch)).toBe(added);
    expect((await git(fork, ['rev-parse', 'refs/heads/main'])).trim()).toBe(sha);
  });
  it('finds the exact trailer for each real test commit and publishes the two-attempt history', async () => {
    const selected = target();
    expect(await findCommit(worktree, selected, 1)).toBeNull();
    await writeFile(join(worktree, testFile), '// initial test\n');
    const first = await commitTests(worktree, selected, testFile, 1);
    expect((await git(worktree, ['show', '-s', '--format=%s', first])).trim()).toBe(
      `test(src/calc.ts): noctis tests for add [bw:${selected.key}:1]`,
    );
    expect(await findCommit(worktree, selected, 2)).toBeNull();
    await writeFile(join(worktree, testFile), '// refined tests\n');
    const second = await commitTests(worktree, selected, testFile, 2);
    expect(second).not.toBe(first);
    expect(await findCommit(worktree, selected, 1)).toBe(first);
    expect(await findCommit(worktree, selected, 2)).toBe(second);
    expect(await findCommit(worktree, { ...selected, key: `other-${selected.key}` }, 1)).toBeNull();
    await expect(pushBranch(config, worktree, branch, first)).rejects.toThrow('unexpected worktree or ref');
    await pushBranch(config, worktree, branch, second);
    expect(await remoteSha(config, branch)).toBe(second);
    expect((await git(fork, ['show', `refs/heads/${branch}:${testFile}`])).trim()).toBe('// refined tests');
  });

  it('rejects disallowed edits before committing and cleans the dedicated worktree only', async () => {
    await writeFile(join(worktree, testFile), '// new\n');
    await writeFile(join(worktree, 'src/calc.ts'), '// unrelated edit\n');
    await expect(commitTests(worktree, target(), testFile, 1)).rejects.toThrow('Changes do not match the test allowlist');
    expect((await git(worktree, ['rev-parse', 'HEAD'])).trim()).toBe(sha);
    await expect(discardChanges(clone)).rejects.toThrow('Expected a linked Git worktree');
    await discardChanges(worktree);
    expect(await changedPaths(worktree)).toEqual([]);
    expect(await readFile(join(worktree, 'src/calc.ts'), 'utf8')).toBe(await readFile(join(clone, 'src/calc.ts'), 'utf8'));
    await expect(readFile(join(worktree, testFile))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a manually committed source edit and also checks each commit, not just the net diff', async () => {
    const source = join(worktree, 'src/calc.ts');
    const original = await readFile(source, 'utf8');
    await writeFile(source, '// unrelated edit\n');
    await writeFile(join(worktree, testFile), '// new test\n');
    await git(worktree, ['add', '--', 'src/calc.ts', testFile]);
    await git(worktree, [...identity, 'commit', '-m', 'Test and source changes']);
    const first = (await git(worktree, ['rev-parse', 'HEAD'])).trim();
    await expect(pushBranch(config, worktree, branch, first)).rejects.toThrow('outside the test allowlist');

    await writeFile(source, original);
    await git(worktree, ['add', '--', 'src/calc.ts']);
    await git(worktree, [...identity, 'commit', '-m', 'Restore the source']);
    const second = (await git(worktree, ['rev-parse', 'HEAD'])).trim();
    expect(await checkDiff(worktree, sha, testFile)).toBe(true);
    await expect(pushBranch(config, worktree, branch, second)).rejects.toThrow('Unexpected worktree commit history');
    expect(await remoteSha(config, branch)).toBeNull();
  });

  it('rejects a new test combined with a source or existing-test edit', async () => {
    await writeFile(join(worktree, testFile), '// new\n');
    for (const file of ['src/calc.ts', 'tests/calc.test.ts']) {
      await writeFile(join(worktree, file), '// changed\n');
      expect(await validateAttempt(worktree, testFile, 1)).toMatchObject({ ok: false });
    }
  });
  it('rejects symlinks and unsafe paths', async () => {
    await symlink(join(worktree, 'src/calc.ts'), join(worktree, testFile));
    expect(await validateAttempt(worktree, testFile, 1)).toMatchObject({ ok: false });
    for (const path of ['../x', '.git/config', '/x', 'src\\x', 'x\0y', 'x\u001fy']) expect(safeRepoPath(path)).toBe(false);
  });
  it.each([
    { exit: 0, status: 'completed', summary: 'fixture output' },
    { exit: 1, status: 'failed', summary: 'fixture output' },
    { exit: 2, status: 'usage_error', summary: 'Tirion rejected the command or configuration' },
    { exit: 3, status: 'usage_error', summary: 'Tirion rejected the command or configuration' },
    { exit: 75, status: 'disconnected', summary: 'Tirion lost its provider connection' },
    { exit: 143, status: 'failed', summary: 'Tirion was cancelled or timed out' },
    { exit: 1, status: 'unavailable', summary: 'Tirion plan usage limit reached', stderr: 'Your usage limit resets tomorrow.' },
    { exit: 1, status: 'unavailable', summary: 'Tirion plan usage limit reached', override: { error: 'Quota exhausted' } },
    { exit: 0, status: 'failed', summary: 'Tirion reported degraded sandboxing or approval bypass', override: { sandbox_degraded: true } },
    { exit: 0, status: 'failed', summary: 'Tirion did not return a valid result-json envelope', override: { exit_code: 1 }, invalid: true },
    { exit: 0, status: 'failed', summary: 'Tirion did not return a valid result-json envelope', invalid: true, malformed: true },
  ])('classifies Tirion exit $exit as $status ($summary)', async ({ exit, status, summary, stderr = '', override, invalid, malformed }) => {
    const binary = join(root, 'fake-tirion');
    const briefPath = join(root, 'brief.md');
    const stderrPath = join(root, 'stderr');
    await writeFile(briefPath, 'Test fixture\n');
    const envelope = { schema_version: 1, session_id: 'fixture-session', outcome: { status: exit ? 'failed' : 'completed' },
      exit_code: exit, exit_classification: exit === 75 ? 'connection_lost' : exit ? 'failure' : 'success', final_text: 'fixture output', approval_bypass: false, ...override };
    const stdout = malformed ? 'not JSON' : JSON.stringify(envelope);
    await writeFile(binary, `#!/usr/bin/env node\nconsole.log(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.exitCode = ${exit};\n`, { mode: 0o700 });
    const result = await runTirion({ worktree, briefPath, stderrPath, timeoutSec: 10, binary, lockPath: join(root, 'worker.lock') });
    expect(result).toMatchObject({ tirionExit: exit, status, summary, sessionId: invalid ? null : 'fixture-session', filesChanged: [] });
    expect(await readFile(stderrPath, 'utf8')).toBe(stderr);
  });

  it('sends the brief on stdin with fail-on-ask and the required sandbox unchanged', async () => {
    const binary = join(root, 'check-prompt');
    const briefPath = join(root, 'outside worker.md');
    const stderrPath = join(root, 'stderr');
    const prompt = '# Test the branch\n\nKeep the worker inside its checkout.\n';
    await writeFile(briefPath, prompt);
    await writeFile(binary, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== '-p' || args[1] !== '-' || args.includes(${JSON.stringify(`@${briefPath}`)})
  || args[args.indexOf('--prompt-permission-mode') + 1] !== 'fail-on-ask'
  || args[args.indexOf('--shell-sandbox') + 1] !== 'required') process.exit(9);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
if (Buffer.concat(chunks).toString('utf8') !== ${JSON.stringify(prompt)}) process.exit(10);
console.log(JSON.stringify({ schema_version: 1, session_id: 'fixture-session', outcome: { status: 'completed' },
  exit_code: 0, exit_classification: 'success', final_text: 'got prompt', approval_bypass: false }));
`, { mode: 0o700 });
    const options = { worktree, briefPath, stderrPath, timeoutSec: 10, binary, lockPath: join(root, 'worker.lock') };
    await expect(runTirion(options)).resolves.toMatchObject({ status: 'completed', summary: 'got prompt' });
    const alias = join(root, 'brief-alias.md');
    await symlink(briefPath, alias);
    await expect(runTirion({ ...options, briefPath: alias })).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('reports a missing worker binary as a launch usage error', async () => {
    const briefPath = join(root, 'brief.md');
    const stderrPath = join(root, 'stderr');
    await writeFile(briefPath, 'Test fixture\n');
    const result = await runTirion({ worktree, briefPath, stderrPath, timeoutSec: 10, binary: join(root, 'missing-tirion') });
    expect(result).toEqual({ briefPath, tirionExit: 2, status: 'usage_error', summary: 'Could not launch Tirion', sessionId: null, filesChanged: [] });
    expect(await readFile(stderrPath, 'utf8')).toContain('ENOENT');
  });
  it('refuses a changed target remote even with an already registered worktree', async () => {
    await git(clone, ['remote', 'set-url', 'origin', join(root, 'another-fork')]);
    await expect(ensureWorktree(config, worktree, branch, sha)).rejects.toThrow(/remote does not match/);
  });
});
