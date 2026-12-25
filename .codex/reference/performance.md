# Performance

Canonical budgets and measurement method for Dayframe's CPU, memory and render cost on iPhone, and the guards that keep them. Read it before changing anything that runs often:
- clocks, intervals and per-second state, especially at provider level above the native tabs;
- looping or per-frame animation;
- background capture (location, Motion & Fitness, Health);
- per-sample or per-pass SQLite/AsyncStorage work;
- sync and recovery passes, and bootstrap or network frequency.

Owner decision 14 Oct 2026, after the freeze, memory and CPU investigation (`docs/investigations/2026-10-12-iphone-review-stale-items.md`).

## Budgets

Measured on the owner's iPhone 17 with production data, unless a row says otherwise. Baselines are TestFlight 0.1.0 (119).

| Scenario | Budget | Baseline (119, 14 Oct) |
| --- | --- | --- |
| Today in front, a block running, phone untouched, 5 min | ≤ 10 % of one core | 6.8 % (26.3 s CPU in about 389 s) |
| Memory slope in that window | ≤ 2 MB per minute | about 1.3 MB per minute |
| Background, normal movement, 30 min | ≤ 2 % of one core on average, aiming at idle | 1.8 % (33 s CPU in about 1,812 s) |
| Background CPU per stored location sample | set from the first after-measurement of the location-write batch (#398, #399, #401) | to be counted once that window's evidence is uploaded |
| Long-run footprint | ≤ 500 MB after about 3 hours of normal use | 422–431 MB after about 2.5–3 hours |
| Looping motion (the live block's ring, rolling digits, anything that repeats) | no per-frame view-tree commits: React Native's native driver or Core Animation, never a Reanimated loop | Reanimated per-frame commits were 54–88 % of main-thread time before #392 |
| Location energy (location v4 §10, B9) | all of Dayframe's location work under 2 % of battery a day on average, and under 20 minutes a day at best accuracy | from MetricKit's daily counts in Sync help › Location energy (7-day average) once TestFlight 129 has reported a week; checked against Settings › Battery over the same 7 days |
| Web `/api/timer-state` polling, per tab | 10 s while visible and focused while recording or changing, 30 s after six unchanged idle checks, 60 s while visible but not focused, none while hidden; one immediate poll on focus, on a return to visibility and after the user's own timer action, never beside one in flight; the poll and any follow-up read share a 15 s deadline (headers and body); errors back off 20 → 40 → 80 → 120 s and reset on success; visible tabs share successful probes via browser locks and a same-account broadcast, with independent polling when either browser API is unavailable | 3 s while visible, about 1,200 an hour per tab, the largest share of staging traffic (before 30 Oct 2026) |
| Per-sample and per-pass storage queries | index lookups only: no full table scans, no unbounded journal reads | retention went from about 37 ms to about 0.7 ms per sample (#398, Mac: one indexed delete and two indexed counts) |

A budget is breached when a measurement made by the method below exceeds it. A PR that knowingly exceeds a budget needs an owner decision recorded in the tracker.

## Measurement method

Activity Monitor CPU totals, not Time Profiler totals. Device Time Profiler recordings over Wi-Fi were cut to about 1.5 s (13 Oct), so they are only for per-thread shape.

1. Build: name the build (TestFlight number, or a Staging build of an exact commit) and whether it ran on production or staging data.
2. Scene:
   - Foreground: Today in front, a block running, phone untouched and unlocked for the whole window. Auto-lock must not end it.
   - Background: Dayframe not opened during the window; using the phone otherwise and moving around is fine.
3. Sample: take an Activity Monitor sample of the Dayframe process at both ends of the window: `xctrace` Activity Monitor template, `cpu-total`, `memory-physical-footprint`, `memory-real` and `idle-wakeups`. `DAYFRAME_DEVICE=<UDID or name> [DAYFRAME_BUNDLE=com.layereight.dayframe.staging] scripts/perf/device-activity-window.sh <seconds>` finds the app's process from its bundle container and does this (the bundle defaults to production). Send no other device commands during the window.
4. Compute: CPU % = 100 × Δ`cpu-total` (seconds) ÷ elapsed seconds between the two printed sample times (for example 100 × 26.3 ÷ 389 ≈ 6.8 %). Memory slope = Δ footprint (MB) ÷ elapsed minutes. After a fresh launch, take a 5-minute warm-up window first and gate on the next one: memory swings in the first minutes.
5. Check the scene held:
   - Foreground: the wakeup rate should match an in-front window (about 180–190 per second on 119), and the phone still unlocked at the end.
   - Background: a falling `memory-real` confirms the app was suspended or compressed.
   - Otherwise repeat the window.
6. Per stored sample (background): divide the background CPU seconds by the location evidence production received for the window. This is a read-only count once the phone has uploaded the window, which happens on its next foreground pass.

The Simulator can compare two builds of the same JavaScript (Debug app, Today in front, a 10 s Time Profiler, sample counts per thread), but it is never device evidence.

## Automated guards

These run in CI, so a regression fails the PR before a device measurement is needed:
- `npm run test`: unit, DOM and real-SQLite tests.
- `npm run validate:location-v2-db`: PostGIS.

| Guard | Where |
| --- | --- |
| The Dashboard re-renders whole seconds only while they are on screen; the live block keeps its own clock | `idleClock.contract.test.ts`, `LiveTimerResume.render.test.tsx` (#384, #390) |
| No clock ticks while backgrounded; the first foreground frame shows the right time | `LiveTimerResume.render.test.tsx` (#377, #384) |
| The iPhone ring and rolling digits use Core Animation | `idleClock.contract.test.ts`, `blocksMotion.test.tsx` (#392) |
| Per-sample location retention uses indexes | `store.sqlite.test.ts` query-plan test (#398) |
| A recovery pass's own location evidence never queues another pass | `connectivityRecovery.test.ts` (#383) |
| Location writes do not refresh durable work in the background | `durableLocationRefreshGate.test.ts` (#399) |
| A location pass reloads the Dashboard only when a replay changed something shown (a server without the change count still reloads, deliberately) | `store.sqlite.test.ts`, `validate:location-v2-db` (#401) |
| Render counts: over two minutes the Dashboard renders only at minute boundaries with Today, Calendar or Settings in front (or nothing running), at most once a second with Reports, a running entry's sheet or its Calendar editor open, never in the background; the live block once a second (plus at most two minute-boundary renders over the two minutes), never per frame | `renderBudgets.render.test.tsx` (#405) |
| No per-call `Intl` formatters: dates go through `formatLocaleDate` / `localeDateFormatter`, or a module-level constant | `intlFormatters.contract.test.ts` (#404) |
| Every journal and upload-outbox statement in the location store searches an index, never scans the table | `store.sqlite.test.ts` query-plan guard (#398, #406) |
| An Apple Health wake runs one bounded pass: at most four query pages per kind, capture stopped at 12 s, the pass at 20 s, both from the wake's arrival (native finishes the wake at 25 s), wakes during capture join the pass, and only Health events upload in the background | `healthBackgroundSync.test.ts`, `health.test.ts` page cap, `api.test.ts` Health scope, `DayframeHealthWakeLedgerTests` (`swift test` in the module) |
| The freeze watchdog costs nothing in the background: JS answers native once a second and native probes the main thread only while Dayframe is in front; long JS work is named by a fixed `withJsTask` label (new long JS work adds one) | `stallWatchdog.test.ts`, `jsTasks.test.ts`, `diagnosticsNative.contract.test.ts`, `validate-ios-diagnostics.sh` |
| Accuracy bursts (card K, #619) stay within the location energy budget: on saved-place geofence exits and entries and fresh iOS Visit departures and arrivals, during a 14-day trial (days 0–6 on, 7–13 off); at most 6 bursts and 18 minutes a day at best accuracy, one at a time, a 5-minute cooldown, 3 minutes each, only on the trial's on days, a Visit never taking the day's last one, only for a Visit reported within 10 minutes; stopping capture ends one; the next reading or a timer after 3 minutes restores normal capture, and 5 minutes past them updates stop outright; best accuracy runs only under this process's in-memory lease, and an admission guard on every wake and capture entry lowers inherited best-accuracy options to normal; a day measured past 20 minutes, or a second failed restore, turns the trial off for good | `accuracyBurst.test.ts`, `geofence.test.ts`, `runtime.test.ts` (card K) |
| No synchronous locationd call on main: Location status answers from cached delegate state, `locationServicesEnabled()` runs on a background queue, and a CoreLocation callback appends one journal line off main without waiting for the store | `nativeMainThreadBlocking.contract.test.ts`, `validate-ios-location-signals.sh` |
| Calendar › List requests per trigger: an edit reads at most the 3 weeks and 15 days around the List's top day, the edited blocks' own weeks and days (at most 4 and 8) and 2 empty edge weeks; a scroll or jump reads at most the destination's 3 weeks and 15 days plus 2 passed-over stale empty weeks and 2 place-less days; an edit never retries reads already in flight (a read or first load begun before a mark is read once more only if it settles inside the current window); a running clock and repeated store changes read nothing; the clash reader reads at most once a minute; a stale week or day stays stale until a successful read; iPhone scoped Review items keep their array when unchanged | `calendarListRequestBudget.dom.test.tsx` (web), `calendarListRequestBudget.render.test.tsx` (iPhone) (request-storm fix, 30 Oct 2026; Codex r1 on #634) |
| Web timer-state polling: about 60 polls in 10 focused minutes, about 10 unfocused, none hidden; immediate polls on focus, visibility and once after the user's actions (after the last queued action's own reload, which no poll supersedes; deduped); a superseded, old-workspace or 30 s-stalled action never holds polls off; a poll's reload supersedes other loads only once it succeeds, and a failed one keeps the old fingerprint so the next poll retries; the 20/40/80/120 s backoff and its reset; one chain across rerenders and StrictMode, none after unmount, an account change dropping the answer in flight | `timerStatePolling.runtime.dom.test.tsx`, `calendarDataOwner.runtime.dom.test.tsx` (WEB-UI-4) |
| Local sync history serialises one bounded write at a time and caps a burst at 200 records; no timer or per-sample processing | `syncDiagnosticHistory.test.ts` (Trello #151), with lifecycle guards in `api.test.ts` and `location/store.sqlite.test.ts` |
| Ordinary Shortcut and NFC event delivery uses one ephemeral HTTP session per process, with cookies, credential storage and caching disabled. The bearer and account check belong to each request. | `liveActivityNative.contract.test.ts` and a Darwin loopback check with repeated requests and alternating synthetic accounts (Trello #246) |
A new hot path adds its guard here in the PR that creates it.

The foreground timer probe also returns an owner-scoped completed-block revision in its existing bounded query. It adds no new polling chain. Bootstrap reads the revision before its entry queries, and a revision only triggers another bootstrap while the applied snapshot differs. On Calendar List a completed-block revision refreshes at most the loaded weeks in the existing three-week window around the visible day. Farther weeks stay stale until visited.

Network reads (request-storm fix, 30 Oct 2026): a view that loads history as it scrolls (Calendar › List and its places) bounds the requests of each trigger, whatever it has loaded: initial loads, then reads only for days not loaded, an edit, a deliberate refresh, a return to the app, or a visit to days marked stale. A refresh never re-reads everything loaded; it reads what is near the view (and what the edit itself touched, capped) and marks the rest stale, to be read when visited, and a mark clears only after a read that started after it succeeds. Rows with no heading (empty weeks, place-less days) get a capped discovery read when scrolled past, and a failed refresh shows its old copy with a quiet out-of-date line and Try again, never silently as current. After a successful time edit to a completed block that had an interior week, the List evicts its older versions from cached and in-flight weeks using the save receipt. This adds no reads. The bound is per trigger, not per session: revisiting history after a refresh reads it again. A fetch keyed on an object (`useEffect` deps, a refresh key) needs that object to change only when its content does, so a store that re-reads into a fresh array keeps the previous one when nothing changed. Each such view has a fake-timer test that counts fetches by URL over several minutes, scrolls, jumps and re-renders against fixed bounds, and asserts freshness (a changed row shows after its read, a failed read is retried).

## Release gate

Before every TestFlight upload, take the 5-minute Today reading (foreground method above) on a Staging build of the exact release commit. Record it, with its baseline, in `.codex/reference/release-and-testflight.md`. After the TestFlight build is installed, repeat it on production data when the owner can leave the phone untouched. A reading over budget stops the release unless the owner accepts it.

## Hosting efficiency gate

The periodic dashboard read on web and iOS sends the applied snapshot's revision. It returns no body when the owner, workspace, date, and data still match. Day changes, requested archive weeks and a bounded hourly recovery read still load data. Timer polls and explicit mutations keep their own reconciliation. New clients get two weeks of dashboard history and request older Calendar weeks as needed. The bounded suggestion input cache revalidates its fingerprint on every use.

Required before **every** TestFlight upload, independent backend rollout, job (including Mac) or integration activation. Use the same pinned source and release record. No second approval, billing wait, background monitor or production probe. Check before pushing if a push can deploy. Existing device, security, staging and owner gates still apply.

1. Use a clean pinned checkout and an isolated Ready Preview with Staging auth/database. Enable `DAYFRAME_MEASURE_HOSTING=1` **only on that measurement Preview**. Verify deployment source, signed Staging identity/build and API destination against the release record. No unrelated clients or cron traffic. Restore the same disposable representative fixture before each pass (same history, activity mix, saved places, queued events, device, network, warm state). Use a stable fixture version/hash in `dataset` and a versioned action sequence in `workload`. Never put user data, SQL, credentials or raw logs in evidence.
2. In the existing ignored QA directory use the commands below. Use the existing tests/smoke actions once in the printed UTC windows. TestFlight covers fresh launch, untouched Today, timer start/edit/stop, Calendar history, Reports, background/return, offline queue/reconnect, Health delivery, saved-place sync and Watch delivery. Include a representative automatic entry. Reuse the existing warmed physical iPhone measurement (concatenate warm-up and gate outputs for the same process, confirm Today stayed foreground). The five idle minutes can overlap that check when aligned. For backend use idle plus the affected scenarios, replacing launch when appropriate. Jobs/integrations exercise both idle and due/active paths with sandbox recipients. Test no-work, duplicate, failure/backoff and cancellation. Count local probes separately. An idle trigger must run and make **zero** outbound calls.
3. Check loaded Mac jobs and recent calls with `inventory`. Check hosted schedules against intended jobs in both lanes (Supabase `cron.job` names, cadence, enabled state and recent `cron.job_run_details` status only, Vercel schedules and integration owners). Include other machines and generic launch labels where relevant. Flag duplicate, abandoned, misdirected or repeatedly failing jobs. An unloaded plist alone is harmless. Set `inventory` to `clear` only after verification. Use `checked:true` for passed matching tests and verified identities, `foreground:true` only for an uninterrupted physical reading. Fill the template's null counters/flags from existing tests or observed caller activity. Include client retries even when they never reach Vercel, external sends, detected loops and actual trigger execution. For job and integration windows include local query cycles and response bytes outside Vercel. Use `noDatabase:true` only for a verified DB-free scenario. Missing evidence stays unknown.
4. Capture a known-good run once with the same instrumentation, set `knownGood:true` on that verified baseline only. Reuse until fixture/workload changes. Never ratchet it forward automatically. Run from repo root with an absolute ignored directory in `QA`, the authenticated Vercel CLI on PATH or `DAYFRAME_VERCEL_CLI` set to its path, and a whole UTC minute for `START`.

```sh
hostcheck() { node scripts/perf/hosting-cli.mjs "$@"; }
hostcheck inventory
hostcheck template testflight "$START" > "$QA/run.json" # or backend, job, integration
hostcheck plan "$QA/run.json"
# Run the matched actions and complete the counters above.
hostcheck collect "$QA/run.json" "$QA/warmed.log" > "$QA/candidate.json" # omit log outside TestFlight
hostcheck pair "$QA/baseline.json" "$QA/candidate.json" > "$QA/comparison.json" # optional third file for a repeat
export DAYFRAME_HOSTING_EVIDENCE="$QA/comparison.json"
npm run testflight:preflight # or hostcheck backend|job|integration "$DAYFRAME_HOSTING_EVIDENCE"
```

Only PASS proceeds. Keep its one line in the existing release record. Below 10% passes beyond the noise floors. Investigate 10-20% and unconfirmed larger increases, repeat the matched sample to rule out noise. Confirmed material increases over 20%, hard caps or runaway loops block. Stop loops immediately at observation. Missing/truncated evidence is UNKNOWN. Initial absolute scenario caps and floors live in `scripts/perf/hosting.mjs` (50 ms CPU, 8 KiB returned, two query cycles, one request/poll, no retry/send allowance for noise). Calibrate against actual stable runs, never raise limits to clear a candidate.

Vercel Observability CPU and function invocations are deployment-filtered by route. Poll counts cover timer-state and integration current reads. PG response frames per ReadyForQuery estimate database traffic, excluding connection setup, TLS, non-PG services and work outside the pool. Neither metric replaces billing. Check coverage before accepting counters. After deployment or installation verify actual route changes, job failures, billed usage and Supabase production uncached egress for comparable complete UTC days, allowing for lag. Use `hostcheck actual <start-ISO> <end-ISO>` for the 24-hour Vercel reading and the existing Dayframe daily hosting alerts for the rest. Keep alerts strictly above 6 Active CPU minutes or 130 MB production uncached per day, existing sustained database CPU warning unchanged. Monthly goals are below 3 hours and 4 GB. Follow up in the same record.

## Performance evidence

For a change affecting the paths listed above, keep a brief record of the applicable checks:
- Name the budget rows it could affect.
- Name the automated guard that covers it.
- Say whether a device reading was taken, and its numbers.
