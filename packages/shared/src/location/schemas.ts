import { z } from "zod";
import { LOCATION_ENGINE_V2_CONFIG } from "./config";

export const LocationEvidenceKindSchema = z.enum([
  "standard_location",
  "significant_change",
  "visit",
  "geofence_enter",
  "geofence_exit",
  "geofence_state",
  "location_paused",
  "location_resumed",
  "provider_status",
  "motion_activity"
]);

export const MotionActivitySchema = z.enum(["stationary", "walking", "running", "cycling", "automotive", "unknown"]);
export const MotionConfidenceSchema = z.enum(["low", "medium", "high"]);
export const MotionTravelModeSchema = z.enum(["walking", "running", "cycling", "automotive"]);

const boundedId = z.string().trim().min(1).max(160);
const nullableFinite = z.number().finite().nullable().optional();

export const LocationRolloutModeSchema = z.enum([
  "v1",
  "v2_shadow",
  "v2_review",
  "v2_enabled"
]);

// `v2` shipped in the first V2 development build. Continue accepting it on
// ingest so an older TestFlight build cannot be stranded by the migration, but
// normalise it to the review-only contract. The server still decides whether
// semantic V2 output is enabled.
export const LocationRolloutModeRequestSchema = z
  .union([LocationRolloutModeSchema, z.literal("v2")])
  .transform((mode) => mode === "v2" ? "v2_review" as const : mode);

export const LocationEvidenceMetadataSchema = z
  .object({
    visitDepartureOpen: z.boolean().optional(),
    visitArrivalUnknown: z.literal(true).optional(),
    geofenceState: z.enum(["inside", "outside", "unknown"]).optional(),
    providerEnabled: z.boolean().optional(),
    authorizationStatus: z
      .enum(["not_determined", "restricted", "denied", "when_in_use", "always"])
      .optional(),
    accuracyAuthorization: z.enum(["full", "reduced", "unknown"]).optional(),
    errorCode: z.string().trim().max(80).optional(),
    signalSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    // When the device's native callback ran (receivedAt is when JavaScript drained it).
    nativeCallbackAt: z.string().datetime({ offset: true }).optional(),
    // motion_activity only: Core Motion's activity from occurredAt, and its confidence.
    motionActivity: MotionActivitySchema.optional(),
    motionConfidence: MotionConfidenceSchema.optional(),
    motionContinuation: z.literal(true).optional()
  })
  .strict();

const LocationEvidenceBaseSchema = z.object({
    clientEvidenceId: boundedId,
    deviceId: boundedId,
    algorithmVersion: z.string().trim().min(1).max(40),
    kind: LocationEvidenceKindSchema,
    occurredAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }).nullable().optional(),
    latitude: z.number().finite().min(-90).max(90).nullable().optional(),
    longitude: z.number().finite().min(-180).max(180).nullable().optional(),
    horizontalAccuracyMeters: z.number().finite().nonnegative().max(100_000).nullable().optional(),
    altitudeMeters: z.number().finite().min(-20_000).max(100_000).nullable().optional(),
    speedMetersPerSecond: nullableFinite,
    courseDegrees: z.number().finite().min(0).max(360).nullable().optional(),
    savedPlaceId: z.string().uuid().nullable().optional(),
    geofenceIdentifier: z.string().trim().min(1).max(160).nullable().optional(),
    sourceTimestamp: z.string().datetime({ offset: true }).nullable().optional(),
    receivedAt: z.string().datetime({ offset: true }),
    timeZone: z.string().trim().min(1).max(80),
    isSimulated: z.boolean().nullable().optional(),
    metadata: LocationEvidenceMetadataSchema.optional()
  }).strict();

