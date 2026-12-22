<p align="center"><img src="docs/logo.svg" width="96" height="96" alt="Noctis"></p>
<h1 align="center">Noctis</h1>
<p align="center"><strong>Your tests pass. Noctis finds out what they miss.</strong></p>
<p align="center">Noctis works through the night, writes tests with Tirion, and keeps only the ones that prove they catch more planted mistakes.</p>

<p align="center">
  <img alt="Tirion: builder" src="https://img.shields.io/badge/Tirion-Builder-8A5422?style=for-the-badge&amp;labelColor=16161A">
  <img alt="Omega: 4 agents" src="https://img.shields.io/badge/Omega-4%20agents-5B467A?style=for-the-badge&amp;labelColor=16161A">
  <img alt="SonarQube Cloud: quality gate" src="https://img.shields.io/badge/SonarQube%20Cloud-Quality%20gate-215988?style=for-the-badge&amp;labelColor=16161A&amp;logo=sonarqubecloud&amp;logoColor=white">
  <img alt="Stryker: mutation testing" src="https://img.shields.io/badge/Stryker-Mutation%20testing-8D422D?style=for-the-badge&amp;labelColor=16161A&amp;logo=stryker&amp;logoColor=white">
</p>
<p align="center">
  <img alt="TypeScript: strict" src="https://img.shields.io/badge/TypeScript-Strict-215988?style=for-the-badge&amp;labelColor=16161A&amp;logo=typescript&amp;logoColor=white">
  <img alt="Vitest: tests" src="https://img.shields.io/badge/Vitest-Tests-476228?style=for-the-badge&amp;labelColor=16161A&amp;logo=vitest&amp;logoColor=white">
  <img alt="Node.js: 22.18 or newer" src="https://img.shields.io/badge/Node.js-22.18%2B-316842?style=for-the-badge&amp;labelColor=16161A&amp;logo=nodedotjs&amp;logoColor=white">
  <img alt="Gemini: Free tier" src="https://img.shields.io/badge/Gemini-Free%20tier-5B467A?style=for-the-badge&amp;labelColor=16161A&amp;logo=googlegemini&amp;logoColor=white">
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-4C4C55?style=for-the-badge&amp;labelColor=16161A">
</p>
<p align="center"><a href="https://sonarcloud.io/dashboard?id=ELLA0VICTOR_noctis"><img alt="Live SonarQube Cloud quality gate for Noctis" src="https://sonarcloud.io/api/project_badges/measure?project=ELLA0VICTOR_noctis&amp;metric=alert_status"></a></p>

<p align="center">
  <a href="https://youtu.be/JiyTyEkPU6I">Watch the demo</a> |
  <a href="https://ella0victor.github.io/noctis/docs/morning/">Morning Report</a> |
  <a href="https://ella0victor.github.io/noctis/runs/night2/report.html">Original report</a> |
  <a href="runs/night2/shift.jsonl">6-hour log</a> |
  <a href="#pull-the-plug-yourself">Pull the plug yourself</a> |
  <a href="https://sonarcloud.io/dashboard?id=ELLA0VICTOR_noctis">SonarQube</a>
</p>

## What Noctis does

A passing test suite can still miss a bug. Mutation testing means making a small, temporary change and checking whether a test fails: for example, replacing `||` with `&&` in a zero-size guard is a planted mistake. Noctis uses SonarQube Cloud to pick TypeScript functions, then measures what the tests catch before and after Tirion writes new tests. In publishing mode, it opens a test-only pull request on your fork and waits for the Sonar gate before marking it ready to merge by hand.

## Judge path

