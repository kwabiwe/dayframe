import { emitReviewSemanticSegments, type SemanticChangeCounter, segmentMoveName } from "./location-review-semantic-batch";
import { reconcileTimerTripClashes, timerTripClashReplayWindow } from "./timer-trip-clash-service";
import { autoLogReconciliation, removeUnusedAutoLogOrphans } from "./location-auto-log";
import { PRESERVE_REVIEW_TITLE_HISTORY_SQL, recordReviewTitleHistory } from "./review-title-history";
import { tripAutoLogAllowed, tripAutoLogOptedInAt } from "./location-auto-moves";
import { reopenSupersededReviews } from "./location-review-supersession";
import { observeLocationStage, observeLocationTiming, type LocationObservation } from "./location-sync-diagnostics";
import {
  AUTOMATIC_LOCATION_POLICY_VERSION,
  assessAutomaticOverlap,
  type AutomaticOverlapEntry,
  EMPTY_LOCATION_ENGINE_STATE,
  LOCATION_ENGINE_V2_CONFIG,
  LocationEvidenceBatchRequestSchema,
  LocationReplayRequestSchema,
  runLocationEngine,
  type CommuteSegment,
  type LocationEvidenceBatchRequest,
  type LocationReplayResponse,
  type LocationRolloutMode,
  type LocationSegment,
  type StaySegment
} from "@dayframe/shared";
import { hasMeaningfulKnownPlaceWindow, isTimeAway, stayName } from "@dayframe/shared";
import { withSyncTransaction, type SyncTransactionOptions } from "../sync-transaction";
import type { RequestSession } from "../session";
import { ensureCommuteCategoryId, ensureTravelCategoryId, findErrandsCategoryId } from "../automatic-category-service";
import { replayLocationEvidence } from "./location-replay-service";
import { placeDisplayNameSql, placeRoleLabelSql } from "../place-display";
import {
  decideLocationRollout,
  getServerLocationRolloutMode,
  savedPlaceVisitsOnlyEnabled,
  segmentStartedAfterSemanticCutover
} from "./location-rollout";
import { locationSemanticDisposition } from "./location-semantic-policy";
import { reconcileHealthCoveredMoveCardsNow } from "./health-coverage";
import { LOCATION_REPLAY_SCALABILITY_PROFILE } from "./location-replay-batching";

export const LOCATION_EVIDENCE_BODY_LIMIT_BYTES = 512 * 1024;
export const LOCATION_INGEST_LOCK_TIMEOUT_MS = 1_500;
export const LOCATION_INGEST_STATEMENT_TIMEOUT_MS = 8_000;

export async function configureLocationTransaction(
  client: Pick<import("pg").PoolClient, "query">
) {
  await client.query("select set_config('lock_timeout', $1, true)", [`${LOCATION_INGEST_LOCK_TIMEOUT_MS}ms`]);
  await client.query("select set_config('statement_timeout', $1, true)", [`${LOCATION_INGEST_STATEMENT_TIMEOUT_MS}ms`]);
}

export class LocationIngestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = "LocationIngestError";
  }
}

export type LocationEvidenceIngestResult = {
  ok: true;
  duplicateBatch: boolean;
  acknowledgedEvidenceIds: string[];
  segmentIds: string[];
  replayVersion: string;
  rolloutMode: LocationRolloutMode;
  clientAcknowledgedMode: boolean;
  warnings: string[];
};

