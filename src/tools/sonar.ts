import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Coverage, FileMeasures, SonarVerdict } from '../types.ts';
import { isNetworkError, NetworkError } from './network.ts';

const apiBase = 'https://sonarcloud.io/api/';
const requestTimeoutMs = 10_000;
const requestBackoffMs = [250, 500];
const pollIntervalMs = 5_000;
const pageSize = 500;
const rankingMetrics = 'uncovered_lines,coverage,cognitive_complexity,ncloc';
const count = z.number().int().nonnegative();
const measureList = z.array(z.object({ metric: z.string(), value: z.string().optional() }));
const measurePage = z.object({
  paging: z.object({ pageIndex: count.positive(), pageSize: count.positive(), total: count }),
  components: z.array(z.object({ path: z.string().min(1).optional(), measures: measureList.default([]) })),
});
const projectMeasures = z.object({ component: z.object({ measures: measureList }) });
const issuesResult = z.object({ paging: z.object({ total: count }) });
const analysisPage = z.object({
  analyses: z.array(z.object({ key: z.string().min(1), revision: z.string().min(1).optional(), date: z.string() })),
});
const gateStatus = z.enum(['OK', 'WARN', 'ERROR', 'NONE']);
const gateResult = z.object({ projectStatus: z.object({ status: gateStatus }) });
const prList = z.object({ pullRequests: z.array(z.object({
  key: z.string(), commit: z.object({ sha: z.string().optional() }).nullish(), analysisDate: z.string().nullish(),
  pullRequestUuidV1: z.string().nullish(), status: z.object({ qualityGateStatus: z.string().nullish() }).nullish(),
})) });
const ceActivity = z.object({ tasks: z.array(z.object({
  componentId: z.string().optional(), pullRequest: z.string().optional(), status: z.string(),
  analysisId: z.string().min(1).nullish(), submittedAt: z.string().nullish(), executedAt: z.string().nullish(),
})) });
const prGateResult = z.object({ projectStatus: z.object({ status: gateStatus, conditions: z.array(z.object({
  metricKey: z.string(), status: z.string(), actualValue: z.string().optional(),
  errorThreshold: z.string().optional(), comparator: z.string().optional(),
})).default([]) }) });

type PullRequestVerification = { project: string; pullRequest: number; sha: string; waitMs: number; throwNetwork?: boolean };

type BranchVerification = {
  project: string;
  branch: string;
  mainBranch: string;
  sha: string;
  testFile: string;
  waitMs: number;
  pushedAt: string;
  throwNetwork?: boolean;
};

class SonarError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  constructor(message: string, status?: number, retryable = false, network = false) {
    super(message, network ? { cause: new NetworkError('Sonar transport failed') } : undefined);
    this.status = status;
    this.retryable = retryable;
  }
}

function metric(measures: z.infer<typeof measureList>, name: string): number | undefined {
  const value = measures.find(measure => measure.metric === name)?.value;
  if (!value?.trim()) return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
}

function prPending(detail: string): SonarVerdict {
  return { status: 'pending', coverage: null, detail, prGate: { status: 'pending', conditions: [] } };
}

export class SonarClient {
  readonly #token: string;
  readonly #fetcher: typeof fetch;

  constructor(token: string, fetcher: typeof fetch = fetch) {
    this.#token = token;
    this.#fetcher = fetcher;
  }

