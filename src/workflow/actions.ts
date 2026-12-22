import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgents, ModelLimited, type Ask } from '../agents/model.ts';
import { scout } from '../agents/scout.ts';
import { writeBrief } from '../agents/writer.ts';
import { reviewMutants } from '../agents/critic.ts';
import { plainDecision, reportDecision } from '../agents/reporter.ts';
import type { Config } from '../config.ts';
import { rankCandidates } from '../decide/rank.ts';
import { decide, improved } from '../decide/release.ts';
import type { EventLog } from '../log/events.ts';
import { safeError } from '../log/redact.ts';
import { testPathFor } from '../tools/allowlist.ts';
import { checkDiff, ensureWorktree, getBase, git, syncRankingCheckout } from '../tools/git.ts';
import { GitHubPulls } from '../tools/github.ts';
import { isNetworkError, retryNetwork, type NetworkRecovery } from '../tools/network.ts';
import { SonarClient } from '../tools/sonar.ts';
import { installTarget, prepareStryker, runStryker, StrykerTimeoutError } from '../tools/stryker.ts';
import { localCoverage, runTests } from '../tools/tests.ts';
import type { HoldReason, Target } from '../types.ts';
import type { Actions, State, Step } from './define.ts';
import type { Ledger } from './ledger.ts';
import { openPullOnce, pendingPull, waitForPull, type Pulls } from './pr-effects.ts';
import { publishIdempotently, writeIdempotently } from './reconcile.ts';

export type Services = { config: Config; log: EventLog; ledger: Ledger; root: string; sonar: SonarClient; ask: Ask; done: Set<string>; tirionPauseUntil?: number; pulls?: Pulls; network?: NetworkRecovery };

export function liveServices(config: Config, log: EventLog, ledger: Ledger, root: string, eventDirectory: string, done: Set<string>, network?: NetworkRecovery): Services {
  const sonar = process.env.SONAR_TOKEN?.trim();
  const gemini = process.env.GEMINI_API_KEY?.trim();
  if (!sonar || !gemini) throw Error('SONAR_TOKEN and GEMINI_API_KEY are required');
  return { config, log, ledger, root, sonar: new SonarClient(sonar), ask: createAgents({ key: gemini, directory: eventDirectory, log, ...(network && { network }) }), done, ...(network && { network }),
    ...(config.publish.sonarPullRequests && { pulls: new GitHubPulls(config.target.forkUrl, config.target.repoPath) }) };
}

