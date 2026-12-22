import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Event } from '../src/log/events.ts';
import { collectReport } from '../src/report/model.ts';
import { renderHtml } from '../src/report/html.ts';
import { renderMarkdown } from '../src/report/markdown.ts';

let directory: string;
const shift = 'night1';
const fork = 'https://github.com/noctis/fixture.git';
const metadata = { gateStatus: 'OK', gateSha: 'deadbeef', sonarProjectKey: 'entry', targetSonarProjectKey: 'fork:key',
  workflowVersion: 'bw-1', tirionVersion: '1.2', omegaVersion: '1.9.0', model: 'gemini', forkUrl: fork };
const ts = (at: string) => `2026-12-${at.length === 5 ? `21T${at}:00` : at}.000Z`;
type Line = [at: string, kind: string, data?: Event['data'], target?: string];

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'noctis-report-test-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function log(run: string, lines: Line[], shiftId = shift) {
  const body = lines.map(([at, kind, data, target], i) => JSON.stringify({
    ts: ts(at), kind, run, shift: shiftId, seq: i + 1, data, target,
  })).join('\n');
  // The trailing partial line is ignored by the real event reader.
  await writeFile(join(directory, `${run}.jsonl`), `${body}\n{"kind":`);
}

function kept(id: string, extra: Event['data'] = {}) {
  return {
    targetId: id, target: { file: 'src/range.ts', functionName: 'parseRange', baseSha: 'abc0001',
      sonar: { uncoveredLines: 31, cognitiveComplexity: 18 } },
    outcome: 'kept', reason: 'improved', plain: 'Kept based on mutation evidence.',
    before: { killed: 4, timeout: 1, eligible: 19 }, after: { killed: 17, timeout: 1, eligible: 19 },
    attempts: 2, coverage: null, sonar: 'pending', branch: `noctis/${id}`, sha: 'abc1234', testFile: "test/range's.test.ts",
    firstSurvivors: [{ line: 41, original: 'a < b', replacement: 'a <= b', caughtByRetry: true },
      { line: 42, original: 'return 1', replacement: 'return 0', caughtByRetry: false }], ...extra,
  };
}

