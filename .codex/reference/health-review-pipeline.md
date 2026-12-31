# Health Review Pipeline

Use this when working on Apple Health import, Review, auto-log, Confirm, Dismiss, Calendar visibility, or Health diagnostics.

## Product Rule

Dayframe remains:

```text
task description/title
optional category
timer start/stop
review/edit later
```

HealthKit is an input signal, not a separate user-facing product model. Sleep stages and workout samples should become understandable Dayframe activities.

## End-To-End Flow

1. iPhone reads HealthKit samples in `apps/mobile/src/lib/health.ts`.
2. Mobile atomically journals source additions/deletions, reconstructed episode revisions and immutable event payloads with their checkpoint. A later durable handoff to the existing activity queue repeats the same event ID after interruption.
3. Mobile submits events through the API client in `apps/mobile/src/lib/api.ts`.
4. Web API accepts events and stores `activity_events`.
5. Event processing in `apps/web/src/lib/event-service.ts` creates entries or `review_items`.
6. Review queries in `apps/web/src/lib/queries.ts` return open review items only.
7. Mobile Calendar › List (`apps/mobile/src/components/calendar/CalendarListView.tsx`, answers through `useCalendarCheckAnswers.ts` and the Review outbox) asks an Apple Health "?" under its row and sends Confirm/Dismiss; there is no Review screen since location v4 step 15.
8. Reprocess endpoint `apps/web/src/app/api/review/reprocess-health/route.ts` retries Health review decisions after preferences or code changes. On iPhone it runs, forced, when Calendar › List comes to the front (`apps/mobile/src/lib/calendarHealthReprocess.ts`, which replaced the deck's run on open): at most once per account every 15 minutes (an attempt counts, except one interrupted by leaving the front, which is forgotten so the next return may run it at once; one cut short by an account change still counts), inside a 20-second deadline, foreground only (leaving the front aborts it before its next batch), whether or not this iPhone captures Health. A Health mapping change also reprocesses for the account that made it.

Do not patch one step without checking the adjacent step on either side.

Automatic Health sync needs both JS wiring and native launch wiring (background sync, 21 Oct 2026):

- `apps/mobile/modules/dayframe-health-background` owns the sleep and workout `HKObserverQuery`s (nil predicate) and `.immediate` background delivery. Its AppDelegate subscriber registers them at every launch once automatic sync is enabled, and registers the `com.layereight.dayframe.health-refresh` background app refresh (`BGTaskSchedulerPermittedIdentifiers`, about two hours out, replaced by every launch and wake) as the fallback. `configureHealthKitAutomaticSync` enables it and retires the HealthKit library's own launch manager, which finished every wake at once and never reached JS.
- Each wake (observer delivery or refresh) stays open, inside one finite UIKit background window named "Dayframe Apple Health sync", until JS finishes it; native finishes it at 25 s, on expiry, or when delivery is turned off. Delivery is off whenever no account is signed in: `healthSignOut.ts` (installed with the wake listener) owns one serial native switch. Disable runs whenever the session authority reads signed out (at a launch while signed out and on every session or account change); enable (`configureHealthKitAutomaticSync`) runs only for the session generation that started it, so an enable in flight at logout cannot undo it. The next authenticated foreground turns delivery back on only while Health access is on (stability audit health-4; Codex r1 on #549). The window is Health's own, separate from the timer assertion, and is held only while a wake is open. Wakes that arrive before JS listens (a cold background launch) wait, at most 16.
- `apps/mobile/src/lib/healthBackgroundSync.ts` is installed when the root layout module is evaluated, so it runs without any screen becoming active. Per wake it runs one bounded pass: capture of the woken kind (both for a refresh) through the normal journal → queue path with at most four query pages and a 12 s capture deadline, then `syncQueue({ eventScope: "health" })`, which sends only `health_sleep`/`health_workout` events, also in the background, and is deferred while a timer lease is held. Both deadlines run from when the pass's earliest wake reached native (never later than JS's own clock), and the automatic-sync check and the captures are both cut off at the capture deadline; the whole pass ends by 20 s. Captures run one at a time per kind, each started after the wakes it serves (`fresh`: it waits, cancellably, for a capture already running, such as Today's, instead of joining it, and its own capture schedules no detached follow-up), so a change during a capture is read by the next one inside the same pass and nothing the pass started runs after its wakes finish. A wake that arrives while a pass is capturing joins it; one that arrives during the upload gets a follow-up pass, still timed from its own arrival. A wake is reported successful only when every queued Health event was sent. Event IDs and payloads are those the journal handed off; nothing is rewritten.
- Server reprocess, the rest of the queue and Dashboard reloads stay foreground-owned: Today's `subscribeHealthChanges` listener runs the existing observer sync only while the app is active.
- HealthKit data is unreadable while the iPhone is locked, so iOS normally delivers after unlock; a failed capture still uploads earlier Health events, and the refresh fallback or the next foreground retries.

Current implementation contract:

- Capture checkpoints are keyed by stable backend identity, workspace, user, Health type and query contract. Global legacy anchors remain untouched. Unknown custom API backends require an explicit `EXPO_PUBLIC_DAYFRAME_BACKEND_ID`; checkpoint isolation alone does not attest a legacy session token.
- The journal's backend/workspace/user identity must survive activity-queue handoff, selection, delivery and acknowledgement. Foreign or unproven Health records stay retained. Upgrade re-handoff may tag an old queue record only when its complete immutable payload and original ID match the owned journal; acknowledged deliveries remain settled. Stable staging/production aliases reject contradictory backend IDs.
- An episode revision (and its client event ID) is the fingerprint of source facts only: member sample IDs, their times and source, and the native sleep stage or workout activity type (`healthSourceRevision` in `healthSyncStore.ts`). Never fold Dayframe's activity mapping, labels, thresholds or other derived-event fields into it: every capture re-derives all retained episodes, so such a field re-sends about 14 days of episodes on a mapping change or a new build, duplicating open Review cards and raising Sleep "may conflict" cards (stability audit health-2). Mapping changes reach existing events only through the explicit Health reprocess. Episodes journaled before source revisions (`source_revision` null) are adopted without a re-send when their members and window are unchanged; `healthSyncStore.sqlite.test.ts` › health-2 guards all three paths.
- Sleep revisions reconstruct all retained members of the source episode across query pages and deltas. Preserve the existing 90-minute grouping and server logical Sleep/user-edit guards. Source deletions retain recorded time and create a durable correction record; they never rewrite queued payloads.
- Link every accepted Sleep revision to its canonical entry in the same server transaction, including the third and later arrivals. Return the canonical entry in the acknowledgement and preserve same-ID replay.
- Retain acknowledged raw capture for 14 days and compact provenance for 90 days. Pending handoff, acknowledgement and unresolved correction dependencies remain protected; capacity limits stop checkpoint advancement rather than evict intent. An episode with a member that retention has removed is never revised from the members left: only a source deletion or a full re-read changes it.
- Retention pruning is journal maintenance, not capture work: it runs at most once a day per owner (`pruneAcknowledgedHealthCaptureIfDue`) from a foreground capture and never inside a background wake (`background: true`), so a wake's bounded budget goes to capture and handoff. A foreground caller that joins a background wake's capture asks for the due prune after it settles. Query-run diagnostics are written by every capture, so each write also expires that owner's runs older than 90 days with one indexed delete (`health_query_run_finished`), keeping the history bounded for an owner whose captures all happen in background wakes. Every prune statement builds its protected-member set once (non-correlated); a per-row correlated subquery over episode members is quadratic in journal age (stability audit health-1) and `healthSyncStore.sqlite.test.ts` rejects one at 90 days of synthetic journal.
- A signed-out or replaced account never captures again, so its own prune never runs: logout records a pending expiry (AsyncStorage) before it revokes the server session (a failed write fails logout while still signed in); one serial chain owns the marker, the marker names the departing account, and a cleanup consumes it only once the logout that wrote it has finished (or it came from an earlier launch) and an expiry actually removed that account's journal (while the session still reads it, the marker waits and every session or account change and every signed-out announcement, which is how a 401 rejection is reported, retries it and turns delivery off), removing it only if it still holds that id, and every launch retries a recorded one, signed out or not; the first foreground capture of each launch also expires a replaced account's journal. `expireInactiveHealthOwners` keeps the session authority's account, read inside the journal's serial lane and rechecked before commit; an account hand-over in progress (a session installed before its account record, or an account record left after sign-out) or an unreadable Keychain defers it. Each expired account's unacknowledged (`pending_handoff`/`queued`) deliveries, their episodes and those episodes' unresolved corrections stay, because the activity queue may still hold the event and its acknowledgement must find the row. A Health event the person removes (Clear on a permanently refused event, or one parked after repeated server errors), queued or still `pending_handoff` after an interrupted handoff, is first settled as `discarded` with its payload dropped (`discardQueuedHealthDeliveries`), so prune and expiry treat it as done; a failure fails Clear and leaves it queued. Its episode keeps its source revision, so a discarded delivery never blocks a later source change: that is a new revision with its own delivery. The activity queue admits a journal handoff only while `isHealthDeliveryOpen` (checked under the queue lock that Clear's discard also holds), drops a held Health event whose journal row is settled or gone without sending it, and an acknowledgement that finds no row is settled, not retried (stability audit health-3; Codex r1 on #549).
- Retention age is measured from durable capture, not a sample's historical end date. A returned anchored change older than 14 days must still be journaled and reconstructed before advancing its checkpoint.
- Sleep/workout captures settle independently, with bounded native-query callers and at most one observer follow-up per caller. A background-delivery configuration error does not revoke consent or prevent permitted foreground capture.
- A newer accepted revision of an episode retires the earlier revisions' still-open Review cards in its own ingest transaction, once it is visible as a block or its own card (`supersedeEarlierHealthRevisionReviews` in `health-source-provenance.ts`, stability audit health-6). An earlier revision is one with the same `logicalEpisodeId`, or one whose source samples the new revision carries in full (a nap regrouped into the night keeps the night's identity). The card becomes `ignored` with `ignored_scope = 'superseded'` (the system's retirement, never a Dismiss) and its event keeps `needs_review`, so a later revision never reads it as an ignore decision. Cards the person acted on, and cards of a different episode (even one sharing a sample), are never touched; same-ID redelivery returns before any effect. This does not wait for the foreground-owned reprocess. "Accepted later" is the server's order: an older revision first delivered after a newer one is treated as the newer. `health-revision-supersede.postgres.integration.test.ts` guards it.
- Server source identities preserve prior ignore decisions, reuse an existing workout entry, and report `prior_resolution_unavailable` when a confirmed source no longer has a provable entry. Do not recreate it or infer why it is missing.

- Foreground sync and the background Health pass cover sleep/workout changes; real-device background delivery remains under Watch until the physical-iPhone checklist in `validation-matrix.md` (Apple Health background sync) passes.
- Apple Health settings own sleep/workout category and description defaults, and both new imports and Review reprocess apply them. They are kept per account on the iPhone, so another account signing in never sees or uses them.
- Sleep routes to a user-facing `Sleep` category by default; workouts remain under `Health` unless the user changes the mapping.
- Grouped Sleep imports reconcile same-source revisions into one logical untouched Health-derived entry. Historical duplicate rows still require row-level production evidence before any merge/delete cleanup.

## Health Debug Export

Dayframe includes a bounded Health debug export in Settings for evidence-led investigation of Health sync, backlog, and mapping behavior.

Expected path:

```text
Settings -> Something not syncing? (Sync help) -> Share Apple Health details
```

The export should include:

- API base URL
- Health import preferences
- stored anchor presence/counts
- recent sleep category samples
- grouped sleep sessions
- recent workouts
- generated Dayframe event payloads
- sample counts and compact summaries

The export must not advance HealthKit anchors and must not include route/location coordinates.

## Auto-Log Rules

Auto-log should be conservative and explainable.

Walking:

- Enabled by default.
- `medium_high`/`high` walks at or above the configured threshold should auto-confirm, including during overlapping tracked time.
- Current intended walking threshold is 5 minutes.

Sleep:

- Enabled by default.
- Plausible sleep should become a single Sleep entry/session, not REM/Core/Deep fragments.
- Group sleep samples independently per normalized Health source. Samples whose waking gap is at most 90 minutes belong to one session; a gap greater than 90 minutes preserves split sleep.
- A grouped Health sleep import is the same logical session as one existing untouched Health-derived Sleep entry only when the provider/source identity matches and at least 80% of the shorter time window overlaps. The 80% rule is deliberately stricter than the one-minute UI/report overlap rule: contained or extended Health revisions reconcile, while partial collisions remain ambiguous.
- Reconciliation updates the existing entry in place to the union of the valid windows. It must preserve the entry id, category, description, tags, place, original event provenance, and all other user metadata. Repeated and out-of-order imports must neither shrink the most complete window nor create another entry.
- Never reconcile into manual entries. Eligible Sleep may coexist with manual time without changing it. Explicitly edited imported Sleep, different-source/weak logical collisions, and multiple matching historical Sleep entries remain Review-first. Acquire the per-user lock before session lookup and creation/update.
- Confirmed sleep should use a user-facing `Sleep` category, creating it when needed. Workouts can keep using the broader `Health` category unless a user changes defaults later.
- User mapping defaults can override category and description for supported sleep/workout imports and for Health Review reprocess. Mappings saved before they belonged to an account are deleted, never adopted. A changed choice withdraws only its own account's events still waiting for the activity queue, and never one whose samples have expired: nothing could make it again. A capture that a changed choice overtakes stops before it saves or hands on anything more, and runs again with the current choices. A reprocess always uses the choices saved on the phone; one saved during a pass stops its remaining batches and the pass starts again with the new choices.
- Implausible, too short, too long, malformed or unsafe logical-session Sleep collisions stay in Review. Ordinary activity overlap is not a blocker.

Health walks win over location (PRD D19, design §9; `apps/web/src/lib/location/health-coverage.ts`): a location Move whose travel mode matches an imported walking, running or cycling workout (`health_workouts`, whatever became of its own card or block; its kind read hint by hint from the stored type, the payload's type, label and activity type) is not offered when the workout covers at least half of it or it lies inside the workout give or take five minutes; a Move without a mode only in the second case. Coverage is read per batch of Moves (no shared cap). Emission retires the open card of a covered candidate by the Move's current window and mode. An events request that imports a workout retires the open Move cards of any age that the workout's stored window covers; after every `v2_review` replay commits, the open Move cards of the last 30 days that some workout covers by time are swept from the cards themselves, so a card is retired even once its evidence has aged out. Both run page by page, each page its own short transaction (`withSyncTransaction`, within the request's deadline, three seconds at most) taken only while the location owner lock is free, so a slow page loses only itself and never the replay's work. Retirement is replay's own (`ignored_scope = 'superseded'`); while the Move's evidence lasts, removing the workout brings it back. Health data is never written by location; the workout keeps its own block or card. A covered Move never logs itself (D19 Moves), and a workout that arrives after a Move logged itself removes the Move's unedited automatic block and retires its event as replay's own (`retireCoveredAutoMoves`, `autoLogSuperseded`); edited or deleted blocks stay decisions. Not yet: showing the Move's route on the workout (design §9 bullet 2). A leg whose mode the person corrected (`setByYou`) to anything but the workout's kind keeps its Move, card and block.

Strength training, swimming and other/unknown remain disabled by default. An explicitly enabled supported type, including swimming, may auto-log with a complete valid window, normal confidence and existing duration thresholds. Disabled preferences retain their existing ignore/review behaviour.

## Manual Review Rules

Manual Confirm is a user decision. It should be more permissive than auto-log and must not silently fail.

Ordinary overlap must block neither eligible automatic Health logging nor the user's explicit Confirm or Edit-and-confirm. The confirmed activity
counts in full towards Total logged while concurrent clock time counts once
towards Time covered. Health sample/event idempotency remains independent from
logical sleep-session reconciliation.

Expected Confirm behaviour:

- create or reuse a completed time entry
- mark review item accepted
- mark linked activity event confirmed where appropriate
- clear its "?" from Calendar › List
- return structured JSON on expected errors

Expected Edit-and-confirm behaviour (a renamed or re-filed Health moment, web or iPhone "Log as"):

- the entry keeps the Health source and the item's confidence and is marked user-edited, so it still reads as Health and a re-import never overwrites it
- an edited Sleep reuses the night already logged from Health (like Confirm) and links the event's sleep resolution to the entry

Expected Dismiss behaviour:

- mark review item ignored
- clear its "?" from Calendar › List
- create no time entry
- return structured JSON on expected errors

Review display guardrail:

- A review item without a valid start and end time is incomplete evidence, not a running timer. Do not render it with a duration that grows to "now", do not let it mark every later report window as active, and do not build an editable draft until both times are valid.

## Required Reason Codes

Health items left in Review should have a compact reason whenever possible:

- `below_threshold`
- `preference_disabled`
- `invalid_time_window`
- `missing_end_time`
- `unsafe_sleep_session`
- `duplicate_event`
- `locked_or_busy`
- `database_constraint`
- `unsupported_workout_type`
- `implausible_sleep`

If a reason is not visible in UI, it should at least be present in diagnostics or logs.

## Known Failure Modes To Check

- TestFlight build points at the wrong API base.
- Vercel production is not deployed from the expected commit.
- Supabase schema is missing columns used by the deployed code.
- Review reprocess and manual Confirm contend on the same review rows.
- A presentation timeout, focus-generation change, or still-running server reprocess must never leave Health Review controls disabled. Manual durable actions remain available and retry safely if the server row is briefly locked.
- Health sample preferences are off or defaults are not applied.
- A stale open timer must not block eligible Health or be changed by Health import.
- Sleep stages are imported independently and never consolidated.
- Same-source untouched Sleep coverage can accept sibling legacy stages. An unrelated workout occupying the same window is not proof of duplicate sample identity.
- Eligible `medium_high`/`high` workouts must not stay open solely because other time is logged.
- Health mapping defaults are absent, stale, or not applied consistently between new imports and reprocess.
- Duplicate or overlapping Sleep entries may come from HealthKit revisions, legacy rows, or old Review confirmations. Verify source identity, event provenance, `user_edited_at`, and all matching rows before cleanup; multiple matches must remain ambiguous.
- Accepted/ignored review items leak back into Review due to query or mobile filtering.
- Reprocess keeps reselecting the same open-but-explained Review items and never reaches later eligible Health rows.
- Incomplete old Health review items show misleading multi-day durations because the mobile UI treats missing stop times as "now".
- Large historical Health backlogs should not be drained entirely from the iPhone. Use bounded batches for interactive reprocess, and use a reviewed server/database cleanup for old rows that can be proven ignored or already covered.

## Minimal Investigation Checklist

For one failed walk and one broken sleep session, collect:

- TestFlight version/build and API base URL.
- Health debug export.
- Calendar › List "?" screenshot.
- Vercel logs for related `/api/events`, `/api/review`, and `/api/review/reprocess-health` requests.
- Database rows for linked `activity_events`, `review_items`, and `time_entries`.
- Import preferences for walking and sleep.
- Any open timer with `stopped_at is null`.

## Recovery and provenance guardrails

Interactive reprocess has a six-second request budget, at most 25 candidate IDs, a returned cursor, and one transaction per complete bounded logical unit. Pass the cursor to reach later candidates; an end-of-scan result is distinct from having no Health "?" left to answer. Never split a legacy Sleep group merely to meet the page limit. Category maintenance runs in a separate bounded transaction. Counters describe committed effects, and unavailable remaining counts stay unknown.

New logical Sleep resolutions record `activity_events.resolved_time_entry_id` while preserving the existing entry and user metadata. Apply the additive resolution-link migration before the new server; do not infer or backfill historical provenance. SQL cancellation is not evidence of a Review-row lock, and an empty later lock snapshot cannot identify a historical blocker. Code tests, queue counts and hidden cards do not close a reported missing-record incident; trace exact source/event/receipt/entry identities through server and mobile visibility.

### Bounded source ingestion

Health ingestion uses the narrow sync transaction policy from the initial receipt read and normalisation context through owner lock, event, Review/entry and source-row persistence. It shares one finite operation budget and checked-out client; SQL or request cancellation rolls back the complete event-first unit. Same-ID duplicate recovery after a competing transaction uses a fresh bounded receipt read. Validate with `DATABASE_URL` pointing to a disposable local `*_test` database and `npx tsx scripts/validate-health-ingest-bounds.ts`; staging smoke testing remains a separate release gate.
