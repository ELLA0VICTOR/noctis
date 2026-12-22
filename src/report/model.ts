import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readEvents, type Event } from '../log/events.ts';

const count = z.number().int().nonnegative();
const counts = z.object({ killed: count, timeout: count, eligible: count });
const target = z.object({ file: z.string(), functionName: z.string(), baseSha: z.string().optional(),
  sonar: z.object({ uncoveredLines: count, cognitiveComplexity: count }).optional() });
const survivor = z.object({ line: count, original: z.string(), replacement: z.string(), caughtByRetry: z.boolean() });
const coverage = z.object({ source: z.enum(['sonar', 'local-coverage']), main: z.number(), branch: z.number() });
const status = z.enum(['verified', 'pending', 'failed', 'local']);
const pullRequest = z.object({ number: z.number().int().positive(), url: z.string(), headSha: z.string() });
const prGate = z.object({ status: status.exclude(['local']), analysisId: z.string().optional(),
  conditions: z.array(z.object({ metricKey: z.string(), status: z.string(), actualValue: z.string().optional(),
    errorThreshold: z.string().optional(), comparator: z.string().optional() })) });
const decision = z.object({ targetId: z.string().optional(), target: target.nullable(), outcome: z.enum(['kept', 'held', 'pending']),
  plain: z.string(), reason: z.string(), before: counts.nullish(), after: counts.nullish(), attempts: count.optional(),
  coverage: coverage.nullish(), sonar: status.nullish(), branch: z.string().nullish(), sha: z.string().nullish(),
  testFile: z.string().nullish(), firstSurvivors: z.array(survivor).default([]),
  pullRequest: pullRequest.optional(), prGate: prGate.optional() });
const recheck = z.object({ status, coverage: coverage.nullable(), detail: z.string(), prGate: prGate.optional() });

type Decision = z.infer<typeof decision>;
type Recheck = z.infer<typeof recheck>;
type RecordedDecision = { event: Event; value: Decision };
type RecordedRecheck = { event: Event; value: Recheck };
export type Link = { text: string; href: string | null };
export type Gate = { result: string; conditions: string[] };
type PullRequestEvidence = { pullRequest?: Link; prGate?: Gate };
export type Review = PullRequestEvidence & { target: string; plain: string; reason?: string; base: string };
type Mutant = { line: number; original: string; replacement: string; retry: string };
export type Kept = PullRequestEvidence & {
  target: string; base: string; selection: string; mutation: string; coverage: string; attempts: string;
  sonar: Link; branch: Link; mutants: Mutant[];
};
export const keptColumns = ['Target', 'Base SHA', 'Why Sonar picked it', 'Mutants caught', 'Coverage', 'Tirion attempts', 'Sonar', 'Branch'] as const;
export type ReportModel = {
  id: string; title: string; timing: [label: string, value: string][];
  functionsChecked: number; kept: Kept[]; held: Review[]; pending: Review[]; incomplete: string[]; noTarget: string[];
  maintenance: string[]; issues: string[]; footer: [label: string, value: string][]; reproduce: string | null;
};

const missing = 'Not recorded';
const githubPr = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/;

export function safeHref(href: string | null): href is string {
  if (href === null || href !== href.trim()) return false;
  const pr = githubPr.exec(href);
  return pr ? pr[2] !== '.' && pr[2] !== '..' :
    /^https:\/\/(?:github\.com\/[\w-]+\/[\w.-]+\/tree\/[\w./-]+|sonarcloud\.io\/dashboard\?id=[%\w.+*-]+&branch=[%\w.+*-]+)$/.test(href);
}
const dateFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short',
  timeZone: 'Africa/Lagos' });

function date(value: unknown): Date | null {
  const parsed = z.iso.datetime({ offset: true }).safeParse(value);
  return parsed.success ? new Date(parsed.data) : null;
}

function clocks(value: unknown): string {
  const instant = date(value);
  if (!instant) return missing;
  const wat = new Date(instant.getTime() + 3_600_000).toISOString().replace(/Z$/, '+01:00');
  return `${wat} WAT / ${instant.toISOString()} UTC`;
}

