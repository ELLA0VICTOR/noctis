import { keptColumns, safeHref, type Gate, type Link, type ReportModel, type Review } from './model.ts';

const css = `
:root { color-scheme: dark; --accent: #a5caff; }
body { margin: 0; background: #0b0b0c; color: #e9e9ec; font: 1rem/1.55 system-ui, sans-serif; font-variant-numeric: tabular-nums; }
main { max-width: 80rem; margin: auto; padding: 2rem clamp(1rem, 4vw, 3rem); }
a, h1, summary { color: var(--accent); }
a, summary { text-underline-offset: .2em; }
summary { cursor: pointer; }
section, footer { margin-top: 2rem; border-top: 1px solid #37373d; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .25rem 1rem; }
dd { margin: 0; }
.metrics { display: flex; flex-wrap: wrap; gap: 1rem 3rem; }
.metrics dd { font-size: 2rem; font-weight: 700; }
.table { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; vertical-align: top; padding: .6rem; border-bottom: 1px solid #37373d; }
li, dt, dd, td, th { overflow-wrap: anywhere; }
pre, code { white-space: pre-wrap; overflow-wrap: anywhere; }
`;

function text(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function link({ text: label, href }: Link): string {
  return safeHref(href) ? `<a href="${text(href)}">${text(label)}</a>` : text(label);
}

function gate(evidence: Gate): string {
  return `${text(evidence.result)}${evidence.conditions.length ? `<ul>${evidence.conditions.map((item) => `<li>${text(item)}</li>`).join('')}</ul>` : ''}`;
}

function reviews(title: string, rows: Review[], empty: string): string {
  if (!rows.length) return section(title, [], empty);
  return `<section><h2>${title}</h2><ul>${rows.map((row) => {
    const summary = `${row.target} — ${row.plain}${row.reason === undefined ? '' : ` [${row.reason}]`} · Base SHA: ${row.base}`;
    return `<li>${text(summary)}${row.pullRequest ? ` · ${link(row.pullRequest)}` : ''}${row.prGate ? `<div>${gate(row.prGate)}</div>` : ''}</li>`;
  }).join('')}</ul></section>`;
}

function pairs(entries: ReportModel['timing']): string {
  return entries.map(([label, value]) => `<dt>${text(label)}</dt><dd>${text(value)}</dd>`).join('\n');
}

function section(title: string, items: string[], empty: string): string {
  const content = items.length ? `<ul>${items.map((item) => `<li>${text(item)}</li>`).join('')}</ul>` : `<p>${empty}</p>`;
  return `<section><h2>${title}</h2>${content}</section>`;
}

export function renderHtml(report: ReportModel): string {
  const showPullRequests = report.kept.some((row) => row.pullRequest);
  const columns = showPullRequests ? [...keptColumns, 'Pull request'] : keptColumns;
  const rows = report.kept.map((row) => {
    const details = row.mutants.length ? `<details><summary>First missed mutants</summary><ul>${row.mutants.map((mutant) =>
      `<li>Line ${text(mutant.line)}: <code>${text(mutant.original)}</code> → <code>${text(mutant.replacement)}</code> — ${text(mutant.retry)}</li>`).join('')}</ul></details>` : '';
    const pullRequest = showPullRequests ? `<td>${row.pullRequest ? link(row.pullRequest) : '—'}</td>` : '';
    return `<tr><th scope="row">${text(row.target)}${details}</th>${[row.base, row.selection, row.mutation, row.coverage, row.attempts].map((cell) =>
      `<td>${text(cell)}</td>`).join('')}<td>${row.prGate ? gate(row.prGate) : link(row.sonar)}</td><td>${link(row.branch)}</td>${pullRequest}</tr>`;
  });
  const table = rows.length ? `<div class="table"><table><thead><tr>${columns.map((label) =>
    `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>\n${rows.join('\n')}\n</tbody></table></div>` : '<p>No tests kept.</p>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text(report.title)}</title>
<style>${css}</style>
</head>
<body>
<main>
<header><h1>${text(report.title)}</h1><dl>
${pairs(report.timing)}
</dl></header>
<dl class="metrics"><div><dt>Functions checked</dt><dd>${text(report.functionsChecked)}</dd></div>
<div><dt>Tests kept</dt><dd>${report.kept.length}</dd></div>
<div><dt>Held for daylight</dt><dd>${report.held.length}</dd></div>
<div><dt>Pending</dt><dd>${report.pending.length}</dd></div></dl>
<section><h2>Kept</h2>${table}</section>
${reviews('Held for daylight', report.held, 'No targets held.')}
${reviews('Pending', report.pending, 'No targets pending.')}
${report.incomplete.length ? section('Targets without a recorded decision', report.incomplete, '') : ''}
${report.noTarget.length ? section('Passes without a target', report.noTarget, '') : ''}
${report.maintenance.length ? section('Maintenance', report.maintenance, '') : ''}
${section('What went wrong tonight', report.issues, 'Nothing went wrong.')}
<footer><h2>Reproduction and versions</h2><dl>
${pairs(report.footer)}
</dl>
${report.reproduce ? `<p>Reproduce one target in the target fork (with the recorded commit available):</p><pre><code>${text(report.reproduce)}</code></pre>` : '<p>Reproduce one target: not recorded.</p>'}
</footer>
</main>
</body>
</html>
`;
}
