import { lookup } from 'node:dns/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { networkEvents, type EventLog } from '../log/events.ts';

const sonarHost = 'sonarcloud.io';
const hosts = [sonarHost, 'generativelanguage.googleapis.com', 'github.com', 'api.github.com'];
const backoffMs = [15_000, 30_000, 60_000];
const maxWaitMs = 45 * 60_000;
const codes = /\b(?:ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b/;
const messages = /\b(?:fetch failed|could not resolve host|temporary failure in name resolution|network is unreachable|connection reset by peer|connection timed out|i\/o timeout|error connecting to api\.github\.com)\b/i;

function looksOffline(message: string) {
  return codes.test(message) || messages.test(message) || (message.includes('dial tcp') && message.includes('no such host'));
}

export class NetworkError extends Error {}

export function isNetworkError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (current instanceof NetworkError) return true;
    if (typeof current === 'string') return looksOffline(current);
    if (!current || typeof current !== 'object') return false;
    const { code, name, message, cause, tirionExit, status } = current as {
      code?: unknown; name?: unknown; message?: unknown; cause?: unknown; tirionExit?: unknown; status?: unknown;
    };
    if (tirionExit === 75 && status === 'disconnected') return true;
    if (name === 'TimeoutError' || (typeof code === 'string' && codes.test(code)) ||
      (typeof message === 'string' && looksOffline(message))) return true;
    current = cause;
  }
  return false;
}

export async function unreachableHosts(fetcher = fetch, resolve: (host: string) => Promise<unknown> = lookup, timeoutMs = 5_000): Promise<string[]> {
  const checks = await Promise.all(hosts.map(async (host) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await resolve(host);
          controller.signal.throwIfAborted();
          // Any HTTP response proves DNS and TLS are working. No credentials or redirects.
          await fetcher(`https://${host}/`, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new NetworkError('Connectivity probe timed out')); }, timeoutMs);
        }),
      ]);
      return null;
    } catch {
      return host;
    } finally {
      clearTimeout(timer);
    }
  }));
  return checks.filter((host): host is string => host !== null);
}

export type NetworkRecovery = (context: { pass?: string; step?: string; target?: string }) => Promise<boolean>;

export function networkRecovery(log: EventLog, now: () => number, pause: (ms: number) => Promise<unknown> = sleep,
  probe: (timeoutMs: number) => Promise<string[]> = (timeoutMs) => unreachableHosts(fetch, lookup, timeoutMs), stop = Infinity): NetworkRecovery {
  let outage: number | undefined;
  return async (context) => {
    const deadline = Math.min(stop, now() + maxWaitMs);
    for (let attempt = 0; now() < deadline; attempt++) {
      const hosts = await probe(Math.min(5_000, Math.max(1, deadline - now())));
      // An isolated Sonar failure is handled by the Sonar request retries and
      // existing pending/hold paths. Do not gate the entire shift on that probe.
      if (hosts.every((host) => host === sonarHost)) {
        if (outage !== undefined) {
          const waitedMs = Math.max(0, Math.round(now() - outage));
          await log.write({ kind: networkEvents.restored, data: { ...context, waitedMs } });
          outage = undefined;
        }
        return true;
      }
      if (outage === undefined) {
        outage = now();
        await log.write({ kind: networkEvents.waiting, data: { ...context, hosts } });
      }
      const wait = Math.min(backoffMs[Math.min(attempt, backoffMs.length - 1)]!, deadline - now());
      if (wait > 0) await pause(wait);
    }
    return false;
  };
}

export async function retryNetwork<T>(operation: () => Promise<T>, recover?: () => Promise<boolean>): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await operation();
    } catch (error) {
      if (!recover || retries === 2 || !isNetworkError(error) || !await recover()) throw error;
    }
  }
}
