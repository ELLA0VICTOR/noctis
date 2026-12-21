import { keptColumns, safeHref, type ReportModel } from './model.ts';

function text(value: string | number): string {
  return String(value).replace(/[\s\p{Cc}]/gu, ' ')
    .replace(/[&<>[\]()*_`#!|\\~^$]/g, (character) => `&#${character.charCodeAt(0)};`)
    // Disable autolinks on Markdown hosts that recognize URL/email text without brackets.
    .replace(/:(?=\/\/)/g, '&#58;').replace(/\b(www)\./gi, '$1&#46;').replace(/@/g, '&#64;');
}

function link({ text: label, href }: ReportModel['kept'][number]['sonar']): string {
  return safeHref(href) ? `[${text(label)}](<${href}>)` : text(label);
}

function pairs(entries: ReportModel['timing']): string[] {
  return entries.map(([label, value]) => `- **${text(label)}:** ${text(value)}`);
}

function section(title: string, items: string[], empty: string): string[] {
  return [`## ${title}`, '', ...(items.length ? items.map((item) => `- ${text(item)}`) : [empty]), ''];
}

export function renderMarkdown(report: ReportModel): string {
  const kept = report.kept.length ? [
    `| ${keptColumns.join(' | ')} |`, `| ${keptColumns.map(() => '---').join(' | ')} |`,
    ...report.kept.map((row) => `| ${[row.target, row.base, row.selection, row.mutation, row.coverage, row.attempts].map(text).join(' | ')} | ${link(row.sonar)} | ${link(row.branch)} |`),
    '',
    ...report.kept.flatMap((row) => row.mutants.length ? [
      `**First missed mutants — ${text(row.target)}**`, '',
      ...row.mutants.map((mutant) => `- Line ${text(mutant.line)}: ${text(mutant.original)} → ${text(mutant.replacement)} — ${text(mutant.retry)}`), '',
    ] : []),
  ] : ['No tests kept.', ''];
  return [
    `# ${text(report.title)}`, '', ...pairs(report.timing), '',
    ...pairs([['Functions checked', String(report.functionsChecked)], ['Tests kept', String(report.kept.length)],
      ['Held for daylight', String(report.held.length)]]), '',
    '## Kept', '', ...kept,
    ...section('Held for daylight', report.held.map((row) => `${row.target} — ${row.plain} [${row.reason}] · Base SHA: ${row.base}`), 'No targets held.'),
    ...(report.incomplete.length ? section('Targets without a recorded decision', report.incomplete, '') : []),
    ...(report.noTarget.length ? section('Passes without a target', report.noTarget, '') : []),
    ...(report.maintenance.length ? section('Maintenance', report.maintenance, '') : []),
    ...section('What went wrong tonight', report.issues, 'Nothing went wrong.'),
    '## Reproduction and versions', '', ...pairs(report.footer), '',
    ...(report.reproduce ? ['Reproduce one target in the target fork (with the recorded commit available):', '',
      `    ${report.reproduce}`] : ['Reproduce one target: not recorded.']), '',
  ].join('\n');
}