it('reports a resumed shift with distinct targets, failed passes, maintenance and the latest Sonar evidence', async () => {
  await log('shift', [
    ['21T22:59:30', 'shift.started', { startedAt: ts('22:59'), plannedEnd: ts('22T06:00:00'), wat: '21 Dec local' }],
    ['22:59', 'shift.metadata', { gateStatus: 'IN PROGRESS' }], ['23:00', 'shift.pass', { pass: 'p01' }],
    ['23:12', 'shift.resumed', { continuous: false }], ['23:18', 'shift.pass', { pass: 'p02' }],
    ['23:20', 'pass.failed', { pass: 'p02', message: 'Could not read candidates' }],
    ['23:25', 'shift.pass', { pass: 'p03' }],
    ['23:29', 'sonar.rechecked', { status: 'pending', coverage: null, detail: 'Still queued' }, 't-one'],
    ['23:50', 'sonar.rechecked', { status: 'verified', coverage: { source: 'sonar', main: 71.2, branch: 74.9 }, detail: 'Same SHA' }, 't-one'],
    ['23:51', 'maintenance.tests', { result: 'tests_flaky', repeats: 3 }, 't-one'],
    ['23:52', 'maintenance.refresh', { changes: 0 }], ['23:53', 'maintenance.error', { status: 'failed' }],
    ['22T05:59:30', 'shift.metadata', metadata],
    ['22T06:00:01', 'shift.ended', { endedAt: ts('22T06:00:00') }],
  ]);
  await log('p01', [
    ['23:00', 'pass.started'], ['23:03', 'decision', kept('t-one', { attempts: 1 }), 't-one'], ['23:04', 'resume.started'],
    ['23:05', 'reconcile', { reason: 'resume_from_checkpoint' }], ['23:06', 'sonar.pending', { detail: 'Queued' }, 't-one'],
    ['23:08', 'decision', kept('t-one'), 't-one'],
    ['23:09', 'decision', { ...kept('t-two'), target: { file: 'src/date.ts', functionName: 'today', baseSha: 'abc0002' },
      outcome: 'held', plain: 'Held: depends on the clock.', reason: 'tests_flaky', sonar: null }, 't-two'],
    ['23:10', 'pass.ended'],
  ]);
  await log('p02', [['23:19', 'step.completed', undefined, 't-interrupted'], ['23:20', 'step.failed', { message: 'Tool failed' }]]);
  await log('p03', [
    ['23:25', 'pass.started'], ['23:26', 'decision', kept('t-one', { attempts: 9 })],
    ['23:26', 'decision', { targetId: 'scout-no-choice', target: null, outcome: 'held', reason: 'declined_by_scout', plain: 'Scout found no target.' }, 'scout-no-choice'],
    ['23:27', 'model.rate_limited', { status: 429 }], ['23:28', 'pass.ended'],
  ]);
  await log('foreign', [['23:00', 'decision', kept('t-foreign')]], 'other-night');
  const report = await collectReport(directory, shift);
  expect(report.functionsChecked).toBe(3);
  expect(report.incomplete).toEqual(['t-interrupted']);
  expect(report.kept).toHaveLength(1);
  expect(report.held).toHaveLength(1);
  expect(report.reproduce).toBe("git switch --detach abc1234 && npx vitest run './test/range'\\''s.test.ts'");
  expect(report.issues.join('\n')).toMatch(/Late flakiness:.*tests_flaky/);
  expect(report.issues.join('\n')).not.toContain('Sonar pending');
  expect(report.timing).toEqual(expect.arrayContaining([['Duration', '7h 1m 0s'], ['Run count', '3'], ['Failed passes', 'p02'],
    ['Target bases', 'abc0001 → abc0002'], ['Continuity', 'Interrupted — resumed after a stop']]));
  const markdown = renderMarkdown(report);
  const html = renderHtml(report);
  expect(markdown.split('## Held for daylight')[0]).toMatchInlineSnapshot(`
    "# Noctis · night of Mon 21 Dec

    - **Report ID:** night1
    - **Start:** 2026-12-21T23:59:00.000+01:00 WAT / 2026-12-21T22:59:00.000Z UTC
    - **End:** 2026-12-22T07:00:00.000+01:00 WAT / 2026-12-22T06:00:00.000Z UTC
    - **Planned end:** 2026-12-22T07:00:00.000+01:00 WAT / 2026-12-22T06:00:00.000Z UTC
    - **Duration:** 7h 1m 0s
    - **Run count:** 3
    - **Failed passes:** p02
    - **Target bases:** abc0001 → abc0002
    - **Continuity:** Interrupted — resumed after a stop
    - **Network:** 0 min waited · 0 drops

    - **Functions checked:** 3
    - **Tests kept:** 1
    - **Held for daylight:** 1
    - **Pending:** 0

    ## Kept

    | Target | Base SHA | Why Sonar picked it | Mutants caught | Coverage | Tirion attempts | Sonar | Branch |
    | --- | --- | --- | --- | --- | --- | --- | --- |
    | src/range.ts › parseRange | abc0001 | 31 uncovered lines; complexity 18 | 5/19 → 18/19 | 71.2% → 74.9% &#40;sonar&#41; | 2 | [verified](<https://sonarcloud.io/dashboard?id=fork%3Akey&branch=noctis%2Ft-one>) | [noctis/t-one](<https://github.com/noctis/fixture/tree/noctis/t-one>) |

    **First missed mutants — src/range.ts › parseRange**

    - Line 41: a &#60; b → a &#60;= b — Caught by retry
    - Line 42: return 1 → return 0 — Not caught by retry

    "
  `);
  expect(html.match(/<tbody>\n(.*)\n<\/tbody>/)?.[1]).toMatchInlineSnapshot(`"<tr><th scope="row">src/range.ts › parseRange<details><summary>First missed mutants</summary><ul><li>Line 41: <code>a &#60; b</code> → <code>a &#60;= b</code> — Caught by retry</li><li>Line 42: <code>return 1</code> → <code>return 0</code> — Not caught by retry</li></ul></details></th><td>abc0001</td><td>31 uncovered lines; complexity 18</td><td>5/19 → 18/19</td><td>71.2% → 74.9% (sonar)</td><td>2</td><td><a href="https://sonarcloud.io/dashboard?id=fork%3Akey&#38;branch=noctis%2Ft-one">verified</a></td><td><a href="https://github.com/noctis/fixture/tree/noctis/t-one">noctis/t-one</a></td></tr>"`);
  for (const output of [markdown, html]) {
    for (const content of ['2026-12-22T07:00:00.000+01:00 WAT', '2026-12-22T06:00:00.000Z UTC', 'Scout found no target.',
      'Held: depends on the clock.', 'Late flakiness:', 'deadbeef', 'gemini', 'git switch --detach abc1234']) {
      expect(output).toContain(content);
    }
  }
  expect([...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1])).toEqual([
    'https://sonarcloud.io/dashboard?id=fork%3Akey&#38;branch=noctis%2Ft-one', 'https://github.com/noctis/fixture/tree/noctis/t-one',
  ]);
  expect(html).not.toMatch(/<script|<link|@import|url\(/i);
});

