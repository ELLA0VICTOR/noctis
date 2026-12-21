const secretNames = ['GEMINI_API_KEY', 'SONAR_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN'] as const;
const tokens = /\b(?:AIza[\w-]{25,}|(?:sqp_|squ_|sqa_|gh[pousr]_|github_pat_|sk-)[\w-]{12,})\b/gi;
const bearer = /\bBearer\s+[A-Za-z0-9_.~+/-]{10,}={0,2}/gi;

export const secretMarker = '[REDACTED]';

export function redact(text: string, env = process.env): string {
  for (const name of secretNames) {
    const secret = env[name]?.trim();
    if (secret) text = text.replaceAll(secret, secretMarker);
  }
  return text.replace(tokens, secretMarker).replace(bearer, `Bearer ${secretMarker}`);
}

export function safeJson(value: unknown): string {
  return JSON.stringify(value, (key: string, item: unknown) => {
    if (key && /^(?:authorization|token|apiKey|secret)$/i.test(key)) return secretMarker;
    return typeof item === 'string' ? redact(item) : item;
  });
}

export function safeError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 2000);
}
