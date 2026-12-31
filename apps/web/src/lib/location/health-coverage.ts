import type pg from "pg";
import { withSyncTransaction, type SyncTransactionOptions } from "../sync-transaction";
import { normalizeHealthWorkoutType, type MotionTravelMode, type TripLeg } from "@dayframe/shared";
import type { RequestSession } from "../session";
import { SUPERSEDED_REVIEW_SCOPE } from "./location-review-supersession";
import { LOCATION_AUTO_LOG_SOURCE } from "./location-auto-log";
import { removeAutoMoveBlocks } from "./location-auto-moves";

/**
 * Health walks win (PRD D19, design §9): a walk, run or ride Move that an Apple Health workout of
 * that kind covers is the workout, so it is neither offered in Review nor logged; the workout keeps
 * its own block or card.
 */
export const HEALTH_COVERAGE_MINIMUM_SHARE = 0.5;
export const HEALTH_COVERAGE_TOLERANCE_MS = 5 * 60_000;

const MODE_FOR_WORKOUT: Record<string, MotionTravelMode> = { walking: "walking", running: "running", cycling: "cycling" };

export type HealthWorkoutWindow = { startedAt: string; stoppedAt: string; workoutType: unknown };

/**
 * A workout's kind from its hints one at a time, as Health reprocessing does: the stored type, the
 * payload's type (numbers included), its label, its activity type. JSON null or an unrecognised hint
 * never masks a later recognisable one (Codex r1 on #457).
 */
export function healthWorkoutKind(hints: readonly unknown[]) {
  for (const hint of hints) {
    if (hint == null) continue;
    const kind = normalizeHealthWorkoutType(hint);
    if (kind !== "other") return kind;
  }
  return "other";
}

/**
 * Whether one workout covers the Move: the workout is a walk, run or ride and the Move's mode is the
 * same and the workout covers at least half of the Move, or the Move lies inside the workout give or
 * take five minutes. A Move whose mode is unknown is covered only in the second case: travel that
 * happened during a walk workout is the walk. A leg the person said was travelled another way is never the
 * workout, whatever Motion & Fitness made of it.
 */
export function healthWorkoutCoversMove(
  move: { startedAt: string; stoppedAt: string; travelMode?: MotionTravelMode | null; correctedModes?: readonly string[] | null },
  workout: HealthWorkoutWindow
) {
  const kind = MODE_FOR_WORKOUT[healthWorkoutKind(Array.isArray(workout.workoutType) ? workout.workoutType : [workout.workoutType])];
  if (!kind || move.correctedModes?.some((mode) => mode !== kind)) return false;
  const moveStart = Date.parse(move.startedAt), moveStop = Date.parse(move.stoppedAt);
  const workoutStart = Date.parse(workout.startedAt), workoutStop = Date.parse(workout.stoppedAt);
  if (![moveStart, moveStop, workoutStart, workoutStop].every(Number.isFinite) || moveStop <= moveStart || workoutStop <= workoutStart) {
    return false;
  }
  const mode = move.travelMode ?? null;
  if (mode != null && mode !== kind) return false;
  const inside = moveStart >= workoutStart - HEALTH_COVERAGE_TOLERANCE_MS && moveStop <= workoutStop + HEALTH_COVERAGE_TOLERANCE_MS;
  if (inside) return true;
  if (mode == null) return false;
  const overlap = Math.max(0, Math.min(moveStop, workoutStop) - Math.max(moveStart, workoutStart));
  return overlap >= HEALTH_COVERAGE_MINIMUM_SHARE * (moveStop - moveStart);
}

type WorkoutRow = { key: string; startedAt: Date; stoppedAt: Date; storedType: unknown; payloadType: unknown; label: unknown; activity: unknown };
const CHUNK = 250;
const chunks = <T,>(items: readonly T[]) => Array.from({ length: Math.ceil(items.length / CHUNK) }, (_, index) => items.slice(index * CHUNK, (index + 1) * CHUNK));

