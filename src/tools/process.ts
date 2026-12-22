import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { redact } from '../log/redact.ts';

interface ProcessOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  input?: string;
}

const outputLimit = 1024 * 1024;
const inherited = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'DISPLAY'];
const secretKey = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIALS|AUTHORIZATION)(?:$|_)/i;

export function selectEnv(names: readonly string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(names.flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
}

export function redactProcessOutput(text: string, extraEnv?: NodeJS.ProcessEnv): string {
  const values = new Set([...Object.entries(process.env), ...Object.entries(extraEnv ?? {})]
    .flatMap(([key, value]) => secretKey.test(key) && value ? [value] : []));
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(value, '[REDACTED]');
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) text = text.replaceAll(escaped, '[REDACTED]');
  }
  return redact(text).replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]');
}

function capture() {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  return {
    add(chunk: Buffer) {
      const remaining = outputLimit - size;
      if (chunk.length > remaining) overflow = true;
      if (remaining <= 0) return;
      const part = chunk.subarray(0, remaining);
      chunks.push(part);
      size += part.length;
    },
    finish: () => ({ bytes: Buffer.concat(chunks, size), overflow }),
  };
}

// Internal structured consumers (e.g. Git's NUL-delimited output) must check overflow
// and redact diagnostics themselves, never changing machine data before parsing it.
export async function runProcessBytes(command: string, args: readonly string[], options: ProcessOptions) {
  const { cwd, timeoutMs, signal, input } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('Invalid process timeout');
  }
  const stdout = capture();
  const stderr = capture();
  if (signal?.aborted) {
    return { exitCode: 143, timedOut: false, stdout: stdout.finish(), stderr: stderr.finish() };
  }
  if (process.platform === 'win32') throw new Error('Process isolation requires a POSIX process group');
  const env = Object.fromEntries(Object.entries(options.env ?? selectEnv(inherited))
    .filter(([name]) => !secretKey.test(name)));

  return new Promise<{ exitCode: number; timedOut: boolean;
    stdout: ReturnType<typeof stdout.finish>; stderr: ReturnType<typeof stderr.finish> }>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, detached: true,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    child.stdout?.on('data', stdout.add);
    child.stderr?.on('data', stderr.add);
    let timedOut = false;
    let aborted = false;
    const kill = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          cleanup();
          reject(new Error('Could not terminate child process group'));
        }
      }
    };
    const onAbort = () => { aborted = true; kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.once('exit', kill); // Also reap descendants that outlive a normally exiting command.
    child.once('error', (error) => {
      cleanup();
      reject(new Error(redactProcessOutput(error.message, options.env)));
    });
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      // A worker that exits before reading input still has a meaningful exit status.
      if (error.code === 'EPIPE') return;
      cleanup();
      kill();
      reject(new Error('Could not send input to child process'));
    });
    child.stdin?.end(input);
    child.once('close', (code, exitSignal) => {
      cleanup();
      const exitCode = timedOut ? 124 : aborted ? 143 : code ?? (exitSignal ? 128 + constants.signals[exitSignal] : 1);
      resolve({ exitCode, timedOut, stdout: stdout.finish(), stderr: stderr.finish() });
    });
  });
}

export async function runProcess(command: string, args: readonly string[], options: ProcessOptions):
Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string }> {
  const result = await runProcessBytes(command, args, options);
  const clean = ({ bytes, overflow }: typeof result.stdout) => {
    // Do not return an unterminated secret/diagnostic cut off at the capture boundary.
    if (overflow) return '[output exceeded limit]';
    const text = redactProcessOutput(bytes.toString('utf8'), options.env);
    return text.length > outputLimit ? '[output exceeded limit]' : text;
  };
  return { ...result, stdout: clean(result.stdout), stderr: clean(result.stderr) };
}
