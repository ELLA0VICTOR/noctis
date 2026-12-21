# Noctis: build spec

WeMakeDevs Night Shift AI Hackathon entry.
Closes Wed 23 Dec 2026, 23:59 IST = **19:29 WAT**. Our submit target: Wed 23 Dec, 15:00 WAT.
Builder: **Tirion** (required by the rules as the main builder), working phase by phase with the gates in Section 24. Claude reviewed the design; list it in the README as a secondary tool.

Notation: **[VERIFY]** = a platform fact to confirm against the installed package or live docs before relying on it. If it turns out different, use what is real and note it in the gate report. Never fake a result to match this spec.

---

## 1. The pitch

**Noctis writes tests for your code overnight, then proves they catch real bugs.** It asks SonarQube Cloud which complex functions in a real repo have the most uncovered lines, has Tirion write tests for one at a time, and then checks those tests with mutation testing (Stryker): it makes small deliberate changes to the code and sees whether the new tests notice. Tests that cover lines but catch nothing go back to Tirion with the exact changes they missed. Only tests that catch real bugs are kept. In the morning there is a short report: what was kept, what was held, and why.

Video hook (only if it is what really happened that night): "Tirion's first tests covered 92% of the function. They still missed 7 of 19 planted changes. Here's what it did next."

## 2. Who it is for

- **Primary:** a maintainer or small team with coverage debt on a TypeScript repo, who wants new tests they can trust without reviewing hollow ones.
- **Why overnight:** mutation testing is slow (minutes per file), and the queue of untested complex code is long. It is the kind of chore nobody does by day.
- **Why a team would leave it running:** it only adds test files, never changes production code, never merges, pushes only to a branch on a repo you own, and says plainly when it gives up.

## 3. Rules that bind the build (from the live event pages, Dec 21)

1. Tirion is the main builder. Other AI tools allowed, listed in the README.
2. Agents run on Omega (Future AGI). At least two genuinely cooperating agents.
3. Repo, agents and SonarQube project created during the event window (Dec 17 to Dec 23 IST).
4. Public repo, open-source license, README, no secrets.
5. Main passes the event's quality gate, **unchanged**. Default Sonar way, on new code: A ratings (reliability, security, maintainability), all hotspots reviewed, **coverage ≥ 80%**, duplication ≤ 3%. Everything in this repo is new code.
6. Agents run unattended **6+ continuous hours**, timestamped log. Answering an agent counts as touching it.
7. Pull-the-plug test in the video. Judges run it themselves on finalists.
8. Video ≤ 3 minutes showing Tirion building, agents running, the stop-and-resume.
9. Faked logs, staged demos or recycled projects disqualify. No employer code or data.
10. Feedback form on Tirion and Omega at submission.

## 4. Rubric map

| Criterion | Pts | What the judge must see | Where |
|---|---|---|---|
| Tirion + SonarQube | 25 | Footage of Tirion building Noctis; Sonar choosing the target; Tirion writing and revising tests; Sonar confirming coverage on Tirion's branch; Noctis's own gate green | §9, §11, §19 |
| Omega | 25 | Four named agents with clear jobs, a real workflow, checkpoints, a hard kill and a clean resume | §7, §8, §13, §16 |
| Working together | 20 (tie-break) | One target traced Sonar → Omega → Tirion → Stryker → Tirion → Sonar, each decision with its evidence | §7, §17 |
| Real team leaves it running | 20 | Tests only, path allowlist, budgets, idempotent side effects, honest holds, a 7-hour log | §9, §13, §15 |
| Video | 10 | Clear real proof in under 3 minutes | §23 |
| Bonus: Morning Report | AirPods | Clear, useful, honest about failures, readable | §17 |

## 5. Environment and accounts

- Everything runs in **WSL Ubuntu** on Victor's Windows PC, one environment, data under `~/`. (Omega's CLI-subagent feature is untested on Windows.)
- Node ≥ 22.18 inside WSL. Git. Python not needed.
- Tirion CLI installed in WSL (`install.sh --no-app`), signed in with ChatGPT plan (fallback Claude plan, then `GEMINI_API_KEY`). Spend cap `session_cost_cap_usd` set in Tirion settings for any keyed provider.
- Omega: npm `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega` (CLI), v1.9.x **[VERIFY exports]**.
- Omega model: Gemini API free tier, `GEMINI_API_KEY`, model string from env `NOCTIS_MODEL` (default `google:gemini-3.5-flash` **[VERIFY name and free-tier limits]**). Fallback `ollama:<model>`.
- SonarQube Cloud (free, public projects), signed in with GitHub. One token in `SONAR_TOKEN`.
- GitHub: Victor's account. Two repos (Section 6).
- Victor's own steps only: sign-ins, creating the two Sonar projects, forking the target, adding repo secrets, approving the first push, marking hotspots reviewed in the Sonar UI after reading them.

