import assert from 'node:assert/strict';
import console from 'node:console';
import { readdirSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const root = new URL('../runs/night2/', import.meta.url);
const readEvents = (file) => readFileSync(new URL(file, root), 'utf8').trimEnd().split('\n').map(JSON.parse);
const shift = readEvents('shift.jsonl');
const passes = readdirSync(root).filter((name) => /^night2-p\d+\.jsonl$/.test(name)).sort();
const decisions = passes.flatMap(readEvents).filter(({ kind, data }) => kind === 'decision' && data.target);
const checked = new Set(decisions.map(({ data }) => data.target.key));
assert.equal(checked.size, decisions.length, 'Each function should have one decision');
const kept = decisions.filter(({ data }) => data.outcome === 'kept');
const held = decisions.filter(({ data }) => data.outcome === 'held');
assert.equal(checked.size, kept.length + held.length, 'Account for all decided targets');
const reasonCounts = Object.groupBy(held, ({ data }) => data.reason);
const reasons = Object.entries(reasonCounts).sort(([a], [b]) => a.localeCompare(b))
  .map(([reason, rows]) => `${rows.length} \`${reason}\``).join(', ');
const total = (phase, key) => kept.reduce((sum, { data }) => sum + data[phase][key], 0);
const eligible = total('before', 'eligible');
assert.equal(total('after', 'eligible'), eligible);
const caught = (phase) => total(phase, 'killed') + total(phase, 'timeout');
const start = shift.find(({ kind }) => kind === 'shift.started');
const end = shift.find(({ kind }) => kind === 'shift.ended');
const seconds = Math.floor((Date.parse(end.data.endedAt) - Date.parse(start.data.startedAt)) / 1000);
const duration = `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
const completed = shift.filter(({ kind }) => kind === 'shift.pass.completed');
const failed = shift.filter(({ kind }) => kind === 'pass.failed');
assert.equal(passes.length, completed.length + failed.length);
const lastNew = completed.findLast(({ data }) => data.considered > 0);
const passNumber = ({ data }) => Number(data.pass.split('-p').at(-1));
const keptIds = new Set(kept.map(({ target }) => target));
const later = completed.filter(({ seq }) => seq > lastNew.seq);
assert.ok(later.length > 0, 'Expected maintenance-only passes');
for (const pass of later) {
  const passStart = shift.find(({ kind, data }) => kind === 'shift.pass' && data.pass === pass.data.pass);
  const rechecks = shift.filter(({ kind, seq }) => kind === 'maintenance.tests' && seq > passStart.seq && seq < pass.seq);
  assert.equal(rechecks.length, kept.length);
  assert.deepEqual(new Set(rechecks.map(({ target }) => target)), keptIds);
  assert.ok(rechecks.every(({ data }) => data.result === 'passed' && data.repeats === 3));
  assert.equal(pass.data.reran, kept.length);
}
const cutoff = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit' })
  .format(new Date(lastNew.ts));
const lines = [
  `- **Night2:** ${duration}${end.data.continuous ? ' continuous' : ''}; ${passes.length} passes, ${failed.length} failed. ${checked.size} functions checked: **${kept.length} kept, ${held.length} held** (${reasons}).`,
  `- **Planted mistakes caught:** **${caught('before')} → ${caught('after')} of ${eligible}** across the ${kept.length} kept functions. Stryker counts both kills and timeouts as caught.`,
  `- **New work ran out after pass ${passNumber(lastNew)} (${cutoff} WAT).** Passes ${passNumber(later[0])}–${passNumber(later.at(-1))} reran each of the ${kept.length} kept tests three times per pass and found no flaky one. The ${reasonCounts.tirion_failed.length} Tirion holds and ${reasonCounts.baseline_failed.length} baseline hold (branch already existed) were failures.`,
];
const summary = `<!-- night2-summary:start -->\n${lines.join('\n')}\n<!-- night2-summary:end -->`;
if (process.argv.includes('--check')) {
  for (const file of ['../README.md', '../docs/NIGHT2.md']) {
    assert.ok(readFileSync(new URL(file, import.meta.url), 'utf8').includes(summary), `${file} does not match the Night2 log`);
  }
} else {
  console.log(summary);
}