  async #get<T>(endpoint: string, params: Record<string, string>, schema: z.ZodType<T>, deadline?: AbortSignal): Promise<T> {
    const url = new URL(endpoint, apiBase);
    url.search = new URLSearchParams(params).toString();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#read(url, endpoint, schema, deadline);
      } catch (error) {
        const delay = requestBackoffMs[attempt];
        if (!(error instanceof SonarError) || !error.retryable || delay === undefined || deadline?.aborted) throw error;
        await sleep(delay, undefined, { signal: deadline });
      }
    }
  }

  async #read<T>(url: URL, endpoint: string, schema: z.ZodType<T>, deadline?: AbortSignal): Promise<T> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), requestTimeoutMs);
    const signal = deadline ? AbortSignal.any([deadline, timeout.signal]) : timeout.signal;
    try {
      signal.throwIfAborted();
      const response = await this.#fetcher(url, {
        method: 'GET', headers: { Authorization: `Bearer ${this.#token}`, 'Cache-Control': 'no-cache' }, redirect: 'error', signal,
      });
      if (!response.ok) {
        const { status } = response;
        void response.body?.cancel().catch(() => undefined);
        throw new SonarError(`Sonar ${endpoint}: HTTP ${status}`, status, status === 429 || status >= 500);
      }
      const body: unknown = await response.json();
      signal.throwIfAborted();
      const result = schema.safeParse(body);
      if (!result.success) throw new SonarError(`Sonar ${endpoint}: unexpected response`);
      return result.data;
    } catch (error) {
      // Never expose response bodies or exception messages from the transport.
      if (signal.aborted) throw new SonarError(`Sonar ${endpoint}: request timed out`, undefined, !deadline?.aborted, !deadline?.aborted);
      if (error instanceof SonarError) throw error;
      throw new SonarError(`Sonar ${endpoint}: request or response failed`, undefined, true, isNetworkError(error));
    } finally {
      clearTimeout(timer);
    }
  }

  async measures(project: string, branch: string): Promise<FileMeasures[]> {
    const files: FileMeasures[] = [];
    for (let page = 1; ; page++) {
      const { components, paging } = await this.#get('measures/component_tree', {
        component: project, branch, qualifiers: 'FIL', strategy: 'leaves', metricKeys: rankingMetrics,
        s: 'path', ps: String(pageSize), p: String(page),
      }, measurePage);
      if (paging.pageIndex !== page || (!components.length && paging.total > (page - 1) * paging.pageSize)) {
        throw new SonarError('Sonar measures/component_tree: invalid pagination');
      }
      for (const { path, measures } of components) {
        if (!path) continue;
        files.push({ file: path, uncoveredLines: metric(measures, 'uncovered_lines') ?? 0,
          cognitiveComplexity: metric(measures, 'cognitive_complexity') ?? 0,
          coverage: metric(measures, 'coverage') ?? 0, ncloc: metric(measures, 'ncloc') ?? 0 });
      }
      if (page * paging.pageSize >= paging.total) return files;
    }
  }

  async #issues(project: string, branch: string, file: string, deadline?: AbortSignal): Promise<number> {
    const result = await this.#get('issues/search', {
      componentKeys: `${project}:${file}`, branch, resolved: 'false', ps: '1',
    }, issuesResult, deadline);
    return result.paging.total;
  }

  issues(project: string, branch: string, file: string): Promise<number> {
    return this.#issues(project, branch, file);
  }

  async #latestAnalysis(project: string, branch: string, deadline?: AbortSignal) {
    const result = await this.#get('project_analyses/search', { project, branch, p: '1', ps: '1' }, analysisPage, deadline);
    return result.analyses[0];
  }

  async mainGate(project: string, branch: string): Promise<{ sha: string | null; status: string }> {
    const analysis = await this.#latestAnalysis(project, branch);
    if (!analysis?.revision) return { sha: null, status: 'NONE' };
    const result = await this.#get('qualitygates/project_status', { analysisId: analysis.key }, gateResult);
    return { sha: analysis.revision, status: result.projectStatus.status };
  }

  async #coverage(project: string, branch: string, deadline: AbortSignal): Promise<number> {
    const result = await this.#get('measures/component', {
      component: project, branch, metricKeys: 'coverage,uncovered_lines',
    }, projectMeasures, deadline);
    const coverage = metric(result.component.measures, 'coverage');
    if (coverage === undefined || coverage > 100) throw new SonarError('Sonar measures/component: missing or invalid coverage');
    return coverage;
  }

  async #branchAnalysis(project: string, branch: string, deadline: AbortSignal) {
    try {
      return await this.#latestAnalysis(project, branch, deadline);
    } catch (error) {
      // A just-pushed branch can be absent until its first scan is published.
      if (error instanceof SonarError && error.status === 404) return undefined;
      throw error;
    }
  }

  async #readPullRequest(project: string, pullRequest: string, deadline: AbortSignal) {
    const { pullRequests } = await this.#get('project_pull_requests/list', { project }, prList, deadline);
    return pullRequests.find(pr => pr.key === pullRequest);
  }

  async #currentPullRequestTasks(project: string, deadline: AbortSignal) {
    try {
      // On SonarCloud, using the PR UUID as componentId returns no tasks. Query
      // the project key and then identify the PR by BOTH its UUID and number.
      return (await this.#get('ce/activity', { component: project, onlyCurrents: 'true' }, ceActivity, deadline)).tasks;
    } catch (error) {
      // Some projects/accounts don't expose CE activity. An unavailable query
      // shape is different from a transport outage, which must stay pending.
      if (error instanceof SonarError && (error.status === 400 || error.status === 403 || error.status === 404 ||
          error.message === 'Sonar ce/activity: unexpected response')) return [];
      throw error;
    }
  }

  async #probePullRequest(input: PullRequestVerification, deadline: AbortSignal): Promise<SonarVerdict> {
    const { project, sha } = input;
    const pullRequest = String(input.pullRequest);
    const first = await this.#readPullRequest(project, pullRequest, deadline);
    if (!first) return prPending('No Sonar analysis for this pull request yet');
    if (first.commit?.sha !== sha) return prPending('Sonar does not show an analysis for the exact pull-request head yet');
    const analysisTime = Date.parse(first.analysisDate ?? '');
    if (!Number.isFinite(analysisTime)) return prPending('Missing current Sonar pull-request analysis date');
    if (first.status?.qualityGateStatus === 'NONE') return prPending('Sonar has not reported a quality gate for this pull-request analysis yet');

    let analysisId: string | undefined;
    if (first.pullRequestUuidV1) {
      const tasks = (await this.#currentPullRequestTasks(project, deadline)).filter(task =>
        task.componentId === first.pullRequestUuidV1 && task.pullRequest === pullRequest);
      const task = tasks[0];
      if (task) {
        const executedAt = Date.parse(task.executedAt ?? '');
        const submittedAt = Date.parse(task.submittedAt ?? '');
        if (tasks.length !== 1 || task.status !== 'SUCCESS' || !task.analysisId ||
            !Number.isFinite(executedAt) || executedAt < analysisTime || (task.submittedAt != null &&
              (!Number.isFinite(submittedAt) || submittedAt < analysisTime))) {
          return prPending('Sonar does not show a completed CE task for the current pull-request analysis yet');
        }
        analysisId = task.analysisId;
      }
    }

    // When no exact CE task is exposed, use the PR-scoped gate, never the
    // project/branch gate. Both paths must agree with a second PR list read.
    const { projectStatus: gate } = await this.#get('qualitygates/project_status',
      analysisId ? { analysisId } : { projectKey: project, pullRequest }, prGateResult, deadline);
    if (gate.status === 'NONE') return prPending('Sonar has not reported a quality gate for this pull-request analysis yet');
    const current = await this.#readPullRequest(project, pullRequest, deadline);
    if (!current || current.commit?.sha !== sha || current.analysisDate !== first.analysisDate ||
        current.pullRequestUuidV1 !== first.pullRequestUuidV1) {
      return prPending('Sonar pull-request analysis changed while reading the quality gate');
    }
    if ([first, current].some(pr => pr.status?.qualityGateStatus != null && pr.status.qualityGateStatus !== gate.status)) {
      return prPending('Sonar returned inconsistent quality gate statuses for the current pull-request analysis');
    }
    const conditions = gate.conditions.map(({ metricKey, status, actualValue, errorThreshold, comparator }) => ({
      metricKey, status, ...(actualValue === undefined ? {} : { actualValue }),
      ...(errorThreshold === undefined ? {} : { errorThreshold }), ...(comparator === undefined ? {} : { comparator }),
    }));
    const status = gate.status === 'OK' ? 'verified' : 'failed';
    return { status, coverage: null, detail: `Sonar pull-request quality gate is ${gate.status} for the exact head`,
      prGate: { status, ...(analysisId === undefined ? {} : { analysisId }), conditions } };
  }

  async verifyPullRequest(input: PullRequestVerification): Promise<SonarVerdict> {
    const { waitMs, project, pullRequest, sha } = input;
    if (!project.trim() || !Number.isSafeInteger(pullRequest) || pullRequest < 1 || !sha.trim() ||
        !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 2 ** 31 - 1) {
      return prPending('Invalid Sonar pull-request verification inputs');
    }
    const budget = new AbortController();
    const deadline = budget.signal;
    const timer = waitMs > 0 ? setTimeout(() => budget.abort(), waitMs) : undefined;
    let pending = prPending('Waiting for a Sonar quality gate at the exact pull-request head');
    try {
      do {
        try {
          pending = await this.#probePullRequest(input, deadline);
        } catch (error) {
          if (!(error instanceof SonarError) || error.status !== 404) throw error;
          pending = prPending(error.message);
        }
        deadline.throwIfAborted();
        if (pending.status !== 'pending' || waitMs === 0) return pending;
        await sleep(pollIntervalMs, undefined, { signal: deadline });
      } while (!deadline.aborted);
    } catch (error) {
      if (!deadline.aborted && input.throwNetwork && isNetworkError(error)) throw error;
      if (!deadline.aborted) return prPending(error instanceof SonarError ? error.message : 'Sonar pull-request verification unavailable');
    } finally {
      clearTimeout(timer);
    }
    return prPending(`Sonar pull-request verification timed out: ${pending.detail}`);
  }

  async verifyBranch(input: BranchVerification): Promise<SonarVerdict> {
    const { project, branch, mainBranch, sha, testFile, waitMs } = input;
    // Sonar analysis dates have whole-second resolution.
    const pushedAt = Math.floor(Date.parse(input.pushedAt) / 1000) * 1000;
    if (!Number.isFinite(pushedAt) || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 2 ** 31 - 1 || !sha) {
      return { status: 'failed', coverage: null, detail: 'Invalid Sonar verification inputs' };
    }
    const budget = new AbortController();
    const deadline = budget.signal;
    const timer = waitMs > 0 ? setTimeout(() => budget.abort(), waitMs) : undefined;
    const pending: SonarVerdict = { status: 'pending', coverage: null, detail: 'No current Sonar analysis for the pushed revision' };
    try {
      do {
        const analysis = await this.#branchAnalysis(project, branch, deadline);
        if (analysis?.revision === sha && Date.parse(analysis.date) >= pushedAt) {
          // Measures and issues have no analysis ID parameter: bracket the reads with
          // the latest analysis ID, so a new scan cannot silently substitute its results.
          const main = await this.#coverage(project, mainBranch, deadline);
          const analyzed = await this.#coverage(project, branch, deadline);
          const issues = await this.#issues(project, branch, testFile, deadline);
          const current = await this.#branchAnalysis(project, branch, deadline);
          if (current?.key === analysis.key && current.revision === sha) {
            const coverage: Coverage = { source: 'sonar', main, branch: analyzed };
            if (analyzed <= main) return { status: 'failed', coverage, detail: 'Branch coverage did not improve over main' };
            if (issues > 0) return { status: 'failed', coverage, detail: 'The new test file has unresolved Sonar issues' };
            return { status: 'verified', coverage, detail: 'Exact pushed revision has improved coverage and no unresolved test-file issues' };
          }
        }
        if (waitMs === 0) break; // A later pass can do a single probe with no polling.
        await sleep(pollIntervalMs, undefined, { signal: deadline });
      } while (!deadline.aborted);
      return pending;
    } catch (error) {
      if (deadline.aborted) return pending;
      if (input.throwNetwork && isNetworkError(error)) throw error;
      return { status: 'failed', coverage: null, detail: error instanceof SonarError ? error.message : 'Sonar verification failed' };
    } finally {
      clearTimeout(timer);
    }
  }
}