/**
 * For each Move window, every imported Apple Health workout (`health_workouts`, whatever became of its
 * card or block) within five minutes of it, read per batch of Moves so no cap can hide one (Codex r1
 * on #457). Returns the keys of the Moves a workout covers.
 */
async function coveredMoveKeys(
  client: Pick<pg.PoolClient, "query">, session: RequestSession,
  moves: ReadonlyArray<{ key: string; startedAt: string; stoppedAt: string; travelMode: MotionTravelMode | null; correctedModes?: readonly string[] | null }>
) {
  const covered = new Set<string>();
  for (const batch of chunks(moves)) {
    const result = await client.query<WorkoutRow>(
      `select r.key, hw.started_at as "startedAt", hw.stopped_at as "stoppedAt", hw.workout_type as "storedType",
              hw.raw_payload -> 'workoutType' as "payloadType", hw.raw_payload -> 'workoutLabel' as label,
              hw.raw_payload -> 'activityType' as activity
       from jsonb_to_recordset($3::jsonb) as r(key text, started_at timestamptz, stopped_at timestamptz)
       join health_workouts hw
         on hw.workspace_id = $1 and hw.user_id = $2
        and hw.started_at < r.stopped_at + interval '5 minutes' and hw.stopped_at > r.started_at - interval '5 minutes'`,
      [session.workspaceId, session.userId, JSON.stringify(batch.map(({ key, startedAt, stoppedAt }) =>
        ({ key, started_at: startedAt, stopped_at: stoppedAt })))]);
    const byKey = new Map(batch.map((move) => [move.key, move]));
    for (const row of result.rows) {
      const move = byKey.get(row.key);
      if (move && !covered.has(row.key) && healthWorkoutCoversMove(move, {
        startedAt: row.startedAt.toISOString(), stoppedAt: row.stoppedAt.toISOString(),
        workoutType: [row.storedType, row.payloadType, row.label, row.activity]
      })) covered.add(row.key);
    }
  }
  return covered;
}

/** The candidate Moves (by client event ID) a Health workout covers: they are not offered. */
export async function healthCoveredMoves(
  client: Pick<pg.PoolClient, "query">, session: RequestSession,
  candidates: ReadonlyArray<{ clientEventId: string; segment: { kind: string; startedAt: string; stoppedAt?: string | null; travelMode?: MotionTravelMode; tripLegs?: readonly TripLeg[] } }>
) {
  return coveredMoveKeys(client, session, candidates.flatMap(({ clientEventId, segment }) =>
    segment.kind === "commute" && segment.stoppedAt
      ? [{ key: clientEventId, startedAt: segment.startedAt, stoppedAt: segment.stoppedAt, travelMode: segment.travelMode ?? null,
          correctedModes: segment.tripLegs?.flatMap((leg) => leg.setByYou ? [leg.mode] : []) }]
      : []));
}

/**
 * Retires every open location Move card a Health workout covers, from the cards themselves, so a
 * workout that arrives after the card is reconciled on the next replay even once the Move's evidence
 * has aged out (Codex r1 on #457). Pages through the open Move cards of the last 30 days, newest
 * first, that some workout covers by time as `healthWorkoutCoversMove` measures it (inside it give or
 * take five minutes, or, with a walk, run or ride mode, at least half covered), checking the
 * workout's kind on each page; only a card overlapping a workout of another kind is ever read and
 * kept, so open cards cannot crowd out covered ones (Codex r3/r4 on #457). `window` instead takes
 * every open card, of any age, overlapping one imported workout. Retirement is replay's own
 * (`superseded`); user decisions are never touched. Returns the number retired. In one transaction;
 * `reconcileHealthCoveredMoveCardsNow` commits page by page instead.
 */
export async function retireHealthCoveredMoveCards(
  client: Pick<pg.PoolClient, "query">, session: RequestSession,
  options: { now?: string | number; window?: { startedAt: string; stoppedAt: string } } = {}
) {
  let retired = 0;
  let cursor: PageCursor | null = null;
  for (;;) {
    const page = await retireHealthCoveredMoveCardPage(client, session, { ...options, cursor });
    retired += page.retired;
    if (!page.next) break;
    cursor = page.next;
  }
  // And the blocks of Moves that logged themselves before the workout arrived (Codex r2 on #462).
  cursor = null;
  for (;;) {
    const page = await retireHealthCoveredAutoMovePage(client, session, { ...options, cursor });
    retired += page.retired;
    if (!page.next) return retired;
    cursor = page.next;
  }
}

