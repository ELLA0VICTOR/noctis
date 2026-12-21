import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgents, fallbackModel, ModelLimited, primaryModel } from '../src/agents/model.ts';
import { openEventLog } from '../src/log/events.ts';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'noctis-model-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const schema = z.object({ text: z.string() }).strict();
const fallback = { text: 'deterministic' };
const prompt = 'Return {text:string}.';
function reply(content: string) {
  const frame = { id: 'fixture-response', object: 'chat.completion.chunk', created: 1,
    choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

async function fixture(fetcher: typeof fetch) {
  const log = await openEventLog(join(dir, 'pass.jsonl'), 'shift', 'pass');
  const ask = createAgents({ key: 'fixture-not-a-credential', directory: dir, log, fetcher });
  return { log, ask: () => ask('Scout', prompt, { value: 'input' }, schema, fallback) };
}

describe('Omega agent transport and validation', () => {
  it('logs both provider calls and supplies a schema validation error to its one retry', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(reply('{"bad":1}')).mockResolvedValueOnce(reply('```json\n{"text":"validated"}\n```'));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).resolves.toEqual({ text: 'validated' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1]?.[1]?.body)).toContain('invalid_type');
    expect(log.entries.map(({ kind }) => kind)).toEqual(['model.call', 'model.result', 'model.call', 'model.result']);
  });
  it('falls back deterministically after two invalid outputs', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => reply('not JSON'));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).resolves.toEqual(fallback);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(log.entries.at(-1)?.kind).toBe('agent.fallback');
  });
  it('holds on 429 without retrying the target and permits the fallback on the next target', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({}, { status: 429 })).mockResolvedValueOnce(reply('{"text":"next"}'));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).rejects.toBeInstanceOf(ModelLimited);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(log.entries.map(({ kind }) => kind)).toEqual(['model.call', 'model.rate_limited']);
    await expect(ask()).resolves.toEqual({ text: 'next' });
    expect(log.entries.filter(({ kind }) => kind === 'model.call').map(({ data }) => data?.model)).toEqual([primaryModel, fallbackModel]);
  });
});
