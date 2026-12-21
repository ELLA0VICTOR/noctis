import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubPulls } from '../src/tools/github.ts';
import type { runProcess } from '../src/tools/process.ts';

const run = vi.fn<typeof runProcess>();
const forkUrl = 'https://github.com/Example/fork';
const path = '/repos/Example/fork';
const branch = 'noctis/test';
const base = 'main';
const sha = 'a'.repeat(40);
const repo = { full_name: 'example/fork', fork: true, private: false };
const row = {
  number: 8, html_url: `${forkUrl}/pull/8`, state: 'open',
  head: { ref: branch, repo, sha }, base: { ref: base, repo },
};
const pr = { number: 8, url: row.html_url, headSha: sha };
const success = { exitCode: 0, timedOut: false, stdout: '', stderr: '' };
const json = (value: unknown) => ({ ...success, stdout: JSON.stringify(value) });
const ref = { ref: `refs/heads/${branch}`, object: { type: 'commit', sha } };
const lookup = `${path}/pulls?state=all&head=Example%3Anoctis%2Ftest&per_page=2`;
const args = (method: string, endpoint: string, flags: string[] = []) =>
  ['api', '--hostname', 'github.com', '--method', method, ...flags, '--', endpoint];
const options = { cwd: '/target', timeoutMs: 30_000, env: expect.objectContaining({ GH_PROMPT_DISABLED: '1' }) };
let pulls: GitHubPulls;

beforeEach(() => {
  run.mockReset();
  pulls = new GitHubPulls(`${forkUrl}.git`, '/target', run);
});

describe('GitHub pull requests', () => {
  it.each([
    'http://github.com/Example/fork', 'https://github.com.evil.test/Example/fork',
    'https://github.com@other.test/Example/fork', 'https://token@github.com/Example/fork',
    'https://github.com:443/Example/fork', `${forkUrl}/extra`, `${forkUrl}?extra`, `${forkUrl}\n`,
    'https://github.com/Example/..', 'https://github.com/Example/%2e%2e', 'https://github.com/Example/.git',
  ])('rejects a noncanonical fork URL: %s', (url) => {
    expect(() => new GitHubPulls(url, '/target', run)).toThrow('Expected an HTTPS GitHub fork URL');
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['noctis/../bad', base, sha], ['noctis/[bad', base, sha], [branch, '--bad', sha],
    [branch, base, 'a'.repeat(7)], [branch, base, `${sha.slice(1)}\n`],
  ])(
    'rejects invalid refs or SHA before executing gh', async (inputBranch, inputBase, inputSha) => {
      await expect(pulls.find(inputBranch, inputBase, inputSha)).rejects.toThrow('Invalid GitHub pull request refs');
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('queries all states for the head in the configured fork and returns a verified PR', async () => {
    run.mockResolvedValueOnce(json([row]));
    await expect(pulls.find(branch, base, sha)).resolves.toEqual(pr);
    expect(run).toHaveBeenCalledExactlyOnceWith('gh', args('GET', lookup), options);
  });

  it('returns null only for a valid empty result', async () => {
    run.mockResolvedValueOnce(json([]));
    await expect(pulls.find(branch, base, sha)).resolves.toBeNull();
  });

  it.each([
    { ...row, state: 'closed' }, { ...row, state: 'unexpected' }, { ...row, merged: true },
    { ...row, head: { ...row.head, sha: 'b'.repeat(40) } }, { ...row, head: { ...row.head, sha: undefined } },
    { ...row, head: { ...row.head, repo: null } }, { ...row, head: { ...row.head, ref: 'noctis/other' } },
    { ...row, base: { ...row.base, ref: 'release' } },
    { ...row, base: { ...row.base, repo: { full_name: 'upstream/project' } } },
    { ...row, html_url: 'https://github.com/upstream/project/pull/8' }, { ...row, number: 0 }, null,
  ])('rejects an unverifiable result and never POSTs it', async (value) => {
    run.mockResolvedValueOnce(json([value]));
    await expect(pulls.open(branch, base, sha, 'title', 'body')).rejects.toThrow('expected fork');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('rejects ambiguous results as soon as two are present', async () => {
    run.mockResolvedValueOnce(json([row, { ...row, state: 'closed' }]));
    await expect(pulls.find(branch, base, sha)).rejects.toThrow('Multiple GitHub pull requests');
  });

  it.each([row, null, 'not an array'])('fails closed on a non-array list', async (value) => {
    run.mockResolvedValueOnce(json(value));
    await expect(pulls.find(branch, base, sha)).rejects.toThrow('Unexpected GitHub pull request list');
  });

  it('does not create another PR if one already matches', async () => {
    run.mockResolvedValueOnce(json([row]));
    await expect(pulls.open(branch, base, sha, 'title', 'body')).resolves.toEqual(pr);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('explicitly POSTs literal fields only after verifying the public fork and head ref', async () => {
    const title = '--help=$(echo title)';
    const body = '@-\n`test`';
    run.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json(repo))
      .mockResolvedValueOnce(json(ref)).mockResolvedValueOnce(json(row));
    await expect(pulls.open(branch, base, sha, title, body)).resolves.toEqual(pr);
    expect(run).toHaveBeenCalledTimes(4);
    expect(run).toHaveBeenNthCalledWith(2, 'gh', args('GET', path), options);
    expect(run).toHaveBeenNthCalledWith(3, 'gh', args('GET', `${path}/git/ref/heads/${branch}`), options);
    expect(run).toHaveBeenNthCalledWith(4, 'gh', args('POST', `${path}/pulls`, [
      '--raw-field', `head=Example:${branch}`, '--raw-field', `base=${base}`,
      '--raw-field', `title=${title}`, '--raw-field', `body=${body}`,
    ]), options);
  });

  it.each([{ ...repo, fork: false }, { ...repo, private: true }, { ...repo, full_name: 'upstream/project' }])(
    'refuses to create outside the public fork', async (wrongRepo) => {
      run.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json(wrongRepo));
      await expect(pulls.open(branch, base, sha, 'title', 'body')).rejects.toThrow('configured public fork');
      expect(run).toHaveBeenCalledTimes(2);
    },
  );

  it('does not POST if the fork branch SHA does not match', async () => {
    run.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json(repo))
      .mockResolvedValueOnce(json({ ...ref, object: { ...ref.object, sha: 'b'.repeat(40) } }));
    await expect(pulls.open(branch, base, sha, 'title', 'body')).rejects.toThrow('expected head SHA');
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('also verifies the returned PR when the branch can move during creation', async () => {
    run.mockResolvedValueOnce(json([])).mockResolvedValueOnce(json(repo))
      .mockResolvedValueOnce(json(ref)).mockResolvedValueOnce(json({ ...row, head: { ...row.head, sha: 'b'.repeat(40) } }));
    await expect(pulls.open(branch, base, sha, 'title', 'body')).rejects.toThrow('expected fork');
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('fails closed and does not include CLI output or spawn errors in diagnostics', async () => {
    run.mockResolvedValueOnce({ ...success, timedOut: true, stdout: 'secret', stderr: 'secret' })
      .mockResolvedValueOnce({ ...success, exitCode: 1, stdout: 'secret', stderr: 'secret' })
      .mockResolvedValueOnce({ ...success, stdout: 'secret' }).mockRejectedValueOnce(new Error('secret'));
    for (const message of ['GitHub API request failed', 'GitHub API request failed', 'GitHub API did not return valid JSON', 'Could not run gh api']) {
      await expect(pulls.find(branch, base, sha)).rejects.toEqual(new Error(message));
    }
  });
});
