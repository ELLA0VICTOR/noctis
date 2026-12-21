export type LineRange = [number, number];

export type FileMeasures = {
  file: string;
  uncoveredLines: number;
  cognitiveComplexity: number;
  coverage: number;
  ncloc: number;
};

export type Candidate = FileMeasures & {
  issues: number;
  functions: { name: string; lines: LineRange }[];
};

export type Target = {
  targetId: string;
  key: string;
  file: string;
  functionName: string;
  lines: LineRange;
  sonar: { uncoveredLines: number; cognitiveComplexity: number; issues: number };
  reason: string;
  baseSha: string;
};

export type Counts = {
  killed: number;
  timeout: number;
  survived: number;
  noCoverage: number;
  compileError: number;
  runtimeError: number;
  ignored: number;
  eligible: number;
  score: number;
};

export type MutantRef = {
  id: string;
  line: number;
  original: string;
  replacement: string;
  mutator: string;
  status: 'Survived' | 'NoCoverage';
};

export type MutationResult = {
  file: Counts;
  fn: Counts;
  survivors: MutantRef[];
  caughtIds?: string[];
  durationMs: number;
};

export type TirionAttempt = {
  briefPath: string;
  tirionExit: number;
  sessionId: string | null;
  filesChanged: string[];
  summary: string;
  status: 'completed' | 'failed' | 'unavailable' | 'disconnected' | 'usage_error';
};

export type Coverage = { source: 'sonar' | 'local-coverage'; main: number; branch: number };
export type PullRequestGate = {
  status: 'pending' | 'verified' | 'failed';
  analysisId?: string | undefined;
  conditions: { metricKey: string; status: string; actualValue?: string | undefined; errorThreshold?: string | undefined; comparator?: string | undefined }[];
};

export type SonarVerdict = {
  status: 'verified' | 'pending' | 'failed' | 'local';
  coverage: Coverage | null;
  detail: string;
  prGate?: PullRequestGate;
};

export type HoldReason = 'declined_by_scout' | 'baseline_failed' | 'tests_flaky' | 'tests_fail'
  | 'allowlist_violation' | 'no_improvement' | 'tirion_failed' | 'tirion_unavailable' | 'stryker_timeout'
  | 'outcome_unknown_after_crash' | 'sonar_failed' | 'sonar_gate_failed' | 'publish_failed' | 'model_rate_limited';

export type Decision = {
  targetId: string;
  target: Target | null;
  outcome: 'kept' | 'held' | 'pending';
  reason: HoldReason | 'improved' | 'sonar_gate_passed' | 'sonar_gate_pending';
  pullRequest?: import('./tools/github.ts').PullRequest;
  prGate?: PullRequestGate;
  plain: string;
  before: Counts | null;
  after: Counts | null;
  beforeFile: Counts | null;
  afterFile: Counts | null;
  attempts: number;
  coverage: Coverage | null;
  sonar: SonarVerdict['status'] | null;
  branch: string | null;
  sha: string | null;
  testFile: string | null;
  firstSurvivors: (MutantRef & { caughtByRetry: boolean })[];
};
