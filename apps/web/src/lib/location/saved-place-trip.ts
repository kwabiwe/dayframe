import { moveName, movePatternKey, nameBand, placeCircleKey, stayPatternKey, type CandidateActivity, type MoveEndpoint } from "@dayframe/shared";
import type pg from "pg";
import { z } from "zod";
import { ensureCommuteCategoryId, ensureTravelCategoryId } from "../automatic-category-service";
import { placeDisplayNameSql } from "../place-display";
import type { RequestSession } from "../session";
import { healthCoveredMoves } from "./health-coverage";
import { movesBlocked, optedOutMoves, tripAutoLogAllowed, tripAutoLogOptedInAt } from "./location-auto-moves";
import { hashedPatternKey, learnedNamesFor } from "./name-patterns";

const savedPlaceTripSchema = z.object({
  evidenceKind: z.literal("saved_place_trip"),
  fromPlaceId: z.uuid(),
  toPlaceId: z.uuid(),
  startedAt: z.iso.datetime(),
  stoppedAt: z.iso.datetime(),
  travelMode: z.enum(["automotive", "cycling", "walking", "running"]),
  timeZone: z.string().min(1).max(100),
  /** The circles the iPhone crossed (`placeCircleKey`); an older one leaves them out. */
  fromPlaceCircle: z.string().max(40).optional(),
  toPlaceCircle: z.string().max(40).optional()
});

export function savedPlaceTripPayload(payload: unknown) {
  const parsed = savedPlaceTripSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

type PlaceCircle = Parameters<typeof placeCircleKey>[0];
type SavedPlaceTripPayload = NonNullable<ReturnType<typeof savedPlaceTripPayload>>;

const ignored: CandidateActivity = {
  action: "record_only",
  reviewStatus: "confirmed",
  confidence: "low",
  title: "Getting around",
  reason: "Saved-place trip did not meet the automatic logging rules.",
  shouldClosePrevious: false
};

/** Called under the existing timer owner lock. The phone sends endpoints and a motion summary, never route coordinates. */
export async function resolveSavedPlaceTrip(
  client: pg.PoolClient,
  session: RequestSession,
  trip: SavedPlaceTripPayload | null,
  occurredAt: Date,
  clientEventId: string | undefined
) {
  const recordOnly = { candidate: ignored, description: null, metadata: {} };
  if (!trip || !clientEventId || trip.fromPlaceId === trip.toPlaceId) return recordOnly;
  const startedAt = Date.parse(trip.startedAt);
  const stoppedAt = Date.parse(trip.stoppedAt);
  const duration = stoppedAt - startedAt;
  if (startedAt !== occurredAt.getTime() || duration < 60_000 || duration > 90 * 60_000 ||
      stoppedAt > Date.now() + 60_000 || stoppedAt < Date.now() - 7 * 86_400_000) return recordOnly;
  if (!tripAutoLogAllowed(trip.startedAt, await tripAutoLogOptedInAt(client, session))) return recordOnly;

  const { rows: [places] } = await client.query<{
    fromCircle: PlaceCircle; toCircle: PlaceCircle;
    fromName: string; toName: string; fromRole: MoveEndpoint["role"]; toRole: MoveEndpoint["role"];
  }>(
    `select ${placeDisplayNameSql("origin")} as "fromName", ${placeDisplayNameSql("destination")} as "toName",
            origin.role as "fromRole", destination.role as "toRole",
            json_build_object('latitude', origin.latitude, 'longitude', origin.longitude, 'radiusMeters', origin.radius_meters) as "fromCircle",
            json_build_object('latitude', destination.latitude, 'longitude', destination.longitude, 'radiusMeters', destination.radius_meters) as "toCircle"
     from places origin
     join places destination on destination.workspace_id = origin.workspace_id and destination.id = $3
     where origin.workspace_id = $1 and origin.id = $2
       and origin.archived_at is null and destination.archived_at is null
       and (origin.role = 'home' or (origin.logging_enabled and coalesce(origin.visit_capture_opt_in, origin.auto_log)))
       and (destination.role = 'home' or (destination.logging_enabled and coalesce(destination.visit_capture_opt_in, destination.auto_log)))
       and origin.radius_meters <= 250 and destination.radius_meters <= 250
       and ST_Distance(
         ST_SetSRID(ST_MakePoint(origin.longitude, origin.latitude), 4326)::geography,
         ST_SetSRID(ST_MakePoint(destination.longitude, destination.latitude), 4326)::geography
       ) >
           greatest(150, origin.radius_meters + destination.radius_meters)
     for share of origin, destination`,
    [session.workspaceId, trip.fromPlaceId, trip.toPlaceId]
  );
  if (!places) return recordOnly;
  // Either place moved since the iPhone crossed it: the trip was between other spots.
  if ((trip.fromPlaceCircle && trip.fromPlaceCircle !== placeCircleKey(places.fromCircle)) ||
      (trip.toPlaceCircle && trip.toPlaceCircle !== placeCircleKey(places.toCircle))) return recordOnly;

  const key = movePatternKey({
    fromKey: stayPatternKey({ placeId: trip.fromPlaceId }),
    toKey: stayPatternKey({ placeId: trip.toPlaceId }),
    travelMode: trip.travelMode,
    roundTrip: false
  });
  const patterns = new Map(key ? [[clientEventId, {
    key: hashedPatternKey(session, key), band: nameBand(trip.startedAt, trip.timeZone)
  }]] : []);
  if ((await optedOutMoves(client, session, patterns, new Set([clientEventId]))).has(clientEventId)) return recordOnly;
  if (trip.travelMode !== "automotive" && (await healthCoveredMoves(client, session, [
    { clientEventId, segment: { ...trip, kind: "commute" } }
  ])).has(clientEventId)) return recordOnly;
  const blocked = await movesBlocked(client, session, [{ key: clientEventId, startedAt: trip.startedAt, stoppedAt: trip.stoppedAt }], []);
  if (blocked.has(clientEventId)) return recordOnly;

  const move = moveName({
    from: { name: places.fromName, role: places.fromRole },
    to: { name: places.toName, role: places.toRole },
    sameEndpoint: false
  });
  const learned = (await learnedNamesFor(client, session, patterns)).get(clientEventId);
  const pattern = patterns.get(clientEventId);
  const categoryId = learned?.categoryId ?? (move.activity === "commute"
    ? await ensureCommuteCategoryId(client, session)
    : await ensureTravelCategoryId(client, session));
  const candidate: CandidateActivity = {
    ...ignored, action: "create_time_entry", confidence: "medium_high", categoryId,
    title: move.title, reason: "Confirmed motion between eligible saved places."
  };
  return {
    candidate, description: learned?.name && learned.uses >= 2 ? learned.name : null,
    metadata: {
      semanticDisposition: "auto_logged", semanticReason: "saved_place_trip", routeLabel: move.route,
      ...(pattern && { namePatternKey: pattern.key, namePatternBand: pattern.band })
    }
  };
}