## 6. Repos and Sonar projects

| | Entry | Target |
|---|---|---|
| Repo | `ELLA0VICTOR/noctis` (public, MIT) | `ELLA0VICTOR/vpype-js`, fork of `plottertools/vpype-js` |
| Sonar project | `ELLA0VICTOR_noctis` (entry, CI analysis with LCOV) | `ELLA0VICTOR_vpype-js` (target, separate from the entry) |
| Gate | Must pass, unchanged | Informational. Not part of the submission requirement |
| Changed by Noctis at night | Never | Only `noctis/*` branches with new test files |

### 6.1 Target selection criteria (Tirion checks and shows evidence)
- License MIT or Apache-2.0. TypeScript. Vitest ≥ 2 as the test runner (no browser mode).
- `npm ci` + full test run under 60 s in WSL.
- Line coverage roughly 50–85%.
- At least 8 source files with cognitive complexity ≥ 10 and uncovered lines.
- Stryker on one candidate file finishes in < 5 min with `concurrency: 2`.
- Pure-ish library code (no network, no DB) so tests are deterministic.
- The only change Noctis ever makes to the fork's main: adding the CI workflow and `sonar-project.properties` (one commit, clearly labeled). Never seed bugs, never edit source to create work.

## 7. Architecture

### 7.1 Folder layout
```
noctis/
  src/
    cli.ts                 # command parsing, exit codes
    config.ts              # load + validate noctis.config.json (zod)
    shift.ts               # overnight launcher (Section 15)
    workflow/
      define.ts            # Omega workflow definition (steps, agents)
      runner.ts            # build runtime + AgentWorkflowRunner, onEvent saver
      checkpoint.ts        # atomic save/load of checkpoints
      ledger.ts            # idempotency ledger for side effects
      reconcile.ts         # what to do on resume before any side effect
    agents/
      scout.ts             # Omega agent: pick target + rationale
      writer.ts            # Omega agent: build Tirion brief, supervise Tirion
      critic.ts            # Omega agent: survivors -> retry brief
      reporter.ts          # Omega agent: plain-words report lines
      schemas.ts           # zod schemas for every agent output
    tools/
      sonar.ts             # SonarQube Cloud Web API client
      stryker.ts           # run Stryker on one file, parse report
      tirion.ts            # run Tirion headless, parse result-json
      git.ts               # worktrees, commits, branches, push
      tests.ts             # run vitest N times on a file set
      allowlist.ts         # diff path rules
    decide/
      rank.ts              # deterministic ranking of Sonar measures
      score.ts             # mutation score maths
      release.ts           # keep / hold decision (pure)
    report/
      model.ts             # report data model
      markdown.ts
      html.ts              # single static file, no external assets
    log/
      events.ts            # JSONL writer, UTC timestamps, redaction
  test/                    # unit + integration tests (Section 20)
  test/fixtures/           # Stryker reports, Sonar responses, fake tirion
  runs/                    # committed: safe shift logs + reports only
  .noctis/               # NOT committed: checkpoints, ledger, worktrees, pids
  docs/SPEC.md             # this file
  noctis.config.example.json
  sonar-project.properties
  .github/workflows/ci.yml
  README.md  LICENSE  AGENTS.md(optional)
```

### 7.2 One target, end to end
```
Scout ──► Baseline ──► Writer(Tirion #1) ──► Critic ──┬─► Release ──► Report line
 (agent)  (tool step)   (agent + tool)       (tool +   │   (pure)
                                              agent)   └─► Writer(Tirion #2) ──► Critic(recheck) ──► Release
```
Every arrow is an Omega step boundary with its own checkpoint. Each expensive step (Stryker, Tirion, Sonar wait) is alone in its superstep so a kill re-runs at most that one step **[VERIFY superstep grouping in installed version]**.

### 7.3 Workflow steps

