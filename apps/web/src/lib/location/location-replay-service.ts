import { createHash } from "node:crypto";
import { observeLocationCount, observeLocationStage, observeLocationTiming, type LocationObservation } from "./location-sync-diagnostics";
import {
  boundedJsonBatches,
  LOCATION_LINEAGE_INSERT_BATCH_SIZE,
  LOCATION_LINEAGE_INSERT_PAYLOAD_MAX_BYTES,
  LOCATION_PROTECTED_EVIDENCE_ID_BATCH_SIZE,
  LOCATION_PROTECTED_EVIDENCE_ID_PAYLOAD_MAX_BYTES,
  LOCATION_REPLAY_SCALABILITY_PROFILE,
  type LocationReplayPersistenceProfile
} from "./location-replay-batching";
import {
  deriveCommutes,
  deriveOpenTrip,
  openTripWithLegs,
  outingQualifies,
  withTripLegs,
  isTimeAway,
  EMPTY_LOCATION_ENGINE_STATE,
  LOCATION_ENGINE_V2_CONFIG,
  LocationEvidenceSchema,
  runLocationEngine,
  type ClassifiedEvidence,
  type CommuteDerivationOptions,
  type CommuteSegment,
  type LocationEngineOutput,
  type LocationEvidence,
  type LocationSegment,
  type OpenTrip,
  type StaySegment
} from "@dayframe/shared";
import type pg from "pg";
import { OPEN_TRIP_ORIGIN_LOOKBACK_MS } from "./open-trip-window";
import type { RequestSession } from "../session";
import { reviewLeavesSegmentToReplay, SUPERSEDED_REVIEW_SCOPE } from "./location-review-supersession";
import { withTimelineCorrections } from "./location-timeline-corrections";
import { LINEAGE_MAX_DEPTH } from "./location-groups";
import {
  autoLogStayTiming, autoLoggedUneditedSql, lockAutoLoggedBlocks, retireAutoLoggedMissingStays, type AutoLogOrphan, type AutoLogReconciliation
} from "./location-auto-log";

type EvidenceRow = {
  id: string;
  clientEvidenceId: string;
  deviceId: string;
  evidenceType: LocationEvidence["kind"];
  occurredAt: Date | string;
  endedAt: Date | string | null;
  longitude: number | null;
  latitude: number | null;
  horizontalAccuracyMeters: number | null;
  altitudeMeters: number | null;
  speedMetersPerSecond: number | null;
  courseDegrees: number | null;
  savedPlaceId: string | null;
  geofenceIdentifier: string | null;
  algorithmVersion: string;
  timeZone: string;
  isSimulated: boolean | null;
  metadata: Record<string, unknown>;
  receivedAt: Date | string;
};

type PlaceRow = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  priority: number;
  loggingEnabled: boolean;
  archivedAt: string | null;
  matchingStartsAt: string | null;
};

type LearnedPlaceRow = PlaceRow;

export type LocationReplayResult = {
  segments: LocationSegment[];
  stayIds: Map<string, string>;
  commuteIds: Map<string, string>;
  evidenceIds: Map<string, string>;
  /** Each replayed reading's time zone by client evidence ID (this device's own readings only). */
  evidenceTimeZones: Map<string, string>;
  diagnostics: ReturnType<typeof runLocationEngine>["diagnostics"];
  /** Unedited auto-logged blocks whose visit this replay retired (only with `autoLogReconciliation`). */
  autoLogOrphans: AutoLogOrphan[];
  /** Every block this replay locked unedited, in entry-id order (only with `autoLogReconciliation`). */
  autoLogLocked: Set<string>;
};

type ExistingSegment = {
  id: string;
  clientSegmentId: string;
  continuityStatus: string;
  preservesManualCorrection: boolean;
};

type LocationReplayOptions = {
  deviceId: string;
  algorithmVersion: string;
  processingAt: string;
  persistenceProfile?: LocationReplayPersistenceProfile;
  /** Counts open Review items this replay retires, for the reply's `semanticChangeCount`. */
  semanticChanges?: { count: number };
  /**
   * Keep auto-logged visits in step (Log automatically): within this window an unedited auto-logged
   * stay is not a decision, and one replay no longer finds is retired for emission to move its block
   * or for the caller to remove it. Only when this replay's Review emission runs; without it every
   * auto-logged stay stays a decision (`autoLogReconciliation`).
   */
  autoLogReconciliation?: AutoLogReconciliation;
} & LocationObservation;

function iso(value: Date | string | null) {
  return value == null ? null : new Date(value).toISOString();
}