/** The modes the person set on a trip's legs (`cs` is the trip). */
const CORRECTED_MODES_BODY = `(select jsonb_agg(leg ->> 'mode')
              from jsonb_array_elements(case when jsonb_typeof(cs.metadata -> 'legs') = 'array' then cs.metadata -> 'legs' else '[]'::jsonb end) leg
              where leg ->> 'setByYou' = 'true')`;

/**
 * One page of the Moves that logged themselves (PRD D19) whose unedited block a Health workout covers,
 * judged by the block's current window (it follows its Move) and the Move's mode, so it is reconciled
 * however old its evidence (Codex r2/r3 on #462): newest first, within `window` (an imported workout) or the last 30 days.
 * Locks the covered blocks in entry-id order, removes those still unedited and retires their events
 * (`removeAutoMoveBlocks`). Returns how many blocks it removed and the next cursor.
 */
async function retireHealthCoveredAutoMovePage(
  client: Pick<pg.PoolClient, "query">, session: RequestSession,
  options: { now?: string | number; window?: { startedAt: string; stoppedAt: string }; cursor: PageCursor | null }
): Promise<{ retired: number; next: PageCursor | null }> {
  const modes = new Set(["walking", "running", "cycling", "automotive"]);
  const cursor = options.cursor;
  const page = await client.query<{ entryId: string; eventId: string; startedAt: Date; stoppedAt: Date; travelMode: string | null; correctedModes: string[] | null }>(
    // The block's own bounds: replay moves an unedited block with its Move but keeps the confirmed
    // event's payload, so the event's window can be stale (Codex r3 on #462).
    `select te.id as "entryId", ae.id as "eventId", te.started_at as "startedAt",
            te.stopped_at as "stoppedAt", ae.raw_payload ->> 'travelMode' as "travelMode",
            (select ${CORRECTED_MODES_BODY} from commute_segments cs
              where cs.created_from_event_id = ae.id and cs.workspace_id = ae.workspace_id and cs.user_id = ae.user_id
              order by cs.updated_at desc limit 1) as "correctedModes"
     from activity_events ae
     join time_entries te on te.created_from_event_id = ae.id and te.workspace_id = ae.workspace_id and te.user_id = ae.user_id
     where ae.workspace_id = $1 and ae.user_id = $2 and ae.source = 'location_learning' and ae.event_type = 'commute_detected'
       and ae.review_status = 'confirmed' and ae.raw_payload ->> 'semanticDisposition' = 'auto_logged'
       and te.source = '${LOCATION_AUTO_LOG_SOURCE}' and te.user_edited_at is null
       and te.stopped_at is not null
       and ($4::timestamptz is not null
         and te.started_at < $5::timestamptz + interval '5 minutes' and te.stopped_at > $4::timestamptz - interval '5 minutes'
         or $4::timestamptz is null and te.started_at > $3::timestamptz - interval '30 days')
       and coalesce(ae.raw_payload ->> 'travelMode', '') <> 'automotive'
       and exists (select 1 from health_workouts hw where hw.workspace_id = $1 and hw.user_id = $2
         and hw.started_at < te.stopped_at + interval '5 minutes'
         and hw.stopped_at > te.started_at - interval '5 minutes' and hw.stopped_at > hw.started_at)
       and ($6::timestamptz is null or (te.started_at, ae.id) < ($6::timestamptz, $7::uuid))
     order by te.started_at desc, ae.id desc
     limit ${PAGE}`,
    [session.workspaceId, session.userId, new Date(options.now ?? Date.now()).toISOString(),
      options.window?.startedAt ?? null, options.window?.stoppedAt ?? null,
      cursor?.startedAt.toISOString() ?? null, cursor?.id ?? null]);
  if (page.rows.length === 0) return { retired: 0, next: null };
  const valid = page.rows.filter((row) => row.stoppedAt > row.startedAt);
  const covered = await coveredMoveKeys(client, session, valid.map((row) => ({
    key: row.eventId, startedAt: row.startedAt.toISOString(), stoppedAt: row.stoppedAt.toISOString(),
    travelMode: row.travelMode && modes.has(row.travelMode) ? row.travelMode as MotionTravelMode : null,
    correctedModes: row.correctedModes
  })));
  const targets = valid.filter((row) => covered.has(row.eventId));
  let retired = 0;
  if (targets.length) {
    // Never waits on a block: replay runs this after its own ordered block locks, so a block someone
    // is editing is skipped now and reconciled by a later sweep. Only blocks still unedited go.
    const locked = await client.query<{ id: string }>(
      `select id from time_entries where workspace_id = $1 and user_id = $2 and id = any($3::uuid[])
         and source = '${LOCATION_AUTO_LOG_SOURCE}' and user_edited_at is null
       order by id for update skip locked`,
      [session.workspaceId, session.userId, [...new Set(targets.map((row) => row.entryId))].sort()]);
    const stillUnedited = new Set(locked.rows.map((row) => row.id));
    retired = await removeAutoMoveBlocks(client, session, targets.filter((row) => stillUnedited.has(row.entryId)));
  }
  const last = page.rows[page.rows.length - 1];
  return { retired, next: page.rows.length < PAGE ? null : { startedAt: last.startedAt, id: last.eventId } };
}

