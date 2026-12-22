# Noctis

Noctis uses sandboxed Tirion to write TypeScript tests, then checks whether they catch more deliberately planted mistakes. It opens test-only pull requests on your fork and marks them ready for manual review only after SonarQube Cloud passes them.

![The original Night2 Morning Report, open in a browser](docs/night2-report.png)

[Morning Report (HTML)](runs/night2/report.html) · [Original shift log](runs/night2/shift.jsonl) · [Night2 evidence and coverage](docs/NIGHT2.md) · [21 pull requests, #28–#48](docs/NIGHT2.md#coverage-measured-after-the-shift-locally)

<!-- night2-summary:start -->
- **Night2:** 6h 29m 35s continuous; 26 passes, 0 failed. 31 functions checked: **21 kept, 10 held** (1 `baseline_failed`, 6 `no_improvement`, 3 `tirion_failed`).
- **Planted mistakes caught:** **360 → 619 of 637** across the 21 kept functions. Stryker counts both kills and timeouts as caught.
- **New work ran out after pass 16 (08:03 WAT).** Passes 17–26 reran each of the 21 kept tests three times per pass and found no flaky one. The 3 Tirion holds and 1 baseline hold (branch already existed) were failures.
<!-- night2-summary:end -->

**Worked example: `viewboxTransform`.** The original suite caught **14 of 60** planted mistakes. Tirion's first tests passed three times and caught **50 of 60**. The Critic worked from the survivor list: for example, replacing `vbW === 0 || vbH === 0` with `&&` still slipped through. The [retry caught 58 of 60](runs/night2/night2-p05.jsonl#L88-L109), and [PR #35](https://github.com/ELLA0VICTOR/vpype-js/pull/35) passed Sonar on its exact head.

Night2 ran on [`0b76b44b0ee60b23451248e19fbc4afa1e76109a`](https://github.com/ELLA0VICTOR/noctis/commit/0b76b44b0ee60b23451248e19fbc4afa1e76109a), before the Sonar probe recovery and fresh-clone drill fixes. The original logs and report were not regenerated.

## How it works

```text
Sonar → Scout → baseline Stryker → Writer + Tirion → allowlist + Vitest ×3
             → Critic + Stryker → optional Writer retry → fork PR → Sonar gate → Reporter
```

- **Scout** uses SonarQube Cloud file measures and the TypeScript AST to rank deterministic exports with uncovered code.
- **Writer** turns the mutation evidence into a test-only brief for a sandboxed, headless Tirion worker.
- **Critic** examines function-level surviving mutations and can request one revision. `drill` disables that revision so it can demonstrate a single worker call.
- **Reporter** describes the measured decision; if the model fails, a deterministic sentence uses only the logged evidence.

Noctis never edits production code or accepts changes outside the test-file allowlist. It never pushes to upstream, merges a PR, or changes either Sonar gate. A hold or pending result stays visible.

Omega v1.9.0 checkpoints each workflow boundary. Noctis records the Tirion, commit, push, PR and Sonar-wait effects in its ledger so a resume can reuse the same PR and deadline. The PR opens only after the test-only allowlist, three Vitest runs, and a real function-level Stryker improvement. The body includes before/after counts and the run ID. A passing gate for the exact head is **ready to merge, Sonar-verified**; a failed gate holds the target and logs failing conditions without closing the PR. A missing analysis stays **pending** after 12 minutes and is rechecked in later shift passes. Noctis creates mutations only in Stryker’s temporary sandbox; it does not plant bugs in the fork.

## Quick start in WSL Ubuntu

Use Node **22.18 or newer**, Git, `flock` (from `util-linux`), and Tirion installed in WSL Ubuntu. Run from the WSL host terminal, not from inside a nested agent sandbox. `tirion doctor --linux-sandbox` must pass. If necessary, sign in with `tirion auth login --setup` using a subscription-backed profile. The local drill neither pushes nor opens a PR; it does not need GitHub write access or `gh`.

In Terminal 1, make two separate clones in a new directory:

```bash
JUDGE=$(mktemp -d "$HOME/noctis-judge.XXXXXX")
printf 'Judge directory: %s\n' "$JUDGE"
git clone https://github.com/ELLA0VICTOR/noctis.git "$JUDGE/noctis"
git clone https://github.com/ELLA0VICTOR/vpype-js.git "$JUDGE/vpype-js"
cd "$JUDGE/noctis"
npm ci
export PATH="$PWD/bin:$PATH"
# Noctis reads the author from this checkout, not from the target clone.
git config --local user.name 'Noctis Drill'
git config --local user.email 'noctis-drill@users.noreply.github.com'
node --input-type=module - <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const config = JSON.parse(readFileSync('noctis.config.example.json', 'utf8'));
config.target.repoPath = resolve('../vpype-js');
config.publish = { pushBranches: false, sonarPullRequests: false, sonarBranchAnalysis: false };
writeFileSync('noctis.config.json', JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
EOF
```

Use an editor to set `GEMINI_API_KEY` (Free tier) and `SONAR_TOKEN` in the ignored `.env` as `KEY=value`, then run `chmod 600 .env`. If you already have a Noctis checkout with a working `.env`, copy it privately after `npm ci`, for example `install -m 600 "$HOME/noctis/.env" .env`. Never print or commit keys. Run:

```bash
noctis doctor
```

Expect `OK` for Node, the Tirion provider and sandbox, Gemini, Sonar, the clean target and Stryker. `doctor` installs/verifies managed Stryker 10.2.0 if needed. For the recorded drill, continue with the next section **without first running `start`**. To try a normal local one-target run instead:

```bash
noctis start first --max-targets 1
noctis status first
noctis report first
```

Open `runs/first/report.html` offline. A `local-coverage` result comes from local Vitest runs, not a Sonar branch scan. A mutation gain without increased coverage can still be held. To publish on a fork you own, configure its URL and Sonar project, enable only `pushBranches` and `sonarPullRequests`, and set up `gh` authentication and Git push credentials. Both Sonar projects need CI-based analysis; the fork's main should require the SonarCloud check. Leave `sonarBranchAnalysis` off in PR mode.

## Try to break it

Keep the local-only config above. In Terminal 2, use the judge directory printed in the quick start, append `/noctis`, and put `bin/` on `PATH`:

```bash
cd /path/to/printed/judge-directory/noctis
export PATH="$PWD/bin:$PATH"
```

In Terminal 1:

```bash
noctis drill demo1
```

Wait for `DRILL: kill now with noctis kill demo1`. The five completed steps are `scout`, `baseline`, `prepare`, `write1`, and `gate1`. You can see them in Terminal 2 with `noctis status demo1`: expect `next: "critic1"` and `tirionCalls: 1`. **Do not kill yet if recording mid-Stryker.** Wait for the 60-second pause to end, then use Terminal 2 to wait for the Critic's actual Stryker process and immediately kill Noctis:

```bash
noctis status demo1
until ps -eo pid=,args= | awk -v work="$PWD/.noctis/work/" '
  $2 ~ /node$/ && $NF ~ /\/critic1\/stryker\.config\.json$/ && index($NF, work) == 1 { print; found=1 }
  END { exit !found }
'; do sleep 0.25; done
noctis kill demo1
```

Expect the Stryker process line, then `Sent SIGKILL to Noctis run demo1`. Terminal 1 exits with status 137. The interrupted Stryker child can finish separately; wait for it to leave the Critic output directory before resuming. In Terminal 2:

```bash
while ps -eo stat=,args= | awk -v work="$PWD/.noctis/work/" '
  $1 !~ /^Z/ && $2 ~ /node$/ && $NF ~ /\/critic1\/stryker\.config\.json$/ && index($NF, work) == 1 { found=1 }
  END { exit !found }
'; do sleep 0.25; done
noctis resume demo1
noctis status demo1
noctis report demo1
```

Expect `next: null`, `tirionCalls: 1`, and one report row (kept or held). In `runs/demo1/demo1.jsonl`, `resume.started` names `critic1`, the incomplete Stryker step runs again, and the five completed steps do not repeat. Use a fresh clone for a new recording and do not reuse a completed run ID. In PR mode the pause is instead during pending Sonar analysis; that is not the local mid-Stryker drill.

## Overnight

[`night1` — stopped by a network drop, not counted (operator's label)](runs/night1/report.md). A drop was reported around 22:42 WAT, but the [log](runs/night1/shift.jsonl) shows the process continued without a resume and logged its end at 00:58 WAT. The final Sonar metadata was unavailable. `night2` is the qualifying run; neither original report should be regenerated.

For another overnight run, use a new ID. In the WSL host terminal:

```bash
noctis doctor && noctis shift --hours 6.5 --id my-night
```

Leave Windows sleep disabled, the PC on mains power, and the WSL terminal open. Don't change Noctis or its agents during a qualifying run. For a short network outage, Noctis waits and retries without calling Tirion again for the same write. A rehearsal uses `noctis shift --hours 0.5 --id rehearsal`. After a process stop, `noctis shift --resume my-night` marks that new run as interrupted and it no longer counts as continuous.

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

Limitations: designed for WSL Ubuntu, Vitest, trusted TypeScript forks, and SonarQube Cloud EU. Use Gemini Free tier and a subscription-backed Tirion profile; this checkout's model failover is to a second Gemini model, not Ollama. The repo lock permits one active pass or shift per Noctis checkout. Check your plan and connection before leaving it unattended.

## Evidence and tools

- Entry Sonar project: [ELLA0VICTOR_noctis](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_noctis) · [signed-out gate evidence](docs/SONAR.md). Informational target project: [ELLA0VICTOR_vpype-js](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_vpype-js).
- Fresh public clone: [mid-Stryker SIGKILL and resume evidence](runs/fresh-clone-drill/README.md) · [original drill JSONL](runs/fresh-clone-drill/demo1.jsonl).
- Target fork: [vpype-js](https://github.com/ELLA0VICTOR/vpype-js), a TypeScript toolkit for pen-plotter vector graphics.
- Phase 1: [SIGKILL and resume log](runs/phase1-routed/phase1-routed.jsonl) · [kept test-only commit](https://github.com/ELLA0VICTOR/vpype-js/commit/71cd0390c4c73a9353e9224fecc66696b5aff5a9).
- Built with **Tirion** (primary builder), **Omega**, **SonarQube Cloud**, **Stryker**, and **Vitest**. Secondary AI tool: **Claude** (design review).

[MIT license](LICENSE).
