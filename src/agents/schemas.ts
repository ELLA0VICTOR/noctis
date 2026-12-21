import { z } from 'zod';

const sentence = z.string().trim().min(1).max(240).regex(/^[^\r\n]+$/);
const ids = z.array(z.string().max(100)).max(20);
export const scoutSchema = z.union([
  z.object({ file: z.string(), functionName: z.string(), reason: sentence, expectedRisk: z.enum(['low', 'medium', 'high']) }).strict(),
  z.object({ decline: z.literal(true), reason: sentence }).strict(),
]);
export const writerSchema = z.object({ mutantIds: ids, summary: sentence }).strict();
export const criticSchema = z.object({ retry: z.boolean(), mutantIds: ids, brief: sentence }).strict();
export const reporterSchema = z.object({ sentence }).strict();

export function parseResponse(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```')) return JSON.parse(trimmed) as unknown;
  const start = trimmed.slice(3, 7).toLowerCase() === 'json' ? 7 : 3;
  return JSON.parse(trimmed.slice(start, -3).trim()) as unknown;
}