it('limits an individual pass report to the selected log and parent metadata', async () => {
  await log('shift', [['22:00', 'shift.started'], ['22:01', 'shift.metadata', metadata], ['22:07', 'pass.failed', { pass: 'p01' }]]);
  await log('p01', [['22:02', 'pass.started'], ['22:05', 'decision', kept('pending')]]);
  await writeFile(join(directory, 'p02.jsonl'), 'unreadable other pass\n');
  const report = await collectReport(directory, shift, undefined, 'p01');
  expect(report.id).toBe('p01');
  expect(report.functionsChecked).toBe(1);
  expect(report.timing).toContainEqual(['Failed passes', 'p01']);
  expect(report.footer).toContainEqual(['Noctis main gate', 'OK']);
  expect(report.issues).toContain('src/range.ts › parseRange — Sonar pending');
});

it('preserves unresolved, failed and local coverage evidence without fabricating counts or results', async () => {
  await log('shift', [['23:20', 'shift.started'], ['23:35', 'sonar.rechecked', { status: 'failed', coverage: null, detail: 'Coverage did not improve' }, 'failed'],
    ['23:36', 'sonar.rechecked', { status: 'pending', coverage: null, detail: 'Still queued' }, 'pending'],
    ['23:37', 'sonar.rechecked', { status: 'verified', coverage: null, detail: 'Checked' }, 'old'],
    ['23:38', 'shift.ended']]);
  await log('p01', [['23:10', 'sonar.pending', undefined, 'orphan'], ['23:11', 'sonar.pending', undefined, 'old'], ['23:12', 'decision', { invalid: true }],
    ['23:30', 'decision', kept('local', { sonar: 'local', coverage: { source: 'local-coverage', main: 0, branch: 3 }, branch: null })],
    ['23:31', 'decision', kept('failed')], ['23:32', 'decision', kept('pending')],
    ['23:33', 'decision', { target: { file: 'x.ts', functionName: 'x' }, outcome: 'kept', plain: '', reason: 'improved' }, 'minimal']]);
  const report = await collectReport(directory, shift, fork);
  expect(report.timing).toContainEqual(['Continuity', 'No interruption recorded']);
  expect(report.kept.map((row) => [row.sonar.text, row.coverage])).toEqual([
    ['local', '0% → 3% (local-coverage)'], ['failed', 'Not recorded'], ['pending', 'Not recorded'], ['Not recorded', 'Not recorded'],
  ]);
  expect(report.issues).toContain('src/range.ts › parseRange — Sonar recheck failed: Coverage did not improve');
  expect(report.issues).toContain('src/range.ts › parseRange — Sonar pending: Still queued');
  expect(report.issues).toContain('2026-12-21T23:10:00.000Z · p01 / orphan · sonar.pending');
  expect(report.issues.join('\n')).not.toContain('old');
});

function pull(number: number, url = `https://github.com/noctis/fixture/pull/${number}`) {
  return { number, url, headSha: 'abc1234' };
}