1. **2:21:** [Watch the demo](https://youtu.be/JiyTyEkPU6I).
2. **About 30 seconds:** [Open the Morning Report](https://ella0victor.github.io/noctis/docs/morning/) and skim the first screen.
3. **About 30 seconds:** [Open PR #35](https://github.com/ELLA0VICTOR/vpype-js/pull/35) and check the test-only diff and counts.
4. **About 15 seconds:** [Open the entry's Sonar gate](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_noctis).
5. **Allow several minutes after setup:** [Run the drill](#pull-the-plug-yourself). It includes a 60-second pause plus test and Stryker runs.

## What happened on the night

<!-- night2-summary:start -->
- **Night2:** 6h 29m 35s continuous; 26 passes, 0 failed. 31 functions checked: **21 kept, 10 held** (1 `baseline_failed`, 6 `no_improvement`, 3 `tirion_failed`).
- **Planted mistakes caught:** **360 → 619 of 637** across the 21 kept functions. Stryker counts both kills and timeouts as caught.
- **New work ran out after pass 16 (08:03 WAT).** Passes 17–26 reran each of the 21 kept tests three times per pass and found no flaky one. The 3 Tirion holds and 1 baseline hold (branch already existed) were failures.
<!-- night2-summary:end -->

**`viewboxTransform`: 14 to 50 to 58 of 60.** The original tests caught 14 planted mistakes. Tirion's first tests passed three times and caught 50, but missed changing `vbW === 0 || vbH === 0` to use `&&`. The Critic asked for another try. The [retry caught 58](runs/night2/night2-p05.jsonl#L88-L109), and [PR #35](https://github.com/ELLA0VICTOR/vpype-js/pull/35) passed Sonar on that exact commit.

**Why 10 were held:** Six did not improve, three had a Tirion failure, and one could not establish a baseline because the branch already existed. The log keeps the holds as well as the successes.

![Screenshot of the original Night2 Morning Report](docs/night2-report.png)

Night2 ran on [`0b76b44`](https://github.com/ELLA0VICTOR/noctis/commit/0b76b44b0ee60b23451248e19fbc4afa1e76109a), before the Sonar probe and fresh-clone fixes. The original reports and logs are unchanged. [Night2 evidence](docs/NIGHT2.md) explains why the claimed duration is shorter than the report's elapsed time and gives coverage measured after the shift.

## How the agents work together

```mermaid
flowchart TD
  Measures[Sonar file measures] --> Scout
  Scout --> Baseline[Stryker baseline]
  Baseline --> Writer
  Writer --> Tirion[Sandboxed Tirion writes tests]
  Tirion --> Tests[Test-only diff and three Vitest runs]
  Tests --> Critic[Critic compares Stryker scores]
  Critic -->|One retry outside the drill| Writer
  Critic -->|Improved in publishing mode| PR[Test-only pull request on your fork]
  PR --> Gate[Sonar gate on the exact PR commit]
  Gate --> Reporter
  Critic -->|Local result or hold| Reporter
  Reporter --> Report[Logged decision and report]
```

| Agent | Reads | Decides | Hands on |
| --- | --- | --- | --- |
| Scout | Sonar file measures and TypeScript export structure | Which uncovered functions to try | Ranked targets for baseline Stryker |
| Writer | The target, planted mistakes that survived, and any Critic feedback | Which behaviors to test | A test-only brief for Tirion |
| Critic | Before and after scores and surviving planted mistakes | Whether to request one revision | The measured result or a retry for Writer |
| Reporter | The recorded decision and evidence, including Sonar when available | How to explain the result | A plain account of the keep, hold, or pending result; it can fall back to the logged facts |

Omega saves progress at workflow boundaries so a resume can reuse completed work. [Setup and operation](docs/SETUP.md) covers the exact publish checks, model failover and shift limits.

## Run it yourself

| You need | Why and cost | Official setup |
| --- | --- | --- |
| Node.js 22.18 or newer | Free; runs the TypeScript CLI and npm | [Node.js downloads](https://nodejs.org/en/download) |
| Tirion and a provider sign-in | Tirion is free; this run uses a supported model subscription | [Install Tirion](https://www.tirioncode.com/reference/getting-started/install/) |
| `GEMINI_API_KEY` | Runs the four agents; use a Free-tier project | [Google AI Studio API keys](https://aistudio.google.com/docs/api-key) |
| `SONAR_TOKEN` | Reads the public target's Sonar analysis; a free SonarQube Cloud account is enough for this drill | [Create a SonarQube Cloud personal token](https://docs.sonarsource.com/sonarqube-cloud/managing-your-account/managing-tokens) |

Use an Ubuntu or WSL Ubuntu host terminal, not a nested agent sandbox. Git and `/usr/bin/flock` (from `util-linux`) must be installed. A local drill needs neither `gh` nor write access to the fork.

- `node --version` prints `v22.18.0` or newer. `git --version` and `flock --version` print their versions.
- If not signed in, run `tirion auth login --setup` and finish signing in to a subscription-backed provider. `tirion doctor --linux-sandbox` must report that isolation works before you continue.

**Terminal 1: clone and install.** Keep the same terminal for the following blocks.

```bash
JUDGE=$(mktemp -d "$HOME/noctis-judge.XXXXXX")  # Creates a new directory.
git clone https://github.com/ELLA0VICTOR/noctis.git "$JUDGE/noctis"  # Clones Noctis.
git clone https://github.com/ELLA0VICTOR/vpype-js.git "$JUDGE/vpype-js"  # Clones the public target separately.
cd "$JUDGE/noctis"  # Enters the Noctis checkout.
npm ci  # Installs the locked packages without errors.
export PATH="$PWD/bin:$PATH"  # Makes noctis available in this terminal.
git config --local user.name 'Noctis Drill'  # Sets the author in Noctis, not the target.
git config --local user.email 'noctis-drill@users.noreply.github.com'  # Sets the author email here too.
printf 'Terminal 2: cd %q\n' "$PWD"  # Prints the command for Terminal 2.
```

Still in Terminal 1, make a local-only config. This command writes `noctis.config.json` and exits without output; it refuses to overwrite an existing file.

```bash
node --input-type=module - <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const config = JSON.parse(readFileSync('noctis.config.example.json', 'utf8'));
config.target.repoPath = resolve('../vpype-js');
config.publish = { pushBranches: false, sonarPullRequests: false, sonarBranchAnalysis: false };
writeFileSync('noctis.config.json', JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
EOF
```

Run `install -m 600 .env.example .env` to create the private local file, then fill both empty values in an editor without printing them. If you already have a working Noctis `.env`, run `install -m 600 "$HOME/noctis/.env" .env` **instead**; it copies the file without displaying it. Either command is silent on success. Never commit `.env`.

Run `noctis doctor`. All seven checks should say `OK`: Node, Tirion sign-in, required sandbox, Gemini key present, Sonar analysis, clean target, and Stryker. The first check run can install the managed Stryker 10.2.0. Do not run `noctis start` before the drill.

## Pull the plug yourself

**Terminal 2:** Paste the `cd` line Terminal 1 printed and run `export PATH="$PWD/bin:$PATH"`. You should be in the same Noctis checkout.

**Terminal 1:** Run `noctis drill demo1`. Wait for `DRILL: kill now with noctis kill demo1`. This run uses one target and disables the retry. To interrupt an actual Stryker run, **do not kill at the pause message**.

**Terminal 2, once the pause message appears:** Run `noctis status demo1`. Expect `next: "critic1"`, `tirionCalls: 1`, and the five completed steps `scout`, `baseline`, `prepare`, `write1`, and `gate1`. Paste this block straight after status, before the pause ends:

```bash
until ps -eo pid=,args= | awk -v work="$PWD/.noctis/work/" '
  $2 ~ /node$/ && $NF ~ /\/critic1\/stryker\.config\.json$/ && index($NF, work) == 1 { print; found=1 }
  END { exit !found }
'; do sleep 0.25; done
noctis kill demo1
```

The loop prints the live Critic Stryker process after the 60-second pause. `noctis kill` then prints `Sent SIGKILL to Noctis run demo1`. Terminal 1 exits with status 137.

**Terminal 2, after Terminal 1 exits:** Let the old Stryker child exit before resuming so it cannot write to the same output directory. The loop below returns silently when the child is gone.

```bash
while ps -eo stat=,args= | awk -v work="$PWD/.noctis/work/" '
  $1 !~ /^Z/ && $2 ~ /node$/ && $NF ~ /\/critic1\/stryker\.config\.json$/ && index($NF, work) == 1 { found=1 }
  END { exit !found }
'; do sleep 0.25; done
noctis resume demo1  # Finishes the remaining steps from critic1.
noctis status demo1  # Shows next: null and tirionCalls: 1.
noctis report demo1  # Prints the Markdown and HTML report paths.
```

Open `runs/demo1/report.html` locally. One keep or hold is a valid result. In `runs/demo1/demo1.jsonl`, check that `resume.started` names `critic1`, the unfinished step starts again, and the five finished steps and one Tirion call do not repeat. Use a new clone for another recording; do not reuse a completed run ID.

## Use it on your own repo

Start with a clean, separate clone of a TypeScript and Vitest GitHub fork you own. In `noctis.config.json`, set `target.repoPath` to its absolute path and update `forkUrl`, `remote`, `mainBranch` and `sonarProjectKey`. Use a SonarQube Cloud EU base analysis with coverage. For PRs, set `publish.pushBranches` and `publish.sonarPullRequests` to `true`, keep `publish.sonarBranchAnalysis` at `false`, and set up `gh` and Git credentials. Noctis only opens PRs on the configured fork you own, against that fork's own base branch, never upstream. See [all settings and checks](docs/SETUP.md#configuration).

## If something goes wrong

| `noctis doctor` check | What to do if it fails |
| --- | --- |
| Node | Install Node.js 22.18 or newer inside Ubuntu; reopen the terminal if needed. |
| Tirion subscription | Put `tirion` on `PATH` and run `tirion auth login --setup` to select a usable provider. |
| Required Tirion sandbox | Use the host terminal and run `tirion doctor --linux-sandbox`; fix its reported isolation issue before retrying. |
| Gemini | Set `GEMINI_API_KEY` in `.env`. This check tests presence, not quota or whether the key will work. |
| Sonar | Set `SONAR_TOKEN`; check access, project key and base branch. The branch needs a coverage-bearing Sonar analysis. |
| Target | Check the absolute path, clean checkout, configured remote and base branch. |
| Stryker | Restore npm registry access so `doctor` can install or verify its managed Stryker 10.2.0. |
| GitHub PR access (PR mode only) | Put `gh` on `PATH` and sign in with `gh auth login --hostname github.com`. |

If the config does not load, check that `noctis.config.json` exists, its path is absolute and the options match the [example](noctis.config.example.json).

## What it won't do and its limits

- Noctis accepts only test changes within its allowlist. Stryker plants mistakes in a temporary sandbox, not in the fork's source. Noctis never force-pushes, merges PRs, closes a failed PR or changes either Sonar gate.
- Test coverage and planted mistakes are different checks. A gain does not prove there are no bugs. A pending Sonar result is not a pass. Use trusted targets with Vitest and SonarQube Cloud EU. Only one pass or shift can run per checkout.
- [Night1: stopped by a network drop, not counted (operator's label)](runs/night1/report.md). A drop was reported around 22:42 WAT, but the [log](runs/night1/shift.jsonl) kept going without a resume and logged its end at 00:58 WAT. Final Sonar metadata was unavailable. Night2 is the qualifying run.
- An interrupted overnight shift can resume but no longer counts as continuous. See [overnight operating notes](docs/SETUP.md#overnight-operation) before leaving a run unattended.

## Project map

| Folder | What is there |
| --- | --- |
| `src/` | CLI, agents, checkpoint workflow, tools, and reports |
| `bin/` | The `noctis` launcher |
| `test/` | Tests for the workflow and tool checks |
| `scripts/` | Recomputes the Night2 summary from the original log |
| `runs/` | Original Night2, Night1 and drill evidence |
| `docs/` | Setup, design and evidence notes |

### Evidence

- [Night2 notes and all 21 PRs](docs/NIGHT2.md#coverage-measured-after-the-shift-locally) | [original shift log](runs/night2/shift.jsonl) | [original HTML file](runs/night2/report.html)
- [Fresh-clone kill and resume](runs/fresh-clone-drill/README.md) | [original drill log](runs/fresh-clone-drill/demo1.jsonl)
- [Entry Sonar project](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_noctis) | [signed-out gate evidence](docs/SONAR.md) | [target Sonar project](https://sonarcloud.io/dashboard?id=ELLA0VICTOR_vpype-js)
- [Target fork: vpype-js](https://github.com/ELLA0VICTOR/vpype-js), a TypeScript toolkit for pen-plotter graphics
- [Phase 1 kill and resume log](runs/phase1-routed/phase1-routed.jsonl) | [kept test-only commit](https://github.com/ELLA0VICTOR/vpype-js/commit/71cd0390c4c73a9353e9224fecc66696b5aff5a9)

### Built with

Tirion was the main builder. Noctis uses Omega, SonarQube Cloud, Stryker, and Vitest. Other AI tools: Claude, for design review and the demo video; ElevenLabs, for the video's voice; Gemini, as the model behind the four agents.

[MIT licence](LICENSE).