export async function replayLocationEvidence(
  client: pg.PoolClient,
  session: RequestSession,
  options: LocationReplayOptions
): Promise<LocationReplayResult> {
  observeLocationStage(options, "evidence_read");
  observeLocationTiming(options, "evidence_read", "started");
  const evidenceResult = await client.query<EvidenceRow>(
    `select id,
            client_evidence_id as "clientEvidenceId",
            device_id as "deviceId",
            evidence_type as "evidenceType",
            occurred_at as "occurredAt",
            ended_at as "endedAt",
            case when coordinate is null then null else ST_X(coordinate::geometry) end as longitude,
            case when coordinate is null then null else ST_Y(coordinate::geometry) end as latitude,
            horizontal_accuracy_m as "horizontalAccuracyMeters",
            altitude_m as "altitudeMeters",
            speed_mps as "speedMetersPerSecond",
            course_degrees as "courseDegrees",
            saved_place_id as "savedPlaceId",
            geofence_identifier as "geofenceIdentifier",
            algorithm_version as "algorithmVersion",
            time_zone as "timeZone",
            is_simulated as "isSimulated",
            metadata,
            received_at as "receivedAt"
     from location_evidence
     where workspace_id = $1 and user_id = $2 and device_id = $3
       and algorithm_version = $4 and accepted = true and expires_at > $5::timestamptz
     order by occurred_at, evidence_type, client_evidence_id`,
    [
      session.workspaceId,
      session.userId,
      options.deviceId,
      options.algorithmVersion,
      options.processingAt
    ]
  );
  // Readings ingest stored as rejected for being too broad (positions dropped) still show the phone was
  // seen: their times, never their positions, keep a trip's silence from reading as Underground (location
  // v4 step 7, Codex r3 on #563).
  // Every such reading, whatever its accuracy, also shows a silence was no still silence (card J, Codex r2
  // on #601); only those better than cell-only count as the phone seen on a trip.
  const broadResult = await client.query<{ occurredAt: Date | string; observed: boolean }>(
    `select occurred_at as "occurredAt", coalesce(horizontal_accuracy_m < $6, false) as "observed"
     from location_evidence
     where workspace_id = $1 and user_id = $2 and device_id = $3
       and algorithm_version = $4 and accepted = false and rejection_reason = 'accuracy_too_broad'
       and evidence_type in ('standard_location', 'significant_change') and is_simulated is not true
       and expires_at > $5::timestamptz
     order by occurred_at`,
    [session.workspaceId, session.userId, options.deviceId, options.algorithmVersion, options.processingAt,
      LOCATION_ENGINE_V2_CONFIG.tripUnseenObservedAccuracyMeters]
  );
  observeLocationTiming(options, "evidence_read", "completed");
  observeLocationCount(options, "evidenceRows", evidenceResult.rows.length);
  observeLocationStage(options, "catalogue_read");
  observeLocationTiming(options, "catalogue_read", "started");
  // An archived place (PRD D19 A10), and an accepted learned place linked to one, match only
  // evidence from before it was archived, and a place that replaced one only from then: replayed
  // history keeps its visits (and their blocks) as they were, and no new visit matches the old
  // place (Codex r1–r2 on #503).
  const placesResult = await client.query<PlaceRow>(
    `select id, name, latitude, longitude,
            radius_meters as "radiusMeters", priority,
            logging_enabled as "loggingEnabled",
            to_char(archived_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "archivedAt",
            to_char(matching_starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "matchingStartsAt"
     from places
     where workspace_id = $1 and latitude is not null and longitude is not null`,
    [session.workspaceId]
  );
  const learnedResult = await client.query<LearnedPlaceRow & { savedPlaceId: string | null }>(
    `select lp.id, lp.name, lp.latitude, lp.longitude,
            lp.radius_meters as "radiusMeters", 0 as priority, true as "loggingEnabled",
            lp.place_id as "savedPlaceId",
            to_char(saved.archived_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "archivedAt",
            to_char(saved.matching_starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "matchingStartsAt"
     from learned_places lp
     left join places saved on saved.id = lp.place_id and saved.workspace_id = lp.workspace_id
     where lp.workspace_id = $1 and lp.user_id = $2 and lp.status = 'accepted'`,
    [session.workspaceId, session.userId]
  );
  // The saved place each accepted learned place is linked to, as Review emission resolves it.
  const learnedToSaved = new Map(learnedResult.rows.flatMap((row) => row.savedPlaceId ? [[row.id, row.savedPlaceId] as const] : []));
  observeLocationTiming(options, "catalogue_read", "completed");
  observeLocationStage(options, "engine");
  observeLocationTiming(options, "engine_computation", "started");
  const evidence = evidenceResult.rows.map((row) => LocationEvidenceSchema.parse({
    clientEvidenceId: row.clientEvidenceId,
    deviceId: row.deviceId,
    algorithmVersion: row.algorithmVersion,
    kind: row.evidenceType,
    occurredAt: iso(row.occurredAt)!,
    endedAt: iso(row.endedAt),
    latitude: row.latitude,
    longitude: row.longitude,
    horizontalAccuracyMeters: row.horizontalAccuracyMeters,
    altitudeMeters: row.altitudeMeters,
    speedMetersPerSecond: row.speedMetersPerSecond,
    courseDegrees: row.courseDegrees,
    savedPlaceId: row.savedPlaceId,
    geofenceIdentifier: row.geofenceIdentifier,
    receivedAt: iso(row.receivedAt)!,
    timeZone: row.timeZone,
    isSimulated: row.isSimulated,
    metadata: row.metadata
  }));
  const places = {
    savedPlaces: placesResult.rows,
    learnedPlaces: learnedResult.rows.map(({ savedPlaceId: _savedPlaceId, ...place }) => ({ ...place, accepted: true as const }))
  };
  const derived = runLocationEngine({
    priorState: { ...EMPTY_LOCATION_ENGINE_STATE, algorithmVersion: options.algorithmVersion },
    evidence,
    savedPlaces: places.savedPlaces,
    acceptedLearnedPlaces: places.learnedPlaces,
    config: { ...LOCATION_ENGINE_V2_CONFIG, algorithmVersion: options.algorithmVersion },
    processingAt: options.processingAt,
    broadReadingTimes: (broadResult.rows ?? []).filter((row) => row.observed !== false).map((row) => new Date(row.occurredAt).getTime()),
    rejectedReadingTimes: (broadResult.rows ?? []).map((row) => new Date(row.occurredAt).getTime())
  });
  const output = await withDistinctSegmentIds(client, session, options.deviceId, derived);
  observeLocationTiming(options, "engine_computation", "completed");

  observeLocationStage(options, "segment_persistence");
  observeLocationCount(options, "staySegments", output.segmentUpserts.filter(segment => segment.kind === "stay").length);
  observeLocationCount(options, "commuteSegments", output.segmentUpserts.filter(segment => segment.kind === "commute").length);
  // Before anything reads which stays are decisions (Codex r3 on #435).
  const autoLogLocked = options.autoLogReconciliation
    ? await lockAutoLoggedBlocks(client, session, { ...options, reconciliation: options.autoLogReconciliation })
    : new Set<string>();
  observeLocationTiming(options, "protected_replacement_checks", "started");
  // What the person set on their timeline (location v4 step 11) wins over what the engine derived again. It is
  // applied once, in order, before decided history is protected: a place they weren't at, or a trip they didn't
  // take, joined items that decided history (the one trip or stay, once logged) now stands for, so protection
  // must see the joined day, not the engine's parts of it (Codex r3 on #603). Only the trips protection rebuilt
  // inside decided stays, which that pass never saw, have the corrections applied to them afterwards; applying
  // them again to the whole day would undo the order they were made in (Codex r4 on #603).
  // Stays "I didn't leave" folded into another: the journey in progress from one leaves the one that stands for it.
  const joinedStayIds = new Map<string, string>();
  const corrected = await withTimelineCorrections(client, session, output.segmentUpserts, options.processingAt, options.deviceId, joinedStayIds);
  const protectedReplacement = await excludeProtectedReplacements(client, session, options, corrected, output.acceptedEvidence, places,
    output.broadReadingTimes);
  const seen = new Set<LocationSegment>(corrected);
  // A corrected trip protection only clipped is corrected already: applying the corrections again would undo
  // their order (Codex r6 on #603).
  const rebuilt = protectedReplacement.segments.filter((segment) => !seen.has(segment) &&
    !(segment.kind === "commute" && segment.shapedByCorrection));
  const rebuiltCorrected = rebuilt.length
    ? new Map((await withTimelineCorrections(client, session, rebuilt, options.processingAt, options.deviceId)).map((segment) => [segment.clientSegmentId, segment]))
    : null;
  const segments = rebuiltCorrected
    ? protectedReplacement.segments.flatMap((segment) => seen.has(segment) || (segment.kind === "commute" && segment.shapedByCorrection) ? [segment]
      : rebuiltCorrected.has(segment.clientSegmentId) ? [rebuiltCorrected.get(segment.clientSegmentId)!] : [])
    : protectedReplacement.segments;
  observeLocationTiming(options, "protected_replacement_checks", "completed");
  observeLocationCount(options, "protectedSegments", protectedReplacement.count);
  const nextStayClientIds = segments
    .filter((segment): segment is StaySegment => segment.kind === "stay")
    .map((segment) => segment.clientSegmentId);
  const nextCommuteClientIds = segments
    .filter((segment): segment is CommuteSegment => segment.kind === "commute")
    .map((segment) => segment.clientSegmentId);
  // What Today showed before this replay touches any stay, for the refresh signal.
  const openTripShownBefore = await shownOpenTrip(client, session, options.deviceId, options.processingAt);
  observeLocationTiming(options, "obsolete_segment_handling", "started");
  const autoLogOrphans = await supersedeMissingSegments(client, session, options, nextStayClientIds, nextCommuteClientIds, autoLogLocked,
    options.autoLogReconciliation ? autoLogStayTiming(segments, options.autoLogReconciliation, learnedToSaved) : { offered: [], held: [] });
  observeLocationTiming(options, "obsolete_segment_handling", "completed");

  const evidenceIds = new Map(evidenceResult.rows.map((row) => [row.clientEvidenceId, row.id]));
  const protectedSegmentIds = new Set<string>();
  observeLocationTiming(options, "stay_persistence", "started");
  const stayIds = await persistStays(client, session, options.deviceId,
    segments.filter((segment): segment is StaySegment => segment.kind === "stay"), protectedSegmentIds, options.processingAt,
    options.autoLogReconciliation);
  observeLocationTiming(options, "stay_persistence", "completed");
  observeLocationTiming(options, "commute_persistence", "started");
  const resolvedCommutes = segments
    .filter((segment): segment is CommuteSegment => segment.kind === "commute")
    .flatMap(segment => {
      const fromStayId = stayIds.get(segment.fromStaySegmentId);
      const toStayId = stayIds.get(segment.toStaySegmentId);
      return fromStayId && toStayId ? [{...segment, fromStayId, toStayId}] : [];
    });
  const commuteIds = await persistCommutes(client, session, options.deviceId, resolvedCommutes, protectedSegmentIds, options.autoLogReconciliation);
  observeLocationTiming(options, "commute_persistence", "completed");
  // The journey in progress, derived again when a decided origin keeps a different end than the engine's.
  const engineOrigin = output.openTrip ? output.segmentUpserts.find((segment): segment is StaySegment =>
    segment.kind === "stay" && segment.clientSegmentId === output.openTrip!.fromStaySegmentId) : undefined;
  const engineConfig = { ...LOCATION_ENGINE_V2_CONFIG, algorithmVersion: options.algorithmVersion };
  const joinedOrigin = output.openTrip ? joinedStayIds.get(output.openTrip.fromStaySegmentId) : undefined;
  const openTrip = output.openTrip && joinedOrigin ? { ...output.openTrip, fromStaySegmentId: joinedOrigin } : output.openTrip ?? null;
  const openTripChanged = await persistOpenTrip(client, session, options.deviceId, openTrip, stayIds, options.processingAt,
    openTripShownBefore, engineOrigin ? {
      engineStoppedAt: engineOrigin.stoppedAt ?? null,
      rederive: (persistedStoppedAt) => {
        const rederived = openTripAgainstDecidedOrigin(output, persistedStoppedAt, engineConfig, options.processingAt);
        return rederived && joinedOrigin ? { ...rederived, fromStaySegmentId: joinedOrigin } : rederived;
      }
    } : null);
  // Today's "Travelling since…" line is something the app shows: its change asks the phone to refresh.
  if (openTripChanged && options.semanticChanges) options.semanticChanges.count += 1;
  observeLocationCount(options, "protectedSegments", protectedReplacement.count + protectedSegmentIds.size);
  observeLocationStage(options, "lineage");
  await replaceEvidenceLinks(
    client,
    session,
    segments,
    evidenceIds,
    stayIds,
    commuteIds,
    protectedSegmentIds,
    options
  );
  return {
    segments, stayIds, commuteIds, evidenceIds,
    evidenceTimeZones: new Map(evidenceResult.rows.map((row) => [row.clientEvidenceId, row.timeZone])),
    diagnostics: output.diagnostics,
    autoLogOrphans, autoLogLocked
  };
}

type ProtectedSourceLink = {
  segmentKind: "stay" | "commute";
  clientSegmentId: string; clientEvidenceId: string; kind: string;
  occurredAt: Date | string; startedAt: Date | string; stoppedAt: Date | string | null;
  /** For a visit the person merged (or split since): when each original visit in it ran. */
  sources?: Array<{ startedAt: Date | string; stoppedAt: Date | string | null }> | null;
};

/** When the visits behind a merged one ran, through merges of merges and later splits; null for any other visit. */
const MERGED_SOURCES_SQL = `case when s.continuity_status = 'manual' then (
             with recursive sources(id, started_at, stopped_at, parent_id, merged, depth) as (
               select s.id, s.started_at, s.stopped_at, s.parent_segment_id, s.metadata -> 'mergedSegmentIds', 0
               union
               select origin.id, origin.started_at, origin.stopped_at, origin.parent_segment_id, origin.metadata -> 'mergedSegmentIds', sources.depth + 1
                 from sources
                 cross join lateral (
                   select sources.parent_id as id where sources.parent_id is not null
                   union
                   select original::uuid from jsonb_array_elements_text(coalesce(sources.merged, '[]'::jsonb)) original
                    where original ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') ancestor
                 join stay_segments origin on origin.id = ancestor.id and origin.workspace_id = $1 and origin.user_id = $2
                where sources.depth < ${LINEAGE_MAX_DEPTH})
             select jsonb_agg(jsonb_build_object('startedAt', started_at, 'stoppedAt', stopped_at)) from sources where depth > 0) end`;

/**
 * Exact provenance plus the occupied portion, never name/time proximity alone. `sharing`: every segment
 * made with this evidence now, which tells a visit whose arrival moved from a later episode of the same Visit.
 */
export function sharesProtectedPortion(segment: LocationSegment, link: ProtectedSourceLink, sharing: readonly LocationSegment[]) {
  if (segment.clientSegmentId === link.clientSegmentId) return false;
  // An open segment runs on to now: an open replacement can overlap decided history too (Codex r3 on #591).
  const start = Date.parse(iso(link.startedAt)!);
  const stop = link.stoppedAt ? Date.parse(iso(link.stoppedAt)!) : Number.POSITIVE_INFINITY;
  const nextStart = Date.parse(segment.startedAt);
  const nextStop = segment.stoppedAt ? Date.parse(segment.stoppedAt) : Number.POSITIVE_INFINITY;
  if (!(Math.min(stop, nextStop) > Math.max(start, nextStart))) return false;
  if (link.kind === "visit") {
    const episodes = [{ start, stop }, ...(link.sources ?? []).map((source) => ({
      start: Date.parse(iso(source.startedAt)!), stop: source.stoppedAt ? Date.parse(iso(source.stoppedAt)!) : Number.POSITIVE_INFINITY }))];
    if (episodes.some((episode) => episode.start === nextStart)) return true;
    if (link.segmentKind !== "stay" || segment.kind !== "stay") return false;
    // A late reading can move an arrival. The first visit now made from this Visit within the decided time is
    // still that visit; a long Visit reused after departure cannot claim the later episode.
    return episodes.some((episode) => {
      const within = (other: LocationSegment) => other.kind === "stay" && Date.parse(other.startedAt) < episode.stop &&
        (other.stoppedAt ? Date.parse(other.stoppedAt) : Number.POSITIVE_INFINITY) > episode.start;
      return within(segment) && !sharing.some((other) => within(other) && Date.parse(other.startedAt) < nextStart);
    });
  }
  if (!["standard_location", "significant_change"].includes(link.kind)) return false;
  const at = Date.parse(iso(link.occurredAt)!);
  // A single shared endpoint belongs to neither interval's interior.
  return at > start && at < stop && at > nextStart && at < nextStop;
}

