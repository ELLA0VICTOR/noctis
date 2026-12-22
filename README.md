# Noctis

Noctis sends test changes to sandboxed Tirion and uses mutation testing to check whether the tests would catch faults. It opens test-only pull requests against the configured fork’s own `main`, then reads the SonarQube Cloud quality gate before marking them ready for manual merge. It never edits production code, merges PRs, targets upstream, or changes either Sonar quality gate.

[Open the real drill’s offline HTML report](runs/phase1-routed/report.html) · [Read the drill log](runs/phase1-routed/phase1-routed.jsonl) · [Nightly report format](docs/SPEC.md#17-morning-report)

## How it works

```text
Sonar → Scout → baseline Stryker → Writer + Tirion → allowlist + Vitest ×3
             → Critic + Stryker → optional Writer retry → fork PR → Sonar gate → Reporter
```

- **Scout** uses SonarQube Cloud file measures and the TypeScript AST to rank deterministic exports with uncovered code.
- **Writer** turns the mutation evidence into a test-only brief for a sandboxed, headless Tirion worker.
- **Critic** examines function-level surviving mutations and can request one revision. `drill` disables that revision so it can demonstrate a single worker call.
- **Reporter** describes the measured decision; if the model fails, a deterministic sentence uses only the logged evidence.

Omega v1.9.0 checkpoints each workflow boundary. Noctis records the Tirion, commit, push, PR and Sonar-wait effects in its ledger so a resume can reuse the same PR and deadline. The PR opens only after the test-only allowlist, three Vitest runs, and a real function-level Stryker improvement. The body includes before/after counts and the run ID. A passing gate for the exact head is **ready to merge, Sonar-verified**; a failed gate holds the target and logs failing conditions without closing the PR. A missing analysis stays **pending** after 12 minutes and is rechecked in later shift passes. Noctis creates mutations only in Stryker’s temporary sandbox; it does not plant bugs in the fork.

## Quick start in WSL Ubuntu

Use Node **22.18 or newer**, Git, `flock` (from `util-linux`), and Tirion installed and signed in inside WSL. Use a subscription-backed Tirion profile and a **Free-tier** Gemini project; don't configure a paid model. `tirion doctor --linux-sandbox` must pass on the WSL host. For PR gates, install `gh` on `PATH`, sign in with `gh auth login --hostname github.com`, and use `gh auth setup-git --hostname github.com` or another credential helper for Git pushes. The account needs write access to the configured fork.

```bash
mkdir -p "$HOME/targets"
git clone https://github.com/ELLA0VICTOR/noctis.git "$HOME/noctis"
git clone https://github.com/ELLA0VICTOR/vpype-js.git "$HOME/targets/vpype-js"
cd "$HOME/noctis"
npm ci
export PATH="$PWD/bin:$PATH"
cp noctis.config.example.json noctis.config.json
```

Edit `noctis.config.json`: set `target.repoPath` to the **absolute path** of the second clone. Set both `publish.pushBranches` and `publish.sonarPullRequests` to `false` for a local-only trial, or leave them on **only if you own the configured fork** and want new `noctis/*` branches and PRs. If using a different fork, update both `target.forkUrl` and `target.sonarProjectKey`; the fork’s main must have a CI coverage analysis. Configure a repository-local Git author for test commits:

```bash
git config --local user.name 'Your Name'
git config --local user.email 'your GitHub noreply email'
```

Set `GEMINI_API_KEY` and `SONAR_TOKEN` in a local, ignored `.env` using your editor (`KEY=value`), then `chmod 600 .env`. Never commit them or add them to the JSON config. `SONAR_TOKEN` needs access to the two Sonar projects. CI separately reads the repository-level Actions secret `SONAR_TOKEN`; the entry and fork projects must use **CI-based analysis** (Sonar → Administration → Analysis Method → Automatic Analysis off). The fork runs the scanner on `main` and on same-repository PRs targeting `main`, which the Free plan supports. Fork `main` should require the **SonarCloud Code Analysis** check from the SonarCloud app. The original local-coverage flow remains available when `publish.sonarPullRequests` is off. Leave `publish.sonarBranchAnalysis` off in PR mode.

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

In PR mode, `drill` pauses during the Sonar wait after opening the PR, if analysis is still pending. The log should show one `pull_request.opened`, then `drill.pause` and `resume.started` at `sonarCheck`, without a second PR or Tirion call. In local mode the pause remains at `critic1`. Never reuse an ID for a new run. An unfinished run can be resumed only by a compatible workflow version; historical reports still rebuild from JSONL.

## Overnight

[`night1` is preserved but not counted](runs/night1/report.md). A network drop was reported around 22:42 WAT; the [original log](runs/night1/shift.jsonl) shows the process continued without a resume and ended at 00:58 WAT. The final Sonar metadata was unavailable.

At **21:30 WAT**, in the WSL host terminal:

```bash
cd "$HOME/noctis"
export PATH="$PWD/bin:$PATH"
noctis doctor && noctis shift --hours 6.5 --id night1
```

Leave Windows sleep disabled, the PC on mains power, and the WSL terminal open. Don't change Noctis's code or touch its agents while recording a qualifying run. During a short network outage, the shift waits and retries without calling Tirion again for the same write; the Morning Report shows time waited and drops. A 30-minute rehearsal uses `noctis shift --hours 0.5 --id rehearsal`. After an interruption use `noctis shift --resume night1`; the report marks the interruption, and that run no longer counts as continuous. Afterward, `noctis report night1` rebuilds `runs/night1/report.md` and `report.html` from the logs.

Read the report from top to bottom: time and continuity, ready/held/pending counts, per-target PR links and Sonar gate results (with failing conditions), function mutation scores, then errors and environment metadata. The Sonar entry gate status is tied to the analyzed SHA. Neither a 30-minute rehearsal nor a passing gate for an older commit is qualifying overnight evidence.

## Configuration and limits

| Config | Meaning |
|---|---|
| `target.repoPath`, `forkUrl`, `remote`, `mainBranch`, `sonarProjectKey` | The clean, separate local Git clone, allowed push destination, baseline branch, and **target** Sonar project. |
| `target.testCommand`, `testGlobConvention` | `npx vitest run`; automatically infer the test directory or give a repo-relative one. |
| `noctis.sonarProjectKey` | The **entry** Sonar project, used only for reporting its main gate. |
| `budgets` | Target count per pass, bounded Tirion/Stryker/Sonar timeouts, at most two planned Tirion attempts, and exactly three Vitest checks. |
| `shift.hours`, `shift.passIntervalMin` | Default duration and pass interval. The normal cadence is 15 minutes. |
| `publish.pushBranches`, `publish.sonarPullRequests`, `publish.sonarBranchAnalysis` | PR gating requires branch pushes and is mutually exclusive with non-main branch analysis. With PR gating off, the original coverage flow remains available. |
| `exclude` | Repository-relative glob patterns for paths Scout should never consider. |

Omega starts with **Gemini 3.1 Flash-Lite** and can switch to **Gemini 3.5 Flash-Lite** in the same agent call. It retries HTTP 429 and 503 with 1s and 2s backoff, honoring `Retry-After` up to 10s; longer waits trigger failover instead. After a primary 429, subsequent calls start on the alternate for 10 minutes. Every request counts toward the existing caps of 249 per shift and nine per rolling minute. Logs distinguish requests (`model.call`), accepted live answers (`agent.answered`, with the exact model), and deterministic answers (`agent.fallback`). Sonar reads retry transient errors twice without extending the verification deadline. If Tirion reports a plan usage limit, new Tirion calls pause for 30 minutes while non-Tirion steps can continue.

Limitations: designed for WSL Ubuntu, Vitest, trusted TypeScript forks, and SonarQube Cloud EU. The repo lock permits one active pass or shift per Noctis checkout. Worktrees are disposable except for kept tests; Noctis never forces a push or removes unrelated changes. Check your plan and connection before leaving it unattended. A final qualifying shift log, report, and builder footage are not linked until they exist.

## Evidence and tools

- Entry Sonar project: [ELLA0VICTOR_noctis](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_noctis). Informational target project: [ELLA0VICTOR_vpype-js](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_vpype-js).
- Target fork: [vpype-js](https://github.com/ELLA0VICTOR/vpype-js), a TypeScript toolkit for pen-plotter vector graphics.
- Phase 1: [SIGKILL and resume log](runs/phase1-routed/phase1-routed.jsonl) · [kept test-only commit](https://github.com/ELLA0VICTOR/vpype-js/commit/71cd0390c4c73a9353e9224fecc66696b5aff5a9).
- Built with **Tirion** as primary builder, **Omega**, **SonarQube Cloud**, **Stryker**, and **Vitest**. Claude reviewed the design.

[MIT license](LICENSE).
