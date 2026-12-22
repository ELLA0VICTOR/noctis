import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const input = new URL('../runs/night2/', import.meta.url);
const output = new URL('../docs/morning/', import.meta.url);
const read = (file) => readFileSync(new URL(file, input), 'utf8').trimEnd().split('\n').map(JSON.parse);
const shift = read('shift.jsonl');
const passes = readdirSync(input).filter((name) => /^night2-p\d+\.jsonl$/.test(name)).sort().map(read);
const decisions = passes.flatMap((events) => events.filter(({ kind, data }) => kind === 'decision' && data.target)
  .map(({ target, data }) => ({ ...data, events: events.filter((event) => event.target === target) })));
const kept = decisions.filter(({ outcome }) => outcome === 'kept');
const held = decisions.filter(({ outcome }) => outcome === 'held');
const caught = ({ killed, timeout }) => killed + timeout;
const prPrefix = 'https://github.com/ELLA0VICTOR/vpype-js/pull/';
const counts = { before: 0, after: 0, eligible: 0 };
const prNumbers = new Set();

assert.equal(new Set(decisions.map(({ target }) => target.key)).size, decisions.length, 'Duplicate function decisions');
assert.deepEqual([decisions.length, kept.length, held.length], [31, 21, 10], 'Night2 decision totals changed');

const buildings = kept.map(({ target, before, after, pullRequest, prGate, events }) => {
  const name = target.functionName;
  const old = caught(before);
  const now = caught(after);
  const total = before.eligible;
  assert.ok([old, now, total].every(Number.isSafeInteger) && old >= 0 && old < now && now <= total, `${name}: invalid scores`);
  assert.equal(after.eligible, total, `${name}: before and after did not measure the same number of mistakes`);
  const measures = events.filter(({ kind }) => kind === 'mutation.result');
  const first = measures[0].data.caughtIds;
  const last = new Set(measures.at(-1).data.caughtIds);
  assert.equal(first.length, old, `${name}: baseline evidence mismatch`);
  assert.equal(last.size, now, `${name}: final evidence mismatch`);
  assert.ok(first.every((id) => last.has(id)), `${name}: cannot represent a lost catch as a blue window`);
  assert.equal(prGate.status, 'verified', `${name}: missing passing gate`);
  const { number, url } = pullRequest;
  assert.ok(Number.isSafeInteger(number) && number > 0 && !prNumbers.has(number), `${name}: invalid or duplicate PR`);
  assert.equal(url, prPrefix + number, `${name}: unexpected PR URL`);
  prNumbers.add(number);
  counts.before += old;
  counts.after += now;
  counts.eligible += total;
  return { name, old, now, total, number, url };
}).sort((a, b) => (b.now - b.old) - (a.now - a.old) || a.number - b.number);

assert.deepEqual(counts, { before: 360, after: 619, eligible: 637 }, 'Night2 window totals changed');
const added = counts.after - counts.before;
const missed = counts.eligible - counts.after;
const colors = ['old', 'new', 'missed'];
const cityCounts = { old: 0, new: 0, missed: 0 };
const group = Object.groupBy(held, ({ reason }) => reason);
const unchanged = group.no_improvement ?? [];
const prompts = group.tirion_failed ?? [];
const branch = group.baseline_failed ?? [];
assert.deepEqual([unchanged.length, prompts.length, branch.length], [6, 3, 1], 'Hold reasons changed');
assert.ok(unchanged.every(({ before, after }) => caught(before) === caught(after)), 'A no-gain result had a different score');
assert.ok(prompts.every(({ events }) => events.some(({ kind, data }) => kind === 'tirion.result' && /non-interactive prompt requested permission/i.test(data.summary))), 'Missing permission prompt evidence');
assert.ok(branch.every(({ events }) => events.some(({ kind, data }) => kind === 'error' && /branch.*already exists/i.test(data.message))), 'Missing existing branch evidence');