async function excludeProtectedReplacements(
  client: pg.PoolClient, session: RequestSession,
  options: Pick<LocationReplayOptions, "deviceId" | "algorithmVersion" | "processingAt" | "persistenceProfile" | "onLocationCount" | "autoLogReconciliation">,
  segments: LocationSegment[],
  acceptedEvidence: ClassifiedEvidence[] = [],
  places: Pick<CommuteDerivationOptions, "savedPlaces" | "learnedPlaces"> = {},
  broadReadingTimes: readonly number[] = []
) {
  // A trip's legs are fallback candidates: if protected history holds the trip,
  // its unaffected legs remain instead of their open Reviews being retired.
  const fallbackLegs = segments.flatMap((segment) => segment.kind === "commute" ? segment.legs ?? [] : []);
  const byEvidence = new Map<string, LocationSegment[]>();
  for (const segment of [...segments, ...fallbackLegs]) for (const id of segment.evidenceIds) {
    const candidates = byEvidence.get(id) ?? [];
    candidates.push(segment);
    byEvidence.set(id, candidates);
  }
  const held = new Set<string>();
  const candidateEvidenceIds = [...byEvidence.keys()].sort();
  const scalabilityProfile = options.persistenceProfile === LOCATION_REPLAY_SCALABILITY_PROFILE;
  let protectionQueryBatches = 0;
  if (scalabilityProfile) observeLocationCount(options, "protectionEvidenceIds", candidateEvidenceIds.length);
  // Bounded provenance reads under the existing owner transaction/lock. No per-segment SQL.
  const tableGroups: ReadonlyArray<ReadonlyArray<"stay_segments" | "commute_segments">> = scalabilityProfile
    ? [["stay_segments", "commute_segments"]]
    : [["stay_segments"], ["commute_segments"]];
  const protectedLinks = async (evidenceIds: string[]) => {
    const found: ProtectedSourceLink[] = [];
    for (const tables of tableGroups) {
      const batches = scalabilityProfile
        ? evidenceIds.length === 0
          ? [evidenceIds]
          : boundedJsonBatches(evidenceIds, {
              operation: "protected_evidence_ids",
              maxItems: LOCATION_PROTECTED_EVIDENCE_ID_BATCH_SIZE,
              maxBytes: LOCATION_PROTECTED_EVIDENCE_ID_PAYLOAD_MAX_BYTES
            })
        : segmentChunks(evidenceIds);
      for (const ids of batches) {
        if (scalabilityProfile) {
          protectionQueryBatches += 1;
          observeLocationCount(options, "protectionQueryBatches", protectionQueryBatches);
        }
        // Each arm retains its own ordered FOR UPDATE OF s. UNION ALL only
        // shares the bounded ID request, never a row predicate or a lock target.
        const reads = tables.map(table => {
          const column = table === "stay_segments" ? "stay_segment_id" : "commute_segment_id";
          return `select '${table === "stay_segments" ? "stay" : "commute"}' as "segmentKind", s.client_segment_id as "clientSegmentId", le.client_evidence_id as "clientEvidenceId",
                  le.evidence_type as kind, le.occurred_at as "occurredAt",
                  s.started_at as "startedAt", s.stopped_at as "stoppedAt",
                  ${table === "stay_segments" ? MERGED_SOURCES_SQL : "null::jsonb"} as sources
           from ${table} s
           join location_segment_evidence lse on lse.${column} = s.id
             and lse.workspace_id = s.workspace_id and lse.user_id = s.user_id
           join ${scalabilityProfile ? `lateral (
             select id, workspace_id, user_id, device_id, algorithm_version,
                    client_evidence_id, evidence_type, occurred_at
             from location_evidence where id = lse.evidence_id offset 0
           )` : "location_evidence"} le on le.id = lse.evidence_id
             and le.workspace_id = s.workspace_id and le.user_id = s.user_id
           where s.workspace_id = $1 and s.user_id = $2 and s.device_id = $3 and s.algorithm_version = $4
             and le.device_id = $3 and le.algorithm_version = $4 and le.client_evidence_id = any($5::text[])
             and (s.continuity_status = 'manual' or (s.status <> 'superseded' and s.created_from_event_id is not null
               and not exists (select 1 from review_items ri where ${scalabilityProfile
                 ? "ri.workspace_id = $1 and ri.user_id = $2"
                 : "ri.workspace_id = s.workspace_id and ri.user_id = s.user_id"}
                 and ri.location_segment_id = s.id and ${reviewLeavesSegmentToReplay("ri")})
               -- An unedited auto-logged visit is still replay's to move (Log automatically).
               and not ${autoLoggedUneditedSql("s", options.autoLogReconciliation, table)}))
           order by s.id, le.client_evidence_id for update of s`;
        });
        // OFFSET 0 is an optimization boundary, not a result cap: look up the
        // unique evidence ID before applying the unchanged scope/candidate
        // predicates. Bad owner-cardinality estimates must not turn each lookup
        // into a rescan of all evidence for the owner.
        const links = await client.query<ProtectedSourceLink>(
          reads.length === 1 ? reads[0] : reads.map(sql => `select * from (${sql}) protected_sources`).join(" union all "),
          [session.workspaceId, session.userId, options.deviceId, options.algorithmVersion, ids]);
        found.push(...links.rows);
      }
    }
    return found;
  };
  const links = await protectedLinks(candidateEvidenceIds);
  for (const link of links) for (const candidate of byEvidence.get(link.clientEvidenceId) ?? []) {
    if (sharesProtectedPortion(candidate, link, byEvidence.get(link.clientEvidenceId) ?? [])) held.add(candidate.clientSegmentId);
  }
  // A journey only Motion & Fitness showed has no lineage, and one it timed can
  // hold its only route observation at an adjusted boundary, so the reads above
  // cannot protect a decision about either. When its endpoints' IDs change, the
  // engine proposes it again under a new ID, possibly now qualified by a late
  // route fix, and a decided endpoint can stretch a re-derived journey over it:
  // a decided or manual motion-only journey on this device holds any candidate
  // journey overlapping it, before and after re-derivation. Every such row
  // within retention is read, since re-derivation can move boundaries.
  const decidedMotionJourneys = (await client.query<{ clientSegmentId: string; startedAt: Date | string; stoppedAt: Date | string }>(
    `/* decided motion-only journeys */ select s.client_segment_id as "clientSegmentId", s.started_at as "startedAt", s.stopped_at as "stoppedAt"
     from commute_segments s
     where s.workspace_id = $1 and s.user_id = $2 and s.device_id = $3 and s.algorithm_version = $4
       and (s.metadata ? 'motionSupported' or s.metadata ? 'motionTimed') and s.status <> 'superseded'
       and s.stopped_at > $5::timestamptz - ($6::int * interval '1 day')
       and (s.continuity_status = 'manual' or (s.created_from_event_id is not null and not exists (
         select 1 from review_items ri
         where ri.workspace_id = $1 and ri.user_id = $2 and ri.location_segment_id = s.id and ${reviewLeavesSegmentToReplay("ri")})
         -- An unedited Move that logged itself is still replay's to move (PRD D19; Codex r1 on #462).
         and not ${autoLoggedUneditedSql("s", options.autoLogReconciliation, "commute_segments")}))
     order by s.client_segment_id`,
    [session.workspaceId, session.userId, options.deviceId, options.algorithmVersion, options.processingAt,
      LOCATION_ENGINE_V2_CONFIG.rawEvidenceRetentionDays + 1])).rows;
  const overlapsDecidedMotionJourney = (segment: LocationSegment) => segment.kind === "commute" &&
    decidedMotionJourneys.some((row) => row.clientSegmentId !== segment.clientSegmentId &&
      Date.parse(iso(row.startedAt)!) < Date.parse(segment.stoppedAt) && Date.parse(iso(row.stoppedAt)!) > Date.parse(segment.startedAt));
  for (const candidate of [...segments, ...fallbackLegs]) {
    if (overlapsDecidedMotionJourney(candidate)) held.add(candidate.clientSegmentId);
  }
  // A decided or manual row can keep a stay's ID while late evidence moves the
  // engine's boundaries. Its persisted boundaries stay canonical for every
  // commute that starts or ends there, and for a trip's interior stops.
  const commutes = [...segments, ...fallbackLegs].filter((segment): segment is CommuteSegment => segment.kind === "commute");
  const decidedStays = await decidedStayBounds(client, session, options, [...new Set(commutes.flatMap((commute) => [
    commute.fromStaySegmentId, commute.toStaySegmentId, ...(commute.stops ?? []).map((stop) => stop.staySegmentId),
    ...(commute.outingStayIds ?? [])]))].sort());
  // A leg that stands only through its outing also depends on every stay of that outing (Codex r3 on #461).
  const movesEndpoint = (commute: CommuteSegment) =>
    boundariesMoved(commute.fromStaySegmentId, "stop", decidedStays, segments) ||
    boundariesMoved(commute.toStaySegmentId, "start", decidedStays, segments) ||
    (commute.outingStayIds ?? []).some((id) =>
      boundariesMoved(id, "start", decidedStays, segments) || boundariesMoved(id, "stop", decidedStays, segments));
  // A trip also depends on its interior stops: it cannot span time whose stop
  // replacement was held by, or already belongs to, decided history. Nor can it
  // keep an endpoint that decided history has moved: its qualified legs are
  // re-derived, and a trip with none is omitted rather than rebuilt without
  // its stops. Trips are identified by their stops, not by fallback legs.
  // A trip a correction joined keeps its stops' ownership checks, but a moved end is only clipped, never
  // derived again, so its stops don't stop it (Codex r6 on #603).
  const replaceable = (segment: LocationSegment) => !held.has(segment.clientSegmentId) && (segment.kind !== "commute" ||
    (!held.has(segment.fromStaySegmentId) && !held.has(segment.toStaySegmentId) &&
      !(segment.stops ?? []).some((stop) => held.has(stop.staySegmentId) || decidedStays.has(stop.staySegmentId)) &&
      !(segment.stops?.length && !segment.shapedByCorrection && movesEndpoint(segment))));
  const kept = segments.flatMap((segment) => replaceable(segment)
    ? segment.kind === "commute" && (!segment.stops?.length || segment.shapedByCorrection) && movesEndpoint(segment)
      ? rebuildLegWithinDecidedStops(segment, decidedStays, segments, acceptedEvidence, options, places, broadReadingTimes)
      : [segment]
    : segment.kind === "commute"
      ? (segment.legs ?? []).filter(replaceable).flatMap((leg) =>
          rebuildLegWithinDecidedStops(leg, decidedStays, segments, acceptedEvidence, options, places, broadReadingTimes))
      : []).filter((segment) => !overlapsDecidedMotionJourney(segment));
  // Time away is offered only when no journey qualifies: a rebuilt endpoint
  // must never stretch it over a journey that replay keeps, nor over evidence
  // that decided history owns (a held journey's row remains decided).
  const journeys = kept.filter((segment): segment is CommuteSegment => segment.kind === "commute" && !isTimeAway(segment));
  const rebuiltTimeAway = kept.filter((segment) => isTimeAway(segment) && !segments.includes(segment));
  const uncheckedIds = [...new Set(rebuiltTimeAway.flatMap((segment) => segment.evidenceIds))].filter((id) => !byEvidence.has(id)).sort();
  const rebuiltLinks = [...links, ...(uncheckedIds.length ? await protectedLinks(uncheckedIds) : [])];
  const claimsDecided = (segment: LocationSegment) => rebuiltTimeAway.includes(segment) &&
    rebuiltLinks.some((link) => segment.evidenceIds.includes(link.clientEvidenceId) && sharesProtectedPortion(segment, link, byEvidence.get(link.clientEvidenceId) ?? []));
  // A rebuild sees only its two endpoint stays, so it must never stretch time
  // away across another visit replay keeps: a saved or learned place, or an
  // unknown stay long enough to be its own Review (short stops stay allowed).
  const visits = kept.filter((segment): segment is StaySegment => segment.kind === "stay" && (segment.placeMatchKind !== "unknown" ||
    Date.parse(segment.stoppedAt ?? segment.startedAt) - Date.parse(segment.startedAt) >= LOCATION_ENGINE_V2_CONFIG.unknownStayReviewDwellMs));
  const crossesVisit = (segment: LocationSegment) => segment.kind === "commute" && visits.some((visit) =>
    visit.clientSegmentId !== segment.fromStaySegmentId && visit.clientSegmentId !== segment.toStaySegmentId &&
    Date.parse(visit.startedAt) < Date.parse(segment.stoppedAt!) && Date.parse(visit.stoppedAt ?? visit.startedAt) > Date.parse(segment.startedAt));
  return {
    count: held.size,
    segments: kept.filter((segment) => !isTimeAway(segment) || !claimsDecided(segment) && !crossesVisit(segment) && !journeys.some((journey) =>
      Date.parse(journey.startedAt) < Date.parse(segment.stoppedAt!) && Date.parse(journey.stoppedAt) > Date.parse(segment.startedAt)))
  };
}

