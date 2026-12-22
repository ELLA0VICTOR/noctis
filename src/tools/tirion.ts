import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { TirionAttempt } from '../types.ts';
import { changedPaths, dedicatedWorktree } from './git.ts';
import { redactProcessOutput, runProcessBytes, selectEnv } from './process.ts';

const tools = ['read_slice', 'grep', 'glob', 'apply_patch', 'write_file', 'shell'];
const cliEnv = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'DISPLAY', 'TZ'];
const resultSchema = z.object({
  schema_version: z.literal(1),
  session_id: z.string().min(1).max(256).nullable(),
  outcome: z.object({
    status: z.enum(['completed', 'failed', 'cancelled', 'incomplete']),
    reason: z.string().nullish(),
  }),
  exit_code: z.number().int(),
  exit_classification: z.enum(['success', 'incomplete', 'structured_output_invalid', 'cancelled', 'permission_fail', 'connection_lost', 'budget_cap', 'failure']),
  final_text: z.string().nullish(),
  error: z.string().nullish(),
  usage: z.record(z.string(), z.unknown()).nullish(),
  sandbox_degraded: z.boolean().optional(),
  approval_bypass: z.unknown(),
});

function parseResult(stdout: Buffer, exitCode: number): z.infer<typeof resultSchema> | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(stdout);
    const result = resultSchema.safeParse(JSON.parse(text));
    return result.success && result.data.exit_code === exitCode ? result.data : null;
  } catch {
    return null;
  }
}

const planLimit = /\b(?:usage[ _-]limit|quota[ _-](?:exceeded|exhausted)|(?:hit|reached|exceeded) (?:your|the) (?:(?:weekly|daily|plan) )?limit|limit resets|out of (?:extra )?(?:usage|credits))\b/i;

async function writeStderr(path: string, text: string) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Tirion stderr requires an ordinary, unlinked log file');
    await file.chmod(0o600);
    await file.truncate(0);
    await file.writeFile(redactProcessOutput(text), 'utf8');
  } finally {
    await file.close();
  }
}

interface TirionInput {
  worktree: string;
  briefPath: string;
  stderrPath: string;
  timeoutSec: number;
  binary?: string;
  lockPath?: string;
}

export async function runTirion(input: TirionInput): Promise<TirionAttempt> {
  const { worktree, briefPath, stderrPath, timeoutSec, binary = 'tirion' } = input;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 900) throw new Error('Invalid Tirion timeout');
  const { path } = await dedicatedWorktree(worktree);
  const brief = resolve(briefPath);
  const file = await open(brief, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let prompt: string;
  try {
    if (!(await file.stat()).isFile()) throw new Error('Tirion brief must be an ordinary file');
    prompt = await file.readFile('utf8');
  } finally {
    await file.close();
  }
  await writeStderr(stderrPath, ''); // Fail before launching if diagnostics cannot be recorded safely.
  // Send the generated brief as input, not an @file the worker must be allowed to read.
  const args = [
    '-p', '-', '--cd', path, '--format', 'result-json',
    '--prompt-permission-mode', 'fail-on-ask', '--timeout', String(timeoutSec),
    '--access', 'workspace', '--shell-sandbox', 'required', '--no-subagents', '--no-memory-auto-save', '--ephemeral',
    ...tools.flatMap((tool) => ['--allow-tool', tool]),
  ];
  const command = input.lockPath ? 'flock' : binary;
  const commandArgs = input.lockPath ? ['-n', '-F', resolve(input.lockPath), binary, ...args] : args;
  const processResult = await runProcessBytes(command, commandArgs, {
    cwd: path, env: selectEnv(cliEnv), timeoutMs: timeoutSec * 1000, input: prompt,
  }).catch(async (error: unknown) => {
    await writeStderr(stderrPath, error instanceof Error ? error.message : 'Could not launch Tirion');
    return null;
  });
  if (!processResult) return { briefPath, tirionExit: 2, sessionId: null, filesChanged: await changedPaths(path), summary: 'Could not launch Tirion', status: 'usage_error' };
  const { exitCode, timedOut, stdout, stderr } = processResult;
  const diagnostic = stderr.overflow ? '[output exceeded limit]' : stderr.bytes.toString('utf8');
  await writeStderr(stderrPath, diagnostic);
  const result = stdout.overflow ? null : parseResult(stdout.bytes, exitCode);
  let status: TirionAttempt['status'] = 'failed';
  let summary = 'Tirion failed';
  if (timedOut || exitCode === 130 || exitCode === 143 || result?.outcome.status === 'cancelled') {
    summary = timedOut ? 'Tirion timed out' : 'Tirion was cancelled or timed out';
  } else if (exitCode === 2 || exitCode === 3) {
    status = 'usage_error';
    summary = 'Tirion rejected the command or configuration';
  } else if (result?.sandbox_degraded || (result?.approval_bypass != null && result.approval_bypass !== false)) {
    summary = 'Tirion reported degraded sandboxing or approval bypass';
  } else if (exitCode !== 0 && planLimit.test([diagnostic, result?.error, result?.outcome.reason, result?.final_text].join('\n'))) {
    status = 'unavailable';
    summary = 'Tirion plan usage limit reached';
  } else if (exitCode === 75 && (!result || result.exit_classification === 'connection_lost')) {
    status = 'disconnected';
    summary = 'Tirion lost its provider connection';
  } else if (exitCode === 0 && result?.outcome.status === 'completed' && result.exit_classification === 'success' && result.session_id) {
    status = 'completed';
    summary = result.final_text ?? 'Tirion completed';
  } else if (!result) {
    summary = 'Tirion did not return a valid result-json envelope';
  } else {
    summary = result.error ?? result.outcome.reason ?? result.final_text ?? summary;
  }
  return {
    briefPath, tirionExit: exitCode, sessionId: result?.session_id ? redactProcessOutput(result.session_id) : null,
    filesChanged: await changedPaths(path), summary: redactProcessOutput(summary).slice(0, 4000), status,
  };
}
