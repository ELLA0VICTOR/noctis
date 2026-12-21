import { join } from 'node:path';
import type { Config } from './config.ts';
import type { Event, EventLog } from './log/events.ts';
import { safeError } from './log/redact.ts';
import { dedicatedWorktree, git } from './tools/git.ts';
import { GitHubPulls } from './tools/github.ts';
import { runTests } from './tools/tests.ts';
import type { SonarClient } from './tools/sonar.ts';
import type { Decision } from './types.ts';
import { openLedger } from './workflow/ledger.ts';
import { waitForPull, type Pulls } from './workflow/pr-effects.ts';

export function decisionEvents(events: Event[]): Decision[] {
  const decisions = new Map<string, Decision>();
  for (const entry of events) {
    if (entry.kind !== 'decision' || !entry.data) continue;
    const decision = entry.data as unknown as Decision;
    if (decision.target && /^t-[0-9a-f]{12}$/.test(decision.targetId) && decision.targetId === decision.target.targetId) {
      decisions.set(decision.targetId, decision);
    }
  }
  return [...decisions.values()];
}

export async function maintain(root: string, config: Config, sonar: SonarClient, events: Event[], log: EventLog, retest = true, injectedPulls?: Pulls) {
  let rechecked = 0;
  let reran = 0;
  for (const decision of decisionEvents(events)) {
    const id = decision.targetId;
    if (!decision.testFile || !decision.target) continue;
    const prior = events.findLast((entry) => entry.kind === 'sonar.rechecked' && entry.target === id);
    if (decision.outcome === 'pending' && config.publish.sonarPullRequests && decision.pullRequest && decision.branch
      && !['verified', 'failed'].includes(String(prior?.data?.status))) {
      const pulls = injectedPulls ?? new GitHubPulls(config.target.forkUrl, config.target.repoPath);
      const ledger = await openLedger(join(root, '.noctis', 'ledger.json'));
      const verdict = await waitForPull({ ledger, log, pulls, target: decision.target, branch: decision.branch, base: config.target.mainBranch },
        decision.pullRequest, sonar, config.target.sonarProjectKey, 0);
      await log.write({ kind: 'sonar.rechecked', target: id, data: verdict });
      rechecked++;
    }
    if (decision.outcome !== 'kept') continue;
    if (decision.sonar === 'pending' && !['verified', 'failed'].includes(String(prior?.data?.status)) && decision.sha && decision.branch) {
      const published = events.find((entry) => entry.kind === 'branch.published' && entry.target === id);
      const verdict = await sonar.verifyBranch({ project: config.target.sonarProjectKey, mainBranch: config.target.mainBranch,
        branch: decision.branch, sha: decision.sha, testFile: decision.testFile, waitMs: 0,
        pushedAt: typeof published?.data?.pushedAt === 'string' ? published.data.pushedAt : published?.ts ?? '1970-01-01T00:00:00.000Z' });
      await log.write({ kind: 'sonar.rechecked', target: id, data: verdict });
      rechecked++;
    }
    if (!retest) continue;
    try {
      const worktree = join(root, '.noctis', 'work', id, 'wt');
      const owner = await dedicatedWorktree(worktree);
      if (owner.branch !== `noctis/${id}` || owner.baseSha !== decision.target.baseSha) throw Error('Worktree does not match decision');
      const verdict = await runTests(worktree, decision.testFile, config.budgets.testRepeats);
      await log.write({ kind: 'maintenance.tests', target: id, data: { result: verdict, repeats: config.budgets.testRepeats } });
      reran++;
    } catch (error) {
      await log.write({ kind: 'error', target: id, data: { code: 'maintenance_test_failure', message: safeError(error) } });
    }
  }
  return { rechecked, reran };
}

export async function cleanHeld(root: string, config: Config, events: Event[], log: EventLog) {
  for (const decision of decisionEvents(events)) {
    if (decision.outcome !== 'held' || !decision.target) continue;
    const id = decision.targetId;
    const worktree = join(root, '.noctis', 'work', id, 'wt');
    try {
      const owner = await dedicatedWorktree(worktree);
      if (owner.branch !== `noctis/${id}` || owner.baseSha !== decision.target.baseSha) throw Error('Worktree does not match decision');
      await git(config.target.repoPath, ['worktree', 'remove', '--', worktree]);
      await log.write({ kind: 'maintenance.cleaned', target: id });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      await log.write({ kind: 'error', target: id, data: { code: 'cleanup_held_failed', message: safeError(error) } });
    }
  }
}
