import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { redact } from '../log/redact.ts';
import { atomicWrite } from '../workflow/checkpoint.ts';
import { collectReport } from './model.ts';
import { renderHtml } from './html.ts';
import { renderMarkdown } from './markdown.ts';

export async function writeReports(directory: string, id: string, forkUrl?: string, runFilter?: string) {
  const model = await collectReport(directory, id, forkUrl, runFilter);
  const destination = runFilter ? join(directory, runFilter) : directory;
  await mkdir(destination, { recursive: true });
  const markdownPath = join(destination, 'report.md');
  const htmlPath = join(destination, 'report.html');
  await atomicWrite(markdownPath, redact(renderMarkdown(model)));
  await atomicWrite(htmlPath, redact(renderHtml(model)));
  return { markdownPath, htmlPath };
}
