import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAgents, fallbackModel, ModelLimited, primaryModel } from '../src/agents/model.ts';
import { openEventLog } from '../src/log/events.ts';

const sleep = vi.hoisted(() => vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined));
vi.mock('node:timers/promises', async (original) => ({ ...await original<object>(), setTimeout: sleep }));

let dir: string;
beforeEach(async () => {
  sleep.mockClear();
  dir = await mkdtemp(join(tmpdir(), 'noctis-model-'));
});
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
    expect(log.entries.map(({ kind }) => kind)).toEqual(['model.call', 'model.result', 'model.call', 'model.result', 'agent.answered']);
    expect(log.entries.at(-1)?.data).toMatchObject({ agent: 'Scout', model: primaryModel, attempt: 2, callId: 1 });
  });
  it('tries the alternate model after invalid primary output and records exactly one deterministic result if neither answers', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => reply('not JSON'));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).resolves.toEqual(fallback);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(log.entries.filter(({ kind }) => kind.startsWith('agent.'))).toMatchObject([
      { kind: 'agent.fallback', data: { callId: 1, modelsTried: [primaryModel, fallbackModel] } },
    ]);
  });

  it.each([429, 503])('waits and retries HTTP %i before accepting a primary answer', async (status) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(reply('{"text":"recovered"}'));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).resolves.toEqual({ text: 'recovered' });
    expect(sleep.mock.calls).toEqual([[1_000], [2_000]]);
    expect(log.entries.filter(({ kind }) => kind === 'model.call').map(({ data }) => data?.model)).toEqual(Array(3).fill(primaryModel));
    expect(log.entries.at(-1)).toMatchObject({ kind: 'agent.answered', data: { model: primaryModel, attempt: 3, callId: 1 } });
  });

  it('switches Gemini models in the same call when the primary exhausts retries', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(reply('{"text":"alternate"}'));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).resolves.toEqual({ text: 'alternate' });
    const requestedModels = fetcher.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { model: string }).model);
    expect(requestedModels).toEqual([primaryModel, primaryModel, primaryModel, fallbackModel].map((model) => model.slice(7)));
    expect(log.entries.at(-1)).toMatchObject({ kind: 'agent.answered', data: { model: fallbackModel, attempt: 4, callId: 1 } });
  });

  it('honors a short Retry-After, skips a long one, and starts subsequent calls on the alternate during cooldown', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '4' } }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }))
      .mockResolvedValueOnce(reply('{"text":"alternate"}')).mockResolvedValueOnce(reply('{"text":"cooldown"}'));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).resolves.toEqual({ text: 'alternate' });
    await expect(ask()).resolves.toEqual({ text: 'cooldown' });
    expect(sleep.mock.calls).toEqual([[4_000]]);
    expect(log.entries.filter(({ kind }) => kind === 'model.call').map(({ data }) => data?.model)).toEqual([primaryModel, primaryModel, fallbackModel, fallbackModel]);
    const answers = log.entries.filter(({ kind }) => kind === 'agent.answered');
    expect(answers.map(({ data }) => data?.callId)).toEqual([1, 9]);
  });

  it('falls back after both models fail without retrying a permanent HTTP error or exposing its body', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('connection closed'))
      .mockResolvedValueOnce(new Response('untrusted response body', { status: 401 }));
    const { ask, log } = await fixture(fetcher);
    await expect(ask()).resolves.toEqual(fallback);
    expect(sleep).not.toHaveBeenCalled();
    expect(log.entries.filter(({ kind }) => kind === 'model.result').map(({ data }) => data?.status)).toEqual(['transport_error', 401]);
    expect(JSON.stringify(log.entries)).not.toContain('untrusted response body');
  });

  it('counts retries against the rolling budget and preserves the hold when no request can start', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }));
    const { ask, log } = await fixture(fetcher);
    for (let i = 0; i < 8; i++) await log.write({ kind: 'model.call' });
    await expect(ask()).resolves.toEqual(fallback);
    await expect(ask()).rejects.toBeInstanceOf(ModelLimited);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(log.entries.filter(({ kind }) => kind === 'model.rate_limited').map(({ data }) => data?.status)).toEqual(['budget', 'budget']);
  });
});
