import { runProcess, selectEnv } from './process.ts';
import { isNetworkError, NetworkError } from './network.ts';

export type PullRequest = { number: number; url: string; headSha: string };

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as JsonObject;
}

function validBranch(branch: string): boolean {
  return typeof branch === 'string' && !!branch && branch !== '@' && !branch.startsWith('-')
    && !/[\s~^:?*[\\]|\.\.|@\{/u.test(branch) && !branch.endsWith('.')
    && !Array.from(branch).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    && branch.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export class GitHubPulls {
  readonly #owner: string;
  readonly #repo: string;
  readonly #repoPath: string;
  readonly #cwd: string;
  readonly #exec: typeof runProcess;

  constructor(forkUrl: string, cwd: string, exec = runProcess) {
    const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)$/.exec(forkUrl);
    const repo = match?.[2]?.replace(/\.git$/, '');
    if (!match || match[0] !== forkUrl || !repo || repo === '.' || repo === '..') {
      throw new Error('Expected an HTTPS GitHub fork URL');
    }
    this.#owner = match[1]!;
    this.#repo = `${this.#owner}/${repo}`;
    this.#repoPath = `/repos/${this.#repo}`;
    this.#cwd = cwd;
    this.#exec = exec;
  }

  async find(branch: string, base: string, sha: string): Promise<PullRequest | null> {
    this.#requireRefs(branch, base, sha);
    return this.#find(branch, base, sha);
  }

  async open(branch: string, base: string, sha: string, title: string, body: string): Promise<PullRequest> {
    this.#requireRefs(branch, base, sha);
    if (typeof title !== 'string' || !title.trim() || title.includes('\0')
      || typeof body !== 'string' || body.includes('\0')) throw new Error('Invalid pull request title or body');

    const existing = await this.#find(branch, base, sha);
    if (existing) return existing;
    const repo = object(await this.#api('GET', this.#repoPath));
    if (!this.#sameRepo(repo) || repo?.fork !== true || repo.private !== false) {
      throw new Error('GitHub repository is not the configured public fork');
    }
    // A create request takes refs, not a head SHA. Check the branch first and
    // verify the returned PR as well in case the branch moved during creation.
    const ref = object(await this.#api('GET', `${this.#repoPath}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`));
    const commit = object(ref?.object);
    if (ref?.ref !== `refs/heads/${branch}` || commit?.type !== 'commit' || commit.sha !== sha) {
      throw new Error('GitHub fork branch does not match the expected head SHA');
    }
    const row = await this.#api('POST', `${this.#repoPath}/pulls`, [
      '--raw-field', `head=${this.#owner}:${branch}`, '--raw-field', `base=${base}`,
      '--raw-field', `title=${title}`, '--raw-field', `body=${body}`,
    ]);
    return this.#verify(row, branch, base, sha);
  }

  async #find(branch: string, base: string, sha: string): Promise<PullRequest | null> {
    // Do not filter by base or open state: a PR on a wrong base, or a closed
    // PR from an earlier attempt, must block creation rather than look absent.
    // We only need to distinguish zero, one, and more than one match.
    const query = new URLSearchParams({ state: 'all', head: `${this.#owner}:${branch}`, per_page: '2' });
    const rows = await this.#api('GET', `${this.#repoPath}/pulls?${query}`);
    if (!Array.isArray(rows)) throw new Error('Unexpected GitHub pull request list');
    if (rows.length === 0) return null;
    if (rows.length !== 1) throw new Error('Multiple GitHub pull requests found for the fork branch');
    return this.#verify(rows[0], branch, base, sha);
  }

  #sameRepo(repo: JsonObject | undefined): boolean {
    return typeof repo?.full_name === 'string' && repo.full_name.toLowerCase() === this.#repo.toLowerCase();
  }

  #verify(value: unknown, branch: string, base: string, sha: string): PullRequest {
    const row = object(value);
    const head = object(row?.head);
    const target = object(row?.base);
    const number = row?.number;
    const url = row?.html_url;
    if (row?.state !== 'open' || row.merged === true || typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0
      || typeof url !== 'string' || url.toLowerCase() !== `https://github.com/${this.#repo.toLowerCase()}/pull/${number}`
      || head?.ref !== branch || head.sha !== sha || target?.ref !== base
      || !this.#sameRepo(object(head.repo)) || !this.#sameRepo(object(target.repo))) {
      throw new Error('GitHub pull request is not open on the expected fork, base and head SHA');
    }
    return { number, url, headSha: sha };
  }

  #requireRefs(branch: string, base: string, sha: string): void {
    if (!validBranch(branch) || !validBranch(base) || branch === base
      || typeof sha !== 'string' || sha.length !== 40 || /[^a-f0-9]/.test(sha)) {
      throw new Error('Invalid GitHub pull request refs or head SHA');
    }
  }

  async #api(method: 'GET' | 'POST', endpoint: string, args: string[] = []): Promise<unknown> {
    let result: Awaited<ReturnType<typeof runProcess>>;
    try {
      result = await this.#exec('gh', ['api', '--hostname', 'github.com', '--method', method, ...args, '--', endpoint], {
        cwd: this.#cwd,
        timeoutMs: 30_000,
        env: {
          ...selectEnv(['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'DISPLAY', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR']),
          GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
        },
      });
    } catch (error) {
      if (isNetworkError(error)) throw new NetworkError('GitHub API request failed');
      throw new Error('Could not run gh api');
    }
    if (result.timedOut || (result.exitCode !== 0 && isNetworkError(result.stderr))) throw new NetworkError('GitHub API request failed');
    if (result.exitCode !== 0) throw new Error('GitHub API request failed');
    try {
      return JSON.parse(result.stdout) as unknown;
    } catch {
      throw new Error('GitHub API did not return valid JSON');
    }
  }
}