function elapsed(start: string | undefined, end: string | undefined, recorded: unknown): string {
  const measured = typeof recorded === 'number' && Number.isFinite(recorded) && recorded >= 0;
  if (!measured && (!start || !end)) return missing;
  const seconds = Math.floor((measured ? recorded : Date.parse(end!) - Date.parse(start!)) / 1000);
  if (seconds < 0) return missing;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function description(event: Event): string {
  const data = Object.entries(event.data ?? {}).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  const context = [event.run, event.step, event.target].filter(Boolean).join(' / ');
  return `${event.ts} · ${context} · ${event.kind}${data.length ? ` — ${data.join('; ')}` : ''}`;
}

function githubFork(fork: string | null): string | null {
  const github = fork?.match(/^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)$/);
  const repo = github?.[2]?.replace(/\.git$/, '');
  return github && repo && repo !== '.' && repo !== '..' ? `${github[1]}/${repo}` : null;
}

function branchLink(fork: string | null, branch: string | null | undefined): Link {
  const repo = githubFork(fork);
  const parts = branch?.split('/');
  const href = repo && parts?.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
    ? `https://github.com/${repo}/tree/${parts.join('/')}` : null;
  return { text: branch ?? missing, href };
}

function pullRequestLink(value: z.infer<typeof pullRequest>, fork: string | null): Link {
  const repo = githubFork(fork);
  const match = githubPr.exec(value.url);
  const href = match && safeHref(value.url) && match[3] === String(value.number) &&
    (!fork || repo?.toLowerCase() === `${match[1]}/${match[2]}`.toLowerCase()) ? value.url : null;
  return { text: `PR #${value.number}`, href };
}

function gateStatus(value: Recheck) {
  return value.prGate?.status ?? value.status;
}

function sonarStatus(value: Decision, latest: Recheck | undefined) {
  return latest ? (value.pullRequest ? gateStatus(latest) : latest.status) : value.prGate?.status ?? value.sonar;
}

const gateLabels = { verified: 'Verified', pending: 'Pending', failed: 'Failed', local: 'Not recorded (local coverage)' } as const;

function gateEvidence(gate: Decision['prGate'], fallback: Decision['sonar']): Gate {
  const status = gate?.status ?? fallback;
  const conditions = (gate?.conditions ?? []).map((condition) => {
    const comparator = condition.comparator === 'GT' ? '>' : condition.comparator === 'LT' ? '<' : condition.comparator;
    const evidence = [condition.actualValue === undefined ? null : `actual: ${condition.actualValue}`,
      condition.errorThreshold === undefined ? null : `error threshold: ${[comparator, condition.errorThreshold].filter(Boolean).join(' ')}`];
    const detail = evidence.filter(Boolean).join('; ');
    const label = condition.status === 'OK' ? 'Passed' : condition.status === 'ERROR' ? 'Failed' :
      condition.status === 'WARN' ? 'Warning' : condition.status === 'NO_VALUE' ? 'Not evaluated' : condition.status;
    return `${condition.metricKey} — ${label}${detail ? ` (${detail})` : ''}`;
  });
  return { result: `Sonar gate: ${status ? gateLabels[status] : missing}`, conditions };
}

function prEvidence(value: Decision, fork: string | null, latest: Recheck | undefined): PullRequestEvidence {
  const evidence: PullRequestEvidence = {};
  if (value.pullRequest) evidence.pullRequest = pullRequestLink(value.pullRequest, fork);
  if (value.pullRequest || value.prGate || latest?.prGate) {
    evidence.prGate = gateEvidence(latest ? latest.prGate : value.prGate, latest?.status ?? value.sonar);
  }
  return evidence;
}

function caught(value: Decision['before']): string {
  return value ? `${value.killed + value.timeout}/${value.eligible}` : missing;
}

const percent = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format;

