import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const input = new URL('../runs/night2/', import.meta.url);
const page = new URL('../docs/morning/index.html', import.meta.url);
const read = (file) => readFileSync(new URL(file, input), 'utf8').trimEnd().split('\n').map(JSON.parse);
const shift = read('shift.jsonl');
const passes = readdirSync(input).filter((name) => /^night2-p\d+\.jsonl$/.test(name)).sort().map(read);
const decisions = passes.flatMap((events) => events.filter(({ kind, data }) => kind === 'decision' && data.target)
  .map(({ target, data }) => ({ ...data, events: events.filter((event) => event.target === target) })));
const kept = decisions.filter(({ outcome }) => outcome === 'kept');
const held = decisions.filter(({ outcome }) => outcome === 'held');
const pending = decisions.filter(({ outcome }) => outcome === 'pending');
const caught = ({ killed, timeout }) => killed + timeout;
const prPrefix = 'https://github.com/ELLA0VICTOR/vpype-js/pull/';
const counts = { before: 0, after: 0, eligible: 0 };
const prNumbers = new Set();

assert.equal(new Set(decisions.map(({ target }) => target.key)).size, decisions.length, 'Duplicate function decisions');
assert.deepEqual([decisions.length, kept.length, held.length, pending.length], [31, 21, 10, 0], 'Night2 decision totals changed');

const keptRows = kept.map(({ target, before, after, attempts, prGate, pullRequest, events }) => {
  const label = `${target.file}: ${target.functionName}`;
  const old = caught(before);
  const now = caught(after);
  const total = before.eligible;
  assert.ok([old, now, total].every(Number.isSafeInteger) && old >= 0 && old < now && now <= total, `${label}: invalid scores`);
  assert.equal(after.eligible, total, `${label}: before and after did not measure the same number of mistakes`);
  const measures = events.filter(({ kind }) => kind === 'mutation.result');
  assert.equal(measures[0].data.caughtIds.length, old, `${label}: baseline count mismatch`);
  assert.equal(new Set(measures.at(-1).data.caughtIds).size, now, `${label}: final count mismatch`);
  assert.ok(Number.isSafeInteger(attempts) && attempts > 0, `${label}: invalid Tirion attempts`);
  assert.equal(prGate.status, 'verified', `${label}: missing verified SonarQube gate`);
  const { number, url } = pullRequest;
  assert.ok(Number.isSafeInteger(number) && number > 0 && !prNumbers.has(number), `${label}: invalid or duplicate PR`);
  assert.equal(url, prPrefix + number, `${label}: unexpected PR URL`);
  prNumbers.add(number);
  counts.before += old;
  counts.after += now;
  counts.eligible += total;
  return { target, old, now, total, attempts, number, url };
}).sort((a, b) => (b.now - b.old) - (a.now - a.old) || a.number - b.number);

assert.deepEqual(counts, { before: 360, after: 619, eligible: 637 }, 'Night2 mutation totals changed');
const reasons = {
  no_improvement: 'No improvement',
  tirion_failed: 'Tirion stopped at a permission request',
  baseline_failed: 'Branch already existed',
};
for (const { reason, before, after, events } of held) {
  assert.ok(Object.hasOwn(reasons, reason), `Unknown hold reason: ${reason}`);
  if (reason === 'no_improvement') assert.equal(caught(before), caught(after), 'A no-gain result had a different score');
  if (reason === 'tirion_failed') assert.ok(events.some(({ kind, data }) =>
    kind === 'tirion.result' && /non-interactive prompt requested permission/i.test(data.summary)), 'Missing permission request evidence');
  if (reason === 'baseline_failed') assert.ok(events.some(({ kind, data }) =>
    kind === 'error' && /branch.*already exists/i.test(data.message)), 'Missing existing branch evidence');
}

