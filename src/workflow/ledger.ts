import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { readOptional } from '../log/events.ts';
import { safeJson } from '../log/redact.ts';
import { atomicWrite } from './checkpoint.ts';

const entrySchema = z.object({
  status: z.enum(['started', 'done']), startedAt: z.iso.datetime(), doneAt: z.iso.datetime().optional(),
  repeats: z.number().int().nonnegative(), result: z.record(z.string(), z.json()),
});
export type LedgerEntry = z.infer<typeof entrySchema>;

export async function openLedger(path: string) {
  const raw = await readOptional(path);
  const records = new Map(Object.entries(raw ? z.record(z.string(), entrySchema).parse(JSON.parse(raw)) : {}));
  async function set(key: string, record: LedgerEntry) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const next = new Map(records).set(key, record);
    await atomicWrite(path, safeJson(Object.fromEntries(next)));
    records.set(key, record);
  }
  const get = (key: string) => records.get(key);
  async function start(key: string, result: LedgerEntry['result'] = {}, repeats = 0) {
    await set(key, { status: 'started', startedAt: new Date().toISOString(), repeats, result });
  }
  async function done(key: string, result: LedgerEntry['result']) {
    const previous = get(key);
    if (!previous) throw Error(`Cannot finish an effect that never started: ${key}`);
    await set(key, { ...previous, status: 'done', doneAt: new Date().toISOString(), result });
  }
  return { get, start, done };
}

export type Ledger = Awaited<ReturnType<typeof openLedger>>;