| # | Step | Kind | Input | Output (saved in checkpoint) | Side effects |
|---|---|---|---|---|---|
| 1 | `scout` | agentStep (Scout) | config, Sonar measures, exclusion list (already done/held) | `Target` (Section 12.4) | none |
| 2 | `baseline` | toolStep | Target | `MutationResult` for existing suite | writes `.noctis/work/<key>/baseline.json` |
| 3 | `prepare` | toolStep | Target | worktree path, base SHA | creates git worktree on `noctis/<targetId>` |
| 4 | `write1` | agentStep (Writer) → Tirion | Target, baseline survivors | `TirionAttempt` + test commit SHA | Tirion call (ledger key `…:tirion:1`), commit in worktree |
| 5 | `gate1` | toolStep | worktree | allowlist result, 3× test runs | none |
| 6 | `critic1` | toolStep + agentStep (Critic) | worktree | `MutationResult` after, retry brief or `null` | Stryker run |
| 7 | `write2` | agentStep (Writer) → Tirion, only if retry brief | retry brief | `TirionAttempt` #2 | Tirion call (`…:tirion:2`), commit |
| 8 | `critic2` | toolStep, only if write2 ran | worktree | `MutationResult` final | Stryker run |
| 9 | `publish` | toolStep, only if release would keep | worktree | pushed SHA | `git push` to fork (ledger key `…:push`) |
| 10 | `sonarCheck` | toolStep | branch name, SHA | `SonarVerdict` (verified / pending / failed) | polls Sonar up to 12 min |
| 11 | `release` | toolStep (pure `decide/release.ts`) | everything above | `Decision` | none |
| 12 | `report` | agentStep (Reporter) | Decision + evidence | report line text | appends to run report |

Conditional steps use Omega's routing/conditional edges **[VERIFY API]**; if not available, the step runs and returns `skipped` with a reason.

## 8. Agents (Omega)

All agent outputs are validated with zod. Invalid output → one retry with the validation error → fallback to the deterministic default stated below, logged as `agent_fallback`. No agent can change config, expected values, the allowlist, Stryker config or anything in Noctis's own repo.

### 8.1 Scout
- **Job:** choose the next target and explain why in one sentence.
- **Input:** top 10 files from `decide/rank.ts` (deterministic score = `uncovered_lines × log2(1 + cognitive_complexity)`, ties by path), with Sonar issue counts, plus each file's exported function list (from a TypeScript AST read, `typescript` compiler API) and the done/held list.
- **Output:** `{ file, functionName, reason, expectedRisk: "low"|"medium"|"high" }`.
- **Must decline:** files that do I/O, use timers or randomness without injection, or are generated. Decline is a valid output (`{ decline: true, reason }`).
- **Fallback:** highest-ranked eligible file, its longest exported function.

### 8.2 Writer
- **Job:** turn the Target and the baseline survivors into a Tirion brief, run Tirion, and summarise what Tirion did.
- **Brief template** (agent fills the bracketed parts, the rest is fixed text):
  ```
  Write new Vitest tests for [functionName] in [file] of this repository.
  Put them in a NEW file at [testPath]. Do not edit any other file.
  Do not change production code, existing tests, configs or package files.
  The current tests leave these behaviours unchecked (mutants that survived):
  [list: line, original -> mutated, mutator]
  Write tests that would fail if any of those changes were made, using
  real inputs and exact expected values derived from the code's documented
  behaviour. No snapshot tests. No mocking of the function under test.
  Run the tests with [testCommand] and make sure they pass before finishing.
  ```
- **testPath rule:** same folder convention as the target's existing tests, file name `<basename>.noctis.test.ts`.
- **Output:** `{ briefPath, tirionExit, sessionId, filesChanged[], summary }`.

### 8.3 Critic
- **Job:** read the post-Tirion Stryker result. If survivors remain that are reachable by the new tests (mutant line inside the target function), write a retry brief listing them precisely. If none, or only unreachable ones, say so.
- **Output:** `{ retry: boolean, survivorsTargeted: MutantRef[], brief?: string }`.
- **Limit:** at most one retry per target. The Critic cannot lower the bar.

### 8.4 Reporter
- **Job:** write one plain sentence per target for the Morning Report, from the Decision and evidence only. Allowed to be a little human ("I left this one for daylight: the function reads the system clock"). Must not claim anything not in the evidence; the line is checked against the Decision fields (kept/held, numbers) and rejected if numbers differ.
- **Fallback:** a template sentence.

