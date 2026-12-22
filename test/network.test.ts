import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openEventLog } from '../src/log/events.ts';
import { isNetworkError, networkRecovery, NetworkError, retryNetwork, unreachableHosts } from '../src/tools/network.ts';

describe('transport classification', () => {
  it.each(['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'])('recognizes nested %s', (code) => {
    expect(isNetworkError(new Error('sanitized', { cause: Object.assign(new Error('transport'), { code }) }))).toBe(true);
  });

  it('distinguishes connectivity from service, schema, and worker failures', async () => {
    for (const error of [new TypeError('fetch failed'), new NetworkError('opaque'), new DOMException('timed out', 'TimeoutError'),
      { tirionExit: 75, status: 'disconnected' }, Error('fatal: Could not resolve host: github.com')]) expect(isNetworkError(error)).toBe(true);
    for (const error of [Error('Sonar issues/search: HTTP 503'), SyntaxError('invalid JSON'), Error('test timed out'),
      { tirionExit: 2, status: 'usage_error' }, { tirionExit: 75, status: 'failed' }, null]) expect(isNetworkError(error)).toBe(false);
    const cyclic = { cause: {} };
    cyclic.cause = cyclic;
    expect(isNetworkError(cyclic)).toBe(false);
    const recover = vi.fn().mockResolvedValue(true);
    const request = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    await expect(retryNetwork(request, recover)).rejects.toThrow('fetch failed');
    expect(request).toHaveBeenCalledTimes(3);
    expect(recover).toHaveBeenCalledTimes(2);
    recover.mockClear();
    await expect(retryNetwork(async () => { throw Error('HTTP 503'); }, recover)).rejects.toThrow('HTTP 503');
    expect(recover).not.toHaveBeenCalled();
  });
});

describe('connectivity backoff', () => {
  it.each([true, false])('caps waiting and logs the complete outage when restored: %s', async (restored) => {
    const root = await mkdtemp(join(tmpdir(), 'noctis-network-'));
    try {
      let time = 0;
      const pause = vi.fn(async (ms: number) => { time += ms; });
      const probe = vi.fn(async () => restored && time >= 165_000 ? [] : ['github.com']);
      const log = await openEventLog(join(root, 'events.jsonl'), 'test', 'shift');
      const wait = networkRecovery(log, () => time, pause, probe);
      expect(await wait({ pass: 'p01' })).toBe(restored);
      expect(pause.mock.calls.slice(0, 4)).toEqual([[15_000], [30_000], [60_000], [60_000]]);
      expect(time).toBe(restored ? 165_000 : 2_700_000);
      expect(log.entries.map(({ kind }) => kind)).toEqual(restored ? ['network.waiting', 'network.restored'] : ['network.waiting']);
      if (restored) expect(log.entries.at(-1)?.data).toMatchObject({ waitedMs: 165_000 });
      else expect(pause.mock.calls.at(-1)).toEqual([15_000]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not enter shift-wide backoff when only the Sonar probe fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'noctis-sonar-network-'));
    try {
      const log = await openEventLog(join(root, 'events.jsonl'), 'test', 'shift');
      const pause = vi.fn(async () => {});
      const probe = vi.fn(async () => ['sonarcloud.io']);
      const recover = networkRecovery(log, () => 0, pause, probe);
      const request = vi.fn()
        .mockRejectedValueOnce(new NetworkError('Sonar request failed'))
        .mockResolvedValue('verified by the actual Sonar request');
      expect(await recover({ pass: 'p01' })).toBe(true);
      await expect(retryNetwork(request, () => recover({ pass: 'p01', step: 'sonarCheck' })))
        .resolves.toBe('verified by the actual Sonar request');
      expect(request).toHaveBeenCalledTimes(2);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(pause).not.toHaveBeenCalled();
      expect(log.entries).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves the service hosts, uses HEAD without credentials, and distinguishes DNS failures from HTTP status', async () => {
    const resolve = vi.fn<typeof import('node:dns/promises').lookup>().mockImplementation(async (name) => {
      if (name === 'github.com') throw Error('ENOTFOUND');
      return { address: '192.0.2.1', family: 4 };
    });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (String(url).includes('sonarcloud')) throw new TypeError('fetch failed');
      return new Response(null, { status: 403 });
    });
    expect(await unreachableHosts(fetcher, resolve)).toEqual(['sonarcloud.io', 'github.com']);
    expect(resolve.mock.calls.map(([host]) => host)).toEqual(['sonarcloud.io', 'generativelanguage.googleapis.com', 'github.com', 'api.github.com']);
    expect(fetcher.mock.calls).toHaveLength(3);
    expect(fetcher.mock.calls.every(([, init]) => init?.method === 'HEAD' && !init.headers && init.redirect === 'manual')).toBe(true);
  });

  it('bounds a stuck DNS lookup', async () => {
    const resolve = vi.fn<typeof import('node:dns/promises').lookup>().mockReturnValue(new Promise(() => {}));
    const fetcher = vi.fn<typeof fetch>();
    expect(await unreachableHosts(fetcher, resolve, 5)).toHaveLength(4);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
