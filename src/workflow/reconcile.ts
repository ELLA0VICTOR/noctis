import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { HoldReason, Target, TirionAttempt } from '../types.ts';
import type { EventLog } from '../log/events.ts';
import { changedPaths, commitTests, discardChanges, findCommit, pushBranch, remoteSha } from '../tools/git.ts';
import { validateAttempt } from '../tools/allowlist.ts';
import { runProcess } from '../tools/process.ts';
import { runTirion } from '../tools/tirion.ts';
import type { Ledger } from './ledger.ts';

const attemptSchema = z.object({
  briefPath: z.string(), tirionExit: z.number().int(), sessionId: z.string().nullable(), filesChanged: z.array(z.string()),
  summary: z.string(), status: z.enum(['completed', 'failed', 'unavailable', 'disconnected', 'usage_error']),
});

type EffectContext = { ledger: Ledger; log: EventLog; target: Target; worktree: string; branch: string; config: Config };
type WriteInputs = EffectContext & { testFile: string; attempt: 1 | 2; directory: string; brief: () => Promise<string>; pauseUntil?: number; singleCall?: boolean };
type WriteResult = { failure: HoldReason | null; result: TirionAttempt | null; sha: string | null };

function writeFailure(result: TirionAttempt): HoldReason {
  return result.status === 'unavailable' ? 'tirion_unavailable' : 'tirion_failed';
}

export async function writeIdempotently(input: WriteInputs): Promise<WriteResult> {
  const { attempt, ledger, log, target, worktree, directory, testFile } = input;
  const key = `${target.key}:tirion:${attempt}`;
  const commitKey = `${target.key}:commit:${attempt}`;
  const targetId = target.targetId;
  const existing = ledger.get(key);
  const briefPath = join(directory, `brief-${attempt}.md`);
  const lockPath = join(directory, 'tirion.lock');
  const reconcile = (reason: string) => log.write({ kind: 'reconcile', target: targetId, data: { reason, attempt } });
  const unknown = { failure: 'outcome_unknown_after_crash', result: null, sha: null } as const;
  const found = existing ? await findCommit(worktree, target, attempt) : null;
  if (found) {
    await reconcile('reused_commit');
    if (!ledger.get(commitKey)) await ledger.start(commitKey);
    await ledger.done(commitKey, { sha: found });
    if (existing?.status === 'started') await ledger.done(key, { sha: found });
    return { failure: null, result: attemptSchema.safeParse(existing?.result.attempt).data ?? null, sha: found };
  }
  if (ledger.get(commitKey)?.status === 'done') {
    await reconcile('recorded_commit_missing');
    return unknown;
  }
  let result = attemptSchema.safeParse(existing?.result.attempt).data;
  if (existing?.status === 'done') {
    await reconcile('reused_tirion_result');
    if (!result) return unknown;
    if (existing.result.failure === 'allowlist_violation') return { failure: 'allowlist_violation', result, sha: null };
    if (result.status !== 'completed') return { failure: writeFailure(result), result, sha: null };
  } else {
    if ((input.pauseUntil ?? 0) > Date.now()) {
      await log.write({ kind: 'tirion.paused', target: targetId, data: { until: new Date(input.pauseUntil!).toISOString() } });
      return { failure: 'tirion_unavailable', result: null, sha: null };
    }
    let repeats = existing?.repeats ?? 0;
    if (existing) {
      const worker = input.singleCall ? null : await runProcess('flock', ['-n', lockPath, 'true'], { cwd: directory, timeoutMs: 1000 });
      if (!worker || worker.exitCode !== 0 || repeats > 0 || !(await changedPaths(worktree)).length) {
        await reconcile('outcome_unknown_after_crash');
        return unknown;
      }
      await ledger.start(key, {}, ++repeats);
      await discardChanges(worktree);
      await reconcile('tirion_repeated_after_crash');
    }
    const body = await input.brief();
    await writeFile(briefPath, body, { mode: 0o600 });
    await ledger.start(key, {}, repeats);
    const invoke = async (retry: boolean) => {
      await log.write({ kind: 'tirion.call', target: targetId, data: { attempt, retry, crashRepeat: repeats > 0 } });
      const response = await runTirion({ worktree, briefPath, stderrPath: join(directory, `tirion-${attempt}${retry ? '-retry' : ''}.stderr`), timeoutSec: input.config.budgets.tirionTimeoutSec, lockPath });
      await log.write({ kind: 'tirion.result', target: targetId, data: { attempt, retry, ...response } });
      return response;
    };
    result = await invoke(false);
    if (!input.singleCall && result.status === 'disconnected' && repeats === 0 && (await changedPaths(worktree)).length === 0) {
      await delay(60_000);
      await ledger.start(key, {}, 1);
      result = await invoke(true);
    }
    const check = await validateAttempt(worktree, testFile, attempt);
    result = { ...result, filesChanged: check.paths };
    if (!check.ok && check.paths.length) {
      await ledger.done(key, { attempt: result, failure: 'allowlist_violation' });
      await log.write({ kind: 'allowlist.violation', target: targetId, data: { paths: check.paths } });
      await discardChanges(worktree);
      return { failure: 'allowlist_violation', result, sha: null };
    }
    if (result.status === 'usage_error') await log.write({ kind: 'error', target: targetId, data: { code: 'tirion_usage_error', exit: result.tirionExit } });
    if (result.status === 'completed' && !check.ok) result = { ...result, status: 'failed', summary: 'Tirion did not change the required test file.' };
    await ledger.done(key, { attempt: result });
    if (result.status !== 'completed') return { failure: writeFailure(result), result, sha: null };
  }
  if (!(await validateAttempt(worktree, testFile, attempt)).ok) return unknown;
  await ledger.start(commitKey);
  const sha = await commitTests(worktree, target, testFile, attempt);
  await ledger.done(commitKey, { sha });
  return { failure: null, result, sha };
}

export async function publishIdempotently(input: EffectContext, sha: string) {
  const { ledger, log, branch, target, worktree, config } = input;
  const key = `${target.key}:push`;
  const previous = ledger.get(key);
  const remote = await remoteSha(config, branch);
  const recorded = previous?.result.pushedSha ?? previous?.result.sha;
  if ((recorded && sha !== recorded) || (remote && sha !== remote) || (previous?.status === 'done' && !remote)) {
    throw Error(`Refusing to replace or recreate unexpected remote state for ${branch}`);
  }
  if (!previous) await ledger.start(key, { sha });
  if (!remote) await pushBranch(config, worktree, branch, sha);
  else await log.write({ kind: 'reconcile', target: target.targetId, data: { reason: 'remote_sha_matches', sha } });
  const pushedAt = typeof previous?.result.pushedAt === 'string' ? previous.result.pushedAt : previous?.startedAt ?? new Date().toISOString();
  if (previous?.status !== 'done') await ledger.done(key, { pushedSha: sha, pushedAt });
  return { sha, pushedAt };
}