export async function ingestLocationEvidence(
  input: unknown,
  session: RequestSession,
  processingAt = new Date().toISOString(),
  options: SyncTransactionOptions & LocationObservation = {}
): Promise<LocationEvidenceIngestResult> {
  observeLocationStage(options, "validation");
  const batch = LocationEvidenceBatchRequestSchema.parse(input);
  const rollout = decideLocationRollout(
    getServerLocationRolloutMode(),
    batch.rolloutMode,
    batch.semanticModeAcknowledgedAt
  );
  validateSemanticAcknowledgementTime(batch.semanticModeAcknowledgedAt, processingAt);
  if (savedPlaceVisitsOnlyEnabled()) {
    // Acknowledge older clients' queued batches without keeping their route coordinates.
    return {
      ok: true, duplicateBatch: false, acknowledgedEvidenceIds: batch.evidence.map((item) => item.clientEvidenceId),
      segmentIds: [], replayVersion: batch.algorithmVersion, rolloutMode: rollout.effectiveMode,
      clientAcknowledgedMode: rollout.clientAcknowledgedMode, warnings: []
    };
  }
  // A reading outside the replay window is rejected on its own, kept without coordinates like any
  // other rejected reading, and still acknowledged; it never fails the readings beside it (stability
  // audit 22 Oct 2026, location-2).
  const outsideReplayWindow = evidenceOutsideReplayWindow(batch, processingAt);
  return withSyncTransaction("location_evidence", async ({ client, phase }) => {
    phase("owner_lock");
    await client.query(
      "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [session.workspaceId, session.userId]
    );
    phase("effect");
    // Readings from before the person last cleared their history stay cleared, however late they arrive.
    const { rows: [purge] } = await client.query<{ purgedAt: Date }>(
      `select purged_at as "purgedAt" from dayframe_sync.location_evidence_purges
       where workspace_id = $1 and user_id = $2`,
      [session.workspaceId, session.userId]
    );
    const cleared = new Set(purge ? batch.evidence
      .filter((item) => Date.parse(item.occurredAt) <= purge.purgedAt.getTime())
      .map((item) => item.clientEvidenceId) : []);
    if (purge) {
      // Its first delivery was stored and then cleared, whatever the phone's clock says about its readings.
      const { rows: [received] } = await client.query<{ createdAt: Date }>(
        `select created_at as "createdAt" from activity_events
         where workspace_id = $1 and user_id = $2 and client_event_id = $3`,
        [session.workspaceId, session.userId, batchEventId(batch)]
      );
      if (received && received.createdAt.getTime() <= purge.purgedAt.getTime()) {
        for (const item of batch.evidence) cleared.add(item.clientEvidenceId);
      }
    }
    const outsideWindow = new Set([...outsideReplayWindow, ...cleared]);
    observeLocationStage(options, "evidence_cleanup");
    await client.query(
      `delete from location_evidence evidence
       using (
         select id from location_evidence
         where workspace_id = $1 and user_id = $2 and expires_at < $3::timestamptz
         order by expires_at
         limit 500
       ) expired
       where evidence.id = expired.id`,
      [session.workspaceId, session.userId, processingAt]
    );
    observeLocationStage(options, "summary_write");
    const summary = evidenceBatchSummary(batch, rollout.effectiveMode, outsideWindow, processingAt);
    const eventResult = await client.query<{ id: string }>(
      `insert into activity_events (
         workspace_id, user_id, client_event_id, source, event_type, occurred_at,
         confidence, raw_payload, review_status
       ) values ($1, $2, $3, 'location_learning', 'location_evidence_batch', $4, 'medium', $5::jsonb, 'confirmed')
       on conflict (workspace_id, user_id, client_event_id) where client_event_id is not null
       do nothing
       returning id`,
      [
        session.workspaceId,
        session.userId,
        batchEventId(batch),
        summary.firstOccurredAt,
        JSON.stringify(summary)
      ]
    );
    const duplicateBatch = eventResult.rows.length === 0;
    const expiresAt = new Date(Date.parse(processingAt) + LOCATION_ENGINE_V2_CONFIG.rawEvidenceRetentionDays * 86_400_000).toISOString();
    // A reading may name a saved place deleted (or never in this workspace) since the phone last
    // refreshed its places. It never fails the whole batch, which the phone would otherwise retry
    // hourly forever (stability audit 22 Oct 2026, location-1): a geofence callback for that place
    // means nothing without it and is rejected on its own (an unlinked one would break the
    // same-region snapshot pairing that physical stops rely on; Codex r1 on #528); any other reading
    // is kept, unlinked. IDs compare in Postgres's lowercase form.
    const namedPlaceIds = [...new Set(batch.evidence.flatMap((item) => item.savedPlaceId ? [item.savedPlaceId.toLowerCase()] : []))];
    const knownPlaceIds = new Set(namedPlaceIds.length
      ? (await client.query<{ id: string }>(
          "select id from places where workspace_id = $1 and id = any($2::uuid[])",
          [session.workspaceId, namedPlaceIds]
        )).rows.map((row) => row.id.toLowerCase())
      : []);
    const unknownPlace = (evidence: (typeof batch.evidence)[number]) =>
      Boolean(evidence.savedPlaceId && !knownPlaceIds.has(evidence.savedPlaceId.toLowerCase()));
    const geofenceKinds = new Set(["geofence_enter", "geofence_exit", "geofence_state"]);
    const unknownPlaceCallbacks = new Set(batch.evidence
      .filter((item) => !outsideWindow.has(item.clientEvidenceId) && unknownPlace(item) && geofenceKinds.has(item.kind))
      .map((item) => item.clientEvidenceId));
    // Readings rejected on their own never take part in classifying the others: a callback with a
    // coordinate could otherwise make a good fix next to it look like an implausible jump (Codex r2
    // on #528).
    const classification = classifyForStorage(
      {
        ...batch,
        evidence: batch.evidence.filter((item) =>
          !outsideWindow.has(item.clientEvidenceId) && !unknownPlaceCallbacks.has(item.clientEvidenceId))
      },
      processingAt
    );
    const rejected = new Map<string, string>([
      ...classification.rejectedEvidence.map((item) => [item.clientEvidenceId, item.reason] as [string, string]),
      ...[...outsideWindow].map((id) => [id, "outside_replay_window"] as [string, string]),
      ...[...unknownPlaceCallbacks].map((id) => [id, "unknown_saved_place"] as [string, string])
    ]);
    observeLocationStage(options, "bulk_evidence_write");
    const parameters: unknown[] = [];
    const rows: string[] = [];
    const seen = new Set<string>();
    for (const evidence of batch.evidence) {
      // Preserve the original loop's first persisted row and classifier decisions.
      if (cleared.has(evidence.clientEvidenceId) || seen.has(evidence.clientEvidenceId)) continue;
      seen.add(evidence.clientEvidenceId);
      const rejectionReason = rejected.get(evidence.clientEvidenceId) ?? null;
      const retainCoordinate = !rejectionReason;
      const placeholders = Array.from({ length: 24 }, (_, index) => `$${parameters.length + index + 1}`);
      parameters.push(...[
          session.workspaceId,
          session.userId,
          batch.deviceId,
          evidence.clientEvidenceId,
          batch.clientBatchId,
          evidence.kind,
          evidence.occurredAt,
          evidence.endedAt ?? null,
          retainCoordinate ? evidence.latitude ?? null : null,
          retainCoordinate ? evidence.longitude ?? null : null,
          evidence.horizontalAccuracyMeters ?? null,
          retainCoordinate ? evidence.altitudeMeters ?? null : null,
          retainCoordinate && evidence.speedMetersPerSecond != null && evidence.speedMetersPerSecond >= 0
            ? evidence.speedMetersPerSecond
            : null,
          retainCoordinate && evidence.courseDegrees != null && evidence.courseDegrees >= 0
            ? evidence.courseDegrees
            : null,
          evidence.savedPlaceId && !unknownPlace(evidence) ? evidence.savedPlaceId : null,
          evidence.geofenceIdentifier ?? null,
          !rejectionReason,
          rejectionReason,
          batch.algorithmVersion,
          batch.timeZone,
          evidence.isSimulated ?? null,
          JSON.stringify(evidence.metadata ?? {}),
          evidence.receivedAt,
          expiresAt
        ]);
      rows.push(`(${placeholders.slice(0, 8).join(", ")},
        case when ${placeholders[8]}::double precision is null or ${placeholders[9]}::double precision is null then null
          else ST_SetSRID(ST_MakePoint(${placeholders[9]}, ${placeholders[8]}), 4326)::geography end,
        ${placeholders.slice(10, 21).join(", ")}, ${placeholders[21]}::jsonb, ${placeholders[22]}, ${placeholders[23]})`);
    }
    if (rows.length) await client.query(
      `insert into location_evidence (
           workspace_id, user_id, device_id, client_evidence_id, client_batch_id,
           evidence_type, occurred_at, ended_at, coordinate, horizontal_accuracy_m,
           altitude_m, speed_mps, course_degrees, saved_place_id, geofence_identifier,
           accepted, rejection_reason, algorithm_version, time_zone, is_simulated,
           metadata, received_at, expires_at
         ) values ${rows.join(", ")}
       on conflict (workspace_id, user_id, device_id, client_evidence_id) do nothing`,
      parameters
    );

    const unlinked = namedPlaceIds.filter((id) => !knownPlaceIds.has(id)).length;
    const warnings = [
      ...(rejected.size > 0
        ? [`${rejected.size} evidence item(s) were retained without coordinates for diagnostics.`]
        : []),
      ...(unlinked > 0
        ? [`${unlinked} saved place(s) named by this batch no longer exist; their geofence callbacks were rejected and other readings kept unlinked.`]
        : []),
      ...(rollout.effectiveMode === "v2_shadow"
        ? ["V2 shadow mode stored evidence without emitting user-visible semantics."]
        : []),
      ...(!rollout.clientAcknowledgedMode
        ? ["The client has not acknowledged the server rollout mode; V2 semantic output was suppressed."]
        : []),
      ...(rollout.clientAcknowledgedMode &&
          (rollout.effectiveMode === "v2_review" || rollout.effectiveMode === "v2_enabled") &&
          !rollout.semanticCutoverAt
        ? ["The client did not provide a semantic-mode cutover; V2 semantic output was suppressed."]
        : [])
    ];
    return {
      ok: true,
      duplicateBatch,
      acknowledgedEvidenceIds: batch.evidence.map((item) => item.clientEvidenceId),
      segmentIds: [],
      replayVersion: batch.algorithmVersion,
      rolloutMode: rollout.effectiveMode,
      clientAcknowledgedMode: rollout.clientAcknowledgedMode,
      warnings
    };
  }, options);
}

