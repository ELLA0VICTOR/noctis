import { constants } from 'node:fs';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { redact } from '../log/redact.ts';
import { z } from 'zod';

const checkpointSchema = z.object({
  runId: z.string().min(1),
  workflowVersion: z.string().min(1),
  savedAt: z.iso.datetime(),
  omega: z.looseObject({
    id: z.string(),
    phase: z.enum(['after_superstep', 'waiting', 'failed', 'finished']),
    superstep: z.number().int(),
    createdAt: z.string(),
    completedNodeIds: z.array(z.string()),
    scheduledNodeIds: z.array(z.string()),
    matchedEdgeIds: z.array(z.string()),
    nextNodeIds: z.array(z.string()),
    state: z.record(z.string(), z.json()),
  }),
});

interface CheckpointEnvelope {
  runId: string;
  workflowVersion: string;
  savedAt: string;
  omega: AgentWorkflowCheckpoint;
}

export async function atomicWrite(path: string, contents: string): Promise<void> {
  const temporaryPath = `${path}.tmp`;
  const file = await open(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(contents, 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporaryPath, path);
  const handle = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The caller serializes writes for a run; readers see the last complete snapshot. */
export async function saveCheckpoint(directory: string, envelope: CheckpointEnvelope): Promise<void> {
  const serialized = JSON.stringify(envelope);
  for (const key of ['GEMINI_API_KEY', 'SONAR_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
    const value = process.env[key];
    if (value && serialized.includes(value)) throw new Error(`Checkpoint contains ${key}; refusing to save it`);
  }
  if (redact(serialized) !== serialized) throw Error('Checkpoint contains credential-like text; refusing to save it');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const current = join(directory, 'checkpoint.json');
  const previous = await readFile(current, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (previous !== undefined) await atomicWrite(join(directory, 'checkpoint.prev.json'), previous);
  await atomicWrite(current, serialized);
}

export async function loadCheckpoint(directory: string, workflowVersion: string): Promise<CheckpointEnvelope> {
  const raw = await readFile(join(directory, 'checkpoint.json'), 'utf8');
  const saved = checkpointSchema.parse(JSON.parse(raw));
  if (saved.workflowVersion !== workflowVersion) {
    throw new Error(`Checkpoint workflow version ${saved.workflowVersion} does not match ${workflowVersion}`);
  }
  return saved;
}
