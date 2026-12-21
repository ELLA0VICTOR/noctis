import { keptColumns, safeHref, type Gate, type Link, type ReportModel, type Review } from './model.ts';

function text(value: string | number): string {
  return String(value).replace(/[\s\p{Cc}]/gu, ' ')
    .replace(/[&<>[\]()*_`#!|\\~^$]/g, (character) => `&#${character.charCodeAt(0)};`)
    // Disable autolinks on Markdown hosts that recognize URL/email text without brackets.
    .replace(/:(?=\/\/)/g, '&#58;').replace(/\b(www)\./gi, '$1&#46;').replace(/@/g, '&#64;');
}

function link({ text: label, href }: Link): string {
  return safeHref(href) ? `[${text(label)}](<${href}>)` : text(label);
}

function pairs(entries: ReportModel['timing']): string[] {
  return entries.map(([label, value]) => `- **${text(label)}:** ${text(value)}`);
}

function section(title: string, items: string[], empty: string): string[] {
  return [`## ${title}`, '', ...(items.length ? items.map((item) => `- ${text(item)}`) : [empty]), ''];
}

function gate(evidence: Gate): string {
  return [evidence.result, ...evidence.conditions].map(text).join(' · ');
}

function reviews(title: string, rows: Review[], empty: string): string[] {
  if (!rows.length) return section(title, [], empty);
  return [`## ${title}`, '', ...rows.map((row) => {
    const summary = `${row.target} — ${row.plain}${row.reason === undefined ? '' : ` [${row.reason}]`} · Base SHA: ${row.base}`;
    return `- ${text(summary)}${row.pullRequest ? ` · ${link(row.pullRequest)}` : ''}${row.prGate ? ` · ${gate(row.prGate)}` : ''}`;
  }), ''];
}

export function renderMarkdown(report: ReportModel): string {
  const showPullRequests = report.kept.some((row) => row.pullRequest);
  const columns = showPullRequests ? [...keptColumns, 'Pull request'] : keptColumns;
  const kept = report.kept.length ? [
    `| ${columns.join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`,
    ...report.kept.map((row) => {
      const cells = [...[row.target, row.base, row.selection, row.mutation, row.coverage, row.attempts].map(text),
        row.prGate ? gate(row.prGate) : link(row.sonar), link(row.branch)];
      if (showPullRequests) cells.push(row.pullRequest ? link(row.pullRequest) : '—');
      return `| ${cells.join(' | ')} |`;
    }),
    '',
    ...report.kept.flatMap((row) => row.mutants.length ? [
      `**First missed mutants — ${text(row.target)}**`, '',
      ...row.mutants.map((mutant) => `- Line ${text(mutant.line)}: ${text(mutant.original)} → ${text(mutant.replacement)} — ${text(mutant.retry)}`), '',
    ] : []),
  ] : ['No tests kept.', ''];
  return [
    `# ${text(report.title)}`, '', ...pairs(report.timing), '',
    ...pairs([['Functions checked', String(report.functionsChecked)], ['Tests kept', String(report.kept.length)],
      ['Held for daylight', String(report.held.length)], ['Pending', String(report.pending.length)]]), '',
    '## Kept', '', ...kept,
    ...reviews('Held for daylight', report.held, 'No targets held.'),
    ...reviews('Pending', report.pending, 'No targets pending.'),
    ...(report.incomplete.length ? section('Targets without a recorded decision', report.incomplete, '') : []),
    ...(report.noTarget.length ? section('Passes without a target', report.noTarget, '') : []),
    ...(report.maintenance.length ? section('Maintenance', report.maintenance, '') : []),
    ...section('What went wrong tonight', report.issues, 'Nothing went wrong.'),
    '## Reproduction and versions', '', ...pairs(report.footer), '',
    ...(report.reproduce ? ['Reproduce one target in the target fork (with the recorded commit available):', '',
      `    ${report.reproduce}`] : ['Reproduce one target: not recorded.']), '',
  ].join('\n');
}