export async function replayRetainedLocationEvidence(
  input: unknown,
  session: RequestSession,
  processingAt = new Date().toISOString(),
  options: SyncTransactionOptions & LocationObservation = {}
): Promise<LocationReplayResponse> {
  const request = LocationReplayRequestSchema.parse(input);
  validateSemanticAcknowledgementTime(request.semanticModeAcknowledgedAt, processingAt);
  const rollout = decideLocationRollout(
    getServerLocationRolloutMode(),
    request.rolloutMode,
    request.semanticModeAcknowledgedAt
  );
  if (savedPlaceVisitsOnlyEnabled()) {
    return {
      ok: true, replayVersion: request.algorithmVersion, rolloutMode: rollout.effectiveMode,
      clientAcknowledgedMode: rollout.clientAcknowledgedMode,
      finalisedSegmentCount: 0, semanticSegmentCount: 0, semanticChangeCount: 0, warnings: []
    };
  }
  const transactionOptions = {
    ...options,
    // Only the server-effective Review replay has the bounded query path that
    // is proven not to alter the transaction-local timeout settings.
    reuseFullCapTimeoutPair: rollout.effectiveMode === "v2_review"
  };
  const result: LocationReplayResponse = await withSyncTransaction("location_evidence", async ({ client, phase, remainingMs }) => {
    phase("owner_lock");
    const replayObservation = { ...options, remainingOperationMs: remainingMs };
    observeLocationTiming(replayObservation, "owner_lock", "started");
    await client.query(
      "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [session.workspaceId, session.userId]
    );
    observeLocationTiming(replayObservation, "owner_lock", "completed");
    phase("effect");
    const optedInAt = rollout.emitV2ReviewItems ? await tripAutoLogOptedInAt(client, session) : null;
    const semanticReplay = await replayAndEmitLocationSemantics(client, session, {
      deviceId: request.deviceId,
      algorithmVersion: request.algorithmVersion,
      processingAt,
      rollout,
      optedInAt,
      onLocationStage: options.onLocationStage,
      onLocationTiming: options.onLocationTiming,
      onLocationCount: options.onLocationCount,
      remainingOperationMs: remainingMs
    });
    return {
      ok: true,
      replayVersion: request.algorithmVersion,
      rolloutMode: rollout.effectiveMode,
      clientAcknowledgedMode: rollout.clientAcknowledgedMode,
      finalisedSegmentCount: semanticReplay.finalisedSegmentCount,
      semanticSegmentCount: semanticReplay.semanticSegmentCount,
      semanticChangeCount: semanticReplay.semanticChangeCount,
      warnings: locationReplayWarnings(rollout, semanticReplay.replay.diagnostics.warningCodes)
    };
  }, transactionOptions);
  // Health walks win (PRD D19), from the cards themselves: a workout that arrived after its Move's card
  // retires it, even once the Move's evidence has aged out. After the replay committed, page by page,
  // so the sweep can never cost the replay its work (Codex r5 on #457).
  if (rollout.effectiveMode === "v2_review" && rollout.emitV2ReviewItems && rollout.semanticCutoverAt) {
    const retired = await reconcileHealthCoveredMoveCardsNow(session,
      { deadlineAt: options.deadlineAt, signal: options.signal, now: processingAt, databasePool: options.databasePool });
    if (retired) result.semanticChangeCount = (result.semanticChangeCount ?? 0) + retired;
  }
  return result;
}