type DecidedStopBounds = {
  clientSegmentId: string;
  locationOnlyStoppedAt: string | null;
  startedAt: Date | string; stoppedAt: Date | string | null;
  startLowerBoundAt: Date | string | null; startUpperBoundAt: Date | string | null;
  stopLowerBoundAt: Date | string | null; stopUpperBoundAt: Date | string | null;
};

/** Persisted boundaries of terminal/manual stays that keep a commute endpoint's or interior stop's client ID. */
async function decidedStayBounds(
  client: pg.PoolClient, session: RequestSession,
  options: Pick<LocationReplayOptions, "deviceId" | "autoLogReconciliation">,
  clientSegmentIds: string[]
) {
  const decided = new Map<string, DecidedStopBounds>();
  if (!clientSegmentIds.length) return decided;
  // Same protection predicate as segment persistence.
  const result = await client.query<DecidedStopBounds>(
    `/* decided stay bounds */ select s.client_segment_id as "clientSegmentId", s.started_at as "startedAt", s.stopped_at as "stoppedAt",
            s.start_lower_bound_at as "startLowerBoundAt", s.start_upper_bound_at as "startUpperBoundAt",
            s.stop_lower_bound_at as "stopLowerBoundAt", s.stop_upper_bound_at as "stopUpperBoundAt",
            case when s.continuity_status = 'manual' then null else s.metadata->>'locationOnlyStoppedAt' end as "locationOnlyStoppedAt"
     from stay_segments s
     where s.workspace_id = $1 and s.user_id = $2 and s.device_id = $3 and s.client_segment_id = any($4::text[])
       and (s.continuity_status = 'manual' or (s.created_from_event_id is not null and not exists (
         select 1 from review_items ri
         where ri.workspace_id = $1 and ri.user_id = $2 and ri.location_segment_id = s.id and ${reviewLeavesSegmentToReplay("ri")})
         and not ${autoLoggedUneditedSql("s", options.autoLogReconciliation)}))
     order by s.client_segment_id`,
    [session.workspaceId, session.userId, options.deviceId, clientSegmentIds]
  );
  for (const row of result.rows) decided.set(row.clientSegmentId, row);
  return decided;
}

/** The engine's stay with a decided row's persisted boundaries, which stay canonical. */
function stayWithDecidedBounds(id: string, decided: ReadonlyMap<string, DecidedStopBounds>, segments: LocationSegment[]) {
  const engine = segments.find((segment): segment is StaySegment => segment.kind === "stay" && segment.clientSegmentId === id);
  const row = decided.get(id);
  if (!engine || !row) return engine ?? null;
  const startedAt = iso(row.startedAt)!;
  const stoppedAt = iso(row.stoppedAt);
  // A decided end Motion & Fitness set keeps its location-only end, so a journey
  // rebuilt from it still qualifies on location evidence and stays Review-only.
  // The engine's own provenance never carries over to a different persisted end.
  const { locationOnlyStoppedAt: _engineLocationOnly, ...rest } = engine;
  return { ...rest, startedAt, stoppedAt,
    ...(row.locationOnlyStoppedAt && iso(row.locationOnlyStoppedAt) !== stoppedAt
      ? { locationOnlyStoppedAt: iso(row.locationOnlyStoppedAt)! } : {}),
    startLowerBoundAt: iso(row.startLowerBoundAt) ?? startedAt, startUpperBoundAt: iso(row.startUpperBoundAt) ?? startedAt,
    stopLowerBoundAt: iso(row.stopLowerBoundAt) ?? stoppedAt, stopUpperBoundAt: iso(row.stopUpperBoundAt) ?? stoppedAt };
}

/** Whether a decided row has moved the side of a stay that a commute attaches to. */
function boundariesMoved(id: string, side: "start" | "stop", decided: ReadonlyMap<string, DecidedStopBounds>, segments: LocationSegment[]) {
  if (!decided.has(id)) return false;
  const engine = segments.find((segment): segment is StaySegment => segment.kind === "stay" && segment.clientSegmentId === id);
  const canonical = stayWithDecidedBounds(id, decided, segments);
  if (!engine || !canonical) return false;
  const same = (a: string | null | undefined, b: string | null | undefined) =>
    (a == null ? null : Date.parse(a)) === (b == null ? null : Date.parse(b));
  return side === "start"
    ? !same(engine.startedAt, canonical.startedAt) || !same(engine.startLowerBoundAt, canonical.startLowerBoundAt) ||
      !same(engine.startUpperBoundAt, canonical.startUpperBoundAt)
    : !same(engine.stoppedAt, canonical.stoppedAt) || !same(engine.stopLowerBoundAt, canonical.stopLowerBoundAt) ||
      !same(engine.stopUpperBoundAt, canonical.stopUpperBoundAt);
}

/**
 * Re-derives a commute or fallback leg between the persisted boundaries of a
 * decided endpoint stay and its other endpoint, so route evidence, metrics and
 * qualification (including short-journey proof) reflect only the time it now
 * covers. A leg that no longer qualifies is omitted.
 */
function rebuildLegWithinDecidedStops(
  leg: CommuteSegment,
  decided: ReadonlyMap<string, DecidedStopBounds>,
  segments: LocationSegment[],
  acceptedEvidence: ClassifiedEvidence[],
  options: Pick<LocationReplayOptions, "algorithmVersion" | "processingAt">,
  places: Pick<CommuteDerivationOptions, "savedPlaces" | "learnedPlaces"> = {},
  broadReadingTimes: readonly number[] = []
): CommuteSegment[] {
  const config = { ...LOCATION_ENGINE_V2_CONFIG, algorithmVersion: options.algorithmVersion };
  // A leg that stood only because its outing qualified keeps that support only while the outing,
  // with every decided boundary in it, still qualifies (Codex r2/r3 on #461).
  const outing = leg.outingStayIds?.map((id) => stayWithDecidedBounds(id, decided, segments));
  const outingLeg = Boolean(outing && outing.every((stay): stay is StaySegment => stay != null) &&
    outingQualifies(outing, acceptedEvidence, config, options.processingAt, places));
  if (!decided.has(leg.fromStaySegmentId) && !decided.has(leg.toStaySegmentId) && (!leg.outingStayIds || outingLeg)) return [leg];
  const from = stayWithDecidedBounds(leg.fromStaySegmentId, decided, segments);
  const to = stayWithDecidedBounds(leg.toStaySegmentId, decided, segments);
  if (!from?.stoppedAt || !to) return [];
  // A trip a correction joined or re-pointed is the person's: derivation would give it another identity and lose
  // it, so it keeps its own, between the decided ends, with its legs clipped to them (Codex r5 on #603).
  if (leg.shapedByCorrection) return [withinDecidedEnds(leg, from.stoppedAt, to.startedAt)].filter((trip): trip is CommuteSegment => trip != null);
  // A rebuilt journey gets legs over its new times (location v4 step 6).
  return withTripLegs(deriveCommutes([from, to], acceptedEvidence, config, options.processingAt,
    { ...places, ...(outingLeg ? { outingLeg: (fromId: string, toId: string) => fromId === leg.fromStaySegmentId && toId === leg.toStaySegmentId } : {}) })
    // Two stays make one trip at most: this one, whose ID may name them as they were before `withDistinctSegmentIds`.
    .map((rebuilt) => ({ ...rebuilt, clientSegmentId: leg.clientSegmentId })), acceptedEvidence, config, options.processingAt, undefined, broadReadingTimes)
    .map((rebuilt) => withinEngineEligibility(rebuilt, leg));
}

/** A corrected trip between the decided ends it now has, its legs clipped to them; none once nothing is left. */
export function withinDecidedEnds(trip: CommuteSegment, fromStoppedAt: string, toStartedAt: string): CommuteSegment | null {
  const startMs = Math.max(Date.parse(trip.startedAt), Date.parse(fromStoppedAt));
  const stopMs = Math.min(Date.parse(trip.stoppedAt), Date.parse(toStartedAt));
  if (!(stopMs > startMs)) return null;
  const legs = (trip.tripLegs ?? []).flatMap((leg) => {
    const from = Math.max(startMs, Date.parse(leg.startedAt));
    const to = Math.min(stopMs, Date.parse(leg.stoppedAt));
    return to > from ? [{ ...leg, startedAt: new Date(from).toISOString(), stoppedAt: new Date(to).toISOString() }] : [];
  });
  return {
    ...trip,
    startedAt: new Date(startMs).toISOString(),
    stoppedAt: new Date(stopMs).toISOString(),
    gapDurationSeconds: Math.round((stopMs - startMs) / 1_000),
    ...(trip.tripLegs ? { tripLegs: legs } : {})
  };
}

