# Fresh-clone pull-the-plug drill

Run `demo1` used a fresh public clone of Noctis at [`8710848b47c3202ffd44ebcd57ed71ca049853d1`](https://github.com/ELLA0VICTOR/noctis/commit/8710848b47c3202ffd44ebcd57ed71ca049853d1) and the public target fork at `31d10769805e5cc9aa2523f22bdc1c2a9eaa2a0a`. It was local-only and did not create a PR. The [52-event JSONL](demo1.jsonl) is the original run log, separate from Night2.

`npm ci` and all seven `noctis doctor` checks passed on the WSL host. After the checkpoint pause, a second terminal observed the real `stryker run …/critic1/stryker.config.json` process (PID 17889), then `noctis kill demo1` sent SIGKILL to Noctis (PID 6917). The first terminal exited 137. The original Stryker child was allowed to exit before `noctis resume demo1` ran.

| JSONL sequence | What happened |
|---:|---|
| 19 | The only `tirion.call`. |
| 27 | Paused with `scout`, `baseline`, `prepare`, `write1`, and `gate1` complete. |
| 28 | `critic1` started; it did not complete before SIGKILL. |
| 29–31 | Resume named `critic1`, reconciled the five completed steps and started only the unfinished `critic1` again. |
| 36 | The only `critic1` completion. |
| 48, 52 | One target decision, then `pass.ended`. |

Final `noctis status demo1` returned `next: null` and `tirionCalls: 1`. `noctis report demo1` generated one target row: `resolveSingleLayer` was held for `no_improvement` (5/5 mutations caught before and after). The hold is a valid outcome, not a replay or resume failure.