async function replayAndEmitLocationSemantics(
  client: import("pg").PoolClient,
  session: RequestSession,
  options: {
    deviceId: string;
    algorithmVersion: string;
    processingAt: string;
    rollout: ReturnType<typeof decideLocationRollout>;
    optedInAt: Date | null;
    onLocationStage?: LocationObservation["onLocationStage"];
    onLocationTiming?: LocationObservation["onLocationTiming"];
    onLocationCount?: LocationObservation["onLocationCount"];
    remainingOperationMs?: LocationObservation["remainingOperationMs"];
  }
) {
  // One counter for everything this replay changes that the app shows (see `semanticChangeCount`).
  const semanticChanges: SemanticChangeCounter = { count: 0 };
  // Log automatically: a retired auto-logged visit's block moves to its replacement or is removed,
  // which only Review emission does; any other replay leaves auto-logged stays as they are.
  const cutoverAt = options.rollout.semanticCutoverAt;
  const reconciliation = options.rollout.effectiveMode === "v2_review" && options.rollout.emitV2ReviewItems && cutoverAt
    ? autoLogReconciliation(options.processingAt, cutoverAt, options.optedInAt)
    : undefined;
  const replay = await replayLocationEvidence(client, session, {
    ...options,
    semanticChanges,
    autoLogReconciliation: reconciliation,
    // This is deliberately derived from the server decision, never from the
    // requested rollout mode or a request-visible profile field.
    persistenceProfile: options.rollout.effectiveMode === "v2_review"
      ? LOCATION_REPLAY_SCALABILITY_PROFILE
      : undefined
  });
  observeLocationStage(options, "semantics");
  observeLocationTiming(options, "semantic_review_persistence", "started");
  const finalisedSegments = replay.segments.filter((segment) => segment.status === "finalised");
  let semanticSegmentCount = 0;
  if (options.rollout.emitV2ReviewItems && cutoverAt) {
    const eligible = finalisedSegments.filter((item) =>
      segmentStartedAfterSemanticCutover(item.startedAt, cutoverAt)
    );
    if (options.rollout.effectiveMode === "v2_review") {
      const autoLog = {
        orphans: replay.autoLogOrphans,
        used: new Set<string>(),
        locked: replay.autoLogLocked,
        reconciliation,
        optedInAt: options.optedInAt
      };
      semanticSegmentCount = await emitReviewSemanticSegments(
        client, session, eligible, replay.stayIds, replay.commuteIds, semanticChanges, autoLog, replay.evidenceTimeZones
      );
      semanticChanges.count += await removeUnusedAutoLogOrphans(
        client, session, autoLog.orphans, autoLog.used, autoLog.locked);
      // A timer left running into a trip asks on its block (design §7): trips appear and change here.
      const clashWindow = timerTripClashReplayWindow(options.processingAt, cutoverAt);
      if (clashWindow) semanticChanges.count += await reconcileTimerTripClashes(client, session, clashWindow, options.processingAt);
    } else {
      for (const segment of eligible) {
        const emitted = await emitSemanticSegment(
          client, session, options.rollout.effectiveMode, segment, replay.stayIds, replay.commuteIds, options.optedInAt
        );
        // Automatic modes may create or change entries: every emitted segment counts as a change.
        if (emitted) {
          semanticSegmentCount += 1;
          semanticChanges.count += 1;
        }
      }
    }
  }
  observeLocationTiming(options, "semantic_review_persistence", "completed");
  return {
    replay,
    finalisedSegmentCount: finalisedSegments.length,
    semanticSegmentCount,
    semanticChangeCount: semanticChanges.count
  };
}

function locationReplayWarnings(
  rollout: ReturnType<typeof decideLocationRollout>,
  warningCodes: string[]
) {
  return [
    ...(rollout.effectiveMode === "v2_shadow"
      ? ["V2 shadow mode stored segments without emitting user-visible semantics."]
      : []),
    ...(!rollout.clientAcknowledgedMode
      ? ["The client has not acknowledged the server rollout mode; V2 semantic output was suppressed."]
      : []),
    ...(rollout.clientAcknowledgedMode &&
        (rollout.effectiveMode === "v2_review" || rollout.effectiveMode === "v2_enabled") &&
        !rollout.semanticCutoverAt
      ? ["The client did not provide a semantic-mode cutover; V2 semantic output was suppressed."]
      : []),
    ...warningCodes
  ];
}

