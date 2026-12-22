import { mkdir, open, readFile, truncate } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { safeJson } from './redact.ts';

const eventSchema = z.object({
  ts: z.iso.datetime(), shift: z.string(), run: z.string(), seq: z.number().int().positive(), kind: z.string(),
  step: z.string().optional(), target: z.string().optional(), data: z.record(z.string(), z.json()).optional(),
  id: z.string().optional(),
});

export type Event = z.infer<typeof eventSchema>;
export const networkEvents = { waiting: 'network.waiting', restored: 'network.restored' } as const;
type EventInput = { kind: string; step?: string; target?: string; data?: Record<string, unknown>; id?: string };

export async function readOptional(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function completeLines(text: string) {
  return text.slice(0, text.lastIndexOf('\n') + 1);
}

export async function readEvents(path: string): Promise<Event[]> {
  const complete = completeLines(await readOptional(path));
  return complete ? complete.trimEnd().split('\n').map((line) => eventSchema.parse(JSON.parse(line))) : [];
}

/** One active owner per run. Persist each timestamped event before the next effect. */
export async function openEventLog(path: string, shift: string, run: string) {
  await mkdir(dirname(path), { recursive: true });
  const text = await readOptional(path);
  const complete = completeLines(text);
  if (complete !== text) await truncate(path, Buffer.byteLength(complete));
  const entries = await readEvents(path);
  const identifiers = new Set(entries.map(({ id }) => id).filter(Boolean));
  let seq = entries.at(-1)?.seq ?? 0;
  let tail = Promise.resolve();
  function write(event: EventInput) {
    const operation = tail.then(async () => {
      if (event.id && identifiers.has(event.id)) return;
      const line = eventSchema.parse(JSON.parse(safeJson({ ...event, ts: new Date().toISOString(), shift, run, seq: seq + 1 })));
      const handle = await open(path, 'a', 0o600);
      try {
        await handle.appendFile(`${JSON.stringify(line)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      seq = line.seq;
      entries.push(line);
      if (line.id) identifiers.add(line.id);
    });
    tail = operation;
    return operation;
  }
  return { write, entries };
}

export type EventLog = Awaited<ReturnType<typeof openEventLog>>;