function validateEvidenceShape(
  value: {
    kind: z.infer<typeof LocationEvidenceKindSchema>;
    latitude?: number | null; longitude?: number | null; occurredAt: string; endedAt?: string | null;
    savedPlaceId?: string | null; geofenceIdentifier?: string | null;
    horizontalAccuracyMeters?: number | null; altitudeMeters?: number | null;
    speedMetersPerSecond?: number | null; courseDegrees?: number | null;
    metadata?: z.infer<typeof LocationEvidenceMetadataSchema>;
  },
  context: z.RefinementCtx
) {
    // Motion activity is a sensitive classification, never a position or an interval.
    const motion = value.kind === "motion_activity";
    if (motion && (value.latitude != null || value.longitude != null || value.endedAt != null ||
      !value.metadata?.motionActivity || !value.metadata.motionConfidence)) {
      context.addIssue({ code: "custom", message: "Motion activity needs an activity and confidence, and no position or end." });
    }
    if (!motion && (value.metadata?.motionActivity != null || value.metadata?.motionConfidence != null ||
      value.metadata?.motionContinuation != null)) {
      context.addIssue({ code: "custom", path: ["metadata"], message: "Only motion activity carries motion metadata." });
    }
    const hasLatitude = value.latitude != null;
    const hasLongitude = value.longitude != null;
    if (hasLatitude !== hasLongitude) {
      context.addIssue({ code: "custom", message: "Latitude and longitude must be supplied together." });
    }
    if (value.metadata?.visitArrivalUnknown && (
      value.kind !== "visit" || !value.endedAt || Date.parse(value.endedAt) !== Date.parse(value.occurredAt) ||
      hasLatitude || hasLongitude || value.savedPlaceId != null || value.geofenceIdentifier != null ||
      value.horizontalAccuracyMeters != null || value.altitudeMeters != null ||
      value.speedMetersPerSecond != null || value.courseDegrees != null ||
      value.metadata.visitDepartureOpen === true
    )) {
      context.addIssue({ code: "custom", path: ["metadata", "visitArrivalUnknown"],
        message: "An unknown Visit arrival may report only a departure time." });
    }
    if (value.endedAt && Date.parse(value.endedAt) < Date.parse(value.occurredAt)) {
      context.addIssue({ code: "custom", path: ["endedAt"], message: "Departure cannot precede arrival." });
    }
}

export const LocationEvidenceSchema = LocationEvidenceBaseSchema.superRefine(validateEvidenceShape);

export const LocationEvidenceUploadItemSchema = LocationEvidenceBaseSchema.omit({
  deviceId: true,
  algorithmVersion: true,
  timeZone: true
}).extend({
  deviceId: boundedId.optional(),
  algorithmVersion: z.string().trim().min(1).max(40).optional(),
  timeZone: z.string().trim().min(1).max(80).optional()
}).strict().superRefine(validateEvidenceShape);

export const LocationEvidenceBatchRequestSchema = z
  .object({
    clientBatchId: boundedId,
    deviceId: boundedId,
    algorithmVersion: z.string().trim().min(1).max(40),
    timeZone: z.string().trim().min(1).max(80),
    rolloutMode: LocationRolloutModeRequestSchema.default("v2_shadow"),
    semanticModeAcknowledgedAt: z.string().datetime({ offset: true }).optional(),
    /** The server's word for when this account last cleared its location history, as this device last heard it. */
    historyMarker: z.string().datetime({ offset: true }).optional(),
    evidence: z
      .array(LocationEvidenceUploadItemSchema)
      .min(1)
      .max(LOCATION_ENGINE_V2_CONFIG.maxEvidenceItemsPerUpload)
  })
  .strict()
  .superRefine((value, context) => {
    value.evidence.forEach((item, index) => {
      if (item.deviceId && item.deviceId !== value.deviceId) {
        context.addIssue({ code: "custom", path: ["evidence", index, "deviceId"], message: "Device ID does not match the batch." });
      }
      if (item.algorithmVersion && item.algorithmVersion !== value.algorithmVersion) {
        context.addIssue({ code: "custom", path: ["evidence", index, "algorithmVersion"], message: "Algorithm version does not match the batch." });
      }
      if (item.timeZone && item.timeZone !== value.timeZone) {
        context.addIssue({ code: "custom", path: ["evidence", index, "timeZone"], message: "Time zone does not match the batch." });
      }
    });
  })
  .transform((batch) => ({
    ...batch,
    evidence: batch.evidence.map((item) => ({
      ...item,
      deviceId: item.deviceId ?? batch.deviceId,
      algorithmVersion: item.algorithmVersion ?? batch.algorithmVersion,
      timeZone: item.timeZone ?? batch.timeZone
    }))
  }));

export const LocationReplayRequestSchema = z.object({
  deviceId: boundedId,
  algorithmVersion: z.string().trim().min(1).max(40),
  rolloutMode: LocationRolloutModeRequestSchema.default("v2_shadow"),
  semanticModeAcknowledgedAt: z.string().datetime({ offset: true }).optional()
}).strict();