function keptRow(value: Decision, fork: string | null, project: string | null, latest: Recheck | undefined, evidence: PullRequestEvidence): Kept {
  const current = latest ? latest.coverage : value.coverage;
  const sonar = sonarStatus(value, latest);
  const query = !evidence.prGate && project && value.branch && sonar && sonar !== 'local'
    ? new URLSearchParams({ id: project, branch: value.branch }).toString() : null;
  return {
    ...evidence, target: targetName(value), base: value.target?.baseSha ?? missing,
    selection: value.target?.sonar ? `${value.target.sonar.uncoveredLines} uncovered lines; complexity ${value.target.sonar.cognitiveComplexity}` : missing,
    mutation: `${caught(value.before)} → ${caught(value.after)}`,
    coverage: current ? `${percent(current.main)}% → ${percent(current.branch)}% (${current.source})` : missing,
    attempts: value.attempts?.toString() ?? missing,
    sonar: { text: sonar ?? missing, href: query ? `https://sonarcloud.io/dashboard?${query}` : null },
    branch: branchLink(fork, value.branch),
    mutants: value.firstSurvivors.map(({ line, original, replacement, caughtByRetry }) => ({ line, original, replacement,
      retry: caughtByRetry ? 'Caught by retry' : (value.attempts ?? 0) > 1 ? 'Not caught by retry' : 'No retry ran' })),
  };
}

function targetName(value: Decision): string {
  return value.target ? `${value.target.file} › ${value.target.functionName}` : value.targetId ?? missing;
}