it('reports PR gate evidence and moves only pending PR decisions on terminal rechecks', async () => {
  const verifying = { status: 'pending', conditions: [] };
  const passed = { status: 'verified', analysisId: 'analysis-green', conditions: [
    { metricKey: 'new_duplicated_lines_density', status: 'OK', actualValue: '0.2', errorThreshold: '3', comparator: 'GT' },
  ] };
  const failed = { status: 'failed', conditions: [
    { metricKey: 'new_coverage', status: 'ERROR', actualValue: '71.1', errorThreshold: '80', comparator: 'LT' },
  ] };
  function prDecision(id: string, number: number, extra: Event['data'] = {}) {
    return kept(id, { target: { file: `src/${id}.ts`, functionName: id }, outcome: 'pending',
      plain: 'Waiting for Sonar.', reason: 'sonar_gate_pending', pullRequest: pull(number), prGate: verifying, ...extra });
  }
  await log('shift', [
    ['22:00', 'shift.started'], ['22:01', 'shift.metadata', metadata],
    ['22:02', 'sonar.rechecked', { status: 'verified', coverage: null, detail: 'Before decision', prGate: passed }, 'waiting'],
    ['22:08', 'sonar.rechecked', { status: 'pending', coverage: null, detail: 'Still queued',
      prGate: { ...verifying, conditions: [{ metricKey: 'new_security_rating', status: 'NO_VALUE' }] } }, 'waiting'],
    ['22:09', 'sonar.rechecked', { status: 'verified', coverage: null, detail: 'Gate passed', prGate: passed }, 'green'],
    ['22:10', 'sonar.rechecked', { status: 'failed', coverage: null, detail: 'Quality gate rejected this PR', prGate: failed }, 'red'],
    ['22:11', 'sonar.rechecked', { status: 'pending', coverage: null, detail: 'Another check queued', prGate: verifying }, 'green'],
    ['22:12', 'sonar.rechecked', { status: 'verified', coverage: null, detail: 'A later check passed', prGate: passed }, 'already-held'],
    ['22:13', 'sonar.rechecked', { status: 'verified', coverage: null, detail: 'Legacy recheck without PR gate data' }, 'legacy-check'],
    ['22:14', 'sonar.rechecked', { status: 'verified', coverage: null, detail: 'No PR was opened' }, 'without-pr'],
  ]);
  await log('p01', [
    ['22:03', 'decision', prDecision('waiting', 11)], ['22:04', 'decision', prDecision('green', 12)],
    ['22:05', 'decision', prDecision('red', 13)], ['22:06', 'decision', prDecision('already-held', 14,
      { outcome: 'held', plain: 'Held: Sonar gate failed.', reason: 'sonar_gate_failed', prGate: failed })],
    ['22:06', 'decision', prDecision('legacy-check', 16)],
    ['22:07', 'pull_request.opened', { pullRequest: pull(15) }, 'only-opened'],
    ['22:07', 'decision', kept('without-pr', { outcome: 'pending' })],
  ]);
  const report = await collectReport(directory, shift);
  expect(report.functionsChecked).toBe(7);
  expect(report.incomplete).toEqual([]);
  expect(report.kept.map((row) => row.pullRequest?.text)).toEqual(['PR #12', 'PR #16']);
  expect(report.held.map((row) => row.pullRequest?.text)).toEqual(['PR #13', 'PR #14']);
  expect(report.pending.map((row) => row.pullRequest?.text)).toEqual(['PR #11', undefined, 'PR #15']);
  expect(report.held[0]).toMatchObject({ plain: 'Quality gate rejected this PR', reason: 'sonar_gate_failed' });
  expect(report.issues.join('\n')).not.toContain('green — Sonar pending');
  for (const output of [renderHtml(report), renderMarkdown(report)]) {
    for (const content of ['Sonar gate: Verified', 'Sonar gate: Failed', 'Sonar gate: Pending', 'Sonar gate: Not recorded',
      'actual: 0.2', 'error threshold: &#62; 3', 'actual: 71.1', 'error threshold: &#60; 80',
      'Not evaluated', 'Pull request opened; no decision was recorded.']) {
      expect(output).toContain(content);
    }
    for (const number of [11, 12, 13, 14, 15, 16]) expect(output).toContain(pull(number).url);
  }
  expect(renderMarkdown(report)).toContain('- **Pending:** 3');
  expect(renderHtml(report)).toContain('<dt>Pending</dt><dd>3</dd>');
  const pass = await collectReport(directory, shift, undefined, 'p01');
  expect(pass.kept.map((row) => row.target)).toEqual(['src/green.ts › green', 'src/legacy-check.ts › legacy-check']);
});