const { id, startedAt } = shift.find(({ kind }) => kind === 'shift.started').data;
const { endedAt, passes: runCount } = shift.find(({ kind }) => kind === 'shift.ended').data;
const finished = shift.filter(({ kind }) => kind === 'shift.pass.completed');
const failures = shift.filter(({ kind }) => kind === 'pass.failed');
assert.equal(runCount, passes.length, 'Pass file count differs from the shift total');
assert.equal(runCount, finished.length + failures.length, 'Missing completed or failed passes');
const lastNew = finished.findLast(({ data }) => data.considered > 0);
const later = finished.filter(({ seq }) => seq > lastNew.seq);
const keptIds = new Set(kept.map(({ targetId }) => targetId));
assert.ok(later.length > 0, 'No maintenance passes found');
const passNumber = ({ data }) => Number(data.pass.split('-p').at(-1));
const repeats = new Set();
let unreliable = 0;
for (const [index, pass] of later.entries()) {
  const opened = shift.find(({ kind, data }) => kind === 'shift.pass' && data.pass === pass.data.pass);
  const checks = shift.filter(({ kind, seq }) => kind === 'maintenance.tests' && opened.seq < seq && seq < pass.seq);
  assert.equal(passNumber(pass), passNumber(lastNew) + index + 1, 'Nonconsecutive maintenance passes');
  assert.deepEqual(new Set(checks.map(({ target }) => target)), keptIds, 'A pass did not recheck all kept tests');
  assert.equal(checks.length, kept.length, 'Duplicate or missing rechecks');
  assert.equal(pass.data.considered, 0, 'Unexpected new work during repeat checks');
  for (const { data } of checks) {
    if (data.result !== 'passed') unreliable++;
    repeats.add(data.repeats);
  }
}
assert.deepEqual([...repeats], [3], 'Unexpected repeat count');
const [repeatCount] = repeats;
const waits = shift.filter(({ kind }) => kind === 'network.waiting');
const recoveries = shift.filter(({ kind }) => kind === 'network.restored');
assert.equal(recoveries.length, waits.length, 'Unpaired network waits');
assert.ok(waits.length > 0 && waits.every(({ data }) => data.hosts.length === 1 && data.hosts[0] === 'sonarcloud.io'));
const waitMinutes = Math.round(recoveries.reduce((sum, { data }) => sum + data.waitedMs, 0) / 60_000);
const timeZone = 'Africa/Lagos';
const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });
const date = new Intl.DateTimeFormat('en-GB', { timeZone, dateStyle: 'long' });
const localTime = (stamp) => clock.format(new Date(stamp));
// Use the recorded wall-clock endpoints; report.md uses the monotonic duration instead.
const seconds = Math.floor((Date.parse(endedAt) - Date.parse(startedAt)) / 1000);
const duration = `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
const metadata = shift.findLast(({ kind }) => kind === 'shift.metadata').data;
const runDetails = [
  ['Model', metadata.model],
  ['Tirion version', metadata.tirionVersion],
  ['Omega version', metadata.omegaVersion],
  ['Workflow version', metadata.workflowVersion],
  ['Noctis commit', metadata.gateSha],
].filter(([, value]) => value);

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const column = (label, html, { heading = false, numeric = false } = {}) => {
  const tag = heading ? 'th' : 'td';
  return `<${tag}${heading ? ' scope="row" role="rowheader"' : ' role="cell"'}${numeric ? ' class="number"' : ''}><span class="mobile-label" aria-hidden="true">${label}</span><span>${html}</span></${tag}>`;
};
const table = (id, columns, rows) => `<table id="${id}" class="results" role="table" aria-labelledby="${id}-title">
      <thead role="rowgroup"><tr role="row">${columns.map(([label, numeric]) => `<th scope="col" role="columnheader"${numeric ? ' class="number"' : ''}>${label}</th>`).join('')}</tr></thead>
      <tbody role="rowgroup">
        ${rows.map((cells) => `<tr role="row">${cells.map((html, index) => column(columns[index][0], html, { heading: index === 0, numeric: columns[index][1] })).join('')}</tr>`).join('\n        ')}
      </tbody>
    </table>`;
const summary = [
  ['Functions checked', decisions.length], ['Tests kept', kept.length], ['Held', held.length], ['Pending', pending.length],
  ['Planted mistakes caught before', `${counts.before} of ${counts.eligible}`],
  ['Planted mistakes caught after', `${counts.after} of ${counts.eligible}`],
  ['Passes', runCount], ['Failed passes', failures.length],
];
const original = '../../runs/night2/report.html';
const repo = 'https://github.com/ELLA0VICTOR/noctis';

const html = `<!doctype html>
<!-- Generated by scripts/morning-page.mjs from runs/night2/. Do not edit by hand. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Noctis Morning Report</title>
<style>
  :root { color-scheme: dark; --bg: #0B0B0C; --text: #e8e8eb; --muted: #b9bac1; --line: #414147; --link: #aec4df; }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 1rem/1.5 system-ui, sans-serif; }
  main { width: min(100% - 2rem, 66rem); margin: 1.75rem auto 2.5rem; }
  h1, h2, p { margin: 0; }
  h1 { font-size: 1.5rem; line-height: 1.3; }
  h2 { margin-bottom: .5rem; font-size: 1.125rem; }
  p { margin-top: .45rem; }
  .note { font-size: .9rem; color: var(--muted); }
  section { margin-top: 1.4rem; }
  table { width: 100%; border-collapse: collapse; font-size: .925rem; }
  .summary, .versions { max-width: 36rem; }
  thead { border-block: 1px solid var(--line); }
  th, td { padding: .32rem .55rem; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
  tbody tr { border-bottom: 1px solid var(--line); }
  tbody th { font-weight: 500; }
  .number { text-align: right; white-space: nowrap; }
  td.number { font-variant-numeric: tabular-nums; }
  a { color: var(--link); text-underline-offset: .15em; }
  a:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
  code { font: inherit; overflow-wrap: anywhere; }
  .mobile-label { display: none; }
  .links a { display: inline-block; margin-right: 1rem; }
  @media screen and (max-width: 47rem) {
    main { margin-top: 1.15rem; }
    .results, .results tbody { display: block; }
    .results thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .results tr { display: grid; padding: .55rem 0; }
    .results tbody tr:first-child { border-top: 1px solid var(--line); }
    .results tbody th, .results td { display: grid; grid-template-columns: minmax(0, 8.1rem) minmax(0, 1fr); gap: .7rem; padding: .1rem 0; text-align: left; }
    .mobile-label { display: block; color: var(--muted); font-weight: 400; }
  }
  @page { margin: 13mm; }
  @media print {
    :root { color-scheme: light; --bg: #fff; --text: #000; --muted: #333; --line: #999; --link: #000; }
    body { font-size: 10pt; }
    main { width: auto; margin: 0; }
    section { margin-top: .8rem; }
    h1 { font-size: 15pt; }
    h2 { font-size: 11pt; break-after: avoid; }
    table, .note { font-size: 9pt; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td { padding: .15rem .35rem; }
    #kept { table-layout: fixed; }
    #kept th[scope="col"] { width: 11%; white-space: normal; }
    #kept th[scope="col"]:nth-child(1) { width: 21%; }
    #kept th[scope="col"]:nth-child(2) { width: 22%; }
    #kept th[scope="col"]:nth-child(6) { width: 14%; }
    #kept th[scope="col"]:nth-child(7) { width: 10%; }
    section:has(#held) { break-inside: avoid; }
  }
</style>
</head>
<body>
<main>
  <header>
    <h1>Noctis Morning Report</h1>
    <p>Run ${escape(id)}, ${date.format(new Date(startedAt))}, ${localTime(startedAt)} to ${localTime(endedAt)} WAT, ${duration}.</p>
    <p class="note">Formatted after the run from the original log. No values were changed. <a href="${original}">Original report</a></p>
  </header>
  <section aria-labelledby="summary-title">
    <h2 id="summary-title">Summary</h2>
    <table id="summary" class="summary" aria-labelledby="summary-title"><tbody>
      ${summary.map(([label, value]) => `<tr><th scope="row">${label}</th><td class="number">${value}</td></tr>`).join('\n      ')}
    </tbody></table>
    <p>A planted mistake is a temporary code change; it counts as caught if a test fails or times out.</p>
  </section>
  <section aria-labelledby="kept-title">
    <h2 id="kept-title">Kept</h2>
    ${table('kept', [['Function'], ['File'], ['Caught before', true], ['Caught after', true], ['Tirion attempts', true], ['SonarQube result'], ['Pull request']],
      keptRows.map(({ target, old, now, total, attempts, number, url }) => [
        escape(target.functionName), escape(target.file), `${old}/${total}`, `${now}/${total}`, attempts, 'Verified', `<a href="${url}">#${number}</a>`,
      ]))}
  </section>
  <section aria-labelledby="held-title">
    <h2 id="held-title">Held</h2>
    ${table('held', [['Function'], ['File'], ['Reason']], held.map(({ target, reason }) => [
      escape(target.functionName), escape(target.file), reasons[reason],
    ]))}
  </section>
  <section aria-labelledby="issues-title">
    <h2 id="issues-title">Issues during the run</h2>
    <p>${waits.length} SonarQube reachability checks failed, resulting in about ${waitMinutes} minutes of waiting. The check was changed after the run so an isolated SonarQube failure no longer pauses the whole shift.</p>
    <p>New work ran out at ${localTime(lastNew.ts)} WAT.</p>
  </section>
  <section aria-labelledby="repeat-title">
    <h2 id="repeat-title">Repeat checks</h2>
    <p>Passes ${passNumber(later[0])} to ${passNumber(later.at(-1))} re-ran each kept test ${repeatCount} times per pass. ${unreliable === 0 ? 'No unreliable test was found.' : `${unreliable} repeat checks did not pass.`}</p>
  </section>
  ${runDetails.length ? `<section aria-labelledby="details-title">
    <h2 id="details-title">Run details</h2>
    <table class="versions" aria-labelledby="details-title"><tbody>
      ${runDetails.map(([label, value]) => `<tr><th scope="row">${label}</th><td>${escape(value)}</td></tr>`).join('\n      ')}
    </tbody></table>
  </section>` : ''}
  <section aria-labelledby="links-title">
    <h2 id="links-title">Links</h2>
    <p class="links"><a href="${original}">Original report</a> <a href="${repo}/blob/main/runs/night2/shift.jsonl">Full log</a> <a href="${repo}">Repository</a></p>
    <p>Rebuild: <code>node scripts/morning-page.mjs</code></p>
  </section>
</main>
</body>
</html>
`;

if (process.argv.includes('--check')) {
  assert.equal(readFileSync(page, 'utf8'), html, 'Morning page is stale. Run node scripts/morning-page.mjs');
} else {
  writeFileSync(page, html);
}