export function makeActions(service: Services): Actions {
  const { config, root, sonar, ledger, log, ask, done, pulls, network } = service;
  const holds = new WeakMap<State, { error: unknown; reason: HoldReason }>();
  const { target: settings, budgets } = config;
  const paths = (target: Target) => {
    const directory = join(root, 'work', target.targetId);
    return { directory, worktree: join(directory, 'wt'), branch: `noctis/${target.targetId}` };
  };
  const mutate = async (target: Target, phase: string) => {
    const { directory, worktree } = paths(target);
    return runStryker({ binary: await prepareStryker(join(root, 'tools')), worktree, target,
      outputDir: join(directory, phase), timeoutMs: budgets.strykerTimeoutMin * 60_000 });
  };
  const failure = async (state: State, step: Step, error: unknown, fallback: HoldReason): Promise<State> => {
    const reason = error instanceof ModelLimited ? 'model_rate_limited' : error instanceof StrykerTimeoutError ? 'stryker_timeout' : fallback;
    const held = { ...state, failure: reason };
    if (network && isNetworkError(error)) holds.set(held, { error, reason });
    else await log.write({ kind: 'error', step, ...(state.target && { target: state.target.targetId }), data: { reason, message: safeError(error) } });
    return held;
  };
  async function write(state: State, attempt: 1 | 2): Promise<State> {
    if (state.failure || !state.target || !state.testFile || (attempt === 2 && !state.retry?.length)) return state;
    const { target, testFile } = state;
    try {
      const limited = log.entries.findLast(({ kind, data }) => kind === 'tirion.result' && data?.status === 'unavailable');
      const pauseUntil = Math.max(service.tirionPauseUntil ?? 0, limited ? Date.parse(limited.ts) + 30 * 60_000 : 0);
      const alreadyInvoked = Boolean(ledger.get(`${target.key}:tirion:${attempt}`));
      const result = await writeIdempotently({ ...paths(target), target, config, ledger, log, testFile, attempt, pauseUntil,
        singleCall: Boolean(network), brief: () => writeBrief(ask, target, testFile, (attempt === 1 ? state.before?.survivors : state.retry) ?? [], attempt === 2) });
      const next = { ...state, attempts: attempt, ...(result.sha && { sha: result.sha }), ...(result.failure && { failure: result.failure }) };
      if (network && !alreadyInvoked && result.failure === 'tirion_failed' && isNetworkError(result.result)) holds.set(next, { error: result.result, reason: result.failure });
      return next;
    } catch (error) { return failure(state, attempt === 1 ? 'write1' : 'write2', error, 'tirion_failed'); }
  }
  async function test(state: State) {
    const { target, testFile } = state;
    if (state.failure || !target || !testFile) return state;
    const { worktree } = paths(target);
    if (!await checkDiff(worktree, target.baseSha, testFile)) return { ...state, failure: 'allowlist_violation' as const };
    const result = await runTests(worktree, testFile, budgets.testRepeats);
    await log.write({ kind: 'test.result', target: target.targetId, data: { result, repeats: budgets.testRepeats } });
    return result === 'passed' ? state : { ...state, failure: result };
  }
  const actions: Actions = {
    async scout(state) {
      try {
        const baseSha = await getBase(config);
        const local = (await git(settings.repoPath, ['rev-parse', 'HEAD'])).trim();
        if (local !== baseSha) {
          const current = await sonar.mainGate(settings.sonarProjectKey, settings.mainBranch);
          if (current.sha !== baseSha) throw Error('Waiting for coverage on the new target main SHA');
          await syncRankingCheckout(config, baseSha);
          await log.write({ kind: 'target.base_changed', data: { before: local, after: baseSha } });
        }
        const raw = await sonar.measures(settings.sonarProjectKey, settings.mainBranch);
        if (!raw.some(({ uncoveredLines }) => uncoveredLines > 0)) throw Error('No per-file uncovered-line measures were returned');
        const fork = settings.forkUrl.replace(/\.git$/, '');
        const excluded = new Set([...done, ...state.input.completed]);
        const ranked = (await rankCandidates(settings.repoPath, raw, config.exclude)).map((file) => ({ ...file,
          functions: file.functions.filter(({ name }) => !excluded.has(`${fork}@${baseSha}:${file.file}#${name}`)),
        })).filter(({ functions }) => functions.length).slice(0, 10);
        const candidates = await Promise.all(ranked.map(async (file) => ({ ...file, issues: await sonar.issues(settings.sonarProjectKey, settings.mainBranch, file.file) })));
        const target = await scout(ask, candidates, settings.forkUrl, baseSha);
        return target ? { ...state, target } : { ...state, failure: 'declined_by_scout' };
      } catch (error) {
        if (error instanceof ModelLimited) return failure(state, 'scout', error, 'declined_by_scout');
        throw error; // A transport failure is not an empty or declined queue.
      }
    },
    async baseline(state) {
      if (state.failure || !state.target) return state;
      const { target } = state;
      const { directory, worktree, branch } = paths(target);
      try {
        await mkdir(directory, { recursive: true });
        await ensureWorktree(config, worktree, branch, target.baseSha);
        await installTarget(worktree);
        const before = await mutate(target, 'baseline');
        await log.write({ kind: 'mutation.result', step: 'baseline', target: target.targetId, data: { ...before } });
        return { ...state, before };
      } catch (error) { return failure(state, 'baseline', error, 'baseline_failed'); }
    },
    async prepare(state) {
      if (state.failure || !state.target) return state;
      try {
        const { worktree, branch } = paths(state.target);
        await ensureWorktree(config, worktree, branch, state.target.baseSha);
        return { ...state, testFile: await testPathFor(worktree, state.target.file, settings.testGlobConvention) };
      } catch (error) { return failure(state, 'prepare', error, 'allowlist_violation'); }
    },
    write1: (state) => write(state, 1),
    gate1: test,
    async critic1(state) {
      if (state.failure || !state.target) return state;
      let current = state;
      try {
        const first = await mutate(state.target, 'critic1');
        current = { ...state, first };
        await log.write({ kind: 'mutation.result', step: 'critic1', target: state.target.targetId, data: { ...first } });
        const review = await reviewMutants(ask, state.target, first.survivors);
        return { ...current, ...(review.retry && !state.input.drill && budgets.maxTirionCallsPerTarget > 1 && { retry: review.survivorsTargeted }) };
      } catch (error) { return failure(current, 'critic1', error, 'no_improvement'); }
    },
    write2: (state) => write(state, 2),
    async critic2(state) {
      if (state.failure || !state.target || state.attempts !== 2) return state;
      try {
        const tested = await test(state);
        if (tested.failure) return tested;
        const final = await mutate(state.target, 'critic2');
        await log.write({ kind: 'mutation.result', step: 'critic2', target: state.target.targetId, data: { ...final } });
        return { ...tested, final };
      } catch (error) { return failure(state, 'critic2', error, 'no_improvement'); }
    },
    async publish(state) {
      const after = state.final ?? state.first;
      if (state.failure || !state.target || !state.sha || !state.testFile || !state.before || !after || !improved(state.before, after)) return state;
      const { target, testFile, sha } = state;
      const work = paths(target);
      if (!await checkDiff(work.worktree, target.baseSha, testFile)) return { ...state, failure: 'allowlist_violation' };
      let ready = state;
      if (!config.publish.sonarPullRequests && (!config.publish.sonarBranchAnalysis || !config.publish.pushBranches)) {
        try {
          if ((await git(settings.repoPath, ['rev-parse', 'HEAD'])).trim() !== target.baseSha) throw Error('Main checkout changed since the baseline');
          await installTarget(settings.repoPath);
          const main = await localCoverage(settings.repoPath, join(work.directory, 'coverage-main'));
          const branch = await localCoverage(work.worktree, join(work.directory, 'coverage-branch'));
          const coverage = { source: 'local-coverage' as const, main, branch };
          const verdict = { status: branch > main ? 'local' as const : 'failed' as const, coverage,
            detail: branch > main ? 'Real local Vitest coverage improved; Sonar branch analysis was not used' : 'Local Vitest coverage did not improve' };
          await log.write({ kind: 'coverage.result', target: target.targetId, data: verdict });
          ready = { ...state, verdict };
          if (verdict.status === 'failed') return { ...ready, failure: 'sonar_failed' };
        } catch (error) { return failure(state, 'publish', error, 'sonar_failed'); }
      }
      if (!config.publish.pushBranches) return ready;
      try {
        const { pushedAt } = await publishIdempotently({ ...work, config, ledger, log, target }, sha);
        await log.write({ kind: 'branch.published', id: `push:${target.targetId}`, target: target.targetId, data: { pushedAt, sha, branch: work.branch } });
        ready = { ...ready, pushedAt };
        if (!config.publish.sonarPullRequests) return ready;
        if (!pulls) throw Error('GitHub pull request client is unavailable');
        const pullRequest = await openPullOnce({ ledger, log, pulls, target, branch: work.branch, base: settings.mainBranch },
          sha, state.input.runId, state.before, after);
        return { ...ready, pullRequest };
      } catch (error) { return failure(ready, 'publish', error, 'publish_failed'); }
    },
    async sonarCheck(state) {
      if (state.failure || !state.target || !state.pushedAt || !state.sha || !state.testFile) return state;
      const branch = paths(state.target).branch;
      let verdict;
      if (config.publish.sonarPullRequests) {
        if (!state.pullRequest || !pulls) return { ...state, failure: 'publish_failed' };
        verdict = await waitForPull({ ledger, log, pulls, target: state.target, branch, base: settings.mainBranch }, state.pullRequest,
          sonar, settings.sonarProjectKey, budgets.sonarWaitMin * 60_000, state.input.sonarDrill ? state.input.runId : undefined, Boolean(network));
      } else {
        if (!config.publish.sonarBranchAnalysis) return state;
        verdict = await sonar.verifyBranch({ project: settings.sonarProjectKey, mainBranch: settings.mainBranch,
          branch, sha: state.sha, testFile: state.testFile, waitMs: budgets.sonarWaitMin * 60_000, pushedAt: state.pushedAt,
          ...(network && { throwNetwork: true }) });
      }
      await log.write({ kind: `sonar.${verdict.status}`, target: state.target.targetId, data: verdict });
      return { ...state, verdict };
    },
    async release(state) {
      const decision = decide({ id: `${state.input.runId}-${state.input.slot}`, target: state.target ?? null, failure: state.failure ?? null,
        before: state.before ?? null, first: state.first ?? null, final: state.final ?? null, verdict: state.verdict ?? null,
        attempts: state.attempts, branch: state.pushedAt && state.target ? paths(state.target).branch : null,
        sha: state.sha ?? null, testFile: state.testFile ?? null, ...(state.pullRequest && { pullRequest: state.pullRequest }) });
      return { ...state, decision };
    },
    async report(state) {
      if (!state.decision) throw Error('Reporter called before release');
      let decision = state.decision;
      try {
        decision = state.failure === 'model_rate_limited' || !state.target
          ? { ...decision, plain: plainDecision(decision) } : await reportDecision(ask, decision);
      } catch (error) {
        if (!(error instanceof ModelLimited)) throw error;
        decision = { ...decision, outcome: 'held', reason: 'model_rate_limited' };
        decision.plain = plainDecision(decision);
      }
      await log.write({ kind: 'decision', id: `decision:${decision.targetId}`, target: decision.targetId, data: decision });
      return { ...state, decision };
    },
  };
  if (!network) return actions;
  for (const step of Object.keys(actions) as Step[]) {
    const action = actions[step];
    actions[step] = async (state) => {
      let fallback: State | undefined;
      const context = { step, ...(state.target && { target: state.target.targetId }) };
      try {
        return await retryNetwork(async () => {
          fallback = undefined;
          const result = await action(state);
          const held = holds.get(result);
          if (!held) return result;
          fallback = result;
          throw held.error;
        }, () => network(context));
      } catch (error) {
        if (fallback) {
          await log.write({ kind: 'error', ...context, data: { reason: holds.get(fallback)?.reason, message: isNetworkError(error) ? 'Network recovery exhausted' : safeError(error) } });
          return fallback;
        }
        if (step !== 'sonarCheck' || !isNetworkError(error)) throw error;
        const verdict = state.pullRequest ? pendingPull('Network recovery exhausted while checking the pull request')
          : { status: 'failed' as const, coverage: null, detail: 'Network recovery exhausted while checking branch coverage' };
        await log.write({ kind: `sonar.${verdict.status}`, ...context, data: verdict });
        return { ...state, verdict };
      }
    };
  }
  return actions;
}