export const LocationReplayResponseSchema = z.object({
  ok: z.literal(true),
  replayVersion: z.string(),
  rolloutMode: LocationRolloutModeSchema,
  clientAcknowledgedMode: z.boolean(),
  finalisedSegmentCount: z.number().int().nonnegative(),
  semanticSegmentCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  /** Suggestions waiting in Review; only sent to clients that ask with `REVIEW_COUNT_REQUEST_HEADER`. */
  reviewCount: z.number().int().nonnegative().optional(),
  /**
   * Review items this replay inserted, reopened, retired or really changed, plus a Commute activity it
   * created (automatic modes: every emitted segment too).
   * Zero means nothing the app shows changed, so it need not reload its Dashboard. Only sent to clients
   * that ask with `SEMANTIC_CHANGE_COUNT_REQUEST_HEADER`, for the same strict-schema reason as `reviewCount`.
   */
  semanticChangeCount: z.number().int().nonnegative().optional()
}).strict();

/**
 * Asks the location replay reply to carry the open Review count. A header (not a body field) so
 * older servers, whose replay request schema is strict, simply ignore it — and the reply only
 * gains the field for clients whose strict reply schema accepts it.
 */
export const REVIEW_COUNT_REQUEST_HEADER = "x-dayframe-review-count";
/**
 * `REVIEW_COUNT_REQUEST_HEADER` value asking for the count of Review cards (PRD D19, PR 12c: an outing
 * counts once). "1" keeps the plain count of suggestions older iPhone builds show as cards.
 */
export const REVIEW_COUNT_CARDS = "cards";

/** Asks the location replay reply to carry `semanticChangeCount` (see `LocationReplayResponseSchema`). */
export const SEMANTIC_CHANGE_COUNT_REQUEST_HEADER = "x-dayframe-semantic-change-count";

/**
 * An Apple Place ID (MKMapItem.Identifier): opaque, printable, no spaces. Dayframe stores these
 * and never Apple's names, addresses or coordinates (PRD D19 A7, design §14).
 */
export const ApplePlaceIdSchema = z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/);

export const REVIEW_DESCRIPTION_MAX_LENGTH = 500;

export const ReviewEntryEditSchema = z
  .object({
    categoryId: z.string().uuid().nullable().optional(),
    placeId: z.string().uuid().nullable().optional(),
    description: z.string().trim().max(REVIEW_DESCRIPTION_MAX_LENGTH).optional(),
    /**
     * The person typed this description themselves (sent by apps whose Move editors start empty,
     * PRD D19). Without it, a Move description equal to a Dayframe title is treated as an older app's
     * prefill and not stored.
     */
    descriptionTyped: z.literal(true).optional(),
    startedAt: z.string().datetime({ offset: true }).optional(),
    stoppedAt: z.string().datetime({ offset: true }).optional(),
    tags: z.array(z.string().trim().min(1).max(50)).max(20).optional()
  })
  .strict();

// "always_ignore_source" and "create_rule" were removed by owner decision on 8 Oct 2026.
const legacyReviewActionSchema = z.object({
  action: z.enum(["accept", "ignore", "ignore_once"])
}).strict();

export const ConfirmLocationReviewSchema = z.object({ action: z.literal("confirm") }).strict();
export const IgnoreLocationReviewSchema = z.object({ action: z.literal("ignore_once_location") }).strict();
export const EditLocationReviewSchema = z.object({ action: z.literal("edit_and_confirm"), edit: ReviewEntryEditSchema }).strict();
export const ChangePlaceAndConfirmSchema = z.object({
  action: z.literal("change_place_and_confirm"),
  placeId: z.string().uuid().nullable(),
  learnedPlaceId: z.string().uuid().nullable().optional(),
  edit: ReviewEntryEditSchema.optional()
}).strict();
export const RecordOnceLocationReviewSchema = z.object({ action: z.literal("record_once"), edit: ReviewEntryEditSchema.optional() }).strict();
export const RecordPoiOnceLocationReviewSchema = z.object({
  action: z.literal("record_poi_once"), name: z.string().trim().min(1).max(120), edit: ReviewEntryEditSchema.optional(),
  /** The picked Apple venue's Place ID (location v3 PR 8); older apps omit it. */
  applePlaceId: ApplePlaceIdSchema.optional()
}).strict();
export const SavePlaceAndConfirmSchema = z.object({
  action: z.literal("save_place_and_confirm"), name: z.string().trim().min(1).max(120),
  latitude: z.number().finite().min(-90).max(90), longitude: z.number().finite().min(-180).max(180),
  radiusMeters: z.number().int().min(30).max(200).default(80), edit: ReviewEntryEditSchema.optional(),
  /** The place's "Suggest visits here" and "Log automatically" (web's Save this place box, PRD D19); older apps omit them. */
  suggestVisits: z.boolean().optional(),
  autoLog: z.boolean().optional(),
  /** The picked Apple venue's Place ID (location v3 PR 8); older apps and a search or pin omit it. */
  applePlaceId: ApplePlaceIdSchema.optional()
}).strict();
/** A saved place's size for "Save this place" (PRD D19, design §7): the circle around where you were. */
export const SAVE_PLACE_RADIUS_METERS = { small: 60, medium: 110, large: 200 } as const;
/**
 * "Save this place" (PRD D19, design §7): saves the Stay's spot as a place and applies it to this
 * visit without logging it (the card stays open), then re-matches other open unsaved Stays there in
 * the last seven days. The circle centres on the Stay, not on a venue's point.
 */
