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
const decision = z.object({ targetId: z.string().optional(), target: target.nullable(), outcome: z.enum(['kept', 'held']),
  plain: z.string(), reason: z.string(), before: counts.nullish(), after: counts.nullish(), attempts: count.optional(),
  coverage: coverage.nullish(), sonar: status.nullish(), branch: z.string().nullish(), sha: z.string().nullish(),
  testFile: z.string().nullish(), firstSurvivors: z.array(survivor).default([]) });
const recheck = z.object({ status, coverage: coverage.nullable(), detail: z.string() });

type Decision = z.infer<typeof decision>;
type Recheck = z.infer<typeof recheck>;
type RecordedDecision = { event: Event; value: Decision };
type Link = { text: string; href: string | null };
type Held = { target: string; plain: string; reason: string; base: string };
type Mutant = { line: number; original: string; replacement: string; retry: string };
export type Kept = {
  target: string; base: string; selection: string; mutation: string; coverage: string; attempts: string;
  sonar: Link; branch: Link; mutants: Mutant[];
};
export const keptColumns = ['Target', 'Base SHA', 'Why Sonar picked it', 'Mutants caught', 'Coverage', 'Tirion attempts', 'Sonar', 'Branch'] as const;
export type ReportModel = {
  id: string; title: string; timing: [label: string, value: string][];
  functionsChecked: number; kept: Kept[]; held: Held[]; incomplete: string[]; noTarget: string[];
  maintenance: string[]; issues: string[]; footer: [label: string, value: string][]; reproduce: string | null;
};

const missing = 'Not recorded';

export function safeHref(href: string | null): href is string {
  return href !== null && href === href.trim() &&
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

function branchLink(fork: string | null, branch: string | null | undefined): Link {
  // Match the configured GitHub fork format; never copy a log URL into an href.
  const github = fork?.match(/^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)$/);
  const repo = github?.[2]?.replace(/\.git$/, '');
  const parts = branch?.split('/');
  const href = github && repo && repo !== '.' && repo !== '..' && parts?.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
    ? `https://github.com/${github[1]}/${repo}/tree/${parts.join('/')}` : null;
  return { text: branch ?? missing, href };
}

function caught(value: Decision['before']): string {
  return value ? `${value.killed + value.timeout}/${value.eligible}` : missing;
}

const percent = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format;

function keptRow(value: Decision, fork: string | null, project: string | null, latest: Recheck | undefined): Kept {
  const current = latest ? latest.coverage : value.coverage;
  const sonar = latest?.status ?? value.sonar;
  const query = project && value.branch && sonar && sonar !== 'local'
    ? new URLSearchParams({ id: project, branch: value.branch }).toString() : null;
  return {
    target: targetName(value), base: value.target?.baseSha ?? missing,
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
  const rechecks = new Map<string, { event: Event; value: Recheck }>();
  const noTarget: string[] = [];
  const observed = new Set<string>();
  const maintenance: string[] = [];
  const issues: string[] = [];
  const pending = new Map<string, Event>();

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
      maintenance.push(description(event));
      const parsed = recheck.safeParse(event.data);
      if (targetId && parsed.success) rechecks.set(targetId, { event, value: parsed.data });
    } else if (kind.startsWith('maintenance.')) {
      maintenance.push(description(event));
      const alert = maintenanceAlert(event);
      if (alert) issues.push(alert);
    } else {
      if (event.target) observed.add(event.target);
      if (kind === 'sonar.pending' && targetId) pending.set(targetId, event);
      if (isIssue(kind)) issues.push(description(event));
    }
  }

  const kept: Kept[] = [];
  const held: Held[] = [];
  const bases = new Set<string>();
  let command: string | null = null;
  for (const [targetId, { event, value }] of decisions) {
    const recorded = rechecks.get(targetId);
    const latest = value.sonar === 'pending' && recorded && Date.parse(recorded.event.ts) >= Date.parse(event.ts) ? recorded.value : undefined;
    if (value.outcome === 'kept') {
      kept.push(keptRow(value, fork, project, latest));
      command ??= reproduce(value);
    } else {
      held.push({ target: targetName(value), plain: value.plain, reason: value.reason, base: value.target?.baseSha ?? missing });
    }
    if (value.target?.baseSha) bases.add(value.target.baseSha);
    if ((latest?.status ?? value.sonar) === 'pending') {
      issues.push(`${targetName(value)} — Sonar pending${latest?.detail ? `: ${latest.detail}` : ''}`);
    } else if (latest?.status === 'failed') {
      issues.push(`${targetName(value)} — Sonar recheck failed${latest.detail ? `: ${latest.detail}` : ''}`);
    }
    pending.delete(targetId);
    observed.delete(targetId);
  }
  for (const [targetId, event] of pending) {
    const current = rechecks.get(targetId);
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
  }
  return {
    id: run, title: instant ? `Noctis · night of ${dateFormat.format(instant)}` : 'Noctis · Morning Report', timing,
    functionsChecked: kept.length + held.length + observed.size, kept, held,
    incomplete: [...observed], noTarget, maintenance, issues, reproduce: command,
    footer: [ ['Noctis main gate', string(metadata?.gateStatus) ?? missing], ['Gate SHA', string(metadata?.gateSha) ?? missing],
      ['Workflow version', string(metadata?.workflowVersion) ?? missing], ['Tirion version', string(metadata?.tirionVersion) ?? missing],
      ['Omega version', string(metadata?.omegaVersion) ?? missing], ['Model', string(metadata?.model) ?? missing] ],
  };
}
