# Noctis · night of Mon 21 Dec

- **Report ID:** phase1-routed
- **Start:** 2026-12-21T15:22:20.395+01:00 WAT / 2026-12-21T14:22:20.395Z UTC
- **End:** 2026-12-21T15:26:31.172+01:00 WAT / 2026-12-21T14:26:31.172Z UTC
- **Duration:** 0h 4m 10s
- **Run count:** 1
- **Failed passes:** None
- **Target bases:** eee42ac8b81be0c79f943ae1d93e368ed69bb8f5

- **Functions checked:** 1
- **Tests kept:** 1
- **Held for daylight:** 0

## Kept

| Target | Base SHA | Why Sonar picked it | Mutants caught | Coverage | Tirion attempts | Sonar | Branch |
| --- | --- | --- | --- | --- | --- | --- | --- |
| src/ops/layerops.ts › lcopy | eee42ac8b81be0c79f943ae1d93e368ed69bb8f5 | 30 uncovered lines; complexity 84 | 11/39 → 38/39 | 86.99% → 87.07% &#40;local-coverage&#41; | 1 | local | noctis/t-46ada94227c5 |

**First missed mutants — src/ops/layerops.ts › lcopy**

- Line 48: destLayer → true — Not caught by retry

## Held for daylight

No targets held.

## What went wrong tonight

- 2026-12-21T14:21:54.458Z · phase1-routed · agent.fallback — agent: Scout; reason: Unexpected additional provider call
- 2026-12-21T14:23:17.185Z · phase1-routed · agent.fallback — agent: Writer; target: t-46ada94227c5; reason: Unexpected additional provider call
- 2026-12-21T14:24:57.389Z · phase1-routed · resume.started — checkpointId: workflow&#95;checkpoint&#95;abbd270f-6e87-4b20-8c8b-ed1fe93a4b23; slot: 1; next: critic1
- 2026-12-21T14:24:57.396Z · phase1-routed · reconcile — reason: resume&#95;from&#95;checkpoint; completed: &#91;"scout","baseline","prepare","write1","gate1"&#93;
- 2026-12-21T14:25:55.153Z · phase1-routed · agent.fallback — agent: Critic; target: t-46ada94227c5; reason: Unexpected additional provider call

## Reproduction and versions

- **Noctis main gate:** Not recorded
- **Gate SHA:** Not recorded
- **Workflow version:** Not recorded
- **Tirion version:** Not recorded
- **Omega version:** Not recorded
- **Model:** Not recorded

Reproduce one target in the target fork (with the recorded commit available):

    git switch --detach 71cd0390c4c73a9353e9224fecc66696b5aff5a9 && npx vitest run './tests/parity/layerops.noctis.test.ts'
