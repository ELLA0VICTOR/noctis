# Noctis setup and operation

Start with the [local drill](../README.md#run-it-yourself). It uses the public `vpype-js` fork without writing to GitHub. Keep the two clones separate. Noctis reads its Git author from the Noctis clone, not the target clone.

## Configuration

Copy `noctis.config.example.json` to the ignored `noctis.config.json` or use the README's setup commands. The example has publishing enabled. Keep all three `publish` flags off when trying the public target fork. The seed for `.env` is [`.env.example`](../.env.example); put values only in the ignored `.env`, never in the JSON config.

| Setting | What it does |
| --- | --- |
| `target.repoPath` | Absolute path to a clean, separate Git clone of the target. |
| `target.forkUrl`, `target.remote`, `target.mainBranch` | Intended HTTPS GitHub fork, matching Git remote (normally `origin`), and the fork's own base branch (normally `main`). |
| `target.sonarProjectKey` | SonarQube Cloud EU project for the target; its base branch needs a CI analysis with coverage. |
| `target.testCommand`, `target.testGlobConvention` | The command must be `npx vitest run`. Leave the convention at `auto` or supply a repo-relative test directory. |
| `noctis.sonarProjectKey` | Noctis's own Sonar project, used to report its `main` gate. It is not the target PR gate. |
| `budgets.tirionTimeoutSec`, `maxTirionCallsPerTarget` | At most 900 seconds per call and two planned Tirion calls per target. The local drill disables the revision. |
| `budgets.maxTargetsPerPass`, `strykerTimeoutMin`, `sonarWaitMin`, `testRepeats` | Example: two targets per pass; caps are ten targets, 15 Stryker minutes and 12 Sonar minutes; the tests always run three times. |
| `shift.hours`, `shift.passIntervalMin` | Example defaults are seven hours and 15 minutes between passes. A shift can run for up to 24 hours. |
| `publish.pushBranches`, `sonarPullRequests`, `sonarBranchAnalysis` | For test-only PRs, enable the first two and leave branch analysis off. PR gating requires branch pushes and cannot be combined with Sonar branch analysis. With PR gating off, the original coverage path is available. |
| `exclude` | Repo-relative globs for paths Scout skips. |

### Publishing on your own fork

Use a public GitHub fork you own. Both Sonar projects use CI-based analysis; the fork's `main` should require the SonarCloud check. Sign in with `gh auth login --hostname github.com` for PRs, and run `gh auth setup-git --hostname github.com` or use another Git credential helper for pushes. A good result is an authenticated GitHub account with write access to your fork. For the `noctis doctor` check, the GitHub CLI must be on `PATH` only when PR gating is on.

Noctis opens a same-repository PR against the fork's own base only after the test-only allowlist, three passing Vitest runs and a real function-level Stryker improvement. The PR includes the before and after counts and run ID. The exact PR head must pass Sonar to be ready for manual merge. A failed gate holds the target, logs the failing conditions and leaves the PR open. If analysis is still missing after the configured wait (12 minutes in the example), the result stays pending and later shift passes recheck it. In PR mode, the drill pauses in a pending Sonar wait instead of at the local Critic checkpoint.

### A normal local pass

| Command | Good result |
| --- | --- |
| `noctis start first --max-targets 1` | Runs at most one target with the current config; use a new run ID. |
| `noctis status first` | Prints checkpoint status and the counted Tirion calls. |
| `noctis report first` | Writes Markdown and HTML paths. Open `runs/first/report.html` locally. |

With branch analysis off, a `local-coverage` value comes from Vitest, not a Sonar branch scan. A mutation gain without increased coverage can still be held in the local path.

## Models and service limits

- Tirion is the coding worker. This project uses a subscription-backed Tirion profile and requires filesystem and network isolation for the worker.
- Omega 1.9.0 runs the workflow. Gemini 3.1 Flash-Lite is first, with Gemini 3.5 Flash-Lite as the alternate within the same agent call. Use a Gemini Free-tier project rather than a paid model. This checkout does not use Ollama as a fallback.
- For HTTP 429 or 503 the Gemini client retries with 1s and 2s backoff. It honors `Retry-After` up to 10s; longer waits trigger failover. After a primary 429, later calls start on the alternate for 10 minutes. All requests count toward the caps of 249 per shift and nine per rolling minute.
- `model.call` records a request; `agent.answered` records an accepted live answer and its model; `agent.fallback` records a deterministic answer. Sonar reads retry transient errors twice without extending the verification deadline. A Tirion plan usage limit pauses new Tirion calls for 30 minutes without stopping other work.

## Overnight operation

Use a WSL Ubuntu host terminal or another Ubuntu host where `tirion doctor --linux-sandbox` passes. Keep the machine awake and on mains power, leave WSL running, and do not edit Noctis or its agents during a qualifying run. A checkout's lock permits one active pass or shift.

| Command | Good result |
| --- | --- |
| `noctis doctor` | Every check says `OK` before starting. |
| `noctis shift --hours 0.5 --id rehearsal` | A short rehearsal with its own report path, not qualifying evidence. |
| `noctis shift --hours 6.5 --id my-night` | A new overnight run with its own event log and a printed Morning Report path at the end. |
| `noctis shift --resume my-night` | Continues an interrupted shift from saved work, but no longer counts as continuous. Use the compatible workflow version. |

Omega checkpoints each workflow boundary. Noctis records Tirion writes, commits, pushes, PR creation and Sonar waits so resume can reuse completed work, the same PR and the existing deadline. During a short network outage the shift waits and retries without repeating a completed Tirion write. It does not apply shift-wide backoff to an isolated Sonar probe failure; Sonar requests and their gate still apply.

Read the report in this order: time and continuity; ready, held and pending counts; PR links and gate conditions; function scores; errors and environment details. Verify the entry gate against the analyzed SHA. A short rehearsal or a gate for an older commit is not qualifying evidence. Keep the two original Night1 and Night2 reports and logs as recorded. [Night2 evidence](NIGHT2.md) explains the clock, network waits and coverage measured later.