export const SavePlaceLocationReviewSchema = z.object({
  action: z.literal("save_place"), name: z.string().trim().min(1).max(120),
  radiusMeters: z.number().int().min(50).max(200),
  /** The place's "Logs as" activity, also this visit's. */
  categoryId: z.string().uuid().nullable().optional(),
  /** "Suggest visits here" (the place's logging switch). */
  suggestVisits: z.boolean().default(true),
  /** Keep the legacy fallback for retries of saved Review requests, whose parsed bodies are hashed. */
  autoLog: z.boolean().default(false)
}).strict();
export const SplitLocationReviewSchema = z.object({
  action: z.enum(["split", "split_and_confirm"]), splitAt: z.string().datetime({ offset: true }),
  left: ReviewEntryEditSchema.optional(), right: ReviewEntryEditSchema.optional()
}).strict();
export const MergeLocationReviewSchema = z.object({
  action: z.enum(["merge", "merge_and_confirm"]), adjacentReviewItemId: z.string().uuid(),
  acknowledgeContradictoryEvidence: z.boolean().default(false), edit: ReviewEntryEditSchema.optional()
}).strict();

/**
 * The venue a "Visited {name}?" Yes names on an outing's Stay: its name and Apple Place ID, recorded as
 * `record_poi_once` records them (a one-time name, never a saved place or a rule).
 */
export const OutingVenueSchema = z.object({ name: z.string().trim().min(1).max(120), applePlaceId: ApplePlaceIdSchema }).strict();
/**
 * One card per outing (PRD D19): logs (`confirm_outing`) or skips (`ignore_outing`) an unknown Stay's
 * card and the Move cards either side of it together, in one transaction. Sent on the Stay's card
 * with the other members' ids; `edit` ("Log as" on the grouped card) and `venue` apply to the Stay only.
 */
export const ConfirmOutingLocationReviewSchema = z.object({
  action: z.literal("confirm_outing"),
  memberReviewItemIds: z.array(z.string().uuid()).min(1).max(3),
  edit: ReviewEntryEditSchema.optional(),
  venue: OutingVenueSchema.optional()
}).strict();
export const IgnoreOutingLocationReviewSchema = z.object({
  action: z.literal("ignore_outing"),
  memberReviewItemIds: z.array(z.string().uuid()).min(1).max(3),
  edit: ReviewEntryEditSchema.optional()
}).strict();

export const LocationReviewActionSchema = z.discriminatedUnion("action", [
  legacyReviewActionSchema, ConfirmLocationReviewSchema, IgnoreLocationReviewSchema, EditLocationReviewSchema,
  z.object({
    action: z.literal("change_place"), placeId: z.string().uuid().nullable(),
    learnedPlaceId: z.string().uuid().nullable().optional()
  }).strict(),
  ChangePlaceAndConfirmSchema, RecordOnceLocationReviewSchema, RecordPoiOnceLocationReviewSchema,
  SavePlaceAndConfirmSchema, SavePlaceLocationReviewSchema, SplitLocationReviewSchema, MergeLocationReviewSchema,
  ConfirmOutingLocationReviewSchema, IgnoreOutingLocationReviewSchema
]);

export type LocationEvidenceBatchRequest = z.output<typeof LocationEvidenceBatchRequestSchema>;
export type LocationEvidenceUploadItem = z.input<typeof LocationEvidenceUploadItemSchema>;
export type LocationReplayRequest = z.output<typeof LocationReplayRequestSchema>;
export type LocationReplayResponse = z.output<typeof LocationReplayResponseSchema>;
export type LocationRolloutMode = z.infer<typeof LocationRolloutModeSchema>;
export type LocationReviewAction = z.output<typeof LocationReviewActionSchema>;
export type ReviewEntryEdit = z.output<typeof ReviewEntryEditSchema>;