type PageCursor = { startedAt: Date; id: string };

/** One page of `retireHealthCoveredMoveCards` after `cursor`: what it retired and the next cursor. */
async function retireHealthCoveredMoveCardPage(
  client: Pick<pg.PoolClient, "query">, session: RequestSession,
  options: { now?: string | number; window?: { startedAt: string; stoppedAt: string }; cursor: PageCursor | null }
): Promise<{ retired: number; next: PageCursor | null }> {
  const modes = new Set(["walking", "running", "cycling", "automotive"]);
  const cursor = options.cursor;
  {
    const page: { rows: Array<{ reviewId: string; startedAt: Date; stoppedAt: Date; travelMode: string | null; correctedModes: string[] | null }> } = await client.query(
      `select ri.id as "reviewId", ri.suggested_started_at as "startedAt",
              ri.suggested_stopped_at as "stoppedAt", ae.raw_payload ->> 'travelMode' as "travelMode",
              (select ${CORRECTED_MODES_BODY} from commute_segments cs
                where cs.id = ri.location_segment_id and cs.workspace_id = ri.workspace_id and cs.user_id = ri.user_id) as "correctedModes"
       from review_items ri
       join activity_events ae on ae.id = ri.event_id and ae.workspace_id = ri.workspace_id and ae.user_id = ri.user_id
       where ri.workspace_id = $1 and ri.user_id = $2 and ri.status = 'open'
         and ae.source = 'location_learning' and ae.event_type = 'commute_detected' and ae.review_status = 'needs_review'
         and ri.suggested_started_at is not null and ri.suggested_stopped_at is not null
         and ($4::timestamptz is not null
           and ri.suggested_started_at < $5::timestamptz + interval '5 minutes' and ri.suggested_stopped_at > $4::timestamptz - interval '5 minutes'
           or $4::timestamptz is null and ri.suggested_started_at > $3::timestamptz - interval '30 days')
         and coalesce(ae.raw_payload ->> 'travelMode', '') <> 'automotive'
         and ri.suggested_stopped_at > ri.suggested_started_at
         and exists (select 1 from health_workouts hw where hw.workspace_id = $1 and hw.user_id = $2
           and hw.started_at < ri.suggested_stopped_at + interval '5 minutes' and hw.stopped_at > ri.suggested_started_at - interval '5 minutes'
           and hw.stopped_at > hw.started_at
           and (hw.started_at - interval '5 minutes' <= ri.suggested_started_at and ri.suggested_stopped_at <= hw.stopped_at + interval '5 minutes'
             or ae.raw_payload ->> 'travelMode' in ('walking', 'running', 'cycling')
               and extract(epoch from least(ri.suggested_stopped_at, hw.stopped_at) - greatest(ri.suggested_started_at, hw.started_at))
                 >= ${HEALTH_COVERAGE_MINIMUM_SHARE} * extract(epoch from ri.suggested_stopped_at - ri.suggested_started_at)))
         and ($6::timestamptz is null or (ri.suggested_started_at, ri.id) < ($6::timestamptz, $7::uuid))
       order by ri.suggested_started_at desc, ri.id desc
       limit ${PAGE}`,
      [session.workspaceId, session.userId, new Date(options.now ?? Date.now()).toISOString(),
        options.window?.startedAt ?? null, options.window?.stoppedAt ?? null,
        cursor?.startedAt.toISOString() ?? null, cursor?.id ?? null]);
    if (page.rows.length === 0) return { retired: 0, next: null };
    const covered = await coveredMoveKeys(client, session, page.rows.map((row) => ({
      key: row.reviewId, startedAt: row.startedAt.toISOString(), stoppedAt: row.stoppedAt.toISOString(),
      travelMode: row.travelMode && modes.has(row.travelMode) ? row.travelMode as MotionTravelMode : null,
    correctedModes: row.correctedModes
    })));
    const retired = await retireReviews(client, session, page.rows.filter((row) => covered.has(row.reviewId)).map((row) => row.reviewId));
    const last = page.rows[page.rows.length - 1];
    return { retired, next: page.rows.length < PAGE ? null : { startedAt: last.startedAt, id: last.reviewId } };
  }
}

