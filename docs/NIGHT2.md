# Night2 evidence

<!-- night2-summary:start -->
- **Night2:** 6h 29m 35s continuous; 26 passes, 0 failed. 31 functions checked: **21 kept, 10 held** (1 `baseline_failed`, 6 `no_improvement`, 3 `tirion_failed`).
- **Planted mistakes caught:** **360 → 619 of 637** across the 21 kept functions. Stryker counts both kills and timeouts as caught.
- **New work ran out after pass 16 (08:03 WAT).** Passes 17–26 reran each of the 21 kept tests three times per pass and found no flaky one. The 3 Tirion holds and 1 baseline hold (branch already existed) were failures.
<!-- night2-summary:end -->

Recompute the summary with `node scripts/night2-summary.mjs`; add `--check` to compare it against both this page and the README.

The [original shift log](../runs/night2/shift.jsonl) and [Morning Report](../runs/night2/report.md) are unchanged. Night2 ran on Noctis commit [`0b76b44b0ee60b23451248e19fbc4afa1e76109a`](https://github.com/ELLA0VICTOR/noctis/commit/0b76b44b0ee60b23451248e19fbc4afa1e76109a), before the recovery fix below.

## Clock: claim 6h 29m 35s

The shift ran on Dec 22, 2026, from **04:12:51 to 10:42:27 WAT**. The endpoint fields (`startedAt` and `endedAt`) are 23,375.678 seconds apart: **6h 29m 35s**, rounded down. The report's **6h 30m 11s** comes from `durationMs: 23411865`, based on Node's monotonic `performance.now()` rather than the wall clock. Both exceed six hours. The log ends with `continuous: true` and has no `shift.resumed` event.

The event writer appends in `seq` order and timestamps each append using wall time. It crossed multiple backward jumps (for example, seq 67 → 68 went back 31.751s). Near the end, seq 299 → 300 went back 33.685s. Thus the cleanup was logged **before** the end, despite its greater timestamp. The clock readings moved backward; the logs do not identify which host component adjusted them or establish that WSL was responsible.

[Shift start](../runs/night2/shift.jsonl#L1), [an earlier clock reversal](../runs/night2/shift.jsonl#L67-L68), and [the final events](../runs/night2/shift.jsonl#L299-L301):

```jsonl
{"ts":"2026-12-22T03:12:51.538Z","shift":"night2","run":"shift","seq":1,"kind":"shift.started","data":{"id":"night2","startedAt":"2026-12-22T03:12:51.484Z","plannedEnd":"2026-12-22T09:42:51.484Z","intervalMs":900000,"wat":"22 Dec 2026, 04:12:51 GMT+1","plannedEndWat":"22 Dec 2026, 10:42:51 GMT+1"},"id":"shift:started"}
{"ts":"2026-12-22T07:13:44.429Z","shift":"night2","run":"shift","seq":67,"kind":"maintenance.tests","target":"t-09d8a8e9f402","data":{"result":"passed","repeats":3}}
{"ts":"2026-12-22T07:13:12.678Z","shift":"night2","run":"shift","seq":68,"kind":"maintenance.tests","target":"t-ce5027e95df1","data":{"result":"passed","repeats":3}}
{"ts":"2026-12-22T09:43:00.823Z","shift":"night2","run":"shift","seq":299,"kind":"maintenance.cleaned","target":"t-60b1144c3b45"}
{"ts":"2026-12-22T09:42:27.184Z","shift":"night2","run":"shift","seq":301,"kind":"shift.ended","data":{"endedAt":"2026-12-22T09:42:27.162Z","wat":"22 Dec 2026, 10:42:27 GMT+1","durationMs":23411865,"continuous":true,"passes":26,"kept":21,"held":10},"id":"shift:ended"}
```

## Network: 13 isolated probe failures, not 13 internet drops

All 13 waits recorded only `sonarcloud.io`; none started at a pass boundary. Four started inside `scout` and nine inside `sonarCheck`, after a step reported a retryable transport failure to the recovery wrapper. For example, [pass 4's Scout started before both waits and completed after them](../runs/night2/night2-p04.jsonl#L2-L6). Neither the recovered transport error nor the individual probe's DNS/HTTPS error was persisted, so the historical logs cannot identify a DNS, TLS, or Sonar-side root cause.

The old probe resolved four hosts and sent an unauthenticated `HEAD /` to each, with a five-second deadline. **Any** HTTP response counted as reachable; a redirect or HTTP error status by itself did not cause a wait. One failed host forced global backoff. The **15 + 30 + 60 seconds**, plus probe time, explain the 106.954–107.959s waits and the recorded total of **23.27 minutes**. A later live check got HTTP 307 from `HEAD /` and HTTP 200 from `GET /api/system/status`; it did not reproduce an endpoint failure. The isolated Sonar reachability failures are evidence for those waits, not evidence that the internet connection dropped 13 times.

[Pass 4's first wait and recovery](../runs/night2/shift.jsonl#L12-L13):

```jsonl
{"ts":"2026-12-22T03:57:49.152Z","shift":"night2","run":"shift","seq":12,"kind":"network.waiting","data":{"step":"scout","pass":"night2-p04","hosts":["sonarcloud.io"]}}
{"ts":"2026-12-22T03:59:36.112Z","shift":"night2","run":"shift","seq":13,"kind":"network.restored","data":{"step":"scout","pass":"night2-p04","waitedMs":107038}}
```

The fix stops an isolated Sonar probe failure from invoking the shift's long network backoff. Sonar's actual requests still retry and use the existing pending/hold handling; they must still verify the exact PR head against the unchanged quality gate. Other failed hosts can still trigger network backoff. The local drill does not use the shift-wide recovery loop and does not publish a PR.

## Coverage measured after the shift, locally

**Measured after the shift, locally** — not values from the Morning Report. In a disposable clone, the target's full Vitest suite ran on base [`31d10769805e5cc9aa2523f22bdc1c2a9eaa2a0a`](https://github.com/ELLA0VICTOR/vpype-js/commit/31d10769805e5cc9aa2523f22bdc1c2a9eaa2a0a) and separately on each of the 21 exact PR heads. Each head differs from the base only in the test file recorded in the decision. Using the [fork's coverage workflow](https://github.com/ELLA0VICTOR/vpype-js/blob/31d10769805e5cc9aa2523f22bdc1c2a9eaa2a0a/.github/workflows/noctis-coverage.yml) (`@vitest/coverage-v8@2.1.9`, `npm test -- --coverage --coverage.include='src/**/*.ts' --coverage.reporter=lcov`), we divided LCOV hit lines (`LH`) by executable lines (`LF`) for each target's **whole file**, not just the function.

Local file line coverage ranged from **25.00–99.17% at base** and **81.05–100.00% at the PR heads**. Some tests caught new mutations without exercising any new lines. SonarQube Cloud had no file-scoped coverage value for these PRs, but returned a project-wide `coverage` measure for each PR at its recorded head. The last column is that distinct metric; it is not a per-file measure or a gate threshold.

| Target file · function | Pull request · head | Local base line coverage | Local PR line coverage | Sonar PR project coverage |
|---|---|---:|---:|---:|
| `src/svg/style.ts` · `parseSvgLength` | [#28](https://github.com/ELLA0VICTOR/vpype-js/pull/28) · `0b447947` | 89.61% (69/77) | 96.10% (74/77) | 87.2% |
| `src/config.ts` · `getPenConfig` | [#29](https://github.com/ELLA0VICTOR/vpype-js/pull/29) · `f5aebc8b` | 86.92% (93/107) | 86.92% (93/107) | 87.0% |
| `src/config.ts` · `getPlotterList` | [#30](https://github.com/ELLA0VICTOR/vpype-js/pull/30) · `19715ee1` | 86.92% (93/107) | 88.79% (95/107) | 87.1% |
| `src/svg/shapes.ts` · `shapeToSegments` | [#31](https://github.com/ELLA0VICTOR/vpype-js/pull/31) · `1509e219` | 99.17% (120/121) | 100.00% (121/121) | 87.1% |
| `src/config.ts` · `paperConfigFromSize` | [#32](https://github.com/ELLA0VICTOR/vpype-js/pull/32) · `071132a2` | 86.92% (93/107) | 88.79% (95/107) | 87.1% |
| `src/svg/transform.ts` · `parseTransform` | [#33](https://github.com/ELLA0VICTOR/vpype-js/pull/33) · `138f58c3` | 89.36% (84/94) | 96.81% (91/94) | 87.1% |
| `src/svg/transform.ts` · `multiply` | [#34](https://github.com/ELLA0VICTOR/vpype-js/pull/34) · `1a7763e5` | 89.36% (84/94) | 89.36% (84/94) | 87.0% |
| `src/svg/transform.ts` · `viewboxTransform` | [#35](https://github.com/ELLA0VICTOR/vpype-js/pull/35) · `76bbfab8` | 89.36% (84/94) | 91.49% (86/94) | 87.1% |
| `src/svg/transform.ts` · `scaleFactorX` | [#36](https://github.com/ELLA0VICTOR/vpype-js/pull/36) · `743086e7` | 89.36% (84/94) | 89.36% (84/94) | 87.0% |
| `src/svg/transform.ts` · `isIdentity` | [#37](https://github.com/ELLA0VICTOR/vpype-js/pull/37) · `4b844131` | 89.36% (84/94) | 89.36% (84/94) | 87.0% |
| `src/primitives.ts` · `arc` | [#38](https://github.com/ELLA0VICTOR/vpype-js/pull/38) · `44c83411` | 81.05% (77/95) | 81.05% (77/95) | 87.0% |
| `src/primitives.ts` · `rect` | [#39](https://github.com/ELLA0VICTOR/vpype-js/pull/39) · `c829eafb` | 81.05% (77/95) | 97.89% (93/95) | 87.2% |
| `src/primitives.ts` · `ellipse` | [#40](https://github.com/ELLA0VICTOR/vpype-js/pull/40) · `91fbbb9b` | 81.05% (77/95) | 83.16% (79/95) | 87.0% |
| `src/types.ts` · `pointCount` | [#41](https://github.com/ELLA0VICTOR/vpype-js/pull/41) · `14f8ba75` | 87.50% (42/48) | 87.50% (42/48) | 87.0% |
| `src/types.ts` · `asLine` | [#42](https://github.com/ELLA0VICTOR/vpype-js/pull/42) · `ee790ec2` | 87.50% (42/48) | 100.00% (48/48) | 87.1% |
| `src/metadata.ts` · `coerceSystemField` | [#43](https://github.com/ELLA0VICTOR/vpype-js/pull/43) · `9889375c` | 92.52% (99/107) | 92.52% (99/107) | 87.1% |
| `src/metadata.ts` · `isSystemField` | [#44](https://github.com/ELLA0VICTOR/vpype-js/pull/44) · `577041a8` | 92.52% (99/107) | 100.00% (107/107) | 87.1% |
| `src/svg/xml.ts` · `parseSvgXml` | [#45](https://github.com/ELLA0VICTOR/vpype-js/pull/45) · `68a4abe5` | 93.94% (31/33) | 100.00% (33/33) | 87.0% |
| `src/ops/reloop.ts` · `reloop` | [#46](https://github.com/ELLA0VICTOR/vpype-js/pull/46) · `3d7f1222` | 25.00% (1/4) | 100.00% (4/4) | 87.2% |
| `src/ops/simple.ts` · `lineshuffle` | [#47](https://github.com/ELLA0VICTOR/vpype-js/pull/47) · `49e9683e` | 90.00% (27/30) | 100.00% (30/30) | 87.1% |
| `src/ops/simple.ts` · `circlecrop` | [#48](https://github.com/ELLA0VICTOR/vpype-js/pull/48) · `8332837c` | 90.00% (27/30) | 90.00% (27/30) | 87.0% |
