import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCheckpoint, saveCheckpoint } from '../src/workflow/checkpoint.ts';

const savedAt = '2026-01-01T00:00:00.000Z';
const envelope = {
  runId: 'local-proof', workflowVersion: 'bw-1', savedAt,
  omega: {
    id: 'cp-1', phase: 'after_superstep' as const, superstep: 0, createdAt: savedAt,
    completedNodeIds: ['first'], scheduledNodeIds: ['first'], matchedEdgeIds: ['first-second'],
    nextNodeIds: ['second'], state: { input: { file: 'src/unit.ts' } },
  },
};

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'noctis-test-')); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe('checkpoint persistence', () => {
  it('replaces a stale temporary write and preserves the previous complete checkpoint', async () => {
    await saveCheckpoint(dir, envelope);
    expect(await loadCheckpoint(dir, 'bw-1')).toEqual(envelope);
    await writeFile(join(dir, 'checkpoint.json.tmp'), '{"partial":');
    const second = { ...envelope, omega: { ...envelope.omega, id: 'cp-2' } };
    await saveCheckpoint(dir, second);
    expect(await loadCheckpoint(dir, 'bw-1')).toEqual(second);
    expect(JSON.parse(await readFile(join(dir, 'checkpoint.prev.json'), 'utf8'))).toEqual(envelope);
    await expect(access(join(dir, 'checkpoint.json.tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a checkpoint from an incompatible workflow version', async () => {
    await saveCheckpoint(dir, envelope);
    await expect(loadCheckpoint(dir, 'bw-2')).rejects.toThrow('Checkpoint workflow version bw-1 does not match bw-2');
  });

  it('does not replace the checkpoint if a secret appears in checkpoint state', async () => {
    await saveCheckpoint(dir, envelope);
    const secret = 'test-only-credential';
    vi.stubEnv('SONAR_TOKEN', secret);
    await expect(saveCheckpoint(dir, { ...envelope, omega: { ...envelope.omega, state: { input: secret } } }))
      .rejects.toThrow('Checkpoint contains SONAR_TOKEN');
    expect(await loadCheckpoint(dir, 'bw-1')).toEqual(envelope);
  });
});