function reproduce(value: Decision): string | null {
  const { sha, testFile } = value;
  if (!sha || !/^[a-f\d]{7,64}$/i.test(sha) || sha !== sha.trim() || !testFile || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(testFile) ||
    testFile.split('/').some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return `git switch --detach ${sha} && npx vitest run './${testFile.replaceAll("'", "'\\''")}'`;
}

function compare(a: Event, b: Event) {
  return Date.parse(a.ts) - Date.parse(b.ts) || a.run.localeCompare(b.run) || a.seq - b.seq;
}

function failedPass(event: Event): string {
  return string(event.data?.passId) ?? string(event.data?.runId) ?? string(event.data?.pass) ?? event.run;
}

function maintenanceAlert(event: Event): string | null {
  const outcome = string(event.data?.result) ?? string(event.data?.status) ?? '';
  if (/flak/i.test(event.kind) || /flak/i.test(outcome)) return `Late flakiness: ${description(event)}`;
  if (/\.(failed|error|alert)$/.test(event.kind) || /^(failed|error|tests_fail)$/.test(outcome)) return description(event);
  return null;
}

function isIssue(kind: string) {
  return ['error', 'step.failed', 'model.rate_limited', 'reconcile', 'resume.started', 'shift.resumed',
    'pass.failed', 'agent.fallback', 'allowlist.violation', 'sonar.failed'].includes(kind);
}

export async function collectReport(directory: string, id: string, forkUrl?: string, runFilter?: string): Promise<ReportModel> {
  const files = await readdir(directory, { withFileTypes: true });
  const logs = await Promise.all(files.filter((file) => file.isFile() && file.name.endsWith('.jsonl') &&
      (!runFilter || file.name === `${runFilter}.jsonl` || file.name === 'shift.jsonl'))
    .map((file) => readEvents(join(directory, file.name))));
  const all = logs.flat().sort(compare);
  const shift = !runFilter && all.some((event) => event.shift === id && event.kind === 'shift.started');
  const run = runFilter ?? id;
  const selected = all.filter((event) => shift ? event.shift === id : event.run === run);
  const parentShift = runFilter && selected[0]?.shift;
  const events = parentShift ? all.filter((event) => event.run === run || (event.shift === parentShift &&
    (event.kind === 'shift.metadata' || (event.kind === 'pass.failed' && failedPass(event) === run)))) : selected;
  const start = events.find((event) => event.kind === (shift ? 'shift.started' : 'pass.started'));
  const end = events.findLast((event) => event.kind === (shift ? 'shift.ended' : 'pass.ended') || (!shift && event.kind === 'pass.failed'));
  const startedAt = date(start?.data?.startedAt)?.toISOString() ?? start?.ts;
  const endedAt = date(end?.data?.endedAt)?.toISOString() ?? end?.ts;
  const failures = new Set(events.filter(({ kind }) => kind === 'pass.failed').map(failedPass));
  const runs = new Set([...failures, ...events.filter(({ kind }) => ['pass.started', 'pass.ended', 'shift.pass'].includes(kind)).map(failedPass)]);
  const interrupted = events.some(({ kind }) => kind === 'shift.resumed');
  const metadata = Object.fromEntries(events.filter(({ kind }) => kind === 'shift.metadata').flatMap(({ data }) => Object.entries(data ?? {})));
  const fork = string(metadata?.forkUrl) ?? forkUrl ?? null;
  const project = string(metadata?.targetSonarProjectKey) ?? string(metadata?.sonarProjectKey);
  const decisions = new Map<string, RecordedDecision>();
  const rechecks = new Map<string, RecordedRecheck[]>();
  const opened = new Map<string, z.infer<typeof pullRequest>>();
  const noTarget: string[] = [];
  const observed = new Set<string>();
  const maintenance: string[] = [];
  const issues: string[] = [];
  const pendingSonar = new Map<string, Event>();

  function recordRecheck(event: Event, targetId: string | undefined) {
    maintenance.push(description(event));
    const parsed = recheck.safeParse(event.data);
    if (!targetId || !parsed.success) return;
    const history = rechecks.get(targetId) ?? [];
    history.push({ event, value: parsed.data });
    rechecks.set(targetId, history);
  }

  for (const event of events) {
    const { kind } = event;
    const targetId = string(event.data?.targetId) ?? event.target;
    if (kind === 'decision') {
      const parsed = decision.safeParse(event.data);
      if (!parsed.success) continue;
      if (!parsed.data.target) {
        noTarget.push(`${event.run} — ${parsed.data.plain} [${parsed.data.reason}]`);
      } else if (targetId) {
        const prior = decisions.get(targetId)?.event;
        // A target belongs to its first run. Resuming that run may supply a later decision.
        if (!prior || (prior.run === event.run && event.seq > prior.seq)) decisions.set(targetId, { event, value: parsed.data });
      }
    } else if (kind === 'sonar.rechecked') {
      recordRecheck(event, targetId);
    } else if (kind === 'pull_request.opened' && targetId) {
      const parsed = pullRequest.safeParse(event.data?.pullRequest);
      if (parsed.success) opened.set(targetId, parsed.data);
      else observed.add(targetId);
    } else if (kind.startsWith('maintenance.')) {
      maintenance.push(description(event));
      const alert = maintenanceAlert(event);
      if (alert) issues.push(alert);
    } else {
      if (event.target) observed.add(event.target);
      if (kind === 'sonar.pending' && targetId) pendingSonar.set(targetId, event);
      if (isIssue(kind)) issues.push(description(event));
    }
  }

  if (parentShift) {
    // Shift maintenance records PR verdicts outside the selected pass log. Only
    // include rechecks for this pass's pending PRs; keep legacy pass filtering.
    for (const event of all) {
      if (event.kind !== 'sonar.rechecked' || event.shift !== parentShift || event.run === run) continue;
      const targetId = string(event.data?.targetId) ?? event.target;
      const original = targetId ? decisions.get(targetId)?.value : undefined;
      if (original?.pullRequest && original.outcome === 'pending') recordRecheck(event, targetId);
    }
  }

  const kept: Kept[] = [];
  const held: Review[] = [];
  const pending: Review[] = [];
  const bases = new Set<string>();
  let command: string | null = null;
  for (const [targetId, { event, value }] of decisions) {
    const history = rechecks.get(targetId) ?? [];
    const recorded = history.at(-1);
    let outcome = value.outcome;
    let latest: Recheck | undefined;
    if (value.pullRequest && outcome === 'pending') {
      const applicable = history.filter(({ event: check, value }) => gateStatus(value) !== 'local' &&
        Date.parse(check.ts) >= Date.parse(event.ts) && (check.run !== event.run || check.seq > event.seq))
        .sort((a, b) => compare(a.event, b.event));
      // A later queued result must not undo a completed check for this decision.
      const terminal = applicable.findLast(({ value }) => ['verified', 'failed'].includes(gateStatus(value)));
      latest = (terminal ?? applicable.at(-1))?.value;
      if (terminal) outcome = gateStatus(terminal.value) === 'verified' ? 'kept' : 'held';
    } else if (!value.pullRequest && value.sonar === 'pending' && recorded && Date.parse(recorded.event.ts) >= Date.parse(event.ts)) {
      latest = recorded.value;
    }
    const evidence = prEvidence(value, fork, latest);
    if (outcome === 'kept') {
      kept.push(keptRow(value, fork, project, latest, evidence));
      command ??= reproduce(value);
    } else {
      const recheckFailed = outcome === 'held' && value.outcome === 'pending';
      const row = { ...evidence, target: targetName(value), base: value.target?.baseSha ?? missing,
        plain: recheckFailed ? latest?.detail || 'Held after the Sonar gate failed.' : value.plain,
        reason: recheckFailed ? 'sonar_gate_failed' : value.reason };
      (outcome === 'held' ? held : pending).push(row);
    }
    if (value.target?.baseSha) bases.add(value.target.baseSha);
    const sonar = sonarStatus(value, latest);
    if (sonar === 'pending') {
      issues.push(`${targetName(value)} — Sonar pending${latest?.detail ? `: ${latest.detail}` : ''}`);
    } else if (latest && sonar === 'failed') {
      issues.push(`${targetName(value)} — Sonar recheck failed${latest.detail ? `: ${latest.detail}` : ''}`);
    }
    pendingSonar.delete(targetId);
    observed.delete(targetId);
    opened.delete(targetId);
  }
  for (const [targetId, value] of opened) {
    const latest = rechecks.get(targetId)?.at(-1)?.value;
    pending.push({ target: targetId, plain: 'Pull request opened; no decision was recorded.', base: missing,
      pullRequest: pullRequestLink(value, fork), prGate: gateEvidence(latest?.prGate, latest?.status) });
    observed.delete(targetId);
  }
  for (const [targetId, event] of pendingSonar) {
    const current = rechecks.get(targetId)?.at(-1);
    if (!current || current.value.status === 'pending' || current.value.status === 'failed') issues.push(description(current?.event ?? event));
  }
  const instant = date(startedAt);
  const timing: ReportModel['timing'] = [
    ['Report ID', run], ['Start', clocks(startedAt)], ['End', clocks(endedAt)], ['Duration', elapsed(startedAt, endedAt, end?.data?.durationMs)],
    ['Run count', String(runs.size)], ['Failed passes', [...failures].join(', ') || 'None'],
    ['Target bases', [...bases].join(' → ') || missing],
  ];
  if (shift) {
    timing.splice(3, 0, ['Planned end', clocks(start?.data?.plannedEnd)]);
    timing.push(['Continuity', interrupted ? 'Interrupted — resumed after a stop' : end ? 'No interruption recorded' : 'Shift end not recorded']);
    let drops = 0;
    let waitedMs = 0;
    let waitingSince: number | undefined;
    for (const event of events) {
      if (event.kind === 'network.waiting') {
        drops++;
        waitingSince = Date.parse(event.ts);
      } else if (event.kind === 'network.restored' && waitingSince !== undefined) {
        if (typeof event.data?.waitedMs === 'number') waitedMs += event.data.waitedMs;
        waitingSince = undefined;
      }
    }
    if (waitingSince !== undefined) waitedMs += Math.max(0, Date.parse(end?.ts ?? events.at(-1)?.ts ?? '') - waitingSince);
    timing.push(['Network', `${percent(waitedMs / 60_000)} min waited · ${drops} ${drops === 1 ? 'drop' : 'drops'}`]);
  }
  return {
    id: run, title: instant ? `Noctis · night of ${dateFormat.format(instant)}` : 'Noctis · Morning Report', timing,
    functionsChecked: kept.length + held.length + pending.length + observed.size, kept, held, pending,
    incomplete: [...observed], noTarget, maintenance, issues, reproduce: command,
    footer: [ ['Noctis main gate', string(metadata?.gateStatus) ?? missing], ['Gate SHA', string(metadata?.gateSha) ?? missing],
      ['Workflow version', string(metadata?.workflowVersion) ?? missing], ['Tirion version', string(metadata?.tirionVersion) ?? missing],
      ['Omega version', string(metadata?.omegaVersion) ?? missing], ['Model', string(metadata?.model) ?? missing] ],
  };
}