const start = shift.find(({ kind }) => kind === 'shift.started').data.startedAt;
const end = shift.find(({ kind }) => kind === 'shift.ended').data.endedAt;
const finished = shift.filter(({ kind }) => kind === 'shift.pass.completed');
const lastNew = finished.findLast(({ data }) => data.considered > 0);
const later = finished.filter(({ seq }) => seq > lastNew.seq);
const keptIds = new Set(kept.map(({ targetId }) => targetId));
assert.ok(later.length > 0, 'No maintenance passes found');
const reruns = new Set();
for (const pass of later) {
  const opened = shift.find(({ kind, data }) => kind === 'shift.pass' && data.pass === pass.data.pass);
  const checks = shift.filter(({ kind, seq }) => kind === 'maintenance.tests' && opened.seq < seq && seq < pass.seq);
  assert.deepEqual(new Set(checks.map(({ target }) => target)), keptIds, 'A pass did not recheck all kept tests');
  assert.equal(checks.length, kept.length, 'Duplicate or missing rechecks');
  assert.equal(pass.data.considered, 0, 'Unexpected new work in a maintenance pass');
  for (const { data } of checks) {
    assert.equal(data.result, 'passed', 'A maintenance test did not pass');
    reruns.add(data.repeats);
  }
}
assert.deepEqual([...reruns], [3], 'Unexpected repeat count');
const repeatCount = [...reruns][0];
const waits = shift.filter(({ kind }) => kind === 'network.waiting');
const recoveries = shift.filter(({ kind }) => kind === 'network.restored');
assert.equal(recoveries.length, waits.length, 'Unpaired network waits');
assert.ok(waits.length > 0 && waits.every(({ data }) => data.hosts.length === 1 && data.hosts[0] === 'sonarcloud.io'));
const waitMinutes = Math.round(recoveries.reduce((sum, { data }) => sum + data.waitedMs, 0) / 60_000);
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit' });
const localTime = (stamp) => clock.format(new Date(stamp));

const best = buildings[0];
assert.equal(best.name, 'viewboxTransform', 'The best save changed');
const example = kept.find(({ target }) => target.functionName === best.name);
const firstTry = example.events.find(({ kind, step }) => kind === 'mutation.result' && step === 'critic1');
const firstCount = firstTry.data.caughtIds.length;
const mistake = example.firstSurvivors.find(({ original, replacement, caughtByRetry }) =>
  original.includes('||') && replacement.includes('&&') && caughtByRetry);
assert.ok(mistake && firstCount < best.now, 'Missing evidence for the retry');

const e = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const score = ({ old, now, total }) => `${old} to ${now} of ${total} caught`;
const reviewLink = ({ url, name, number }) => `<a href="${url}" aria-label="Review ${e(name)}, pull request ${number}">Review #${number}</a>`;
const line = (building) => `<li><strong>${e(building.name)}</strong><span>${score(building)}</span>${reviewLink(building)}</li>`;
const listNames = (rows) => rows.map(({ target }) => e(target.functionName)).join(', ');

// Skyline coordinates are layout only. Each rect with a data-window is one logged mistake.
function tower(building) {
  const { old, now, total, number, name } = building;
  const columns = Math.min(10, Math.ceil(Math.sqrt(total)));
  const rows = Math.ceil(total / columns);
  const width = 12 + columns * 7;
  const height = Math.max(25, 12 + rows * 7);
  const left = (90 - width) / 2;
  const roof = 133 - height;
  const rectangles = Array.from({ length: total }, (_, index) => {
    const color = index < old ? 'old' : index < now ? 'new' : 'missed';
    cityCounts[color]++;
    return `<rect data-window="${color}" x="${left + 7 + (index % columns) * 7}" y="${roof + 7 + Math.floor(index / columns) * 7}" width="5" height="5"/>`;
  });
  assert.deepEqual(colors.map((color) => rectangles.filter((window) => window.startsWith(`<rect data-window="${color}"`)).length),
    [old, now - old, total - now], `${name}: wrong windows in building`);
  return `<li><a href="#building-${number}" aria-label="${e(name)}, ${score(building)}">
        <svg viewBox="0 0 90 134" aria-hidden="true" focusable="false"><rect class="facade" x="${left}" y="${roof}" width="${width}" height="${height}"/>
          ${rectangles.join('\n          ')}
        </svg><span aria-hidden="true">#${number}</span></a></li>`;
}
const skyline = buildings.map(tower).join('\n      ');
assert.deepEqual(cityCounts, { old: counts.before, new: added, missed }, 'Rendered city window totals changed');