### 8.5 Model calls budget
About 4–5 model calls per target (Scout, Writer, Critic, Reporter, maybe Writer #2). A 7-hour night at ~25 targets ≈ 125 calls. Keep under the free-tier daily limit **[VERIFY]**; on HTTP 429 back off with jitter up to 10 min, then fall back to deterministic defaults for that target and log `model_rate_limited`.

## 9. Tirion worker

- Command (run in the worktree):
  `tirion -p @<briefPath> --cd <worktree> --format result-json --prompt-permission-mode fail-on-ask --timeout 900`
  plus the access/sandbox flag that limits writes to the worktree **[VERIFY flag name and values in `tirion --help`]**.
- Parse stdout JSON: `final_text`, `outcome`, `session_id`, `usage`. Keep stderr to a redacted file.
- Exit codes: `0` ok; `1` stopped/failed → attempt failed; `75` provider connection lost → retry once after 60 s (safe per docs); `130/143` cancelled or timeout → attempt failed; `2/3` → bug in Noctis, stop the target and log `tirion_usage_error`.
- Usage-limit messages from the plan (ChatGPT/Claude) → mark target `held: tirion_unavailable`, pause Tirion calls for 30 min, continue with non-Tirion work (Sonar rechecks of pending branches).
- After Tirion returns, Noctis (not Tirion) runs `git status --porcelain` and `allowlist.ts`:
  - allowed: exactly one new file matching the testPath.
  - anything else changed → revert those paths in the worktree, record `allowlist_violation` with the paths, and **hold** the target (do not silently keep the test file).
- Noctis commits the test file itself: message `test(<file>): noctis tests for <fn> [bw:<targetKey>:<attempt>]`. The trailer makes the commit findable on resume.
- Never invoke Tirion on Noctis's own repo from inside a run. Never pass Tirion any token.

## 10. Stryker

- Installed in the **target fork's worktree** as dev deps at run time only if missing: `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` (10.2.x). To avoid touching the fork's package files, install into a Noctis-managed tools folder and point Stryker at it, or run with `npx -p` **[VERIFY simplest way that leaves package.json untouched]**. If not possible, the one-time CI commit to the fork's main may add them as devDependencies (labeled).
- Config written by Noctis to `.noctis/work/<key>/stryker.config.json` (outside the repo tree or git-ignored):
  ```json
  {
    "testRunner": "vitest",
    "vitest": { "related": true },
    "mutate": ["<file>"],
    "reporters": ["json", "clear-text"],
    "jsonReporter": { "fileName": "<abs>/mutation.json" },
    "concurrency": 2,
    "timeoutMS": 10000,
    "tempDirName": "<abs>/.stryker-tmp",
    "cleanTempDir": true
  }
  ```
- Scope the score to the target function: filter mutants whose location is inside the function's line range (from the AST). Report both file-level and function-level numbers; decisions use function-level.
- Parse `mutation.json` (mutation-testing-report-schema): per mutant `status` (Killed, Survived, NoCoverage, Timeout, CompileError, RuntimeError, Ignored), `location`, `mutatorName`, `replacement`.
- Score = (Killed + Timeout) / (Killed + Timeout + Survived + NoCoverage). Exclude CompileError/RuntimeError/Ignored and count them separately.
- Hard limit per Stryker run: 15 min wall clock, then kill and hold `stryker_timeout`.

## 11. SonarQube Cloud

Base `https://sonarcloud.io/api`, header `Authorization: Bearer $SONAR_TOKEN` **[VERIFY host for the account region]**.

| Use | Endpoint |
|---|---|
| Rank targets | `GET measures/component_tree?component=<key>&branch=main&qualifiers=FIL&strategy=leaves&metricKeys=uncovered_lines,coverage,cognitive_complexity,ncloc&ps=500` |
| Issues on a file | `GET issues/search?componentKeys=<key>&branch=<b>&files=<path>&resolved=false` |
| Branch analysed yet? | `GET project_branches/list?project=<key>` (look for branch + analysisDate after push time) |
| Coverage on branch | `GET measures/component?component=<key>&branch=<b>&metricKeys=coverage,uncovered_lines` |
| Gate status | `GET qualitygates/project_status?projectKey=<key>&branch=<b>` |

- `sonarCheck` passes (`verified`) when the branch analysis for the pushed SHA exists, overall coverage on the branch > main, and no new unresolved issues on the new test file. If the analysis doesn't appear within 12 min: `pending`, and the shift re-checks pending branches in later passes. If branch analysis isn't available on the free plan **[VERIFY in Phase 0]**: use local coverage (vitest `--coverage` on the worktree) and label `local-coverage` in the report. Never mark Sonar as verified without the API answer.
- Noctis's report shows the entry repo's gate for main with SHA (`qualitygates/project_status?projectKey=noctis`).

## 12. Data formats

### 12.1 `noctis.config.json` (example committed, real one git-ignored)
```json
{
  "target": {
    "repoPath": "/home/kolev/targets/<fork>",
    "remote": "origin",
    "mainBranch": "main",
    "sonarProjectKey": "<org>_<fork>",
    "testCommand": "npx vitest run",
    "testGlobConvention": "auto"
  },
  "noctis": { "sonarProjectKey": "<org>_noctis" },
  "budgets": {
    "tirionTimeoutSec": 900,
    "maxTirionCallsPerTarget": 2,
    "maxTargetsPerPass": 2,
    "strykerTimeoutMin": 15,
    "sonarWaitMin": 12,
    "testRepeats": 3
  },
  "shift": { "hours": 7, "passIntervalMin": 15 },
  "publish": { "pushBranches": true },
  "exclude": ["**/*.d.ts", "**/generated/**"]
}
```

### 12.2 Event log `runs/<shiftId>/<runId>.jsonl` (one JSON per line)
```json
{"ts":"2026-12-21T20:31:04.112Z","shift":"night1","run":"night1-p03","seq":41,"kind":"step.completed","step":"critic1","target":"t-7f3a","data":{"killed":12,"survived":7,"noCoverage":0,"durationMs":184233}}
```
`kind` values: `shift.started`, `shift.ended`, `pass.started`, `pass.ended`, `step.started`, `step.completed`, `step.failed`, `checkpoint.saved`, `drill.pause`, `resume.started`, `reconcile`, `tirion.call`, `tirion.result`, `allowlist.violation`, `sonar.pending`, `sonar.verified`, `agent.fallback`, `model.rate_limited`, `decision`, `error`. Timestamps UTC ISO with ms. `seq` monotonic per run. Redaction (Section 21) applied before write.

### 12.3 Checkpoint `.noctis/runs/<runId>/checkpoint.json`
The Omega `AgentWorkflowCheckpoint` as emitted on `workflow.checkpointed`, wrapped:
```json
{ "runId": "...", "workflowVersion": "bw-1", "savedAt": "...", "omega": { /* checkpoint object as-is */ } }
```
Written to `checkpoint.json.tmp` then `rename`. Previous kept as `checkpoint.prev.json`. `workflowVersion` must match on resume, else refuse with a clear message.

### 12.4 Target
```json
{ "targetId": "t-7f3a", "key": "<fork>@<baseSha>:<file>#<fn>", "file": "src/x.ts", "functionName": "parseRange",
  "lines": [40, 112], "sonar": { "uncoveredLines": 31, "cognitiveComplexity": 18, "issues": 2 },
  "reason": "...", "baseSha": "..." }
```

### 12.5 Ledger `.noctis/ledger.json`
Map of side-effect key → record. Keys: `<targetKey>:tirion:<n>`, `<targetKey>:commit:<n>`, `<targetKey>:push`. Record: `{ status: "started"|"done", startedAt, doneAt, result: { sessionId?, sha?, pushedSha? } }`. Atomic writes. Written `started` before the effect, `done` after.

### 12.6 Decision
```json
{ "targetId": "t-7f3a", "outcome": "kept"|"held", "reason": "string code", "plain": "sentence",
  "before": {"killed":5,"survived":14,"score":0.26}, "after": {"killed":18,"survived":1,"score":0.95},
  "attempts": 2, "coverage": {"source":"sonar"|"local-coverage","main":71.2,"branch":74.9},
  "sonar": "verified"|"pending"|"failed"|"local", "branch": "noctis/t-7f3a", "sha": "...", "testFile": "..." }
```
Hold reason codes: `declined_by_scout`, `baseline_failed`, `tests_flaky`, `tests_fail`, `allowlist_violation`, `no_improvement`, `tirion_failed`, `tirion_unavailable`, `stryker_timeout`, `outcome_unknown_after_crash`, `sonar_failed`.

## 13. Checkpoint, resume, idempotency

- `runner.ts` builds the runtime and runner identically for start and resume; `onEvent` saves on `workflow.checkpointed` (atomic) and logs `checkpoint.saved` with `completedSteps` and `nextStep`.
- Resume: load checkpoint, verify `workflowVersion`, call `runner.resume(workflow, checkpoint.omega.state.input, { checkpoint: checkpoint.omega })` **[VERIFY signature]**, log `resume.started` with the same `runId` field as the original (Omega may issue a new internal id; log both).
- Before any side-effect step re-runs, `reconcile.ts` checks:
  - Tirion: ledger `done` for this key → do not call; reuse the recorded result and find its commit by trailer. Ledger `started` without `done` (killed mid-call) → look in the worktree for the trailer commit; if present, mark done; if the worktree has uncommitted changes, discard them and call Tirion again **once**, logged as `reconcile: tirion_repeated_after_crash`; if a second crash repeats this, hold `outcome_unknown_after_crash`.
  - Push: compare `git ls-remote` for the branch with the ledger SHA; if already there, mark done.
  - Stryker / tests / Sonar reads: safe to repeat.
- A completed target never appears twice in the report (report lines keyed by `targetId`, last write wins only within the same run).

## 14. CLI

| Command | Does |
|---|---|
| `noctis doctor` | Checks Node version, Tirion on PATH and signed in (`tirion doctor --json`), `GEMINI_API_KEY` present (never printed), `SONAR_TOKEN` works, target repo clean, Stryker resolvable. Exit 0/1 with a checklist |
| `noctis start <runId> [--max-targets N]` | One run (one pass) |
| `noctis resume <runId>` | Resume from checkpoint |
| `noctis drill <runId>` | Start with a pause after `write1` is checkpointed; prints `DRILL: kill now with noctis kill <runId>` and waits 60 s, then continues into `critic1` (Stryker) |
| `noctis kill <runId>` | Reads `.noctis/runs/<runId>/pid`, sends SIGKILL (for judges) |
| `noctis status <runId>` | Completed steps, next step, Tirion calls so far, last event |
| `noctis shift --hours 7 --id night1` | Overnight launcher |
| `noctis report <runId|shiftId>` | Rebuild MD + HTML from logs |

Exit codes: 0 ok, 1 run failed, 2 bad usage, 3 not found, 4 doctor failed.

## 15. Overnight launcher (`shift.ts`)

- Writes `shift.started` (UTC + WAT), PID file, planned end.
- Loop until end: start pass `night1-pNN` (each pass is a full `start` run handling up to `maxTargetsPerPass`), then wait until the next 15-minute boundary or start immediately if the pass ran over.
- When the queue is empty: the pass does real maintenance work instead: re-check `pending` Sonar branches, re-run kept tests 3× to catch late flakiness, re-read Sonar measures for new eligible files. A pass with nothing to do still logs a timestamped zero-change result. No sleeping timers pretending to work.
- A failed pass is logged with its id and the shift continues. If the process itself dies, the next `noctis shift --resume night1` continues the shift log, but the run then no longer counts as continuous: the report says so.
- At end: `shift.ended`, totals, and builds the Morning Report.
- Not Noctis's job but in README: Windows sleep off, PC on mains, WSL kept alive (open terminal).

## 16. Pull-the-plug drill

1. `noctis drill demo1` → log shows `drill.pause` with `completed: [scout, baseline, prepare, write1, gate1]`, `next: critic1`.
2. During the next Stryker run (or the pause), `noctis kill demo1` (SIGKILL).
3. `noctis resume demo1` → log shows `resume.started`, `reconcile` lines, `critic1` running, `tirion.call` count for the target still 1.
4. `noctis status demo1` and the report show one line for the target.
Recorded in one continuous shot for the video. Separate from the 6-hour shift. README section "Try to break it" lets judges do it on a fresh clone with a one-target config.

## 17. Morning Report

Files: `runs/<shiftId>/report.md` and `runs/<shiftId>/report.html` (one file, inline CSS, no external fonts or scripts, works offline). Design: dark background (#0b0b0c), one accent colour, system font, no gradients, no pill badges, no emoji, tabular numbers.

Layout:
1. **Header:** "Noctis · night of Mon 21 Dec" · shift start and end in WAT and UTC · duration · run count · failed pass ids.
2. **Three numbers:** functions checked · tests kept · held for daylight.
3. **Kept** (one row each): `file › function` · why Sonar picked it (uncovered lines, complexity) · mutants caught before → after (e.g. 5/19 → 18/19) · coverage main → branch (source label) · Tirion attempts · Sonar status · branch link.
   Expand row: the surviving mutants Tirion first missed (line, original → mutated) and whether the retry caught each.
4. **Held for daylight:** one plain sentence each from the Reporter, plus the reason code.
5. **What went wrong tonight:** errors, rate limits, Sonar pending, any crash-and-reconcile event. If nothing, "Nothing went wrong."
6. **Footer:** Noctis main gate status + SHA, workflow version, Tirion version, Omega version, model string, the command to reproduce one target.
The Markdown version has the same content as plain sections.

## 18. Git on the target fork

- One clone at `config.target.repoPath`. Worktrees under `.noctis/work/<targetId>/wt` on branch `noctis/<targetId>` from `origin/main` at `baseSha`.
- Base changes during the night (someone pushed to fork main): new targets use the new base; old targets keep theirs, report notes it.
- Push only `noctis/*` to `origin` (Victor's fork). Never force-push except to a `noctis/*` branch Noctis created in the same run. No PRs, no merges.
- Clean up worktrees of held targets at shift end; keep kept ones.

## 19. CI

### 19.1 Entry repo `.github/workflows/ci.yml`
- Triggers: push to main, pull_request.
- Node 22, `npm ci`, `npm run lint`, `npm run typecheck`, `npx vitest run --coverage` (v8 provider, `lcov` reporter), then SonarQube Cloud scan action with `SONAR_TOKEN` secret.
- Checkout with `fetch-depth: 0` (Sonar needs history).
- `sonar-project.properties`: `sonar.projectKey`, `sonar.organization`, `sonar.sources=src`, `sonar.tests=test`, `sonar.javascript.lcov.reportPaths=coverage/lcov.info`, `sonar.test.inclusions=test/**`. No coverage exclusions beyond `test/fixtures/**`, so the 80% is honest.
- Victor turns off Automatic Analysis in the Sonar project (CI analysis and automatic analysis can't both run).

### 19.2 Target fork CI (one labeled commit on the fork's main)
- Same scan on push to main and to `noctis/*`, with the fork's own test + coverage command producing lcov.

## 20. Tests for the 80% gate

Vitest with v8 coverage. Target ≥ 85% lines on `src/` to keep margin. Mostly pure-function tests; external tools faked.

| Module | Tests |
|---|---|
| `decide/rank` | ordering, ties, exclusions, empty input |
| `decide/score` | score maths, excluded statuses, function-range filter |
| `decide/release` | every keep and hold path in §12.6 |
| `tools/stryker` | parse real fixture `mutation.json`; timeout path; config writer |
| `tools/tirion` | fake `tirion` script in fixtures for exit codes 0, 1, 75, 143; JSON parse; usage-limit detection |
| `tools/allowlist` | allowed new file; edited source; edited existing test; extra files |
| `tools/sonar` | mocked fetch for each endpoint; pending vs verified; 401/429 |
| `tools/git` | temp repo: worktree, commit with trailer, find by trailer, ls-remote compare (local bare remote) |
| `workflow/checkpoint` | atomic write, prev file kept, version mismatch refused |
| `workflow/ledger` | started/done, reload after crash |
| `workflow/reconcile` | each branch of §13 |
| `agents/schemas` + fallbacks | invalid output → retry → fallback |
| `report/*` | MD and HTML snapshots from a fixture shift; numbers match decisions; no external URLs in HTML except branch/Sonar links |
| `log/events` | redaction of tokens/keys; seq ordering |
| integration | full workflow with fake Tirion, fake Stryker report and fake Sonar on a tiny fixture repo, including a simulated crash after `write1` and resume (Tirion called once) |

Duplication under 3%: shared helpers, no copy-pasted fixtures in source. Hotspots: Victor reviews each in the Sonar UI after reading it (likely only child_process use).

## 21. Security and secrets

- Secrets only from env: `GEMINI_API_KEY`, `SONAR_TOKEN`, `GITHUB_TOKEN` (or git credential helper). Never in config files, logs, checkpoints, reports or briefs.
- Redaction filter on every log/report write: patterns for `AIza…`, `sqp_/squ_…`, `ghp_/github_pat_…`, `sk-…`, bearer headers, and the literal env values.
- `.gitignore`: `.noctis/`, `.env*`, `noctis.config.json`, `coverage/`, `reports/`, `.stryker-tmp/`.
- Committed `runs/` holds only redacted logs and reports. Run `git grep` check in CI for key patterns (fails the build if found).
- Tirion runs with `fail-on-ask` and an inherited environment stripped to what it needs.

## 22. README contents

1. One-paragraph pitch + one screenshot of the Morning Report.
2. How it works (the diagram in §7.2) and the four agents.
3. Rules it never breaks (tests only, allowlist, no merges, own fork only, honest holds).
4. Quick start: prerequisites, install, `noctis doctor`, one-target run.
5. Overnight: `noctis shift`, what to leave on.
6. Try to break it: drill + kill + resume on a fresh clone.
7. Reading the Morning Report.
8. Configuration reference.
9. Model settings (Gemini free tier default, Ollama fallback) and cost notes.
10. Built with: Tirion (primary builder, with the footage link), Omega, SonarQube Cloud, Stryker; secondary AI tools: Claude (design review), any others actually used.
11. Evidence: links to the 6-hour shift log, its report, the drill log, both Sonar projects.
12. Limitations, honestly. License (MIT).

## 23. Video (≤ 2:50, captions; Todd voice only if Discord confirms AI voice is fine)

| Time | Shot |
|---|---|
| 0:00–0:15 | The real Morning Report from the 6-hour night. Open one kept function |
| 0:15–0:40 | Real footage of Tirion building Noctis (from the Phase 0 recording); Sonar's file list ranking the target |
| 0:40–1:05 | Tirion's first tests pass → Stryker shows survivors → Critic's retry brief → second attempt catches them (real logs) |
| 1:05–2:05 | One continuous shot: `noctis drill` → `noctis kill` mid-Stryker → `noctis resume` → status shows Tirion called once, one report line |
| 2:05–2:30 | Shift start/end timestamps, pass ids, held items, Noctis main gate green with SHA |
| 2:30–2:50 | One held item and why. End on `noctis doctor && noctis drill demo` |
No on-screen labels for speed-ups. Captions match any narration word for word.

## 24. Phases and gates (WAT)

| Phase | When | Build | Gate (all must pass) |
|---|---|---|---|
| 0 First proof | Mon 11:30–13:00 | Scaffold, target chosen, manual Stryker before/after with one headless Tirion test, 2-agent Omega checkpoint + SIGKILL + resume in WSL, both Sonar projects analysed | Stryker < 5 min/file; score rose; resume skipped the finished step; Sonar shows both projects. **Stop and report** |
| 1 Core loop | Mon 13:00–17:00 | §7 workflow with real tools, ledger, reconcile, allowlist, release, events log | One real target ends kept or held with full evidence; drill + kill + resume passes with Tirion called once |
| 2 Shift + report + CI | Mon 17:00–20:30 | `shift`, Morning Report MD/HTML, doctor, CI with coverage, tests to ≥ 85% | Noctis main gate PASSED on SonarQube Cloud; 30-min rehearsal shift produces a sensible report; `git grep` clean |
| Run 1 | **Mon 21:30 → Tue 04:30** | Nothing. Hands off | Log shows ≥ 6 h continuous with passes every ~15 min |
| 3 Fix + polish | Tue day | Fix what the night showed (via Tirion), README, record the drill shot | Fresh clone in a new folder runs doctor → drill → kill → resume from README alone |
| Run 2 (reserve/final) | **Tue 21:30 → Wed 04:30** | Hands off | Same as Run 1; keep both logs, note the commit each used |
| 4 Submit | Wed 09:00–15:00 | Video, feedback form, final links | Checklist §26 complete; submitted by 15:00, hard close 19:29 |

Do not modify Noctis's code while a qualifying run is in progress (work in a separate clone if needed).

## 25. Risks and fallbacks

| Risk | Fallback |
|---|---|
| Stryker too slow on every candidate | Smaller target repo; if still > 10 min/file, report to Victor before continuing |
| Tirion's first tests already kill everything | Fine and honest: report it; choose harder (higher complexity) targets |
| Sonar branch analysis unavailable on free plan | `local-coverage` label; Sonar still ranks targets and gates Noctis's main |
| Gemini free-tier limits hit | Back-off, deterministic fallbacks, Ollama |
| Plan usage limit in Tirion overnight | Hold `tirion_unavailable`, 30-min pause, maintenance passes continue |
| Omega API differs from names here | Use the real API, record the difference in the gate report |
| PC sleeps or power cuts | Run 2 window exists; a broken run is labeled, never stitched |
| Gate fails on coverage | More real tests; never add coverage exclusions to pass |

## 26. Submission checklist

- [ ] Public repo `noctis`, MIT, created in-window, README per §22
- [ ] SonarQube Cloud link, main PASSED on the unchanged gate (screenshot with SHA)
- [ ] `runs/night1/` (or `night2/`) with ≥ 6 h continuous log + Morning Report; drill log separate
- [ ] Video ≤ 3 min, plays signed out
- [ ] Feedback form on Tirion and Omega
- [ ] Target fork's Sonar project linked and labeled informational
- [ ] Optional: star Omega (HomeView draw); social posts only after Victor says yes
