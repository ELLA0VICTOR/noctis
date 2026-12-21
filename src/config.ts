import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

const projectKey = z.string().min(1).regex(/^[\w.:-]+$/);
const positiveInt = z.number().int().positive();
const relativePath = z.string().regex(/^(?!\/)(?!.*(?:^|\/)\.\.?($|\/))[\w./-]+$/);
const targetSchema = z.object({
  repoPath: z.string().refine(isAbsolute, 'target.repoPath must be absolute'),
  forkUrl: z.url().regex(/^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\.git)?$/),
  remote: z.string().regex(/^[A-Za-z0-9][\w-]*$/),
  mainBranch: z.string().regex(/^[A-Za-z0-9][\w/-]*$/),
  sonarProjectKey: projectKey,
  testCommand: z.literal('npx vitest run'),
  testGlobConvention: z.union([z.literal('auto'), relativePath]),
}).strict();

export const configSchema = z.object({
  target: targetSchema,
  noctis: z.object({ sonarProjectKey: projectKey }).strict(),
  budgets: z.object({
    tirionTimeoutSec: positiveInt.max(900),
    maxTirionCallsPerTarget: positiveInt.max(2),
    maxTargetsPerPass: positiveInt.max(10),
    strykerTimeoutMin: positiveInt.max(15),
    sonarWaitMin: positiveInt.max(12),
    testRepeats: z.literal(3),
  }).strict(),
  shift: z.object({ hours: z.number().positive().max(24), passIntervalMin: positiveInt }).strict(),
  publish: z.object({ pushBranches: z.boolean(), sonarBranchAnalysis: z.boolean().default(false), sonarPullRequests: z.boolean().optional() })
    .strict().refine(({ sonarPullRequests, pushBranches, sonarBranchAnalysis }) => !sonarPullRequests || (pushBranches && !sonarBranchAnalysis),
      'Sonar PR gating requires branch pushes and cannot be combined with Sonar branch analysis'),
  exclude: z.array(z.string().min(1)),
}).strict();

export type Config = z.infer<typeof configSchema>;

export async function loadConfig(path: string): Promise<Config> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  return configSchema.parse(raw);
}