it('only links canonical PR URLs in the target fork and escapes gate evidence in both formats', async () => {
  const crafted = '<script> | [external](https://evil.invalid) www.evil.invalid\n# title';
  const urls = ['https://evil.invalid/noctis/fixture/pull/1', 'https://github.com.evil.invalid/noctis/fixture/pull/2',
    'https://github.com/other/fixture/pull/3', 'https://github.com/noctis/fixture/pull/42',
    'https://github.com/noctis/fixture/pull/5?redirect=https://evil.invalid'];
  await log('solo', [
    ['22:00', 'pass.started'], ['22:01', 'shift.metadata', metadata],
    ...urls.map((url, index): Line => ['22:02', 'decision', kept(`unsafe-${index}`, {
      outcome: 'pending', branch: null, pullRequest: pull(index + 1, url), prGate: { status: 'pending', conditions: [
        { metricKey: crafted, status: 'ERROR', actualValue: crafted },
      ] },
    })]),
  ], 'solo');
  const report = await collectReport(directory, 'solo');
  expect(report.pending.map((row) => row.pullRequest?.href)).toEqual(urls.map(() => null));
  const html = renderHtml(report);
  const markdown = renderMarkdown(report);
  expect(html).not.toMatch(/href=|<script/i);
  expect(markdown).not.toMatch(/<script|\]\(https:\/\/evil|www\.evil|^# title/m);
  expect(html).toContain('&#60;script&#62;');
  expect(markdown).toContain('&#60;script&#62; &#124;');
});

it('escapes report metadata, table cells, mutants, errors and Markdown autolinks', async () => {
  const markup = '<script>alert(1)</script>';
  const crafted = `${markup} | [external](https://evil.invalid) www.evil.invalid inbox@evil.invalid\n# title`;
  await log('solo', [
    ['22:00', 'pass.started'], ['22:01', 'shift.metadata', { ...metadata, model: crafted,
      targetSonarProjectKey: '', sonarProjectKey: '', forkUrl: 'javascript:alert(1)' }],
    ['22:02', 'decision', kept('unsafe', { target: { file: crafted, functionName: '`name`' }, branch: 'noctis/../bad',
      firstSurvivors: [{ line: 9, original: crafted, replacement: markup, caughtByRetry: false }], testFile: 'test/file\n# injected' })],
    ['22:03', 'error', { message: crafted }], ['22:04', 'pass.ended'],
  ], 'solo');
  const report = await collectReport(directory, 'solo');
  const markdown = renderMarkdown(report);
  const html = renderHtml(report);
  expect(report.reproduce).toBeNull();
  expect(html).not.toMatch(/<script|href=/i);
  expect(html).toContain('&#60;script&#62;');
  expect(markdown).not.toMatch(/<script|\]\(https:\/\/evil|www\.evil|inbox@evil|^# title/m);
  expect(markdown).toContain('&#60;script&#62;');
  expect(markdown).toContain('&#124;');
});

it('reports empty standalone runs and unfinished shifts without inventing endpoints', async () => {
  await log('solo', [
    ['22:00', 'pass.started'], ['22:01', 'shift.metadata', { ...metadata, gateStatus: 'unavailable', gateSha: null }],
    ['22:02', 'decision', { target: null, plain: 'Scout declined.', reason: 'declined_by_scout', outcome: 'held' }],
  ], 'solo');
  await log('shift', [['22:00', 'shift.started', { plannedEnd: 'bad input' }]]);
  const solo = await collectReport(directory, 'solo');
  expect(solo.functionsChecked).toBe(0);
  expect(solo.timing).toContainEqual(['End', 'Not recorded']);
  expect(solo.footer).toContainEqual(['Noctis main gate', 'unavailable']);
  for (const output of [renderMarkdown(solo), renderHtml(solo)]) {
    expect(output).toContain('Nothing went wrong.');
    expect(output).toContain('No tests kept.');
  }
  const unfinished = await collectReport(directory, shift);
  expect(unfinished.timing).toContainEqual(['Planned end', 'Not recorded']);
  expect(unfinished.timing).toContainEqual(['Continuity', 'Shift end not recorded']);
  expect((await collectReport(directory, 'no-such-report')).title).toBe('Noctis · Morning Report');
});