/**
 * Re-derivation lacks the engine's whole-run context (inferred boundaries, the
 * location-only timing it saw), so a re-derived journey is never more
 * confident than the engine judged it and keeps its Motion & Fitness flags:
 * moving a decided boundary can never make a journey more eligible.
 */
export function withinEngineEligibility(rebuilt: CommuteSegment, engine: CommuteSegment): CommuteSegment {
  const order: CommuteSegment["confidence"][] = ["low", "medium", "medium_high", "high"];
  return {
    ...rebuilt,
    confidence: order.indexOf(rebuilt.confidence) <= order.indexOf(engine.confidence) ? rebuilt.confidence : engine.confidence,
    ...(rebuilt.motionSupported || engine.motionSupported ? { motionSupported: true as const } : {}),
    ...(rebuilt.motionTimed || engine.motionTimed ? { motionTimed: true as const } : {})
  };
}

async function supersedeMissingSegments(
  client: pg.PoolClient,
  session: RequestSession,
  options: Pick<LocationReplayOptions, "deviceId" | "algorithmVersion" | "processingAt" | "persistenceProfile" | "semanticChanges" | "autoLogReconciliation">,
  stayClientIds: string[],
  commuteClientIds: string[],
  autoLogLocked: ReadonlySet<string>,
  autoLogTiming: ReturnType<typeof autoLogStayTiming>
): Promise<AutoLogOrphan[]> {
  // Before the generic supersession below, which leaves decided rows (an auto-logged visit has an
  // event and no Review) untouched.
  const autoLog = options.autoLogReconciliation
    ? await retireAutoLoggedMissingStays(client, session, { ...options, reconciliation: options.autoLogReconciliation }, stayClientIds, autoLogLocked, autoLogTiming, commuteClientIds)
    : [];
  await retireOpenReviewsForMissingSegments(
    client,
    session,
    options,
    stayClientIds,
    commuteClientIds
  );
  await client.query(
    `update stay_segments set status = 'superseded', updated_at = now()
     where workspace_id = $1 and user_id = $2 and device_id = $3 and algorithm_version = $4
       and continuity_status <> 'manual'
       and status in ('candidate', 'open', 'closed', 'finalised')
       and not (client_segment_id = any($5::text[]))
       and (created_from_event_id is null or exists (
         select 1 from review_items ri
         where ri.workspace_id = $1 and ri.user_id = $2 and ri.location_segment_id = stay_segments.id
           and ri.status = 'ignored' and ri.ignored_scope = '${SUPERSEDED_REVIEW_SCOPE}'))`,
    [session.workspaceId, session.userId, options.deviceId, options.algorithmVersion, stayClientIds]
  );
  await client.query(
    `update commute_segments set status = 'superseded', updated_at = now()
     where workspace_id = $1 and user_id = $2 and device_id = $3 and algorithm_version = $4
       and continuity_status <> 'manual'
       and status in ('candidate', 'open', 'closed', 'finalised')
       and not (client_segment_id = any($5::text[]))
       and (created_from_event_id is null or exists (
         select 1 from review_items ri
         where ri.workspace_id = $1 and ri.user_id = $2 and ri.location_segment_id = commute_segments.id
           and ri.status = 'ignored' and ri.ignored_scope = '${SUPERSEDED_REVIEW_SCOPE}'))`,
    [session.workspaceId, session.userId, options.deviceId, options.algorithmVersion, commuteClientIds]
  );
  return autoLog;
}

async function retireOpenReviewsForMissingSegments(
  client: pg.PoolClient,
  session: RequestSession,
  options: Pick<LocationReplayOptions, "deviceId" | "algorithmVersion" | "processingAt" | "persistenceProfile" | "semanticChanges">,
  stayClientIds: string[],
  commuteClientIds: string[]
) {
  // Preserve the OR provenance test, but evaluate eligible evidence once on
  // the selected path. The array InitPlan avoids a badly estimated nested
  // loop that repeatedly scans all owner evidence for each lineage row.
  const scalabilityProfile = options.persistenceProfile === LOCATION_REPLAY_SCALABILITY_PROFILE;
  const eligibleLineage = scalabilityProfile ? `with eligible_lineage as materialized (
    select lse.stay_segment_id, lse.commute_segment_id
    from location_segment_evidence lse
    where lse.workspace_id = $1 and lse.user_id = $2
      and lse.evidence_id = any(array(
        select le.id from location_evidence le
        where le.workspace_id = $1 and le.user_id = $2
          and le.accepted = true and le.device_id = $3 and le.algorithm_version = $4
          and le.expires_at > $7::timestamptz
      ))
  ) ` : "";
  const eligibleProvenance = (predicate: string, owner: string) => `exists (
         select 1
         from location_segment_evidence lse
         join location_evidence le
           on le.id = lse.evidence_id
          and le.workspace_id = lse.workspace_id and le.user_id = lse.user_id
         where ${owner}
           and (${predicate})
           and le.accepted = true and le.device_id = $3 and le.algorithm_version = $4
           and le.expires_at > $7::timestamptz
       )`;
  const lineageOwner = "lse.workspace_id = ri.workspace_id and lse.user_id = ri.user_id";
  const segmentProvenance = scalabilityProfile
    ? `exists (select 1 from eligible_lineage lse
        where lse.stay_segment_id = st.id or lse.commute_segment_id = cs.id)`
    : eligibleProvenance("lse.stay_segment_id = st.id or lse.commute_segment_id = cs.id", lineageOwner);
  // A journey only Motion & Fitness showed has no lineage (motion never joins
  // it): its retained provenance is its two endpoint stays' evidence.
  const endpointProvenance = (column: "from_stay_segment_id" | "to_stay_segment_id") => scalabilityProfile
    ? `exists (select 1 from eligible_lineage lse where lse.stay_segment_id = cs.${column})`
    : eligibleProvenance(`lse.stay_segment_id = cs.${column}`, lineageOwner);
  const provenancePredicate = `(${segmentProvenance} or (cs.id is not null and cs.metadata ? 'motionSupported'
    and ${endpointProvenance("from_stay_segment_id")} and ${endpointProvenance("to_stay_segment_id")}))`;
  const stale = await client.query<{ reviewId: string; eventId: string }>(
    `${eligibleLineage}select ri.id as "reviewId", ri.event_id as "eventId"
     from review_items ri
     left join stay_segments st
       on st.id = ri.location_segment_id
      and st.workspace_id = ri.workspace_id and st.user_id = ri.user_id
     left join commute_segments cs
       on cs.id = ri.location_segment_id
      and cs.workspace_id = ri.workspace_id and cs.user_id = ri.user_id
     where ri.workspace_id = $1 and ri.user_id = $2 and ri.status = 'open'
       and coalesce(st.continuity_status, cs.continuity_status) <> 'manual'
       and coalesce(st.started_at, cs.started_at) >= $7::timestamptz - ($8::int * interval '1 day')
       and coalesce(st.device_id, cs.device_id) = $3
       and coalesce(st.algorithm_version, cs.algorithm_version) = $4
       and (
         (st.id is not null and not (st.client_segment_id = any($5::text[])))
         or
         (cs.id is not null and not (cs.client_segment_id = any($6::text[])))
       )
       and ${provenancePredicate}
     for update of ri`,
    [
      session.workspaceId,
      session.userId,
      options.deviceId,
      options.algorithmVersion,
      stayClientIds,
      commuteClientIds,
      options.processingAt,
      LOCATION_ENGINE_V2_CONFIG.rawEvidenceRetentionDays
    ]
  );
  if (stale.rows.length === 0) return;
  const reviewIds = stale.rows.map((row) => row.reviewId);
  const eventIds = stale.rows.map((row) => row.eventId);
  // Only rows just identified as obsolete *open* proposals are retired here.
  // Explicitly mark derived snapshots superseded so their retirement is not a user decision.
  for (const table of ["stay_segments", "commute_segments"] as const) {
    await client.query(`update ${table} set status = 'superseded', updated_at = now()
      where workspace_id = $1 and user_id = $2 and created_from_event_id = any($3::uuid[])
        and continuity_status <> 'manual'`, [session.workspaceId, session.userId, eventIds]);
  }
  // `ignored_scope = 'superseded'` marks replay's own retirement, never a user
  // decision (users ignore 'once' or by 'source'): if the segment returns, its
  // row stays mutable and emission reopens this Review (reopenSupersededReviews).
  const retired = await client.query(
    `update review_items
     set status = 'ignored', resolved_at = now(), ignored_scope = '${SUPERSEDED_REVIEW_SCOPE}',
         notes = concat_ws(' ', nullif(notes, ''), 'Superseded by corrected location evidence replay.')
     where workspace_id = $1 and user_id = $2 and id = any($3::uuid[]) and status = 'open'`,
    [session.workspaceId, session.userId, reviewIds]
  );
  // A retired suggestion leaves Review (and lowers its count): the app must reload.
  if (options.semanticChanges) options.semanticChanges.count += retired.rowCount ?? 0;
  await client.query(
    `update activity_events set review_status = 'ignored'
     where workspace_id = $1 and user_id = $2 and id = any($3::uuid[])
       and review_status = 'needs_review'`,
    [session.workspaceId, session.userId, eventIds]
  );
}

// At most 5,750 parameters per write and 250 IDs per locking read. Every chunk
// remains under the original advisory lock, checked-out client and deadline.
export const LOCATION_SEGMENT_PERSIST_CHUNK_SIZE = 250;
/** Two segments further apart than this are not one segment whose times moved. */
const SAME_SEGMENT_MAX_GAP_MS = 24 * 60 * 60_000;
const SEGMENT_ID_ALTERNATIVES = 4;

/**
 * A segment's ID is a short hash of its first and last readings, so two unrelated ones can share it. One whose ID
 * already belongs to a segment (or a decision) from another time takes the next free alternative, the same one each
 * replay, instead of standing for the old one; every other ID, and what was decided about it, stays as it was.
 * Within a day of each other they are taken for the same one, whose times may have moved: two visits that close on
 * one phone share a 32-bit ID about once in 100,000 years.
 */