const original = '../../runs/night2/report.html';
const log = 'https://github.com/ELLA0VICTOR/noctis/blob/main/runs/night2/shift.jsonl';
const repo = 'https://github.com/ELLA0VICTOR/noctis';
const featured = 5;
const html = `<!doctype html>
<!-- Generated by scripts/morning-page.mjs from runs/night2/. Do not edit by hand. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Noctis | The Morning Report</title>
<style>
  :root { color-scheme: dark; --bg: #0B0B0C; --paper: #f4f1ea; --muted: #bebbc5; --rule: #393941; --old: #A5CAFF; --new: #FFC46B; --missed: #37373D; }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--paper); font: 1rem/1.6 system-ui, sans-serif; }
  .wrap { width: min(100% - 2rem, 67rem); margin-inline: auto; }
  .mast { display: flex; justify-content: space-between; gap: .5rem 1rem; flex-wrap: wrap; padding-block: .85rem; border-bottom: 1px solid var(--rule); }
  .kicker { color: var(--new); font-size: .75rem; font-weight: 750; letter-spacing: .14em; text-transform: uppercase; }
  .mast span:last-child { color: var(--muted); }
  header { padding-block: clamp(1.6rem, 5vw, 3.4rem) 1.5rem; }
  h1, h2, p { margin: 0; }
  h1, h2 { font-family: Georgia, serif; font-weight: 400; line-height: 1.08; }
  h1 { font-size: clamp(2.6rem, 7vw, 5.7rem); letter-spacing: -.045em; }
  h2 { font-size: clamp(1.85rem, 5vw, 3.35rem); letter-spacing: -.035em; }
  h3 { margin: 0; font-size: 1.05rem; }
  .lead { margin-block: .8rem; max-width: 39em; font-size: clamp(1.12rem, 2.5vw, 1.4rem); }
  .note, .hint, footer { color: var(--muted); font-size: .92rem; }
  a { color: var(--old); text-underline-offset: .18em; }
  a:hover { color: var(--new); }
  :focus-visible, [tabindex="-1"]:target { outline: 2px solid var(--new); outline-offset: 3px; }
  section { border-top: 1px solid var(--rule); padding-block: clamp(1.4rem, 4vw, 2.7rem); }
  section > p { margin-top: .7rem; max-width: 66ch; }
  .score { color: var(--new); font-size: clamp(1rem, 2.6vw, 1.35rem); font-weight: 700; }
  .key, .sky, .reviews, .timeline { padding: 0; margin: 0; list-style: none; }
  .key { display: flex; flex-wrap: wrap; gap: .2rem 1.25rem; margin-block: .55rem .65rem; color: var(--muted); font-size: .88rem; }
  .key i { display: inline-block; width: .7rem; height: .7rem; margin-inline-end: .35rem; border: 1px solid #85838b; }
  .old, [data-window="old"] { background: var(--old); fill: var(--old); }
  .new, [data-window="new"] { background: var(--new); fill: var(--new); }
  .missed, [data-window="missed"] { background: var(--missed); fill: var(--missed); }
  .sky { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: .45rem clamp(.2rem, 2vw, 1.35rem); margin: .55rem 0 1rem; }
  .sky a { display: grid; grid-template-rows: 1fr auto; height: 100%; justify-items: center; align-items: end; border-bottom: 1px solid var(--rule); color: var(--muted); text-decoration: none; padding-bottom: .2rem; }
  .sky a:hover, .sky a:focus-visible { color: var(--new); background: #1c1a17; }
  .sky svg { display: block; width: min(100%, 4.6rem); height: auto; }
  .sky span { font-size: .75rem; font-variant-numeric: tabular-nums; }
  .facade { fill: #1c1c22; stroke: #51515e; stroke-width: 1.2; }
  .readout { display: none; scroll-margin: 1rem; padding: .85rem; border-left: 3px solid var(--new); background: #1c1a17; overflow-wrap: anywhere; }
  .readout:target { display: block; }
  .readout p { margin-block: .2rem; }
  .readout a + a { margin-inline-start: 1rem; }
  .reviews { margin-top: 1rem; border-bottom: 1px solid var(--rule); }
  .reviews li { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) auto; align-items: baseline; gap: .25rem .75rem; padding: .65rem 0; border-top: 1px solid var(--rule); }
  .reviews strong, .held small { overflow-wrap: anywhere; }
  .reviews span { color: var(--muted); }
  details { margin-top: 1rem; }
  summary { cursor: pointer; color: var(--old); width: fit-content; padding: .25rem; }
  .held, .example { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .75rem; margin-top: 1rem; }
  .held article, .example div { background: #17171b; padding: .85rem; border-top: 2px solid var(--rule); }
  .held p { margin-block: .45rem; }
  .held small, .example span { display: block; color: var(--muted); }
  .example { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .example code { display: block; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--new); }
  .timeline { margin-top: .8rem; }
  .timeline li { display: grid; grid-template-columns: 3.5rem 1fr; gap: .75rem; padding: .5rem 0; border-top: 1px solid var(--rule); }
  time { color: var(--new); font-variant-numeric: tabular-nums; }
  footer { padding-block: 1.2rem 2rem; border-top: 1px solid var(--rule); }
  footer p + p { margin-top: .5rem; }
  footer a { display: inline-block; margin-inline-end: .8rem; }
  @media (min-width: 64rem) {
    .sky { grid-template-columns: repeat(21, minmax(0, 1fr)); gap: .2rem; }
  }
  @media (max-width: 38rem) {
    .held, .example { grid-template-columns: 1fr; }
    .reviews li { grid-template-columns: minmax(0, 1fr) auto; }
    .reviews strong { grid-column: 1 / -1; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="mast kicker"><span>Noctis / Morning report</span><span>Night ${e(shift[0].data.id.match(/\d+$/)[0])} · Lagos</span></div>
  <main>
    <header>
      <h1>Good morning, Victor.</h1>
      <p class="lead">I checked ${decisions.length} functions while you slept. ${kept.length} have better tests, ${held.length} I held back, and ${prNumbers.size} pull requests are waiting for you.</p>
      <p class="note">Made after the shift from the original log, so it's easier to read. Nothing in the log was changed. <a href="${original}">Original report</a></p>
    </header>
    <section aria-labelledby="city-title">
      <h2 id="city-title">A city of tests</h2>
      <p class="score">${counts.before} before, ${counts.after} after, ${missed} still dark.</p>
      <p>Each building is a small piece of the program with better tests. Each window is one planted mistake: a temporary change made to see if a test notices it.</p>
      <ul class="key" role="list" aria-label="Window key">
        <li><i class="old" aria-hidden="true"></i>Pale blue: already caught</li>
        <li><i class="new" aria-hidden="true"></i>Warm: newly caught</li>
        <li><i class="missed" aria-hidden="true"></i>Dark: still missed</li>
      </ul>
      <p class="hint" id="skyline" tabindex="-1">Choose a building for its counts and pull request. A test catches a mistake by failing or running out of time.</p>
      <ul class="sky" role="list" aria-label="Buildings, with a text summary for each" aria-describedby="skyline">
      ${skyline}
      </ul>
      ${buildings.map((b) => `<div class="readout" id="building-${b.number}" tabindex="-1"><h3>${e(b.name)}</h3><p>${score(b)}. ${b.now - b.old} more caught; ${b.total - b.now} still missed.</p>${reviewLink(b)} <a href="#skyline">Back to the city</a></div>`).join('\n      ')}
    </section>
    <section aria-labelledby="review-title">
      <h2 id="review-title">What needs you</h2>
      <p>Review the proposed test changes before accepting them. Start with the ones that caught the most extra mistakes. This list shows what was ready at the end of the shift.</p>
      <ol class="reviews" role="list">${buildings.slice(0, featured).map(line).join('\n        ')}</ol>
      <details><summary>Show all ${prNumbers.size}</summary>
        <ol class="reviews" role="list" start="${featured + 1}">${buildings.slice(featured).map(line).join('\n          ')}</ol>
      </details>
    </section>
    <section aria-labelledby="held-title">
      <h2 id="held-title">What went wrong</h2>
      <div class="held">
        <article><h3>${unchanged.length} caught nothing extra</h3><p>The new tests caught no extra mistakes, so check what the existing tests already cover before trying again.</p><small>${listNames(unchanged)}</small></article>
        <article><h3>${prompts.length} stopped at a permission prompt</h3><p>Tirion could not answer while running unattended, so review what it asked for before trying again.</p><small>${listNames(prompts)}</small></article>
        <article><h3>${branch.length} never started</h3><p>The branch already existed, so check what is on it before deciding whether to retry.</p><small>${listNames(branch)}</small></article>
      </div>
      <p>Our own network check made the shift wait about ${waitMinutes} minutes. A failed check to SonarQube paused the whole shift; it did not prove the internet went down. After the shift, we fixed the check so this alone no longer pauses everything. <a href="../NIGHT2.md#network-13-isolated-probe-failures-not-13-internet-drops">Read the evidence</a>.</p>
    </section>
    <section aria-labelledby="save-title">
      <h2 id="save-title">The best save</h2>
      <p class="score">${e(best.name)}: ${best.old} to ${firstCount} to ${best.now} of ${best.total}.</p>
      <p>The first try missed a change from “either side is zero” to “both sides are zero”; the next try caught it. The change matters when just one side is zero.</p>
      <div class="example">
        <div><span>Before: either side</span><code>${e(mistake.original)}</code></div>
        <div><span>After the planted mistake: both sides</span><code>${e(mistake.replacement)}</code></div>
      </div>
    </section>
    <section aria-labelledby="timeline-title">
      <h2 id="timeline-title">How the night went</h2>
      <p class="hint">All times are local in Lagos.</p>
      <ol class="timeline" role="list">
        <li><time datetime="${e(start)}">${localTime(start)}</time><span>The shift began.</span></li>
        <li><time datetime="${e(lastNew.ts)}">${localTime(lastNew.ts)}</time><span>New work ran out. For the rest of the shift, every kept test was run ${repeatCount} times per round. None failed in those rechecks.</span></li>
        <li><time datetime="${e(end)}">${localTime(end)}</time><span>The shift ended and the original report was written.</span></li>
      </ol>
    </section>
  </main>
  <footer>
    <p><a href="${original}">Original report</a> <a href="${log}">Full shift log</a> <a href="${repo}">Noctis repository</a></p>
    <p>Rebuild from the repository: <code>node scripts/morning-page.mjs</code></p>
  </footer>
</div>
</body>
</html>
`;

const page = new URL('index.html', output);
if (process.argv.includes('--check')) {
  assert.equal(readFileSync(page, 'utf8'), html, 'Morning page is stale. Run node scripts/morning-page.mjs');
} else {
  mkdirSync(output, { recursive: true });
  writeFileSync(page, html);
}