/** Readings older than 30 days or more than 10 minutes ahead of the server. */
function evidenceOutsideReplayWindow(batch: LocationEvidenceBatchRequest, processingAt: string) {
  const now = Date.parse(processingAt);
  const earliest = now - 30 * 86_400_000;
  const latest = now + 10 * 60_000;
  return new Set(batch.evidence.flatMap((evidence) => {
    const time = Date.parse(evidence.occurredAt);
    return !Number.isFinite(time) || time < earliest || time > latest ? [evidence.clientEvidenceId] : [];
  }));
}

function validateSemanticAcknowledgementTime(
  semanticModeAcknowledgedAt: string | undefined,
  processingAt: string
) {
  if (!semanticModeAcknowledgedAt) return;
  const now = Date.parse(processingAt);
  const latest = now + 10 * 60_000;
  const acknowledgedAt = Date.parse(semanticModeAcknowledgedAt);
  // This timestamp is the durable semantic cutover, not evidence. It may
  // legitimately be older than the raw-evidence retention window.
  if (acknowledgedAt > latest) {
    // Mobile treats 422 as a permanent failure for every reading in the batch.
    // A cutover ahead of the server clock can become valid on a later retry.
    throw new LocationIngestError(
      "The semantic-mode acknowledgement cannot be in the future.",
      409,
      "invalid_semantic_mode_acknowledgement"
    );
  }
}

function classifyForStorage(batch: LocationEvidenceBatchRequest, processingAt: string) {
  return runLocationEngine({
    priorState: { ...EMPTY_LOCATION_ENGINE_STATE, algorithmVersion: batch.algorithmVersion },
    evidence: batch.evidence,
    savedPlaces: [],
    acceptedLearnedPlaces: [],
    config: { ...LOCATION_ENGINE_V2_CONFIG, algorithmVersion: batch.algorithmVersion },
    processingAt
  });
}

function batchEventId(batch: LocationEvidenceBatchRequest) {
  return `location-batch:${batch.deviceId}:${batch.clientBatchId}`.slice(0, 160);
}

function evidenceBatchSummary(
  batch: LocationEvidenceBatchRequest,
  effectiveRolloutMode: LocationRolloutMode,
  outsideWindow: ReadonlySet<string> = new Set(),
  processingAt?: string
) {
  // The batch event is dated by its readings inside the replay window; a batch with none is dated now.
  const timed = batch.evidence.filter((item) => !outsideWindow.has(item.clientEvidenceId));
  const sorted = timed.length || !processingAt
    ? [...(timed.length ? timed : batch.evidence)].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    : [{ occurredAt: processingAt }];
  const evidenceKinds = batch.evidence.reduce<Record<string, number>>((counts, item) => {
    counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    return counts;
  }, {});
  return {
    clientBatchId: batch.clientBatchId,
    deviceId: batch.deviceId,
    algorithmVersion: batch.algorithmVersion,
    requestedRolloutMode: batch.rolloutMode,
    effectiveRolloutMode,
    semanticModeAcknowledgedAt: batch.semanticModeAcknowledgedAt ?? null,
    evidenceCount: batch.evidence.length,
    firstOccurredAt: sorted[0].occurredAt,
    lastOccurredAt: sorted.at(-1)!.occurredAt,
    evidenceKinds
  };
}