const PAGE = 250;

/**
 * Retires the open cards of these segments (client event IDs) as replay's own: candidate Moves a
 * Health workout covers by their current window and mode, which can differ from what an open card
 * still holds (late Motion evidence giving a mode; Codex r2 on #457), and stays now too short to offer
 * (Codex r1 on #461). Decided cards are never touched.
 */
export async function retireCoveredCandidateCards(client: Pick<pg.PoolClient, "query">, session: RequestSession, clientEventIds: readonly string[]) {
  const reviewIds: string[] = [];
  for (const batch of chunks(clientEventIds)) {
    const result = await client.query<{ id: string }>(
      `select ri.id from review_items ri
       join activity_events ae on ae.id = ri.event_id and ae.workspace_id = ri.workspace_id and ae.user_id = ri.user_id
       where ri.workspace_id = $1 and ri.user_id = $2 and ri.status = 'open'
         and ae.client_event_id = any($3::text[]) and ae.review_status = 'needs_review'`,
      [session.workspaceId, session.userId, batch]);
    reviewIds.push(...result.rows.map((row) => row.id));
  }
  return retireReviews(client, session, reviewIds);
}

async function retireReviews(client: Pick<pg.PoolClient, "query">, session: RequestSession, reviewIds: readonly string[]) {
  let retired = 0;
  for (const batch of chunks(reviewIds)) {
    const result = await client.query<{ eventId: string }>(
      `update review_items set status = 'ignored', ignored_scope = '${SUPERSEDED_REVIEW_SCOPE}', resolved_at = now()
       where workspace_id = $1 and user_id = $2 and id = any($3::uuid[]) and status = 'open'
       returning event_id as "eventId"`,
      [session.workspaceId, session.userId, batch]);
    const eventIds = [...new Set(result.rows.map((row) => row.eventId))];
    if (eventIds.length) {
      await client.query(
        `update activity_events set review_status = 'ignored'
         where workspace_id = $1 and user_id = $2 and id = any($3::uuid[]) and review_status = 'needs_review'`,
        [session.workspaceId, session.userId, eventIds]);
    }
    retired += result.rows.length;
  }
  return retired;
}

/**
 * Retires the open Move cards Health workouts cover outside any replay: after an events request
 * imported a workout, every card of any age its stored window covers (the row as kept, which an
 * earlier revision of the same sample may have set; Codex r4 on #457); after a replay committed, or
 * with no workout, the 30-day sweep. Each page is its own short transaction (`withSyncTransaction`,
 * within the caller's deadline and at most three seconds), taken only while the location owner lock
 * is free, so a page that runs out of time loses only itself and never anything else (Codex r5 on
 * #457). Best effort; never fails its caller. Returns the number retired, or null when nothing ran.
 */