export async function withDistinctSegmentIds<T extends Pick<LocationEngineOutput, "segmentUpserts" | "openTrip">>(
  client: pg.PoolClient, session: RequestSession, deviceId: string, output: T
): Promise<T> {
  if (!output.segmentUpserts.length) return output;
  const alternatives = (id: string) => Array.from({ length: SEGMENT_ID_ALTERNATIVES }, (_, index) => index ? `${id}_${index + 1}` : id);
  // A trip's legs take its place when it can't be kept, so their IDs are theirs alone too.
  const tripOfLeg = new Map<LocationSegment, LocationSegment>(output.segmentUpserts.flatMap((segment) =>
    segment.kind === "commute" ? (segment.legs ?? []).map((leg) => [leg, segment] as const) : []));
  const candidates = [...new Set([...output.segmentUpserts, ...tripOfLeg.keys()].flatMap((segment) => alternatives(segment.clientSegmentId)))];
  const { rows } = await client.query<{ id: string; startedAt: Date | string; stoppedAt: Date | string }>(
    `/* segment ids in use */
     select client_segment_id as id, started_at as "startedAt", coalesce(stopped_at, started_at) as "stoppedAt" from stay_segments
      where workspace_id = $1 and user_id = $2 and device_id = $3 and client_segment_id = any($4::text[])
     union all
     select client_segment_id, started_at, coalesce(stopped_at, started_at) from commute_segments
      where workspace_id = $1 and user_id = $2 and device_id = $3 and client_segment_id = any($4::text[])
     union all
     select substr(client_event_id, 18), occurred_at, occurred_at from activity_events
      where workspace_id = $1 and user_id = $2 and client_event_id = any($5::text[])`,
    [session.workspaceId, session.userId, deviceId, candidates, candidates.map((id) => `location-segment:${id}`)]);
  const uses = new Map<string, Array<{ from: number; to: number }>>();
  for (const row of rows) {
    const use = { from: new Date(row.startedAt).getTime(), to: new Date(row.stoppedAt).getTime() };
    uses.set(row.id, [...uses.get(row.id) ?? [], use]);
  }
  const renamed = new Map<LocationSegment, string>();
  const taken = new Set<string>();
  for (const segment of [...output.segmentUpserts, ...tripOfLeg.keys()]) {
    const from = Date.parse(segment.startedAt);
    const to = Date.parse(segment.stoppedAt ?? segment.startedAt);
    const isThis = (use: { from: number; to: number }) =>
      from - use.to <= SAME_SEGMENT_MAX_GAP_MS && use.from - to <= SAME_SEGMENT_MAX_GAP_MS;
    // A leg may share its own trip's ID, as it always could: only one of them is ever kept.
    const trip = tripOfLeg.get(segment);
    const tripId = trip && (renamed.get(trip) ?? trip.clientSegmentId);
    const free = alternatives(segment.clientSegmentId).filter((id) => !taken.has(id) || id === tripId);
    const id = free.find((candidate) => uses.get(candidate)?.some(isThis)) ?? free.find((candidate) => !uses.has(candidate));
    if (!id) throw new Error("No free location segment ID is left.");
    taken.add(id);
    if (id !== segment.clientSegmentId) renamed.set(segment, id);
  }
  if (!renamed.size) return output;
  // A trip and the journey in progress name their stays: the one with that ID nearest their own end of it.
  const stayId = (id: string, at: string) => {
    const [nearest] = output.segmentUpserts
      .filter((segment) => segment.kind === "stay" && segment.clientSegmentId === id)
      .sort((left, right) => distanceFrom(left, at) - distanceFrom(right, at));
    return (nearest && renamed.get(nearest)) ?? id;
  };
  // Its stops, its outing and the trips it would fall back to name them too.
  const withStayIds = (trip: CommuteSegment): CommuteSegment => ({
    ...trip,
    clientSegmentId: renamed.get(trip) ?? trip.clientSegmentId,
    fromStaySegmentId: stayId(trip.fromStaySegmentId, trip.startedAt),
    toStaySegmentId: stayId(trip.toStaySegmentId, trip.stoppedAt),
    ...(trip.stops && { stops: trip.stops.map((stop) => ({ ...stop, staySegmentId: stayId(stop.staySegmentId, stop.startedAt) })) }),
    ...(trip.outingStayIds && { outingStayIds: trip.outingStayIds.map((id) => stayId(id, trip.startedAt)) }),
    ...(trip.legs && { legs: trip.legs.map(withStayIds) })
  });
  return {
    ...output,
    segmentUpserts: output.segmentUpserts.map((segment) => segment.kind === "stay"
      ? { ...segment, clientSegmentId: renamed.get(segment) ?? segment.clientSegmentId } : withStayIds(segment)),
    ...(output.openTrip && {
      openTrip: { ...output.openTrip, fromStaySegmentId: stayId(output.openTrip.fromStaySegmentId, output.openTrip.startedAt) }
    })
  };
}

function distanceFrom(segment: LocationSegment, at: string) {
  const instant = Date.parse(at);
  return Math.max(Date.parse(segment.startedAt) - instant, instant - Date.parse(segment.stoppedAt ?? segment.startedAt), 0);
}

function* segmentChunks<T>(items: T[]) {
  for (let offset = 0; offset < items.length; offset += LOCATION_SEGMENT_PERSIST_CHUNK_SIZE) {
    yield items.slice(offset, offset + LOCATION_SEGMENT_PERSIST_CHUNK_SIZE);
  }
}
async function lockAndPartitionSegments<T extends {clientSegmentId: string}>(
  client: pg.PoolClient, session: RequestSession, deviceId: string,
  table: "stay_segments" | "commute_segments", segments: T[], protectedSegmentIds: Set<string>,
  autoLogReconciliation?: AutoLogReconciliation
) {
  const ordered = [...segments].sort((a, b) => a.clientSegmentId < b.clientSegmentId ? -1 : a.clientSegmentId > b.clientSegmentId ? 1 : 0);
  const ids = new Map<string, string>();
  // Lock all matching existing rows before writing this segment kind. The table
  // identifier is a local closed union, never supplied by a request.
  for (const chunk of segmentChunks(ordered)) {
    const existing = await client.query<ExistingSegment>(
      `select id, client_segment_id as "clientSegmentId", continuity_status as "continuityStatus",
              created_from_event_id is not null and not exists (
                select 1 from review_items
                where workspace_id = $1 and user_id = $2
                  and location_segment_id = ${table}.id and ${reviewLeavesSegmentToReplay("review_items")}
              ) and not ${autoLoggedUneditedSql(table, autoLogReconciliation, table)} as "preservesManualCorrection"
       from ${table}
       where workspace_id = $1 and user_id = $2 and device_id = $3 and client_segment_id = any($4::text[])
       order by client_segment_id
       for update`,
      [session.workspaceId, session.userId, deviceId, chunk.map(segment => segment.clientSegmentId)]);
    for (const row of existing.rows) {
      if (row.continuityStatus === "manual" || row.preservesManualCorrection) {
        ids.set(row.clientSegmentId, row.id);
        protectedSegmentIds.add(row.id);
      }
    }
  }
  return {ids, mutable: ordered.filter(segment => !ids.has(segment.clientSegmentId))};
}

async function persistStays(
  client: pg.PoolClient,
  session: RequestSession,
  deviceId: string,
  segments: StaySegment[],
  protectedSegmentIds: Set<string>,
  replayedAt: string,
  autoLogReconciliation?: AutoLogReconciliation
): Promise<Map<string, string>> {
  const {ids, mutable} = await lockAndPartitionSegments(client, session, deviceId, "stay_segments", segments, protectedSegmentIds, autoLogReconciliation);
  for (const chunk of segmentChunks(mutable)) {
    const parameters = chunk.flatMap(segment => [
      session.workspaceId,
      session.userId,
      deviceId,
      segment.clientSegmentId,
      segment.algorithmVersion,
      segment.status,
      segment.placeId ?? null,
      segment.learnedPlaceId ?? null,
      segment.startedAt,
      segment.stoppedAt ?? null,
      segment.startLowerBoundAt ?? null,
      segment.startUpperBoundAt ?? null,
      segment.stopLowerBoundAt ?? null,
      segment.stopUpperBoundAt ?? null,
      segment.centreLatitude ?? null,
      segment.centreLongitude ?? null,
      segment.radiusMeters ?? null,
      segment.sampleCount,
      segment.continuityStatus,
      segment.confidence,
      JSON.stringify({
        placeMatchKind: segment.placeMatchKind,
        candidatePlaceIds: segment.candidatePlaceIds,
        ...(segment.approximateArrival ? { approximateArrival: true } : {}),
        ...(segment.formation ? { formation: segment.formation } : {}),
        // Motion & Fitness moved the end: keep the location-only end for rebuilds.
        ...(segment.locationOnlyStoppedAt ? { locationOnlyStoppedAt: segment.locationOnlyStoppedAt } : {}),
        // The person corrected its place or times, and the engine span those corrections are tied to (location v4 step 11).
        ...(segment.setByYou ? { setByYou: true } : {}),
        ...(segment.placeSetByYou ? { placeSetByYou: true } : {}),
        ...(segment.correctionSpan ? { correctionSpan: segment.correctionSpan } : {})
      })
    ]);
    // Trusted SQL template; only parameter positions vary with the bounded row index.
    const values = chunk.map((_, index) => `(
       $1, $2, $3, $4, $5, $6, 'location_v2', $7, $8, $9, $10,
       $11, $12, $13, $14,
       case when $15::double precision is null or $16::double precision is null then null
            else ST_SetSRID(ST_MakePoint($16, $15), 4326)::geography end,
       $17, $18, $19, $20, $18, 'needs_review', $20, $20, $21::jsonb, now()
     )`.replace(/\$(\d+)/g, (_, position) => `$${index * 21 + Number(position)}`));
    const result = await client.query<{id: string; clientSegmentId: string}>(
      `insert into stay_segments (
       workspace_id, user_id, device_id, client_segment_id, algorithm_version,
       status, source, place_id, learned_place_id, started_at, stopped_at,
       start_lower_bound_at, start_upper_bound_at, stop_lower_bound_at, stop_upper_bound_at,
       centre, radius_m, sample_count, continuity_status, confidence, raw_sample_count,
       review_status, arrival_confidence, departure_confidence, metadata, updated_at
     ) values ${values.join(", ")}
     on conflict (workspace_id, user_id, device_id, client_segment_id)
       where device_id is not null and client_segment_id is not null
     do update set
       status = excluded.status,
       place_id = excluded.place_id,
       learned_place_id = excluded.learned_place_id,
       started_at = excluded.started_at,
       stopped_at = excluded.stopped_at,
       start_lower_bound_at = excluded.start_lower_bound_at,
       start_upper_bound_at = excluded.start_upper_bound_at,
       stop_lower_bound_at = excluded.stop_lower_bound_at,
       stop_upper_bound_at = excluded.stop_upper_bound_at,
       centre = excluded.centre,
       radius_m = excluded.radius_m,
       sample_count = excluded.sample_count,
       raw_sample_count = excluded.raw_sample_count,
       continuity_status = excluded.continuity_status,
       confidence = excluded.confidence,
       -- A newer replay's journey in progress (location v4 step 5) survives an older replay's rewrite.
       metadata = excluded.metadata || case
         when stay_segments.metadata ? 'openTrip'
          and (stay_segments.metadata -> 'openTrip' ->> 'asOf')::timestamptz > $${chunk.length * 21 + 1}::timestamptz
         then jsonb_build_object('openTrip', stay_segments.metadata -> 'openTrip') else '{}'::jsonb end,
       updated_at = now()
     returning id, client_segment_id as "clientSegmentId"`, [...parameters, replayedAt]);
    for (const row of result.rows) ids.set(row.clientSegmentId, row.id);
  }
  return ids;
}