async function emitSemanticSegment(
  client: import("pg").PoolClient,
  session: RequestSession,
  rolloutMode: LocationRolloutMode,
  segment: LocationSegment,
  stayIds: Map<string, string>,
  commuteIds: Map<string, string>,
  optedInAt: Date | null
) {
  if (segment.kind === "stay" && (segment.placeMatchKind === "saved" || segment.placeMatchKind === "learned") &&
      !hasMeaningfulKnownPlaceWindow(segment.startedAt, segment.stoppedAt)) return false;
  const databaseSegmentId = segment.kind === "stay"
    ? stayIds.get(segment.clientSegmentId)
    : commuteIds.get(segment.clientSegmentId);
  if (!databaseSegmentId) return false;
  const clientEventId = segmentEventClientId(segment);
  const existingSemanticEvent = await client.query<{ id: string; reviewStatus: string }>(
    `select id, review_status as "reviewStatus"
     from activity_events
     where workspace_id = $1 and user_id = $2 and client_event_id = $3
     for update`,
    [session.workspaceId, session.userId, clientEventId]
  );
  let existingReviewStatus = existingSemanticEvent.rows[0]?.reviewStatus ?? null;
  const eventType = segment.kind === "commute"
    ? "commute_detected"
    : segment.placeMatchKind === "learned"
      ? "learned_place_visit"
      : segment.placeMatchKind === "saved"
        ? "geofence_exit"
        : "unknown_stay";
  const trustedPlace = segment.kind === "stay"
    ? await trustedPlaceContext(client, session, segment)
    : null;
  // Moves are named from their ends and mode; Commute only between Home and Work, Errands (if the
  // workspace has it) with a stop, Getting around otherwise (PRD D19, as in the Review batch emitter).
  const move = segment.kind === "commute" ? await segmentMoveName(client, session, segment, stayIds) : null;
  const suggestedCategoryId = move
    ? move.activity === "commute" ? await ensureCommuteCategoryId(client, session)
      : (move.activity === "errand" ? await findErrandsCategoryId(client, session) : null) ?? await ensureTravelCategoryId(client, session)
    : trustedPlace?.categoryId ?? null;
  const placeId = trustedPlace?.placeId ?? (segment.kind === "stay" ? segment.placeId ?? null : null);
  if (segment.kind === "stay" && segment.placeMatchKind === "unknown") {
    const duration = Date.parse(segment.stoppedAt ?? segment.startedAt) - Date.parse(segment.startedAt);
    if (duration < LOCATION_ENGINE_V2_CONFIG.unknownStayReviewDwellMs) return false;
  }
  if (trustedPlace && !trustedPlace.loggingEnabled) return false;
  // A segment back in the output after replay retired it is offered again.
  if (existingReviewStatus === "ignored" &&
      (await reopenSupersededReviews(client, session, [existingSemanticEvent.rows[0].id])).size > 0) {
    existingReviewStatus = "needs_review";
  }
  let disposition = locationSemanticDisposition(rolloutMode, segment);
  if (disposition.action === "auto_confirm") {
    if (segment.kind === "stay") {
      if (!trustedPlace) disposition = { ...disposition, action: "review", confidenceTier: "none", reason: "untrusted_place" };
      else if (!trustedPlace.autoLog) disposition = { ...disposition, action: "review", confidenceTier: "none", reason: "auto_log_off" };
    } else if (!tripAutoLogAllowed(segment.startedAt, optedInAt)) {
      disposition = { ...disposition, action: "review", confidenceTier: "none", reason: "log_trips_off" };
    } else if (!await savedCommuteEndpointsExist(client, session, segment)) {
      disposition = { ...disposition, action: "review", confidenceTier: "none", reason: "untrusted_commute_endpoints" };
    }
  }
  const preserveTerminalDecision = existingReviewStatus != null && existingReviewStatus !== "needs_review";
  const preserveExistingReview = existingReviewStatus === "needs_review";
  const overlapDecision = assessAutomaticOverlap({
    kind: segment.kind === "commute" ? "location_commute" : "location_stay",
    startedAt: segment.startedAt,
    stoppedAt: segment.stoppedAt!,
    placeId,
    clientEventId
  }, disposition.action === "auto_confirm" && !preserveTerminalDecision && !preserveExistingReview
    ? await loadConfirmedTimeOverlaps(client, session, segment.startedAt, segment.stoppedAt!, clientEventId)
    : []);
  const overlapsConfirmedTime = !overlapDecision.allowed;
  const autoConfirm =
    disposition.action === "auto_confirm" &&
    !preserveTerminalDecision &&
    !preserveExistingReview &&
    !overlapsConfirmedTime;
  const shouldReview = !preserveTerminalDecision && !autoConfirm;
  const semanticReason = overlapsConfirmedTime
    ? overlapDecision.reason
    : preserveExistingReview && disposition.action === "auto_confirm"
      ? "existing_review_preserved"
      : disposition.reason;
  const policyEvidence = {
    policyVersion: AUTOMATIC_LOCATION_POLICY_VERSION,
    confidenceTier: disposition.confidenceTier,
    startUncertaintySeconds: disposition.boundary.startUncertaintyMs == null ? null : disposition.boundary.startUncertaintyMs / 1_000,
    stopUncertaintySeconds: disposition.boundary.stopUncertaintyMs == null ? null : disposition.boundary.stopUncertaintyMs / 1_000,
    maximumObservationGapSeconds: segment.kind === "commute" ? segment.maximumObservationGapSeconds ?? null : null,
    maximumOverlapSeconds: overlapDecision.maximumOverlapMs / 1_000,
    overlapReason: overlapDecision.reason,
    overlapClass: overlapDecision.overlapClass
  };
  const rawPayload = segment.kind === "stay"
    ? {
        ...policyEvidence,
        clientSegmentId: segment.clientSegmentId,
        algorithmVersion: segment.algorithmVersion,
        placeMatchKind: segment.placeMatchKind,
        evidenceCount: segment.evidenceIds.length,
        continuityStatus: segment.continuityStatus,
        startedAt: segment.startedAt,
        stoppedAt: segment.stoppedAt,
        semanticDisposition: autoConfirm ? "auto_confirmed" : "needs_review",
        semanticReason
      }
    : {
        ...policyEvidence,
        clientSegmentId: segment.clientSegmentId,
        algorithmVersion: segment.algorithmVersion,
        fromStaySegmentId: segment.fromStaySegmentId,
        toStaySegmentId: segment.toStaySegmentId,
        routeSampleCount: segment.routeSampleCount,
        qualificationReason: segment.qualificationReason ?? null,
        // Only when Motion & Fitness supplied them, as in the Review batch emitter.
        ...(segment.travelMode ? { travelMode: segment.travelMode } : {}),
        ...(segment.motionSupported ? { motionSupported: true } : {}),
        // Time away only: how many unnamed stops it included.
        ...(isTimeAway(segment) && segment.stops?.length ? { stopCount: segment.stops.length } : {}),
        ...(move ? { routeLabel: move.route } : {}),
        continuityStatus: segment.continuityStatus,
        startedAt: segment.startedAt,
        stoppedAt: segment.stoppedAt,
        semanticDisposition: autoConfirm ? "auto_confirmed" : "needs_review",
        semanticReason
      };
  const event = await client.query<{ id: string }>(
     `insert into activity_events (
       workspace_id, user_id, client_event_id, source, event_type, occurred_at,
       confidence, raw_payload, suggested_category_id, suggested_place_id, review_status
     ) values ($1, $2, $3, 'location_learning', $4, $5, $6, $7::jsonb, $8, $9, $10)
     on conflict (workspace_id, user_id, client_event_id) where client_event_id is not null
     do update set
       occurred_at = case
         when activity_events.review_status = 'needs_review' then excluded.occurred_at
         else activity_events.occurred_at
       end,
       confidence = case
         when activity_events.review_status = 'needs_review' then excluded.confidence
         else activity_events.confidence
       end,
       raw_payload = case
         when activity_events.review_status = 'needs_review' then ${PRESERVE_REVIEW_TITLE_HISTORY_SQL}
         else activity_events.raw_payload
       end,
       suggested_category_id = case
         when activity_events.review_status = 'needs_review' then excluded.suggested_category_id
         else activity_events.suggested_category_id
       end,
       suggested_place_id = case
         when activity_events.review_status = 'needs_review' then excluded.suggested_place_id
         else activity_events.suggested_place_id
       end
     returning id`,
    [
      session.workspaceId,
      session.userId,
      clientEventId,
      eventType,
      segment.startedAt,
      segment.confidence,
      JSON.stringify(rawPayload),
      suggestedCategoryId,
      placeId,
      autoConfirm ? "confirmed" : "needs_review"
    ]
  );
  const title = trustedPlace?.description ?? await segmentTitle(client, session, segment, stayIds);
  if (autoConfirm) {
    const automaticEntry = segment.kind === "commute"
      ? {
          categoryId: suggestedCategoryId,
          placeId: null,
          description: null
        }
      : {
          categoryId: trustedPlace?.categoryId ?? null,
          placeId: trustedPlace?.placeId ?? null,
          description: title
        };
    await client.query(
      `insert into time_entries (
         workspace_id, user_id, category_id, place_id, source, confidence, review_status,
         description, started_at, stopped_at, created_from_event_id
       )
       select $1, $2, $3, $4, 'location_learning', $5, 'confirmed', $6, $7, $8, $9
       where not exists (
         select 1 from time_entries
         where workspace_id = $1 and user_id = $2 and created_from_event_id = $9
       )`,
      [
        session.workspaceId,
        session.userId,
        automaticEntry.categoryId,
        automaticEntry.placeId,
        segment.confidence,
        automaticEntry.description,
        segment.startedAt,
        segment.stoppedAt,
        event.rows[0].id
      ]
    );
  } else if (shouldReview) {
    const notes = overlapsConfirmedTime
      ? `Automatic logging paused because this ${segment.kind === "commute" ? "commute" : "visit"} conflicts with tracked time by more than five minutes. You can still confirm it from Review.`
      : preserveExistingReview && disposition.action === "auto_confirm"
        ? `This ${segment.kind === "commute" ? "commute" : "visit"} remains in Review because it was already awaiting your decision.`
        : segment.continuityStatus === "uncertain_gap"
          ? "The boundary includes an evidence gap; inspect the timeline before confirming."
          : "Ordered location evidence supports this suggestion.";
    await client.query(
      `insert into review_items (
         workspace_id, user_id, event_id, location_segment_id, type, title,
         suggested_category_id, suggested_place_id, suggested_started_at, suggested_stopped_at,
         confidence, status, notes
       )
       select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'open', $12
       where not exists (
         select 1 from review_items where workspace_id = $1 and user_id = $2 and event_id = $3
       )`,
      [
        session.workspaceId,
        session.userId,
        event.rows[0].id,
        databaseSegmentId,
        `${eventType}_suggestion`,
        title,
        suggestedCategoryId,
        placeId,
        segment.startedAt,
        segment.stoppedAt,
        segment.confidence,
        notes
      ]
    );
    // Keep every title Dayframe suggested (E1): the outgoing one before a retitle, the new one after.
    await recordReviewTitleHistory(client, session, [event.rows[0].id]);
    await client.query(
      `update review_items
       set location_segment_id = $1,
           title = $2,
           suggested_category_id = $3,
           suggested_place_id = $4,
           suggested_started_at = $5,
           suggested_stopped_at = $6,
           confidence = $7,
           notes = $8
       where workspace_id = $9 and user_id = $10 and event_id = $11 and status = 'open'`,
      [
        databaseSegmentId,
        title,
        suggestedCategoryId,
        placeId,
        segment.startedAt,
        segment.stoppedAt,
        segment.confidence,
        notes,
        session.workspaceId,
        session.userId,
        event.rows[0].id
      ]
    );
    await recordReviewTitleHistory(client, session, [event.rows[0].id]);
  }
  if (segment.kind === "stay") {
    const segmentReviewStatus = preserveTerminalDecision
      ? existingReviewStatus
      : autoConfirm
        ? "confirmed"
        : "needs_review";
    await client.query(
      `update stay_segments
       set created_from_event_id = $1, review_status = $2, updated_at = now()
       where id = $3 and workspace_id = $4 and user_id = $5`,
      [
        event.rows[0].id,
        segmentReviewStatus,
        databaseSegmentId,
        session.workspaceId,
        session.userId
      ]
    );
  } else {
    await client.query(
      `update commute_segments set created_from_event_id = $1, updated_at = now()
       where id = $2 and workspace_id = $3 and user_id = $4`,
      [event.rows[0].id, databaseSegmentId, session.workspaceId, session.userId]
    );
  }
  return true;
}

