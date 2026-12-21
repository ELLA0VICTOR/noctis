import { describe, expect, it, vi } from 'vitest';
import { SonarClient } from '../src/tools/sonar.ts';

const project = 'example:library';
const branch = 'noctis/run-01';
const testFile = 'test/name with space.test.ts';
const sha = '0123456789001234567890012345678900123456';
const token = 'credential-used-only-in-this-test';
const input = { project, branch, mainBranch: 'main', sha, testFile, waitMs: 0, pushedAt: '2026-01-01T00:00:00.123Z' };
const analysis = { key: 'branch-analysis', revision: sha, date: '2026-01-01T00:00:00+0000' };

function mockClient(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const fetcher = vi.fn<typeof fetch>(async (url, init) => handler(new URL(String(url)), init));
  return { client: new SonarClient(token, fetcher), fetcher };
}

function issues(total: number): Response {
  return Response.json({ paging: { pageIndex: 1, pageSize: 1, total }, issues: [] });
}

function coverage(value: string | undefined): Response {
  return Response.json({ component: { measures: value === undefined ? [] : [{ metric: 'coverage', value }] } });
}

describe('SonarQube Cloud', () => {
  it('uses EU GET requests with the bearer in memory and walks the reported pages', async () => {
    const { client, fetcher } = mockClient((url, init) => {
      const page = Number(url.searchParams.get('p'));
      expect(url.origin + url.pathname).toBe('https://sonarcloud.io/api/measures/component_tree');
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ component: project, branch, qualifiers: 'FIL',
        strategy: 'leaves', s: 'path', ps: '500', metricKeys: 'uncovered_lines,coverage,cognitive_complexity,ncloc' });
      expect(url.href).not.toContain(token);
      expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${token}`);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ paging: { pageIndex: page, pageSize: 1, total: 2 }, components: [{
        path: `src/${page}.ts`, measures: page === 1 ? [
          { metric: 'uncovered_lines', value: '10' }, { metric: 'coverage', value: '54.2' },
          { metric: 'cognitive_complexity', value: '14' }, { metric: 'ncloc', value: '34' },
        ] : [{ metric: 'ncloc', value: '9' }],
      }] });
    });
    expect(JSON.stringify(client)).not.toContain(token);
    await expect(client.measures(project, branch)).resolves.toEqual([
      { file: 'src/1.ts', uncoveredLines: 10, coverage: 54.2, cognitiveComplexity: 14, ncloc: 34 },
      { file: 'src/2.ts', uncoveredLines: 0, coverage: 0, cognitiveComplexity: 0, ncloc: 9 },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('returns an empty scan and rejects pagination that does not progress', async () => {
    const { client, fetcher } = mockClient(() => Response.json({
      paging: { pageIndex: 1, pageSize: 500, total: 0 }, components: [],
    }));
    await expect(client.measures(project, branch)).resolves.toEqual([]);
    fetcher.mockResolvedValueOnce(Response.json({ paging: { pageIndex: 1, pageSize: 500, total: 1 }, components: [] }));
    await expect(client.measures(project, branch)).rejects.toThrow('invalid pagination');
  });

  it('queries all unresolved issues on the exact branch file component and reads the total', async () => {
    const { client } = mockClient(url => {
      expect(url.pathname).toBe('/api/issues/search');
      expect(Object.fromEntries(url.searchParams)).toEqual({ componentKeys: `${project}:${testFile}`, branch, resolved: 'false', ps: '1' });
      return issues(8);
    });
    await expect(client.issues(project, branch, testFile)).resolves.toBe(8);
  });

  it('pins the gate to the analysis ID that provided the reported main revision', async () => {
    const { client, fetcher } = mockClient(url => {
      if (url.pathname === '/api/project_analyses/search') {
        expect(Object.fromEntries(url.searchParams)).toMatchObject({ project, branch: 'main', ps: '1' });
        return Response.json({ analyses: [{ ...analysis, key: 'entry-main-id' }] });
      }
      expect(url.pathname).toBe('/api/qualitygates/project_status');
      expect(Object.fromEntries(url.searchParams)).toEqual({ analysisId: 'entry-main-id' });
      return Response.json({ projectStatus: { status: 'OK' } });
    });
    await expect(client.mainGate(project, 'main')).resolves.toEqual({ sha, status: 'OK' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not report an unpinned gate if there is no revision', async () => {
    const { client, fetcher } = mockClient(() => Response.json({ analyses: [{ ...analysis, revision: undefined }] }));
    await expect(client.mainGate(project, 'main')).resolves.toEqual({ sha: null, status: 'NONE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([[401, 1], [429, 3], [503, 3]])('surfaces HTTP %i after %i attempts without leaking response bodies', async (status, attempts) => {
    const { client, fetcher } = mockClient(() => new Response(token, { status }));
    await expect(client.issues(project, branch, testFile)).rejects.toThrow(`Sonar issues/search: HTTP ${status}`);
    expect(fetcher).toHaveBeenCalledTimes(attempts);
  });

  it('retries the same issues request after a transport error and an unreadable response', async () => {
    const { client, fetcher } = mockClient(() => issues(8));
    fetcher.mockRejectedValueOnce(new TypeError('connection closed')).mockResolvedValueOnce(new Response('{'));
    await expect(client.issues(project, branch, testFile)).resolves.toBe(8);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(Array(3).fill('/api/issues/search'));
  });

  it('does not retry a valid JSON envelope with an unexpected schema', async () => {
    const { client, fetcher } = mockClient(() => Response.json({ paging: { total: 'wrong' } }));
    await expect(client.issues(project, branch, testFile)).rejects.toThrow('Sonar issues/search: unexpected response');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('fails branch verification for a non-retryable HTTP error', async () => {
    const { client, fetcher } = mockClient(() => new Response(token, { status: 401 }));
    await expect(client.verifyBranch(input)).resolves.toEqual({ status: 'failed', coverage: null,
      detail: 'Sonar project_analyses/search: HTTP 401' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('sanitizes errors thrown by the fetch implementation', async () => {
    const { client } = mockClient(() => { throw new Error(token); });
    await expect(client.measures(project, branch)).rejects.toThrow('Sonar measures/component_tree: request or response failed');
  });
});

function verifier(options: { main?: string; target?: string; issueCount?: number; nextId?: string } = {}) {
  let analysisReads = 0;
  return mockClient(url => {
    switch (url.pathname) {
      case '/api/project_analyses/search':
        expect(Object.fromEntries(url.searchParams)).toMatchObject({ project, branch });
        return Response.json({ analyses: [{ ...analysis, key: analysisReads++ > 0 ? options.nextId ?? analysis.key : analysis.key }] });
      case '/api/measures/component':
        expect(url.searchParams.get('component')).toBe(project);
        expect(url.searchParams.get('metricKeys')).toBe('coverage,uncovered_lines');
        return coverage(url.searchParams.get('branch') === 'main' ? options.main ?? '71.3' : options.target ?? '74.9');
      case '/api/issues/search':
        expect(url.searchParams.get('componentKeys')).toBe(`${project}:${testFile}`);
        expect(url.searchParams.get('branch')).toBe(branch);
        return issues(options.issueCount ?? 0);
      default: throw new Error('Unexpected request');
    }
  });
}

const prInput = { project, pullRequest: 1, sha, waitMs: 0 };
const pullRequest = { key: '1', commit: { sha }, analysisDate: analysis.date, pullRequestUuidV1: 'pr-uuid' };
const ceTask = { componentId: pullRequest.pullRequestUuidV1, pullRequest: '1', status: 'SUCCESS',
  analysisId: 'pr-analysis', submittedAt: '2026-01-01T00:00:12+0000', executedAt: '2026-01-01T00:00:15+0000' };
const pendingPR = { status: 'pending', coverage: null, prGate: { status: 'pending', conditions: [] } };

function prVerifier(options: {
  first?: typeof pullRequest | null;
  second?: typeof pullRequest | null;
  ce?: () => Response;
  params?: Record<string, string>;
  gate?: 'OK' | 'ERROR' | 'WARN' | 'NONE';
  listedGate?: 'OK' | 'ERROR';
} = {}) {
  let listReads = 0;
  const conditions = [{ metricKey: 'new_coverage', status: options.gate ?? 'OK', actualValue: '73.3',
    errorThreshold: '80', comparator: 'LT' }, { metricKey: 'new_violations', status: 'OK' }];
  return { ...mockClient(url => {
    switch (url.pathname) {
      case '/api/project_pull_requests/list': {
        expect(Object.fromEntries(url.searchParams)).toEqual({ project });
        const current = listReads++ === 0 || options.second === undefined ? options.first : options.second;
        const other = { ...pullRequest, key: '5' };
        return Response.json({ pullRequests: current === null ? [other] : [other, { ...(current ?? pullRequest),
          status: { qualityGateStatus: options.listedGate ?? options.gate ?? 'OK' },
        }] });
      }
      case '/api/ce/activity':
        expect(Object.fromEntries(url.searchParams)).toEqual({ component: project, onlyCurrents: 'true' });
        return options.ce?.() ?? Response.json({ tasks: [ceTask] });
      case '/api/qualitygates/project_status':
        expect(Object.fromEntries(url.searchParams)).toEqual(options.params ?? { analysisId: ceTask.analysisId });
        return Response.json({ projectStatus: { status: options.gate ?? 'OK', conditions } });
      default: throw new Error('Unexpected request');
    }
  }), conditions };
}

describe('pull-request verification', () => {
  it.each([['OK', 'verified'], ['ERROR', 'failed'], ['WARN', 'failed']] as const)(
    'pins a %s gate to the exact PR CE analysis and preserves conditions', async (gate, status) => {
      const { client, fetcher, conditions } = prVerifier({ gate, ce: () => Response.json({ tasks: [
        { ...ceTask, pullRequest: '5', analysisId: 'wrong-pr-number' },
        { ...ceTask, componentId: 'different-uuid', analysisId: 'wrong-uuid' }, ceTask,
      ] }) });
      await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject({ status, coverage: null,
        prGate: { status, analysisId: ceTask.analysisId, conditions } });
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/api/project_pull_requests/list', '/api/ce/activity', '/api/qualitygates/project_status', '/api/project_pull_requests/list',
      ]);
    },
  );

  it.each([null, { ...pullRequest, commit: { sha: 'stale' } }, { ...pullRequest, commit: { sha: sha.slice(0, 12) } }])(
    'probes once without reading gate evidence from a missing or non-exact head: %o', async first => {
      const { client, fetcher } = prVerifier({ first, gate: 'ERROR' });
      await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject(pendingPR);
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it.each([{ ...pullRequest, analysisDate: '2026-01-01T00:01:00+0000' },
    { ...pullRequest, commit: { sha: 'superseded' } }, null])('discards a gate when the PR scan changes: %o', async second => {
    const { client, fetcher } = prVerifier({ second, gate: 'ERROR' });
    await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject({ ...pendingPR, detail: expect.stringContaining('changed') });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('does not pin to a stale CE task that finished after this scan started', async () => {
    const { client, fetcher } = prVerifier({ ce: () => Response.json({ tasks: [{ ...ceTask, submittedAt: '2025-12-31T23:59:00+0000' }] }) });
    await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject(pendingPR);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('can use a bracketed PR-scoped gate when CE is not available for the project', async () => {
    const { client, fetcher, conditions } = prVerifier({ ce: () => new Response(null, { status: 403 }),
      params: { projectKey: project, pullRequest: '1' } });
    await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject({ status: 'verified', coverage: null,
      prGate: { status: 'verified', conditions } });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('discards inconsistent gate statuses even when the scan did not change', async () => {
    const { client } = prVerifier({ listedGate: 'ERROR' });
    await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject({ ...pendingPR, detail: expect.stringContaining('inconsistent') });
  });

  it('keeps an unreported gate pending', async () => {
    const { client } = prVerifier({ gate: 'NONE', listedGate: 'OK' });
    await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject({ ...pendingPR, detail: expect.stringContaining('not reported') });
  });

  it('retries a transport outage and returns pending without exposing the response', async () => {
    const { client, fetcher } = mockClient(() => new Response(token, { status: 503 }));
    await expect(client.verifyPullRequest(prInput)).resolves.toMatchObject({ ...pendingPR,
      detail: 'Sonar project_pull_requests/list: HTTP 503' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('returns the last pending reason if the polling budget runs out', async () => {
    const { client, fetcher } = prVerifier({ first: null });
    await expect(client.verifyPullRequest({ ...prInput, waitMs: 30 })).resolves.toMatchObject({ ...pendingPR,
      detail: expect.stringMatching(/timed out: No Sonar analysis/) });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight gate requests at the verification deadline', async () => {
    const { client, fetcher } = prVerifier();
    let observed: AbortSignal | null | undefined;
    fetcher.mockImplementationOnce(async () => Response.json({ pullRequests: [pullRequest] }))
      .mockImplementationOnce(async () => Response.json({ tasks: [ceTask] }))
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        observed = init?.signal;
        observed?.addEventListener('abort', () => reject(observed?.reason), { once: true });
      }));
    await expect(client.verifyPullRequest({ ...prInput, waitMs: 30 })).resolves.toMatchObject({ ...pendingPR,
      detail: expect.stringContaining('timed out') });
    expect(observed?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe('branch verification', () => {
  it('verifies only the exact revision, with higher overall coverage and no unresolved test issues', async () => {
    const { client, fetcher } = verifier();
    await expect(client.verifyBranch(input)).resolves.toMatchObject({
      status: 'verified', coverage: { source: 'sonar', main: 71.3, branch: 74.9 },
    });
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it.each([{ target: '71.3' }, { target: '60' }, { issueCount: 1 }])('fails evidence that does not pass: %o', async options => {
    const { client } = verifier(options);
    await expect(client.verifyBranch(input)).resolves.toMatchObject({ status: 'failed', coverage: { source: 'sonar' } });
  });

  it.each(['no analysis', 'prefix match', 'wrong revision', 'stale date'])('remains pending: %s', async scenario => {
    const analyses = scenario === 'no analysis' ? [] : [{ ...analysis,
      revision: scenario === 'prefix match' ? `${sha}0` : scenario === 'wrong revision' ? 'another-commit' : sha,
      date: scenario === 'stale date' ? '2025-12-31T23:59:59+0000' : analysis.date,
    }];
    const { client, fetcher } = mockClient(() => Response.json({ analyses }));
    await expect(client.verifyBranch(input)).resolves.toMatchObject({ status: 'pending', coverage: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('remains pending if the branch revision is correct but the scan changes while reading evidence', async () => {
    const { client } = verifier({ nextId: 'rescanned-while-checking' });
    await expect(client.verifyBranch(input)).resolves.toMatchObject({ status: 'pending', coverage: null });
  });

  it('does not treat missing main coverage as an improvement', async () => {
    const { client } = mockClient(url => url.pathname === '/api/project_analyses/search'
      ? Response.json({ analyses: [analysis] }) : coverage(undefined));
    await expect(client.verifyBranch(input)).resolves.toMatchObject({ status: 'failed', coverage: null });
  });

  it('waits only up to the polling budget for a not-yet-analyzed branch', async () => {
    const { client, fetcher } = mockClient(() => new Response(null, { status: 404 }));
    await expect(client.verifyBranch({ ...input, waitMs: 30 })).resolves.toMatchObject({ status: 'pending', coverage: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('cancels retry backoff when the branch verification budget runs out', async () => {
    const { client, fetcher } = mockClient(() => new Response(null, { status: 503 }));
    await expect(client.verifyBranch({ ...input, waitMs: 30 })).resolves.toMatchObject({ status: 'pending', coverage: null });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight request when the branch verification budget runs out', async () => {
    let observed: AbortSignal | null | undefined;
    const { client } = mockClient((_url, init) => new Promise((_resolve, reject) => {
      observed = init?.signal;
      observed?.addEventListener('abort', () => reject(observed?.reason), { once: true });
    }));
    await expect(client.verifyBranch({ ...input, waitMs: 30 })).resolves.toMatchObject({ status: 'pending', coverage: null });
    expect(observed?.aborted).toBe(true);
  });
});