/** What Today shows for the device now: the newest stamped journey ("stay id:start"), or null for none or a stamp alone. */
export async function shownOpenTrip(client: pg.PoolClient, session: RequestSession, deviceId: string, replayedAt: string) {
  const since = new Date(Date.parse(replayedAt) - OPEN_TRIP_ORIGIN_LOOKBACK_MS).toISOString();
  const current = (await client.query<{ id: string; trip: Record<string, unknown> }>(
    `select id, metadata -> 'openTrip' as "trip" from stay_segments
      where workspace_id = $1 and user_id = $2 and device_id = $3 and started_at >= $4::timestamptz and metadata ? 'openTrip'
      order by (metadata -> 'openTrip' ->> 'asOf')::timestamptz desc nulls last
      limit 1`,
    [session.workspaceId, session.userId, deviceId, since])).rows[0];
  return current && typeof current.trip?.startedAt === "string" ? `${current.id}:${current.trip.startedAt}` : null;
}

/**
 * The engine's journey in progress derived again against its origin's persisted (decided) end, with the
 * run's journeys (and the legs a trip replaced) so a journey through a short stop keeps its origin; null
 * when it no longer qualifies or would start from another stay.
 */
export function openTripAgainstDecidedOrigin(
  output: Pick<LocationEngineOutput, "segmentUpserts" | "acceptedEvidence" | "openTrip" | "broadReadingTimes">,
  persistedStoppedAt: string,
  config: typeof LOCATION_ENGINE_V2_CONFIG,
  processingAt: string
) {
  const stays = output.segmentUpserts.filter((segment): segment is StaySegment => segment.kind === "stay");
  const origin = stays.find((stay) => stay.clientSegmentId === output.openTrip?.fromStaySegmentId);
  if (!origin) return null;
  const decided = stays.map((stay) => stay === origin
    ? { ...stay, stoppedAt: persistedStoppedAt, locationOnlyStoppedAt: undefined, stopLowerBoundAt: null, stopUpperBoundAt: null } : stay);
  const journeys = output.segmentUpserts.filter((segment): segment is CommuteSegment => segment.kind === "commute")
    .flatMap((journey) => [journey, ...(journey.legs ?? [])]);
  // With its legs so far (location v4 step 6).
  const rebuilt = openTripWithLegs(deriveOpenTrip(decided, output.acceptedEvidence, config, processingAt, journeys),
    output.acceptedEvidence, config, processingAt, undefined, output.broadReadingTimes);
  return rebuilt?.fromStaySegmentId === origin.clientSegmentId ? rebuilt : null;
}

/**
 * The journey in progress (location v4 step 5) lives only under its origin stay's `openTrip` metadata
 * key: never a commute row, so nothing logs, reviews or reports it. Times, counts, metres and the mode
 * only; never coordinates. Each replay stamps the key with its own time (`asOf`), and a replay with no
 * journey leaves a stamp alone (a tombstone on the device's latest stay), so a replay older than the
 * stored stamp changes nothing. Only stays begun within `OPEN_TRIP_ORIGIN_LOOKBACK_MS` are read.
 *
 * When the origin's persisted end differs from the engine's (a decided stay keeps its boundary), the
 * journey is derived again against the persisted end (`rederive`); a persisted origin still open holds
 * none. Returns whether what the app shows changed from `shownBefore` (read with `shownOpenTrip` before
 * the replay touched any stay): a journey appeared, went, or moved its start, for the refresh signal.
 */
export async function persistOpenTrip(client: pg.PoolClient, session: RequestSession, deviceId: string,
  openTrip: OpenTrip | null, stayIds: Map<string, string>, replayedAt: string, shownBefore: string | null,
  origin: { engineStoppedAt: string | null; rederive: (persistedStoppedAt: string) => OpenTrip | null } | null = null) {
  const since = new Date(Date.parse(replayedAt) - OPEN_TRIP_ORIGIN_LOOKBACK_MS).toISOString();
  const current = (await client.query<{ id: string; trip: Record<string, unknown> }>(
    `select id, metadata -> 'openTrip' as "trip" from stay_segments
      where workspace_id = $1 and user_id = $2 and device_id = $3 and started_at >= $4::timestamptz and metadata ? 'openTrip'
      order by (metadata -> 'openTrip' ->> 'asOf')::timestamptz desc nulls last
      limit 1`,
    [session.workspaceId, session.userId, deviceId, since])).rows[0];
  const currentAsOf = typeof current?.trip?.asOf === "string" ? Date.parse(current.trip.asOf) : NaN;
  if (Number.isFinite(currentAsOf) && currentAsOf > Date.parse(replayedAt)) return false;

  let trip = openTrip;
  const originId = trip ? stayIds.get(trip.fromStaySegmentId) ?? null : null;
  if (trip && !originId) trip = null;
  if (trip && originId) {
    const persisted = (await client.query<{ stoppedAt: Date | null }>(
      `select stopped_at as "stoppedAt" from stay_segments where workspace_id = $1 and user_id = $2 and id = $3::uuid`,
      [session.workspaceId, session.userId, originId])).rows[0];
    const persistedStoppedAt = persisted?.stoppedAt ? new Date(persisted.stoppedAt).toISOString() : null;
    if (!persistedStoppedAt) trip = null;
    else if (origin && persistedStoppedAt !== (origin.engineStoppedAt ? new Date(origin.engineStoppedAt).toISOString() : null)) {
      trip = origin.rederive(persistedStoppedAt);
    }
  }
  await client.query(
    `update stay_segments set metadata = metadata - 'openTrip', updated_at = now()
      where workspace_id = $1 and user_id = $2 and device_id = $3 and started_at >= $4::timestamptz and metadata ? 'openTrip'`,
    [session.workspaceId, session.userId, deviceId, since]);
  if (trip && originId) {
    const stored = {
      asOf: replayedAt,
      startedAt: trip.startedAt,
      lastObservedAt: trip.lastObservedAt,
      routeSampleCount: trip.routeSampleCount,
      routeDistanceMeters: trip.routeDistanceMeters,
      ...(trip.travelMode ? { travelMode: trip.travelMode } : {}),
      // Legs so far (location v4 step 6): times, mode, confidence and metres only.
      ...(trip.tripLegs?.length ? { legs: trip.tripLegs } : {})
    };
    await client.query(
      `update stay_segments set metadata = jsonb_set(metadata, '{openTrip}', $4::jsonb), updated_at = now()
        where workspace_id = $1 and user_id = $2 and id = $3::uuid`,
      [session.workspaceId, session.userId, originId, JSON.stringify(stored)]);
    return shownBefore !== `${originId}:${trip.startedAt}`;
  }
  // No journey: the stamp stays on the device's latest stay, so an older replay cannot bring one back.
  await client.query(
    `update stay_segments set metadata = jsonb_set(metadata, '{openTrip}', $4::jsonb), updated_at = now()
      where id = (select id from stay_segments
                   where workspace_id = $1 and user_id = $2 and device_id = $3 and started_at >= $5::timestamptz
                   order by started_at desc, id desc limit 1)`,
    [session.workspaceId, session.userId, deviceId, JSON.stringify({ asOf: replayedAt }), since]);
  return shownBefore !== null;
}

async function persistCommutes(
  client: pg.PoolClient,
  session: RequestSession,
  deviceId: string,
  segments: (CommuteSegment & { fromStayId: string; toStayId: string })[],
  protectedSegmentIds: Set<string>,
  autoLogReconciliation?: AutoLogReconciliation
): Promise<Map<string, string>> {
  const {ids, mutable} = await lockAndPartitionSegments(client, session, deviceId, "commute_segments", segments, protectedSegmentIds, autoLogReconciliation);
  for (const chunk of segmentChunks(mutable)) {
    const parameters = chunk.flatMap(segment => [
      session.workspaceId,
      session.userId,
      deviceId,
      segment.clientSegmentId,
      segment.algorithmVersion,
      segment.status,
      segment.startedAt,
      segment.stoppedAt,
      segment.startLowerBoundAt ?? null,
      segment.startUpperBoundAt ?? null,
      segment.stopLowerBoundAt ?? null,
      segment.stopUpperBoundAt ?? null,
      segment.fromStayId,
      segment.toStayId,
      segment.fromPlaceId ?? null,
      segment.toPlaceId ?? null,
      segment.routeDistanceMeters ?? null,
      segment.straightLineDistanceMeters ?? null,
      segment.routeSampleCount,
      segment.maximumObservationGapSeconds,
      segment.continuityStatus,
      segment.confidence,
      JSON.stringify({
        qualificationReason: segment.qualificationReason ?? null,
        // Coordinate-free: times, bounds, the stop's own stay ID and candidate place IDs.
        ...(segment.stops?.length ? { stops: segment.stops } : {}),
        // From Motion & Fitness: how it was travelled, and whether motion alone showed the movement.
        ...(segment.travelMode ? { travelMode: segment.travelMode } : {}),
        // Legs (location v4 step 6, design §14 metadata.legs): times, mode, confidence and metres only.
        ...(segment.tripLegs?.length ? { legs: segment.tripLegs } : {}),
        ...(segment.motionSupported ? { motionSupported: true } : {}),
        ...(segment.motionTimed ? { motionTimed: true } : {}),
        ...(segment.setByYou ? { setByYou: true } : {}),
        ...(segment.correctionSpan ? { correctionSpan: segment.correctionSpan } : {})
      })
    ]);
    // Trusted SQL template; only parameter positions vary with the bounded row index.
    const values = chunk.map((_, index) => `(
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
       $17, $18, $19, $20, $21, $22, $23::jsonb, now()
     )`.replace(/\$(\d+)/g, (_, position) => `$${index * 23 + Number(position)}`));
    const result = await client.query<{id: string; clientSegmentId: string}>(
      `insert into commute_segments (
       workspace_id, user_id, device_id, client_segment_id, algorithm_version, status,
       started_at, stopped_at,
       start_lower_bound_at, start_upper_bound_at, stop_lower_bound_at, stop_upper_bound_at,
       from_stay_segment_id, to_stay_segment_id,
       from_place_id, to_place_id, route_distance_m, straight_line_distance_m,
       route_sample_count, max_gap_seconds, continuity_status, confidence, metadata, updated_at
     ) values ${values.join(", ")}
     on conflict (workspace_id, user_id, device_id, client_segment_id)
     do update set
       status = excluded.status,
       started_at = excluded.started_at,
       stopped_at = excluded.stopped_at,
       start_lower_bound_at = excluded.start_lower_bound_at,
       start_upper_bound_at = excluded.start_upper_bound_at,
       stop_lower_bound_at = excluded.stop_lower_bound_at,
       stop_upper_bound_at = excluded.stop_upper_bound_at,
       from_stay_segment_id = excluded.from_stay_segment_id,
       to_stay_segment_id = excluded.to_stay_segment_id,
       from_place_id = excluded.from_place_id,
       to_place_id = excluded.to_place_id,
       route_distance_m = excluded.route_distance_m,
       straight_line_distance_m = excluded.straight_line_distance_m,
       route_sample_count = excluded.route_sample_count,
       max_gap_seconds = excluded.max_gap_seconds,
       continuity_status = excluded.continuity_status,
       confidence = excluded.confidence,
       metadata = excluded.metadata,
       updated_at = now()
     returning id, client_segment_id as "clientSegmentId"`, parameters);
    for (const row of result.rows) ids.set(row.clientSegmentId, row.id);
  }
  return ids;
}