async function savedCommuteEndpointsExist(
  client: import("pg").PoolClient,
  session: RequestSession,
  segment: CommuteSegment
) {
  if (!segment.fromPlaceId || !segment.toPlaceId) return false;
  const endpointIds = [...new Set([segment.fromPlaceId, segment.toPlaceId])];
  const result = await client.query<{ count: number }>(
    `select count(*)::integer as count
     from places
     where workspace_id = $1 and id = any($2::uuid[])`,
    [session.workspaceId, endpointIds]
  );
  return result.rows[0]?.count === endpointIds.length;
}

type TrustedPlaceContext = {
  placeId: string;
  categoryId: string | null;
  description: string;
  loggingEnabled: boolean;
  autoLog: boolean;
};

async function trustedPlaceContext(
  client: import("pg").PoolClient,
  session: RequestSession,
  segment: StaySegment
): Promise<TrustedPlaceContext | null> {
  if (segment.placeMatchKind === "saved" && segment.placeId) {
    const result = await client.query<{
      placeId: string;
      name: string;
      categoryId: string | null;
      description: string | null;
      loggingEnabled: boolean;
      autoLog: boolean;
    }>(
      `select pl.id as "placeId", ${placeDisplayNameSql("pl")} as name, pl.default_category_id as "categoryId",
              pl.default_activity_description as description, pl.logging_enabled as "loggingEnabled", pl.auto_log as "autoLog"
       from places pl where pl.id = $1 and pl.workspace_id = $2`,
      [segment.placeId, session.workspaceId]
    );
    const place = result.rows[0];
    return place ? {
      placeId: place.placeId,
      categoryId: place.categoryId,
      description: place.description?.trim() || stayName({ name: place.name }),
      loggingEnabled: place.loggingEnabled,
      autoLog: place.autoLog
    } : null;
  }
  if (segment.placeMatchKind === "learned" && segment.learnedPlaceId) {
    const result = await client.query<{
      placeId: string;
      name: string;
      categoryId: string | null;
      description: string | null;
      loggingEnabled: boolean;
      autoLog: boolean;
    }>(
      `select p.id as "placeId", coalesce(${placeDisplayNameSql("p")}, lp.name) as name,
              p.default_category_id as "categoryId", p.default_activity_description as description,
              p.logging_enabled as "loggingEnabled", p.auto_log as "autoLog"
       from learned_places lp
       join places p on p.id = lp.place_id and p.workspace_id = lp.workspace_id
       where lp.id = $1 and lp.workspace_id = $2 and lp.user_id = $3 and lp.status = 'accepted'`,
      [segment.learnedPlaceId, session.workspaceId, session.userId]
    );
    const place = result.rows[0];
    return place ? {
      placeId: place.placeId,
      categoryId: place.categoryId,
      description: place.description?.trim() || stayName({ name: place.name }),
      loggingEnabled: place.loggingEnabled,
      autoLog: place.autoLog
    } : null;
  }
  return null;
}

