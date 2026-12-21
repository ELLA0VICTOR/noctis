import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { doctor, nodeSupported } from '../src/doctor.ts';
import { getBase } from '../src/tools/git.ts';
import { runProcess } from '../src/tools/process.ts';
import { SonarClient } from '../src/tools/sonar.ts';
import { prepareStryker } from '../src/tools/stryker.ts';

vi.mock('../src/tools/git.ts', () => ({ getBase: vi.fn() }));
vi.mock('../src/tools/process.ts', () => ({ runProcess: vi.fn() }));
vi.mock('../src/tools/stryker.ts', () => ({ prepareStryker: vi.fn() }));
vi.mock('../src/tools/sonar.ts', () => ({ SonarClient: vi.fn(class { measures = vi.fn(async () => [{ uncoveredLines: 2 }]); }) }));
const cfg = await loadConfig('noctis.config.example.json');
const ok = { exitCode: 0, timedOut: false, stderr: '', stdout: '{"data":{"checks":[{"name":"provider:fixture","status":"ok"}]}}' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('SONAR_TOKEN', 'fixture-sonar-value');
  vi.stubEnv('GEMINI_API_KEY', 'fixture-model-value');
  vi.mocked(getBase).mockResolvedValue('known-sha');
  vi.mocked(runProcess).mockResolvedValue(ok);
  vi.mocked(prepareStryker).mockResolvedValue('/tools/stryker');
});
afterEach(() => vi.unstubAllEnvs());

it('enforces the actual minimum Node version', () => {
  expect(['v22.17.9', 'v22.18.0', 'v24.0.0', 'v21.90.1'].map(nodeSupported)).toEqual([false, true, true, false]);
});

it('checks authentication and coverage without returning credential values', async () => {
  const results = await doctor('/noctis', cfg);
  expect(results).toHaveLength(8);
  expect(results.every(({ ok }) => ok)).toBe(true);
  expect(results.find(({ name }) => name === 'Sonar')?.detail).toContain('1 files');
  expect(JSON.stringify(results)).not.toContain('fixture-sonar-value');
  expect(JSON.stringify(results)).not.toContain('fixture-model-value');
});

it('surfaces multiple independent setup problems instead of hiding them after the first error', async () => {
  vi.stubEnv('SONAR_TOKEN', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.mocked(runProcess).mockResolvedValue({ ...ok, exitCode: 1 });
  vi.mocked(getBase).mockRejectedValue(Error('Target checkout must be clean'));
  vi.mocked(prepareStryker).mockRejectedValue(Error('Stryker is missing'));
  const results = await doctor('/noctis', cfg);
  expect(results.filter(({ ok }) => !ok).map(({ name }) => name)).toEqual(['Tirion subscription', 'Required Tirion sandbox', 'Gemini', 'GitHub PR access', 'Sonar', 'Target', 'Stryker']);
  expect(SonarClient).not.toHaveBeenCalled();
});
