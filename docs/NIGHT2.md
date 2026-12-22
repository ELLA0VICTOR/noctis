# Night2 evidence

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
