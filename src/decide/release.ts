import type { Decision, HoldReason, MutationResult, SonarVerdict, Target } from '../types.ts';

export function improved(before: MutationResult | null, after: MutationResult | null): boolean {
  if (!before || !after || !before.fn.eligible || !after.fn.eligible) return false;
  // A higher ratio alone can be misleading if compile errors removed mutants from the denominator.
  return after.fn.score > before.fn.score && after.fn.killed + after.fn.timeout > before.fn.killed + before.fn.timeout
    && after.fn.eligible >= before.fn.eligible;
}

export type ReleaseEvidence = {
  id: string; target: Target | null; failure: HoldReason | null; before: MutationResult | null; first: MutationResult | null;
  final: MutationResult | null; verdict: SonarVerdict | null; attempts: number; branch: string | null; sha: string | null;
  testFile: string | null;
  pullRequest?: NonNullable<Decision['pullRequest']>;
};

export function decide(evidence: ReleaseEvidence): Decision {
  const after = evidence.final ?? evidence.first;
  const failure = evidence.failure ?? (!evidence.target ? 'declined_by_scout'
    : !evidence.before ? 'baseline_failed'
      : !improved(evidence.before, after) ? 'no_improvement'
        : evidence.verdict?.prGate?.status === 'failed' ? 'sonar_gate_failed'
          : evidence.verdict?.status === 'failed' || !evidence.verdict ? 'sonar_failed' : null);
  const prGate = evidence.verdict?.prGate;
  const pending = !failure && prGate?.status === 'pending';
  const caught = new Set(evidence.final?.caughtIds ?? []);
  return {
    targetId: evidence.target?.targetId ?? evidence.id,
    target: evidence.target,
    outcome: failure ? 'held' : pending ? 'pending' : 'kept',
    reason: failure ?? (pending ? 'sonar_gate_pending' : prGate?.status === 'verified' ? 'sonar_gate_passed' : 'improved'), plain: '',
    ...(evidence.pullRequest && { pullRequest: evidence.pullRequest }), ...(prGate && { prGate }),
    before: evidence.before?.fn ?? null, after: after?.fn ?? null,
    beforeFile: evidence.before?.file ?? null, afterFile: after?.file ?? null,
    attempts: evidence.attempts, coverage: evidence.verdict?.coverage ?? null,
    sonar: evidence.verdict?.status ?? null, branch: evidence.branch, sha: evidence.sha, testFile: evidence.testFile,
    firstSurvivors: evidence.first?.survivors.map((mutant) => ({ ...mutant, caughtByRetry: caught.has(mutant.id) })) ?? [],
  };
}
