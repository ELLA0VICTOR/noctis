# Noctis

Noctis writes tests for a TypeScript fork overnight, then uses mutation testing to check whether they would catch faults. It publishes only test-only branches that improve the measured result, and explains the branches it held in an offline Morning Report. It never edits production code, opens PRs, merges, or changes either Sonar quality gate.

[Open the real drill’s offline HTML report](runs/phase1-routed/report.html) · [Read the drill log](runs/phase1-routed/phase1-routed.jsonl) · [Nightly report format](docs/SPEC.md#17-morning-report)

## How it works

```text
Sonar → Scout → baseline Stryker → Writer + Tirion → allowlist + Vitest ×3
             → Critic + Stryker → optional Writer retry → publish → coverage check → Reporter
```

- **Scout** uses SonarQube Cloud file measures and the TypeScript AST to rank deterministic exports with uncovered code.
- **Writer** turns the mutation evidence into a test-only brief for a sandboxed, headless Tirion worker.
- **Critic** examines function-level surviving mutations and can request one revision. `drill` disables that revision so it can demonstrate a single worker call.
- **Reporter** describes the measured decision; if the model fails, a deterministic sentence uses only the logged evidence.

Omega v1.9.0 checkpoints each workflow boundary. Noctis separately records the Tirion/commit/push outcomes and checks them before resuming. New tests must be the only Git diff, must pass three runs, and must improve both the function’s mutation score and coverage before a free-plan branch is published. A held target never triggers a merge. Noctis creates mutations only in Stryker’s temporary sandbox; it does not plant bugs in the fork.

## Quick start in WSL Ubuntu

Use Node **22.18 or newer**, Git, `flock` (from `util-linux`), and Tirion installed and signed in inside WSL. Use a subscription-backed Tirion profile and a **Free-tier** Gemini project; don't configure a paid model. `tirion doctor --linux-sandbox` must pass on the WSL host. Use a credential helper such as `gh auth setup-git --hostname github.com` if enabling branch pushes.

```bash
mkdir -p "$HOME/targets"
git clone https://github.com/ELLA0VICTOR/noctis.git "$HOME/noctis"
git clone https://github.com/ELLA0VICTOR/vpype-js.git "$HOME/targets/vpype-js"
cd "$HOME/noctis"
npm ci
export PATH="$PWD/bin:$PATH"
cp noctis.config.example.json noctis.config.json
```

Edit `noctis.config.json`: set `target.repoPath` to the **absolute path** of the second clone. Set `publish.pushBranches` to `false` for a local-only trial, or leave it on **only if you own the configured fork** and want new `noctis/*` branches pushed. If using a different fork, update both `target.forkUrl` and `target.sonarProjectKey`; the fork’s main must have a CI coverage analysis. Configure a repository-local Git author for test commits:

```bash
git config --local user.name 'Your Name'
git config --local user.email 'your GitHub noreply email'
```

Set `GEMINI_API_KEY` and `SONAR_TOKEN` in a local, ignored `.env` using your editor (`KEY=value`), then `chmod 600 .env`. Never commit them or add them to the JSON config. `SONAR_TOKEN` needs access to the two Sonar projects. CI separately reads the repository-level Actions secret `SONAR_TOKEN`; the entry and fork projects must use **CI-based analysis** (Sonar → Administration → Analysis Method → Automatic Analysis off). The existing fork CI imports coverage on `main` and runs coverage on `noctis/*`. Only if your Sonar plan supports non-main branch analysis, enable `NOCTIS_SONAR_BRANCH_ANALYSIS=true` in the fork’s Actions variables and `publish.sonarBranchAnalysis` in Noctis.

```bash
noctis doctor
noctis start first --max-targets 1
noctis status first
noctis report first
```

`doctor` checks the WSL sandbox and signed-in Tirion, the target clone and coverage data, and installs/verifies managed Stryker 10.2.0 if needed. No package manifests in the target are modified. Open `runs/first/report.html` offline. If you see `local-coverage`, those numbers came from actual local Vitest runs, not a Sonar branch scan. A mutation gain without increased coverage can still be held.

## Try to break it

From one terminal, start a fresh run ID and wait for the printed `DRILL: kill now …` message. In a second WSL terminal, use the same checkout and `PATH`:

```bash
# Terminal 1
cd "$HOME/noctis"
export PATH="$PWD/bin:$PATH"
noctis drill demo1
```

```bash
# Terminal 2, only after the pause message
cd "$HOME/noctis"
export PATH="$PWD/bin:$PATH"
noctis kill demo1
noctis resume demo1
noctis status demo1
noctis report demo1
```

The event log in `runs/demo1/demo1.jsonl` should show `drill.pause`, `resume.started`, then `critic1` with just one `tirion.call` for the completed target. The report must contain one decision line for it. Never reuse an ID for a new run. An unfinished run can be resumed only by a compatible workflow version; historical reports still rebuild from JSONL.

## Overnight

At **21:30 WAT**, in the WSL host terminal:

```bash
cd "$HOME/noctis"
export PATH="$PWD/bin:$PATH"
noctis doctor && noctis shift --hours 7 --id night1
```

Leave Windows sleep disabled, the PC on mains power, and the WSL terminal open. Don't change Noctis's code or touch its agents while recording a qualifying run. A 30-minute rehearsal uses `noctis shift --hours 0.5 --id rehearsal`. After an interruption use `noctis shift --resume night1`; the report marks the interruption, and that run no longer counts as continuous. Afterward, `noctis report night1` rebuilds `runs/night1/report.md` and `report.html` from the logs.

Read the report from top to bottom: time and continuity, kept/held counts, function mutation scores and coverage source, the mutants missed before a retry, then errors and environment metadata. The Sonar entry gate status is tied to the analyzed SHA. Neither a 30-minute rehearsal nor a passing gate for an older commit is qualifying overnight evidence.

## Configuration and limits

| Config | Meaning |
|---|---|
| `target.repoPath`, `forkUrl`, `remote`, `mainBranch`, `sonarProjectKey` | The clean, separate local Git clone, allowed push destination, baseline branch, and **target** Sonar project. |
| `target.testCommand`, `testGlobConvention` | `npx vitest run`; automatically infer the test directory or give a repo-relative one. |
| `noctis.sonarProjectKey` | The **entry** Sonar project, used only for reporting its main gate. |
| `budgets` | Target count per pass, bounded Tirion/Stryker/Sonar timeouts, at most two planned Tirion attempts, and exactly three Vitest checks. |
| `shift.hours`, `shift.passIntervalMin` | Default duration and pass interval. The normal cadence is 15 minutes. |
| `publish.pushBranches`, `publish.sonarBranchAnalysis` | Push to the fork only when enabled; leave Sonar branch analysis off on the standard Free plan. |
| `exclude` | Repository-relative glob patterns for paths Scout should never consider. |

Omega starts with **Gemini 3.1 Flash-Lite** and can switch to **Gemini 3.5 Flash-Lite** in the same agent call. It retries HTTP 429 and 503 with 1s and 2s backoff, honoring `Retry-After` up to 10s; longer waits trigger failover instead. After a primary 429, subsequent calls start on the alternate for 10 minutes. Every request counts toward the existing caps of 249 per shift and nine per rolling minute. Logs distinguish requests (`model.call`), accepted live answers (`agent.answered`, with the exact model), and deterministic answers (`agent.fallback`). Sonar reads retry transient errors twice without extending the branch-verification deadline. If Tirion reports a plan usage limit, new Tirion calls pause for 30 minutes while non-Tirion steps can continue.

Limitations: designed for WSL Ubuntu, Vitest, trusted TypeScript forks, and SonarQube Cloud EU. The repo lock permits one active pass or shift per Noctis checkout. Worktrees are disposable except for kept tests; Noctis never forces a push or removes unrelated changes. Check your plan and connection before leaving it unattended. A final qualifying shift log, report, and builder footage are not linked until they exist.

## Evidence and tools

- Entry Sonar project: [ELLA0VICTOR_noctis](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_noctis). Informational target project: [ELLA0VICTOR_vpype-js](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_vpype-js).
- Target fork: [vpype-js](https://github.com/ELLA0VICTOR/vpype-js), a TypeScript toolkit for pen-plotter vector graphics.
- Phase 1: [SIGKILL and resume log](runs/phase1-routed/phase1-routed.jsonl) · [kept test-only commit](https://github.com/ELLA0VICTOR/vpype-js/commit/71cd0390c4c73a9353e9224fecc66696b5aff5a9).
- Built with **Tirion** as primary builder, **Omega**, **SonarQube Cloud**, **Stryker**, and **Vitest**. Claude reviewed the design.

[MIT license](LICENSE).