export async function reconcileHealthCoveredMoveCardsNow(
  session: RequestSession,
  options: {
    deadlineAt?: number; signal?: AbortSignal; now?: string | number;
    /** The imported workout, as the events request named it. */
    workout?: { provider: string | null; externalSampleId: string | null; startedAt: string; stoppedAt: string } | null;
    databasePool?: SyncTransactionOptions["databasePool"];
  } = {}
) {
  const deadlineAt = Math.min(options.deadlineAt ?? Number.POSITIVE_INFINITY, Date.now() + 3_000);
  let window: { startedAt: string; stoppedAt: string } | undefined;
  let cursor: PageCursor | null = null;
  let retired: number | null = null;
  let cardsDone = false;
  for (let first = true; deadlineAt - Date.now() >= 800; first = false) {
    let page: { retired: number; next: PageCursor | null } | null;
    try {
      page = await withSyncTransaction("location_health_reconcile", async ({ client }) => {
        const lock = await client.query<{ acquired: boolean }>(
          "select pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) as acquired", [session.workspaceId, session.userId]);
        if (!lock.rows[0]?.acquired) return null;
        if (first && options.workout) {
          window = await storedWorkoutWindow(client, session, options.workout) ?? undefined;
          if (!window) return { retired: 0, next: null };
        }
        return retireHealthCoveredMoveCardPage(client, session, { now: options.now, window, cursor });
      }, { deadlineAt, signal: options.signal, cleanupReserveMs: 300, databasePool: options.databasePool });
    } catch {
      break;
    }
    if (!page) break;
    retired = (retired ?? 0) + page.retired;
    if (!page.next) {
      cardsDone = true;
      break;
    }
    cursor = page.next;
  }
  // Then, once every card page is done, the blocks of Moves that logged themselves before the workout
  // arrived (Codex r2 on #462). A failed, busy or out-of-time card phase leaves them to the next run.
  cursor = null;
  for (; cardsDone && (window !== undefined || !options.workout); ) {
    if (deadlineAt - Date.now() < 800) break;
    let page: { retired: number; next: PageCursor | null } | null;
    try {
      page = await withSyncTransaction("location_health_reconcile_blocks", async ({ client }) => {
        const lock = await client.query<{ acquired: boolean }>(
          "select pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) as acquired", [session.workspaceId, session.userId]);
        if (!lock.rows[0]?.acquired) return null;
        return retireHealthCoveredAutoMovePage(client, session, { now: options.now, window, cursor });
      }, { deadlineAt, signal: options.signal, cleanupReserveMs: 300, databasePool: options.databasePool });
    } catch {
      break;
    }
    if (!page) break;
    retired = (retired ?? 0) + page.retired;
    if (!page.next) break;
    cursor = page.next;
  }
  return retired;
}

/**
 * The window kept for an imported workout: its stored row when it has a sample ID (the first revision
 * wins there), else the request's own window with ingestion's fallbacks.
 */
async function storedWorkoutWindow(
  client: Pick<pg.PoolClient, "query">, session: RequestSession,
  workout: { provider: string | null; externalSampleId: string | null; startedAt: string; stoppedAt: string }
) {
  if (workout.externalSampleId) {
    const stored = await client.query<{ startedAt: Date; stoppedAt: Date }>(
      `select started_at as "startedAt", stopped_at as "stoppedAt" from health_workouts
       where workspace_id = $1 and user_id = $2 and provider = coalesce($3, 'healthkit') and external_sample_id = $4
       limit 1`,
      [session.workspaceId, session.userId, workout.provider, workout.externalSampleId]);
    const row = stored.rows[0];
    return row ? { startedAt: row.startedAt.toISOString(), stoppedAt: row.stoppedAt.toISOString() } : null;
  }
  return { startedAt: workout.startedAt, stoppedAt: workout.stoppedAt };
}