export const LOCATION_LINEAGE_INSERT_CHUNK_SIZE = 250;

type LineageInsertRow = {
  evidence_id: string;
  stay_segment_id: string | null;
  commute_segment_id: string | null;
  sequence_index: number;
  role: "inside" | "route";
  ordinal: number;
};

function* intendedLineageRows(
  segments: LocationSegment[],
  evidenceIds: Map<string, string>,
  stayIds: Map<string, string>,
  commuteIds: Map<string, string>,
  protectedSegmentIds: Set<string>
): Generator<LineageInsertRow> {
  let ordinal = 0;
  for (const segment of segments) {
    const segmentId = segment.kind === "stay"
      ? stayIds.get(segment.clientSegmentId)
      : commuteIds.get(segment.clientSegmentId);
    if (!segmentId || protectedSegmentIds.has(segmentId)) continue;
    for (const [index, clientEvidenceId] of segment.evidenceIds.entries()) {
      const evidenceId = evidenceIds.get(clientEvidenceId);
      if (!evidenceId) continue;
      yield {
        evidence_id: evidenceId,
        stay_segment_id: segment.kind === "stay" ? segmentId : null,
        commute_segment_id: segment.kind === "commute" ? segmentId : null,
        sequence_index: index,
        role: segment.kind === "stay" ? "inside" : "route",
        ordinal: ordinal++
      };
    }
  }
}

// Compare the complete ordered links for each mutable segment inside the owner replay
// transaction. Keep matching links in place, including their IDs and creation times.
async function unchangedLineageSegments(
  client: pg.PoolClient,
  session: RequestSession,
  ids: string[],
  intended: Iterable<LineageInsertRow>
) {
  const existing = await client.query<{ segmentId: string; digest: string }>(
    `select coalesce(stay_segment_id, commute_segment_id) as "segmentId",
            encode(sha256(convert_to(string_agg(
              concat_ws(':', sequence_index, evidence_id, role) || ',', ''
              order by sequence_index, evidence_id, role
            ), 'UTF8')), 'hex') as digest
     from location_segment_evidence
     where workspace_id = $1 and user_id = $2
       and (stay_segment_id = any($3::uuid[]) or commute_segment_id = any($3::uuid[]))
     group by 1`,
    [session.workspaceId, session.userId, ids]
  );
  if (!existing.rows.length) return new Set<string>();
  const hashes = new Map(existing.rows.map(({ segmentId }) => [segmentId, createHash("sha256")]));
  for (const row of intended) {
    const segmentId = (row.stay_segment_id ?? row.commute_segment_id)!;
    hashes.get(segmentId)?.update(`${row.sequence_index}:${row.evidence_id}:${row.role},`);
  }
  return new Set(existing.rows.flatMap(({ segmentId, digest }) =>
    hashes.get(segmentId)?.digest("hex") === digest ? [segmentId] : []
  ));
}

async function replaceEvidenceLinks(
  client: pg.PoolClient,
  session: RequestSession,
  segments: LocationSegment[],
  evidenceIds: Map<string, string>,
  stayIds: Map<string, string>,
  commuteIds: Map<string, string>,
  protectedSegmentIds: Set<string>,
  observation: LocationReplayOptions
) {
  const mutableIds = [...stayIds.values(), ...commuteIds.values()].filter(
    (segmentId) => !protectedSegmentIds.has(segmentId)
  );
  const scalable = observation.persistenceProfile === LOCATION_REPLAY_SCALABILITY_PROFILE;
  observeLocationTiming(observation, "lineage_deletion", "started");
  const unchanged = scalable && mutableIds.length
    ? await unchangedLineageSegments(client, session, mutableIds,
      intendedLineageRows(segments, evidenceIds, stayIds, commuteIds, protectedSegmentIds))
    : new Set<string>();
  const changedIds = mutableIds.filter((id) => !unchanged.has(id));
  if (changedIds.length > 0) {
    await client.query(
      `delete from location_segment_evidence
       where workspace_id = $1 and user_id = $2
         and (stay_segment_id = any($3::uuid[]) or commute_segment_id = any($3::uuid[]))`,
      [session.workspaceId, session.userId, changedIds]
    );
  }
  observeLocationTiming(observation, "lineage_deletion", "completed");
  observeLocationTiming(observation, "lineage_insertion", "started");
  if (scalable) {
    const retainedIds = new Set([...protectedSegmentIds, ...unchanged]);
    let lineageLinksIntended = 0;
    for (const row of intendedLineageRows(segments, evidenceIds, stayIds, commuteIds, retainedIds)) {
      if (row) lineageLinksIntended += 1;
    }
    observeLocationCount(observation, "lineageLinksIntended", lineageLinksIntended);
    await insertBoundedLineageLinks(
      client,
      session,
      segments,
      evidenceIds,
      stayIds,
      commuteIds,
      retainedIds,
      observation
    );
    observeLocationTiming(observation, "lineage_insertion", "completed");
    return;
  }
  // Measured lineage dominated driver calls. Bound memory and retain one transaction.
  const parameters: unknown[] = [];
  const rows: string[] = [];
  let lineageLinksPrepared = 0;
  let lineageChunksStarted = 0;
  let lineageChunksCompleted = 0;
  const flush = async () => {
    if (!rows.length) return;
    const chunkLinks = rows.length;
    lineageLinksPrepared += chunkLinks;
    lineageChunksStarted += 1;
    observeLocationCount(observation, "lineageLinksPrepared", lineageLinksPrepared);
    observeLocationCount(observation, "lineageChunksStarted", lineageChunksStarted);
    await client.query(
      `insert into location_segment_evidence (
         workspace_id, user_id, evidence_id, stay_segment_id, commute_segment_id, sequence_index, role
      ) values ${rows.join(", ")} on conflict do nothing`, parameters);
    lineageChunksCompleted += 1;
    observeLocationCount(observation, "lineageChunksCompleted", lineageChunksCompleted);
    parameters.length = 0;
    rows.length = 0;
  };
  for (const segment of segments) {
    const segmentId = segment.kind === "stay"
      ? stayIds.get(segment.clientSegmentId)
      : commuteIds.get(segment.clientSegmentId);
    if (!segmentId || protectedSegmentIds.has(segmentId)) continue;
    for (const [index, clientEvidenceId] of segment.evidenceIds.entries()) {
      const evidenceId = evidenceIds.get(clientEvidenceId);
      if (!evidenceId) continue;
      rows.push(`(${Array.from({length:7}, (_, column) => `$${parameters.length + column + 1}`).join(", ")})`);
      parameters.push(...[
          session.workspaceId,
          session.userId,
          evidenceId,
          segment.kind === "stay" ? segmentId : null,
          segment.kind === "commute" ? segmentId : null,
          index,
          segment.kind === "stay" ? "inside" : "route"
        ]);
      if (rows.length === LOCATION_LINEAGE_INSERT_CHUNK_SIZE) await flush();
    }
  }
  await flush();
  observeLocationTiming(observation, "lineage_insertion", "completed");
}

async function insertBoundedLineageLinks(
  client: pg.PoolClient,
  session: RequestSession,
  segments: LocationSegment[],
  evidenceIds: Map<string, string>,
  stayIds: Map<string, string>,
  commuteIds: Map<string, string>,
  protectedSegmentIds: Set<string>,
  observation: LocationReplayOptions
) {
  let lineageChunksStarted = 0;
  let lineageChunksCompleted = 0;
  let lineageLinksPrepared = 0;
  observeLocationCount(observation, "lineageLinksPrepared", lineageLinksPrepared);
  for (const batch of boundedJsonBatches(
    intendedLineageRows(segments, evidenceIds, stayIds, commuteIds, protectedSegmentIds),
    {
      operation: "lineage_links",
      maxItems: LOCATION_LINEAGE_INSERT_BATCH_SIZE,
      maxBytes: LOCATION_LINEAGE_INSERT_PAYLOAD_MAX_BYTES
    }
  )) {
    lineageLinksPrepared += batch.length;
    observeLocationCount(observation, "lineageLinksPrepared", lineageLinksPrepared);
    lineageChunksStarted += 1;
    observeLocationCount(observation, "lineageChunksStarted", lineageChunksStarted);
    await client.query(
      `insert into location_segment_evidence (
         workspace_id, user_id, evidence_id, stay_segment_id, commute_segment_id, sequence_index, role
       )
       select $1::uuid, $2::uuid, r.evidence_id, r.stay_segment_id, r.commute_segment_id,
              r.sequence_index, r.role
       from jsonb_to_recordset($3::jsonb) as r(
         evidence_id uuid,
         stay_segment_id uuid,
         commute_segment_id uuid,
         sequence_index integer,
         role text,
         ordinal integer
       )
       order by r.ordinal
       on conflict do nothing`,
      [session.workspaceId, session.userId, JSON.stringify(batch)]
    );
    lineageChunksCompleted += 1;
    observeLocationCount(observation, "lineageChunksCompleted", lineageChunksCompleted);
  }
}