async function loadConfirmedTimeOverlaps(
  client: import("pg").PoolClient,
  session: RequestSession,
  startedAt: string,
  stoppedAt: string,
  clientEventId: string
): Promise<AutomaticOverlapEntry[]> {
  const overlap = await client.query<Omit<AutomaticOverlapEntry, "startedAt" | "stoppedAt"> & {
    startedAt: Date | string; stoppedAt: Date | string | null;
  }>(
    `select te.id, te.source, te.started_at as "startedAt", te.stopped_at as "stoppedAt",
            te.place_id as "placeId", te.created_from_event_id as "eventId",
            ae.event_type as "eventType", ae.client_event_id as "clientEventId"
     from time_entries te
     left join activity_events ae on ae.id = te.created_from_event_id
       and ae.workspace_id = te.workspace_id and ae.user_id = te.user_id
     where te.workspace_id = $1 and te.user_id = $2
       and te.review_status in ('confirmed', 'accepted')
       and te.started_at < $4 and coalesce(te.stopped_at, $4::timestamptz) > $3
       and ae.client_event_id is distinct from $5
     order by te.started_at, te.id`,
    [session.workspaceId, session.userId, startedAt, stoppedAt, clientEventId]
  );
  return overlap.rows.map((row) => ({
    ...row, startedAt: new Date(row.startedAt).toISOString(),
    stoppedAt: row.stoppedAt == null ? null : new Date(row.stoppedAt).toISOString()
  }));
}

function segmentEventClientId(segment: LocationSegment) {
  return `location-segment:${segment.clientSegmentId}`.slice(0, 160);
}

async function segmentTitle(
  client: import("pg").PoolClient,
  session: RequestSession,
  segment: StaySegment | CommuteSegment,
  stayIds: ReadonlyMap<string, string>
) {
  if (segment.kind === "commute") {
    return (await segmentMoveName(client, session, segment, stayIds)).title;
  }
  if (segment.learnedPlaceId) {
    // A learned place accepted into a Home or Work place takes that role's label.
    const learned = await client.query<{ name: string }>(
      `select coalesce(${placeRoleLabelSql("p")}, lp.name) as name
       from learned_places lp
       left join places p on p.id = lp.place_id and p.workspace_id = lp.workspace_id and lp.status = 'accepted'
       where lp.id = $1 and lp.workspace_id = $2 and lp.user_id = $3`,
      [segment.learnedPlaceId, session.workspaceId, session.userId]
    );
    if (learned.rows[0]) return stayName({ name: learned.rows[0].name });
  }
  if (!segment.placeId) return stayName({ name: null, ambiguous: segment.placeMatchKind === "ambiguous" });
  const place = await client.query<{ name: string }>(
    `select ${placeDisplayNameSql("pl")} as name from places pl where pl.id = $1 and pl.workspace_id = $2`,
    [segment.placeId, session.workspaceId]
  );
  return stayName({ name: place.rows[0]?.name ?? "Saved place" });
}
