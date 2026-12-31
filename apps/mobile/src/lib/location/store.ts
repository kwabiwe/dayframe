import {createOwnerSyncCoalescer} from "../ownerSyncCoalescer";
import {InvalidMobileAcknowledgementError, MobileHttpResponseError, MobileRequestTimeoutError, StaleMobileSessionResponseError, isMobileTransportFailure} from "../mobile-network";
import type {SyncLaneOutcome} from "../syncLane";
import * as SQLite from "expo-sqlite";
import * as Location from "expo-location";
import {
  parseLocationSyncAttempt,
  parseLocationSyncDiagnostics,
  type LocationSyncAttempt,
  type LocationSyncEndpoint,
  type LocationSyncDiagnostics,
  LOCATION_ENGINE_V2_CONFIG,
  LocationEvidenceBatchRequestSchema,
  LocationEvidenceSchema,
  LocationReplayResponseSchema,
  REVIEW_COUNT_CARDS,
  REVIEW_COUNT_REQUEST_HEADER,
  SEMANTIC_CHANGE_COUNT_REQUEST_HEADER,
  LocationReplayRequestSchema,
  LocationRolloutModeSchema,
  runLocationEngine,
  type LearnedPlaceForMatching,
  type LocationEngineState,
  type LocationEvidence,
  type LocationRolloutMode,
  type LocationSegment,
  type SavedPlaceForMatching,
  EMPTY_MOTION_CAPTURE_CURSOR,
  type MotionCaptureCursor
} from "@dayframe/shared";
import { DAYFRAME_API_BASE } from "../config";
import { captureSyncDiagnosticScope, recordSyncDiagnostic, type SyncDiagnosticReason } from "../syncDiagnosticHistory";
import {
  SecureSessionUnavailableError,
  invalidateMobileSessionIfCurrent,
  isAuthenticatedSessionSnapshotCurrent,
  readOwnedAuthenticatedSessionSnapshot,
  type AuthenticatedSessionSnapshot
} from "../secure-session";
import { hasSessionEnded, isSessionEnding } from "../sessionEndedMarker";
import {
  getActiveMobileAccountSnapshot,
  mobileAccountOwnersEqual,
  readActiveMobileAccount,
  type MobileAccountOwner
} from "../mobileAccount";
import { armLocationAdmissionGuard } from "./admissionGuard";
import { createSerialMutationQueue } from "./mutationQueue";
import { readLocationCaptureConsent } from "./captureConsent";
import { setAutomaticLocationTransferPaused } from "./automaticTransferPause";
import { fetchLocationSync, locationResponseDiagnostics, LocationHttpResponseError } from "./network";
import {
  executeOwnedLocationRequest,
  prepareOwnedLocationBatch
} from "./syncOwnership";
import {
  LOCATION_FOREGROUND_REPLAY_COALESCE_MS,
  MAX_LOCATION_UPLOAD_BATCHES_PER_SYNC,
  locationUploadDisposition,
  partitionAcknowledgedEvidence,
  shouldRequestLocationReplay
} from "./uploadPolicy";

const DATABASE_NAME = "dayframe-location-v2.db";
const DATABASE_VERSION = 1;
const EVIDENCE_GAP_NOTICE = "evidence_gap";
const SHADOW_UPLOAD_NOTICE = "V2 shadow mode stored evidence without emitting user-visible semantics.";
const SHADOW_REPLAY_NOTICE = "V2 shadow mode stored segments without emitting user-visible semantics.";
const MAX_LOCAL_EVIDENCE_ITEMS = 5_000;
// Core Motion records arrive far more often than location (about 900 a day on
// an iPhone left overnight), so they have their own cap and never displace
// location evidence. Seven-day expiry normally bounds them first.
const MAX_LOCAL_MOTION_ITEMS = 10_000;
/**
 * Retention runs after every stored sample, so its queries must not scan the journal. On a full journal
 * (5,000 location and 10,000 motion rows) the unindexed expiry delete and the two `json_extract` counts
 * cost about 37 ms of SQLite work per sample on a Mac (more on the iPhone); these indexes make each a
 * lookup. The count's WHERE must use exactly this expression for SQLite to use its index.
 */
export const MOTION_KIND_EXPRESSION = "(json_extract(evidence_json, '$.kind') = 'motion_activity')";
export const RETENTION_EXPIRY_SQL = "delete from location_evidence_journal where expires_at < ?";
/**
 * A settled upload body (acknowledged, partial or rejected) is never read again: retries re-read only
 * pending rows, diagnostics count only pending rows, and the local replay and the Share location details
 * export read the journal. It still holds every reading's coordinates, so it is deleted a day after it
 * settled (stability audit 22 Oct 2026, location-5), a bounded number per retention pass, so a backlog
 * from older builds drains over a few samples instead of in one large write. Pending bodies are queued
 * work and are never expired here.
 */
export const SETTLED_UPLOAD_RETENTION_MS = 86_400_000;
export const SETTLED_UPLOAD_EXPIRY_BATCH = 50;
export const SETTLED_UPLOAD_EXPIRY_SQL = `delete from location_upload_outbox where rowid in (
  select rowid from location_upload_outbox where state <> 'pending' and updated_at < ? limit ?)`;
export function retentionKindCountSql(motion: boolean) {
  return `select count(*) as count from location_evidence_journal where ${MOTION_KIND_EXPRESSION} = ${motion ? 1 : 0}`;
}
const ACTIVE_ACCOUNT_KEY = "active_account";
const ACTIVE_DEVICE_KEY = "active_device";
const ACTIVE_TIME_ZONE_KEY = "active_time_zone";
const ROLLOUT_MODE_KEY = "rollout_mode";
const SEMANTIC_MODE_ACKNOWLEDGED_AT_KEY = "semantic_mode_acknowledged_at";
const CAPTURE_BINDING_KEY = "capture_binding_v1";
const SEMANTIC_ELIGIBILITY_PREFIX = "semantic_eligibility:";
const MOTION_CAPTURE_PREFIX = "motion_capture:";
const UPLOAD_BATCH_LIMIT_RECHECK_MS = 24 * 60 * 60 * 1000;

/**
 * Where the next Core Motion history query resumes for one capture binding.
 * `floorMs` is the earliest activity it may record: the binding, or a later
 * "Delete recent evidence", so deleted activity is never read back from iOS.
 */
export type MotionCaptureState = {
  version: 1;
  bindingId: string;
  floorMs: number;
  cursor: MotionCaptureCursor;
};

export type LocationCaptureBinding = {
  id: string;
  accountKey: string;
  backend: string;
  boundAt: string;
  enabled: boolean;
};
export type LocationCaptureSnapshot = {
  revision: number;
  binding: LocationCaptureBinding | null;
  context: LocationAccountContext | null;
};

// Synchronous invalidation fences work already awaiting SQLite/OS operations.
// Authentication still belongs exclusively to mobileAccount/secure-session.
let captureRevision = 0;
let captureAdmissionSuspended = false;
let activeLocationSync: {
  capture: LocationCaptureSnapshot;
  controller: AbortController;
  permissionPaused: boolean;
} | undefined;
const legacyLocationTransfers = new Map<AbortController, number>();
export function invalidateLocationCaptureOwnership() {
  captureAdmissionSuspended = true;
  const revision = ++captureRevision;
  activeLocationSync?.controller.abort();
  for (const transfer of legacyLocationTransfers.keys()) transfer.abort();
  // The accuracy trial (card K): a burst whose capture this ends is stopped at once, storage or not (Codex r28 on #619).
  armLocationAdmissionGuard();
  return revision;
}
export function locationCaptureRevision() { return captureRevision; }
export function isLocationCaptureAdmissionSuspended() { return captureAdmissionSuspended; }

export type { LocationRolloutMode } from "@dayframe/shared";

export type LocationAccountContext = {
  userId: string;
  workspaceId: string;
  deviceId: string;
  timeZone: string;
  savedPlaceVisitsOnly?: boolean;
  logTripsAutomatically?: boolean;
  savedPlaces: SavedPlaceForMatching[];
  acceptedLearnedPlaces: LearnedPlaceForMatching[];
};

export type LocationStoreDiagnostics = {
  uploadAttempt?: LocationSyncAttempt | null;
  replayAttempt?: LocationSyncAttempt | null;
  engineVersion: string;
  rolloutMode: LocationRolloutMode;
  accountConfigured: boolean;
  savedPlaceCatalogueCount: number;
  pendingEvidenceCount: number;
  acknowledgedEvidenceCount: number;
  outboxCount: number;
  segmentCount: number;
  oldestEvidenceAt: string | null;
  oldestUnsynchronisedAt: string | null;
  lastAcceptedEvidenceAt: string | null;
  lastEngineState: string | null;
  /** When the local journal replay (a diagnostic projection) last ran, how long it took and over how many rows. */
  lastLocalReplayAt?: string | null;
  /** Reading the journal and running the engine; the snapshot rewrite after it is not included. */
  lastLocalReplayComputeMs?: number | null;
  lastLocalReplayInputCount?: number | null;
  /** A failed local replay (an error name only, never its message or data); it never gates sync or geofences. */
  lastLocalReplayFailedAt?: string | null;
  lastLocalReplayError?: string | null;
  localReplayFailureCount?: number;
  activeProvisionalSegmentKind: string | null;
  lastGapDurationSeconds: number | null;
  rejectedEvidenceCounts: Record<string, number>;
  captureRejectedEvidenceCounts: Record<string, number>;
  legacyUnboundDeletedCount: number;
  captureCleanupFailureCount: number;
  motionCaptureFailureCount: number;
  lastUploadAt: string | null;
  lastServerReplayVersion: string | null;
  lastServerReplayAt: string | null;
  lastServerReplayStatus: "success" | "failed" | null;
  lastServerReplayFinalisedCount: number;
  lastServerReplaySemanticCount: number;
  lastServerReplayError: string | null;
  lastUploadError: string | null;
  droppedEvidenceCount: number;
  retentionCleanupDeletedCount: number;
  retentionCleanupAt: string | null;
  nextRetryAt?:string|null;
  semanticWarnings?:string[];
};

type MetadataRow = { value: string };
type EvidenceRow = { evidence_json: string };
type SegmentRow = { segment_json: string };
type OutboxRow = {
  account_key: string;
  client_batch_id: string;
  body_json: string;
  attempt_count: number;
};

let databasePromise: Promise<SQLite.SQLiteDatabase> | null = null;

const locationMutationQueue = createSerialMutationQueue();
const locationStoreListeners = new Set<() => void>();

function serialiseLocationMutation<Result>(operation: () => Promise<Result>) {
  return locationMutationQueue(operation).finally(() => {
    for (const listener of locationStoreListeners) listener();
  });
}

export function subscribeLocationStore(listener: () => void) {
  locationStoreListeners.add(listener);
  return () => locationStoreListeners.delete(listener);
}

async function database() {
  databasePromise ??= SQLite.openDatabaseAsync(DATABASE_NAME).then(async (db) => {
    await db.execAsync("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const version = await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version");
    if ((version?.user_version ?? 0) < DATABASE_VERSION) {
      await db.withExclusiveTransactionAsync(async (transaction) => {
        await transaction.execAsync(`
          create table if not exists location_store_metadata (
            key text primary key not null,
            value text not null,
            updated_at text not null
          );
          create table if not exists location_account_context (
            account_key text primary key not null,
            context_json text not null,
            updated_at text not null
          );
          create table if not exists location_evidence_journal (
            client_evidence_id text primary key not null,
            account_key text not null,
            occurred_at text not null,
            expires_at text not null,
            evidence_json text not null,
            upload_state text not null default 'pending',
            client_batch_id text,
            inserted_at text not null
          );
          create index if not exists location_evidence_account_time_idx
            on location_evidence_journal(account_key, occurred_at);
          create index if not exists location_evidence_upload_idx
            on location_evidence_journal(account_key, upload_state, occurred_at);
          create table if not exists location_engine_state (
            account_key text primary key not null,
            state_json text not null,
            updated_at text not null
          );
          create table if not exists location_segment_snapshot (
            account_key text not null,
            client_segment_id text not null,
            segment_json text not null,
            updated_at text not null,
            primary key(account_key, client_segment_id)
          );
          create table if not exists location_upload_outbox (
            client_batch_id text primary key not null,
            account_key text not null,
            body_json text not null,
            state text not null default 'pending',
            attempt_count integer not null default 0,
            next_attempt_at text,
            last_error text,
            created_at text not null,
            updated_at text not null
          );
        `);
        await transaction.execAsync(`PRAGMA user_version = ${DATABASE_VERSION}`);
      });
    }
    // Idempotent: built once on the first open after upgrade (one pass over the bounded journal). Best
    // effort: the retention queries are correct without them, only slower, so a failure never blocks the store.
    try {
      await db.execAsync(`
        create index if not exists location_evidence_expires_idx on location_evidence_journal(expires_at);
        create index if not exists location_evidence_motion_idx on location_evidence_journal(${MOTION_KIND_EXPRESSION});
        create index if not exists location_evidence_batch_idx on location_evidence_journal(client_batch_id)
          where client_batch_id is not null;
        create index if not exists location_upload_outbox_account_state_idx
          on location_upload_outbox(account_key, state, next_attempt_at);
        create index if not exists location_upload_outbox_settled_idx
          on location_upload_outbox(updated_at) where state <> 'pending';
      `);
    } catch {
      // The next open tries again.
    }
    // Upgrade privacy cleanup is idempotent and uses the existing bounded journal.
    // Ambiguous evidence is deleted locally, never adopted by another account.
    await db.withExclusiveTransactionAsync(async (transaction) => {
      const result = await transaction.runAsync("delete from location_evidence_journal where account_key = 'unbound'");
      for (const table of ["location_upload_outbox", "location_engine_state", "location_segment_snapshot", "location_account_context"]) {
        await transaction.runAsync(`delete from ${table} where account_key = 'unbound'`);
      }
      const prior = await transaction.getFirstAsync<MetadataRow>("select value from location_store_metadata where key = 'legacy_unbound_deleted_count'");
      await setMetadata("legacy_unbound_deleted_count", String(Number(prior?.value ?? 0) + result.changes), transaction);
    });
    return db;
  });
  return databasePromise;
}

async function metadata(key: string) {
  const db = await database();
  return (await db.getFirstAsync<MetadataRow>(
    "select value from location_store_metadata where key = ?",
    key
  ))?.value ?? null;
}

function uploadBatchLimitKey(ownerKey: string) {
  return `location_upload_batch_limit:${DAYFRAME_API_BASE}:${ownerKey}`;
}

async function activeUploadBatchLimit(db: SQLite.SQLiteDatabase, ownerKey: string) {
  const now = Date.now();
  const stored = await db.getFirstAsync<MetadataRow>(
    "select value from location_store_metadata where key = ? and updated_at > ? and updated_at <= ?",
    uploadBatchLimitKey(ownerKey),
    new Date(now - UPLOAD_BATCH_LIMIT_RECHECK_MS).toISOString(),
    new Date(now).toISOString()
  );
  const maximum = LOCATION_ENGINE_V2_CONFIG.maxEvidenceItemsPerUpload;
  const limit = Number(stored?.value);
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, maximum) : maximum;
}

async function setMetadata(key: string, value: string, transaction?: SQLite.SQLiteDatabase) {
  const db = transaction ?? await database();
  await db.runAsync(
    `insert into location_store_metadata (key, value, updated_at) values (?, ?, ?)
     on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    key,
    value,
    new Date().toISOString()
  );
}

type OwnedDiagnosticMetadata = Partial<LocationStoreDiagnostics> & {
  diagnosticBinding?: { version: 1; backend: string; account: string };
};
function parseOwnedDiagnosticMetadata(raw: string | null | undefined): OwnedDiagnosticMetadata {
  try {
    const value: unknown = JSON.parse(raw ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as OwnedDiagnosticMetadata : {};
  } catch { return {}; }
}
function diagnosticsBelongTo(value: OwnedDiagnosticMetadata, key: string) {
  return value.diagnosticBinding?.version === 1 && value.diagnosticBinding.backend === DAYFRAME_API_BASE &&
    value.diagnosticBinding.account === key;
}
async function updateOwnedDiagnostics(key: string, patch: Partial<LocationStoreDiagnostics>, transaction: SQLite.SQLiteDatabase) {
  // Diagnostic failure cannot rollback an acknowledgement or change a retry decision.
  try {
    const metadataKey = `sync_diagnostics:${key}`;
    const row = await transaction.getFirstAsync<MetadataRow>("select value from location_store_metadata where key=?", metadataKey);
    const previous = parseOwnedDiagnosticMetadata(row?.value);
    const compatible = diagnosticsBelongTo(previous, key);
    const mergeAttempt = (endpoint: LocationSyncEndpoint, next: LocationSyncAttempt | null | undefined, prior: unknown) => {
      const previousAttempt = compatible ? parseLocationSyncAttempt(prior, endpoint) : null;
      return next ? parseLocationSyncAttempt({...next, lastSuccessAt: next.outcome === "success" ? next.completedAt : previousAttempt?.lastSuccessAt}, endpoint) : previousAttempt;
    };
    // Fields bound to another backend or account are dropped, not re-stamped as this account's.
    await setMetadata(metadataKey, JSON.stringify({...(compatible ? previous : {}),
      ...patch,
      uploadAttempt: mergeAttempt("evidence", patch.uploadAttempt, previous.uploadAttempt),
      replayAttempt: mergeAttempt("replay", patch.replayAttempt, previous.replayAttempt),
      diagnosticBinding: {version:1, backend:DAYFRAME_API_BASE, account:key}}), transaction);
  } catch { /* Keep the original operation result; no logging of metadata. */ }
}

async function recordLocationAttempt(owner: MobileAccountOwner, session: AuthenticatedSessionSnapshot,
  endpoint: LocationSyncEndpoint, startedAt: number, outcome: LocationSyncAttempt["outcome"],
  details: LocationSyncDiagnostics | undefined, signal?: AbortSignal) {
  if (!details || signal?.aborted) return;
  const completed = Math.max(startedAt, Date.now());
  const attempt = parseLocationSyncAttempt({outcome, attemptedAt:new Date(startedAt).toISOString(),
    completedAt:new Date(completed).toISOString(), clientElapsedMs:completed-startedAt, details}, endpoint);
  if (!attempt) return;
  try {
    await serialiseOwnedLocationMutation(owner, session, async () => {
      const db = await database();
      await db.withExclusiveTransactionAsync(async transaction => {
        if (signal?.aborted || !await isLocationSyncOwnershipCurrent(owner, session)) return;
        await updateOwnedDiagnostics(accountKey(owner), endpoint === "evidence" ? {uploadAttempt:attempt} : {replayAttempt:attempt}, transaction);
      });
    });
  } catch { /* Optional observation never triggers network redelivery. */ }
}
function locationErrorDiagnostics(error: unknown, endpoint: LocationSyncEndpoint) {
  return error instanceof LocationHttpResponseError ? error.diagnostics : parseLocationSyncDiagnostics({
    reason: error instanceof Error && error.name === "MobileRequestTimeoutError" ? "operation_timeout"
      : isMobileTransportFailure(error) ? "transport_failure" : "response_unavailable"
  }, endpoint, error instanceof MobileHttpResponseError ? error.statusCode : null);
}

function locationFailureSummary(error: unknown) {
  if (isMobileTransportFailure(error)) return "transport_failure";
  if (error instanceof MobileHttpResponseError) return `HTTP ${error.statusCode}`;
  if (error instanceof Error && error.name === "MobileRequestTimeoutError") return "operation_timeout";
  return "response_unavailable";
}

/** When the server last cleared this account's history, as this phone last heard it. */
const historyMarkerKey = (key: string) => `history_marker:${key}`;
/** When a clearing took the readings here, until their other copies on this iPhone went too (`historyClearing.ts`). */
const historyClearingKey = (key: string) => `history_clearing:${key}`;

function accountKey(context: Pick<LocationAccountContext, "userId" | "workspaceId">) {
  return `${context.workspaceId}:${context.userId}`;
}

function generatedId(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function configureLocationAccount(
  context: LocationAccountContext,
  rolloutMode: LocationRolloutMode | undefined = undefined,
  enabled = false,
  revision = captureRevision,
  renewBinding = false,
  historyMarker?: string
) {
  return serialiseLocationMutation(() => configureLocationAccountUnsafe(context, rolloutMode, enabled, revision, renewBinding, historyMarker));
}

async function configureLocationAccountUnsafe(
  context: LocationAccountContext,
  rolloutMode: LocationRolloutMode | undefined,
  enabled: boolean,
  revision: number,
  renewBinding: boolean,
  historyMarker?: string
) {
  const owner = await readActiveMobileAccount();
  if (revision !== captureRevision || !mobileAccountOwnersEqual(owner, context)) return null;
  if (enabled && !await readLocationCaptureConsent(context)) return null;
  const db = await database();
  const key = accountKey(context);
  const previousKey = await metadata(ACTIVE_ACCOUNT_KEY);
  const eligibility = await readSemanticEligibility(key);
  const mode = rolloutMode ?? eligibility?.mode ?? "v2_shadow";
  // A capture rebind restores an attributable acknowledgement; only an actual
  // mode acknowledgement may establish a new semantic cutover.
  const semanticModeAcknowledgedAt = isSemanticMode(mode)
    ? eligibility && isSemanticMode(eligibility.mode) && eligibility.acknowledgedAt
      ? eligibility.acknowledgedAt
      : rolloutMode ? new Date().toISOString() : ""
    : "";
  let configured = false;
  let newBinding = false;
  try { await db.withExclusiveTransactionAsync(async (transaction) => {
    if (revision !== captureRevision || !mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), context)) return;
    const previousBinding = await readCaptureBinding(transaction);
    const binding = !renewBinding && previousBinding?.accountKey === key && previousBinding.enabled === enabled
      ? previousBinding
      : { id: generatedId("capture"), accountKey: key, backend: DAYFRAME_API_BASE, boundAt: new Date().toISOString(), enabled };
    await transaction.runAsync(
      `insert into location_account_context (account_key, context_json, updated_at) values (?, ?, ?)
       on conflict (account_key) do update set context_json = excluded.context_json, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(context),
      new Date().toISOString()
    );
    if (previousKey !== key) {
      await transaction.runAsync("delete from location_store_metadata where key in (?, ?)", `sync_diagnostics:${previousKey}`, `sync_diagnostics:${key}`);
    }
    await setMetadata(ACTIVE_ACCOUNT_KEY, key, transaction);
    await setMetadata(ACTIVE_DEVICE_KEY, context.deviceId, transaction);
    await setMetadata(ACTIVE_TIME_ZONE_KEY, context.timeZone, transaction);
    await setSemanticEligibility(key, mode, semanticModeAcknowledgedAt, transaction);
    await setMetadata(CAPTURE_BINDING_KEY, JSON.stringify(binding), transaction);
    // The account's last clearing, which a new sign-in here can't know: the first reading already says it comes after it.
    if (historyMarker) await applyHistoryMarker(transaction, key, historyMarker);
    if (enabled && !await readLocationCaptureConsent(context) || revision !== captureRevision ||
      !mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), context)) {
      throw new StaleLocationCaptureError();
    }
    newBinding = binding !== previousBinding;
    configured = true;
  }); } catch (error) {
    if (!(error instanceof StaleLocationCaptureError)) throw error;
    return null;
  }
  if (configured && revision === captureRevision && mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), context)) {
    const resumedAdmission = captureAdmissionSuspended;
    captureAdmissionSuspended = false;
    if (!enabled || newBinding || resumedAdmission) setAutomaticLocationTransferPaused(context, !enabled);
  }
  return configured ? key : null;
}

function isSemanticMode(mode: LocationRolloutMode) {
  return mode === "v2_review" || mode === "v2_enabled";
}

type SemanticEligibility = { backend: string; accountKey: string; mode: LocationRolloutMode; acknowledgedAt: string };
function validSemanticAcknowledgement(value: unknown): value is string {
  return typeof value === "string" && LocationReplayRequestSchema.shape.semanticModeAcknowledgedAt.safeParse(value).success;
}
async function readSemanticEligibility(key: string): Promise<SemanticEligibility | null> {
  const raw = await metadata(`${SEMANTIC_ELIGIBILITY_PREFIX}${key}`);
  if (raw) {
    try {
      const value = JSON.parse(raw) as SemanticEligibility;
      if (value.backend === DAYFRAME_API_BASE && value.accountKey === key && LocationRolloutModeSchema.safeParse(value.mode).success &&
        (value.acknowledgedAt === "" || validSemanticAcknowledgement(value.acknowledgedAt))) return value;
    } catch { /* Unattributable state cannot become a cutover. */ }
    return null;
  }
  // Upgrade only from the active, demonstrably owned legacy context. An invalid
  // or foreign-backend binding is not proof of attribution.
  if (await metadata(ACTIVE_ACCOUNT_KEY) !== key || !await hasLegacyLocationOwnerKey(key)) return null;
  const mode = await getLocationRolloutMode();
  const acknowledgedAt = await metadata(SEMANTIC_MODE_ACKNOWLEDGED_AT_KEY) ?? "";
  return { backend: DAYFRAME_API_BASE, accountKey: key, mode,
    acknowledgedAt: isSemanticMode(mode) && validSemanticAcknowledgement(acknowledgedAt) ? acknowledgedAt : "" };
}

async function hasLegacyLocationOwnerKey(key: string) {
  const rawBinding = await metadata(CAPTURE_BINDING_KEY);
  const binding = await readCaptureBinding();
  const row = await (await database()).getFirstAsync<{ context_json: string }>(
    "select context_json from location_account_context where account_key = ?", key);
  if (!row || rawBinding && binding?.accountKey !== key) return false;
  try { return accountKey(JSON.parse(row.context_json)) === key; } catch { return false; }
}

async function setSemanticEligibility(key: string, mode: LocationRolloutMode, acknowledgedAt: string, transaction: SQLite.SQLiteDatabase) {
  await setMetadata(`${SEMANTIC_ELIGIBILITY_PREFIX}${key}`, JSON.stringify({ backend: DAYFRAME_API_BASE, accountKey: key, mode, acknowledgedAt }), transaction);
  await setMetadata(ROLLOUT_MODE_KEY, mode, transaction);
  await setMetadata(SEMANTIC_MODE_ACKNOWLEDGED_AT_KEY, acknowledgedAt, transaction);
}

export async function getLocationRolloutMode(): Promise<LocationRolloutMode> {
  const value = await metadata(ROLLOUT_MODE_KEY);
  return value === "v1" || value === "v2_shadow" || value === "v2_review" || value === "v2_enabled"
    ? value
    : "v2_shadow";
}

async function currentContext() {
  const owner = await readActiveMobileAccount();
  const key = await metadata(ACTIVE_ACCOUNT_KEY);
  if (!owner || key !== accountKey(owner)) return null;
  const db = await database();
  const row = await db.getFirstAsync<{ context_json: string }>(
    "select context_json from location_account_context where account_key = ?",
    key
  );
  if (!row || !mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), owner)) return null;
  return { key, context: JSON.parse(row.context_json) as LocationAccountContext };
}

async function currentContextForOwner(owner: MobileAccountOwner) {
  const current = await currentContext();
  return current?.key === accountKey(owner) ? current : null;
}

export async function getActiveLocationAccountIdentity() {
  const current = await currentContext();
  return current
    ? {
        userId: current.context.userId,
        workspaceId: current.context.workspaceId
      }
    : null;
}

async function readCaptureBinding(transaction?: SQLite.SQLiteDatabase): Promise<LocationCaptureBinding | null> {
  const db = transaction ?? await database();
  const row = await db.getFirstAsync<MetadataRow>("select value from location_store_metadata where key = ?", CAPTURE_BINDING_KEY);
  try {
    const value = JSON.parse(row?.value ?? "null");
    return value && typeof value.id === "string" && typeof value.accountKey === "string" &&
      value.backend === DAYFRAME_API_BASE && Number.isFinite(Date.parse(value.boundAt)) &&
      typeof value.enabled === "boolean" ? value : null;
  } catch { return null; }
}

export function readLocationCaptureBinding() {
  return locationMutationQueue(() => readCaptureBinding());
}

// Call before a callback's first await. Cold/headless launch hydrates the same
// persisted mobile owner; an initially empty memory cache is not a sign-out.
export function captureLocationOwnership(): Promise<LocationCaptureSnapshot> {
  const revision = captureRevision;
  return locationMutationQueue(async () => {
    const binding = await readCaptureBinding();
    // The sign-in ended and this process may have started before its teardown finished: nothing is captured.
    if (await hasSessionEnded()) return { revision, binding: binding && { ...binding, enabled: false }, context: null };
    const context = await currentContext();
    return { revision, binding, context: context?.context ?? null };
  });
}

export function isLocationCaptureSnapshotCurrent(snapshot: LocationCaptureSnapshot) {
  const owner = getActiveMobileAccountSnapshot();
  return !captureAdmissionSuspended && !isSessionEnding() && snapshot.revision === captureRevision && Boolean(owner && snapshot.binding?.enabled &&
    snapshot.binding.accountKey === accountKey(owner) && mobileAccountOwnersEqual(owner, snapshot.context));
}

export async function hasLegacyLocationOwner(owner: MobileAccountOwner) {
  return await metadata(ACTIVE_ACCOUNT_KEY) === accountKey(owner) && await hasLegacyLocationOwnerKey(accountKey(owner));
}

export async function readOwnedLocationAccountContext(owner: MobileAccountOwner) {
  if (!mobileAccountOwnersEqual(await readActiveMobileAccount(), owner)) return null;
  const db = await database();
  const row = await db.getFirstAsync<{ context_json: string }>(
    "select context_json from location_account_context where account_key = ?", accountKey(owner));
  return row && mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), owner)
    ? JSON.parse(row.context_json) as LocationAccountContext : null;
}

class StaleLocationCaptureError extends Error {
  constructor() { super("Location capture changed before the local operation completed."); }
}

// Catalogue refresh can update only the exact live binding. It cannot create a
// binding, change consent, acknowledge a mode, or lift suspended admission.
export function updateLocationCaptureCatalogue(savedPlaces: SavedPlaceForMatching[], snapshot: LocationCaptureSnapshot) {
  return serialiseLocationMutation(async () => {
    if (!snapshot.context || !isLocationCaptureSnapshotCurrent(snapshot) || !await readLocationCaptureConsent(snapshot.context)) return false;
    const db = await database();
    try {
      await db.withExclusiveTransactionAsync(async transaction => {
        const binding = await readCaptureBinding(transaction);
        if (binding?.id !== snapshot.binding?.id || !isLocationCaptureSnapshotCurrent(snapshot)) throw new StaleLocationCaptureError();
        const row = await transaction.getFirstAsync<{ context_json: string }>(
          "select context_json from location_account_context where account_key = ?", binding!.accountKey);
        if (!row) throw new StaleLocationCaptureError();
        await transaction.runAsync("update location_account_context set context_json = ?, updated_at = ? where account_key = ?",
          JSON.stringify({ ...JSON.parse(row.context_json), savedPlaces }), new Date().toISOString(), binding!.accountKey);
        if (!await readLocationCaptureConsent(snapshot.context!) || !isLocationCaptureSnapshotCurrent(snapshot)) throw new StaleLocationCaptureError();
      });
      return true;
    } catch (error) {
      if (!(error instanceof StaleLocationCaptureError)) throw error;
      return false;
    }
  });
}

async function recordCaptureRejections(counts: Record<string, number>, transaction: SQLite.SQLiteDatabase) {
  const row = await transaction.getFirstAsync<MetadataRow>("select value from location_store_metadata where key = 'capture_rejections'");
  const previous = parseDiagnosticCounts(row?.value ?? null);
  for (const [reason, count] of Object.entries(counts)) previous[reason] = (previous[reason] ?? 0) + count;
  await setMetadata("capture_rejections", JSON.stringify(previous), transaction);
}

export function recordLocationCaptureDiscard(reason: "invalid_timestamp" | "invalid_evidence" | "stale_epoch" | "foreign_place" | "no_owner" | "opted_out", count: number) {
  return serialiseLocationMutation(async () => recordCaptureRejections({ [reason]: count }, await database()));
}

function sanitiseEvidence(input: LocationEvidence) {
  const parsed = LocationEvidenceSchema.parse(input);
  if (
    parsed.horizontalAccuracyMeters != null &&
    parsed.horizontalAccuracyMeters > LOCATION_ENGINE_V2_CONFIG.maxAcceptedHorizontalAccuracyMeters
  ) {
    return { ...parsed, latitude: null, longitude: null, altitudeMeters: null, speedMetersPerSecond: null, courseDegrees: null };
  }
  return parsed;
}

/** A motion history read: the cursor it produced and the floor it was read under. */
export type MotionCaptureCommit = { next: MotionCaptureState; readFloorMs: number };

export async function persistLocationEvidence(items: LocationEvidence[], snapshot: LocationCaptureSnapshot,
  options: { motionCapture?: MotionCaptureCommit } = {}) {
  return serialiseLocationMutation(() => persistLocationEvidenceUnsafe(items, snapshot, options));
}

/** The motion cursor for the snapshot's binding: its own, or a fresh one from the binding. */
export async function readMotionCaptureState(snapshot: LocationCaptureSnapshot): Promise<MotionCaptureState | null> {
  return snapshot.binding ? motionCaptureStateFor(snapshot.binding) : null;
}

async function motionCaptureStateFor(binding: LocationCaptureBinding, transaction?: SQLite.SQLiteDatabase): Promise<MotionCaptureState> {
  const fresh: MotionCaptureState = { version: 1, bindingId: binding.id, floorMs: Date.parse(binding.boundAt), cursor: EMPTY_MOTION_CAPTURE_CURSOR };
  try {
    const db = transaction ?? await database();
    const row = await db.getFirstAsync<MetadataRow>("select value from location_store_metadata where key = ?",
      `${MOTION_CAPTURE_PREFIX}${binding.accountKey}`);
    const stored = JSON.parse(row?.value ?? "null") as MotionCaptureState | null;
    return stored?.version === 1 && stored.bindingId === binding.id && Number.isFinite(stored.floorMs) && stored.cursor
      ? { ...stored, floorMs: Math.max(stored.floorMs, fresh.floorMs) } : fresh;
  } catch { return fresh; }
}

async function persistLocationEvidenceUnsafe(items: LocationEvidence[], snapshot: LocationCaptureSnapshot,
  options: { motionCapture?: MotionCaptureCommit } = {}) {
  if (items.length === 0 && !options.motionCapture) return { insertedCount: 0, duplicateCount: 0, rejectedCount: 0, admittedIds: [] as string[] };
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.parse(now) + LOCATION_ENGINE_V2_CONFIG.rawEvidenceRetentionDays * 86_400_000).toISOString();
  const db = await database();
  let insertedCount = 0;
  let rejectedCount = 0;
  // Items that passed admission (inserted now or already journaled): only these may inform other
  // capture decisions, such as which saved places the phone watches (geofence.ts).
  let admittedIds: string[] = [];
  const rejections: Record<string, number> = {};
  const reject = (reason: string, count = 1) => { rejections[reason] = (rejections[reason] ?? 0) + count; rejectedCount += count; };
  try { await db.withExclusiveTransactionAsync(async (transaction) => {
    const binding = await readCaptureBinding(transaction);
    const owner = await readActiveMobileAccount();
    const reason = captureAdmissionSuspended || snapshot.revision !== captureRevision || snapshot.binding?.id !== binding?.id ? "stale_epoch"
      : !owner || !binding || !snapshot.context ? "no_owner"
      : binding.accountKey !== accountKey(owner) ? "owner_mismatch"
      : !binding.enabled || !await readLocationCaptureConsent(owner) ? "opted_out" : null;
    if (reason) { reject(reason, items.length); await recordCaptureRejections(rejections, transaction); return; }
    const key = binding!.accountKey;
    // A motion read under an older floor (a deletion committed while it ran)
    // is stale: none of it is admitted and the newer floor stays.
    if (options.motionCapture && (options.motionCapture.next.bindingId !== binding!.id ||
      (await motionCaptureStateFor(binding!, transaction)).floorMs !== options.motionCapture.readFloorMs)) {
      reject("stale_epoch", items.length); await recordCaptureRejections(rejections, transaction); return;
    }
    const row = await transaction.getFirstAsync<{ context_json: string }>(
      "select context_json from location_account_context where account_key = ?", key);
    const context = row ? JSON.parse(row.context_json) as LocationAccountContext : snapshot.context!;
    for (const item of items) {
      if (!isLocationCaptureSnapshotCurrent(snapshot)) throw new StaleLocationCaptureError();
      if (!Number.isFinite(Date.parse(item.occurredAt))) { reject("invalid_timestamp"); continue; }
      if (Date.parse(item.occurredAt) < Date.parse(binding!.boundAt)) { reject("before_binding"); continue; }
      // A foreground time-zone refresh can race an already-admitted capture without replacing its binding.
      if (item.deviceId !== context.deviceId || item.timeZone !== snapshot.context!.timeZone) { reject("source_mismatch"); continue; }
      if ((item.savedPlaceId || item.kind === "geofence_enter" || item.kind === "geofence_exit") &&
        !context.savedPlaces.some(place => place.id === item.savedPlaceId)) { reject("foreign_place"); continue; }
      const evidence = sanitiseEvidence(item);
      const result = await transaction.runAsync(
        `insert or ignore into location_evidence_journal
         (client_evidence_id, account_key, occurred_at, expires_at, evidence_json, inserted_at)
         values (?, ?, ?, ?, ?, ?)`,
        evidence.clientEvidenceId,
        key,
        evidence.occurredAt,
        expiresAt,
        JSON.stringify(evidence),
        now
      );
      insertedCount += result.changes;
      admittedIds.push(evidence.clientEvidenceId);
    }
    // The motion cursor advances only with the evidence it produced.
    if (options.motionCapture) {
      await setMetadata(`${MOTION_CAPTURE_PREFIX}${key}`, JSON.stringify(options.motionCapture.next), transaction);
    }
    await recordCaptureRejections(rejections, transaction);
    if (!await readLocationCaptureConsent(owner!) || !isLocationCaptureSnapshotCurrent(snapshot)) throw new StaleLocationCaptureError();
  }); } catch (error) {
    if (!(error instanceof StaleLocationCaptureError)) throw error;
    insertedCount = 0;
    admittedIds = [];
    rejectedCount = items.length;
    await recordCaptureRejections({ stale_epoch: items.length }, db);
  }
  await applyLocationRetentionUnsafe();
  // No local journal replay here (investigation 2026-10-12, 13 Oct): it re-ran the shared engine over the
  // whole seven-day journal (up to 5,000 location and 10,000 motion rows) after every stored sample, in
  // the background too, for diagnostics alone. See `refreshLocalJournalReplayIfDue`.
  return { insertedCount, duplicateCount: items.length - insertedCount - rejectedCount, rejectedCount, admittedIds };
}

/**
 * The local journal replay is a diagnostic projection (Settings › Sync help › Share location details reads
 * it); the server's replay is what logs and suggests time. It runs the whole shared engine over the
 * seven-day journal on the JS thread (about 1 s for 14,000 rows on a Mac, more on Hermes), so only that
 * export asks for it, at most this often (stability audit 22 Oct 2026, location-3): never a bootstrap
 * publish, foreground pass, account configuration or stored sample.
 */
export const LOCAL_JOURNAL_REPLAY_MIN_INTERVAL_MS = 10 * 60_000;

/** Re-runs the local journal at once (tests). */
export async function processPendingLocationEvidence(processingAt = new Date().toISOString()) {
  return serialiseLocationMutation(() => processPendingLocationEvidenceUnsafe(processingAt));
}

/**
 * Re-runs the local journal unless this account's last run, or last failed run, is under ten minutes old.
 * It never rejects: a failure (a stored row a newer schema no longer parses, an engine throw) is recorded
 * as an error name and a count and rolls back to the previous snapshot (stability audit location-4).
 */
export async function refreshLocalJournalReplayIfDue(now = Date.now()) {
  return serialiseLocationMutation(async (): Promise<LocationSegment[]> => {
    let failure: { key: string; previousCount: number } | null = null;
    const processingAt = new Date(now).toISOString();
    try {
      const current = await currentContext();
      if (!current) return [];
      const owned = parseOwnedDiagnosticMetadata(await metadata(`sync_diagnostics:${current.key}`));
      const belongs = diagnosticsBelongTo(owned, current.key);
      const lastRuns = belongs ? [owned.lastLocalReplayAt, owned.lastLocalReplayFailedAt]
        .map((value) => Date.parse(value ?? "")).filter(Number.isFinite) : [];
      const lastRun = lastRuns.length ? Math.max(...lastRuns) : Number.NaN;
      if (Number.isFinite(lastRun) && now >= lastRun && now - lastRun < LOCAL_JOURNAL_REPLAY_MIN_INTERVAL_MS) return [];
      failure = { key: current.key, previousCount: belongs ? owned.localReplayFailureCount ?? 0 : 0 };
      return await processPendingLocationEvidenceUnsafe(processingAt);
    } catch (error) {
      if (failure) {
        try {
          await updateOwnedDiagnostics(failure.key, {
            lastLocalReplayFailedAt: processingAt,
            lastLocalReplayError: error instanceof Error ? error.name.slice(0, 60) : "unknown",
            localReplayFailureCount: failure.previousCount + 1
          }, await database());
        } catch { /* A diagnostic about a diagnostic cannot fail its caller. */ }
      }
      return [];
    }
  });
}

async function processPendingLocationEvidenceUnsafe(processingAt = new Date().toISOString()) {
  const current = await currentContext();
  if (!current) return [];
  const db = await database();
  const startedAt = Date.now();
  const rows = await db.getAllAsync<EvidenceRow>(
    "select evidence_json from location_evidence_journal where account_key = ? order by occurred_at, client_evidence_id",
    current.key
  );
  const previous = await db.getFirstAsync<{ state_json: string }>(
    "select state_json from location_engine_state where account_key = ?",
    current.key
  );
  const priorState: LocationEngineState = previous
    ? JSON.parse(previous.state_json)
    : {
        algorithmVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
        mode: "idle",
        activeSegmentId: null,
        processedEvidenceIds: [],
        lastProcessedAt: null
      };
  const output = runLocationEngine({
    priorState,
    evidence: rows.map((row) => LocationEvidenceSchema.parse(JSON.parse(row.evidence_json))),
    savedPlaces: current.context.savedPlaces,
    acceptedLearnedPlaces: current.context.acceptedLearnedPlaces,
    config: LOCATION_ENGINE_V2_CONFIG,
    processingAt
  });
  const replayComputeMs = Date.now() - startedAt;
  await db.withExclusiveTransactionAsync(async (transaction) => {
    await transaction.runAsync(
      `insert into location_engine_state (account_key, state_json, updated_at) values (?, ?, ?)
       on conflict (account_key) do update set state_json = excluded.state_json, updated_at = excluded.updated_at`,
      current.key,
      JSON.stringify(output.nextState),
      processingAt
    );
    // Only a successful complete account-journal replay may replace current derived snapshots.
    // Failure rolls back state and snapshots together; evidence and upload work are untouched.
    await transaction.runAsync("delete from location_segment_snapshot where account_key = ?", current.key);
    for (const segment of output.segmentUpserts) {
      await transaction.runAsync(
        `insert into location_segment_snapshot (account_key, client_segment_id, segment_json, updated_at)
         values (?, ?, ?, ?)
         on conflict (account_key, client_segment_id) do update
         set segment_json = excluded.segment_json, updated_at = excluded.updated_at`,
        current.key,
        segment.clientSegmentId,
        JSON.stringify(segment),
        processingAt
      );
    }
    const rejectedCounts = output.rejectedEvidence.reduce<Record<string, number>>((counts, item) => {
      counts[item.reason] = (counts[item.reason] ?? 0) + 1;
      return counts;
    }, {});
    const acceptedTimes = output.acceptedEvidence.map((item) => item.evidence.occurredAt).sort();
    const gaps = output.segmentUpserts.flatMap((segment) =>
      segment.kind === "commute" && segment.continuityStatus === "uncertain_gap"
        ? [segment.gapDurationSeconds]
        : []
    );
    await setMetadata("last_engine_state", output.nextState.mode, transaction);
    await setMetadata(
      "active_provisional_segment_kind",
      output.nextState.mode === "moving" ? "commute" : output.nextState.mode === "idle" ? "" : "stay",
      transaction
    );
    await setMetadata("last_gap_duration_seconds", gaps.length ? String(Math.max(...gaps)) : "", transaction);
    await setMetadata("rejected_evidence_counts", JSON.stringify(rejectedCounts), transaction);
    await setMetadata("last_accepted_evidence_at", acceptedTimes.at(-1) ?? "", transaction);
    await updateOwnedDiagnostics(current.key, {lastEngineState:output.nextState.mode,
      lastLocalReplayAt:processingAt,lastLocalReplayComputeMs:replayComputeMs,lastLocalReplayInputCount:rows.length,
      activeProvisionalSegmentKind:output.nextState.mode === "moving" ? "commute" : output.nextState.mode === "idle" ? null : "stay",
      lastGapDurationSeconds:gaps.length ? Math.max(...gaps) : null,rejectedEvidenceCounts:rejectedCounts},transaction);
  });
  return output.segmentUpserts;
}

export async function readLocationSegments(): Promise<LocationSegment[]> {
  const current = await currentContext();
  if (!current) return [];
  const db = await database();
  const rows = await db.getAllAsync<SegmentRow>(
    "select segment_json from location_segment_snapshot where account_key = ? order by updated_at",
    current.key
  );
  return rows.map((row) => JSON.parse(row.segment_json) as LocationSegment);
}

type UploadSelection = { forceUploadRetry?: boolean; excludeBatchIds?: string[]; excludeEvidenceIds?: string[] };
export async function prepareLocationUploadBatch(owner?: MobileAccountOwner, selection: UploadSelection = {}) {
  return serialiseLocationMutation(() => prepareLocationUploadBatchUnsafe(owner,selection));
}

async function prepareLocationUploadBatchUnsafe(owner?: MobileAccountOwner, selection: UploadSelection = {}) {
  const current = owner
    ? await currentContextForOwner(owner)
    : await currentContext();
  if (!current) return null;
  const diagnosticScope = captureSyncDiagnosticScope(current.context);
  const db = await database();
  const excludedBatches=selection.excludeBatchIds??[];
  const excludedEvidence=selection.excludeEvidenceIds??[];
  const existing = await db.getFirstAsync<OutboxRow>(
    `select account_key, client_batch_id, body_json, attempt_count from location_upload_outbox
     where account_key = ? and state = 'pending'
       and (?=1 or next_attempt_at is null or next_attempt_at <= ?)
       ${excludedBatches.length ? `and client_batch_id not in (${excludedBatches.map(()=>'?').join(',')})` : ''}
     order by created_at, client_batch_id limit 1`,
    current.key,selection.forceUploadRetry?1:0,
    new Date().toISOString(),...excludedBatches
  );
  if (existing) return existing;
  const rows = await db.getAllAsync<EvidenceRow>(
    `select evidence_json from location_evidence_journal
     where account_key = ? and upload_state = 'pending'
       ${excludedEvidence.length ? `and client_evidence_id not in (${excludedEvidence.map(()=>'?').join(',')})` : ''}
     order by occurred_at, client_evidence_id limit ?`,
    current.key,...excludedEvidence,
    await activeUploadBatchLimit(db, current.key)
  );
  if (rows.length === 0) return null;
  const clientBatchId = generatedId("location-batch");
  const parsed = rows.map((row) => LocationEvidenceSchema.parse(JSON.parse(row.evidence_json)));
  // Motion & Fitness evidence travels in batches of its own: a server without
  // the motion schema refuses such a batch whole, and must never take location
  // readings with it.
  const motionBatch = parsed[0].kind === "motion_activity";
  const timeZone = parsed[0].timeZone;
  // The server requires one time zone per batch. Travel can leave unsent evidence from two zones.
  const evidence = parsed.filter((item) => item.timeZone === timeZone && (item.kind === "motion_activity") === motionBatch);
  const body = LocationEvidenceBatchRequestSchema.parse({
    clientBatchId,
    deviceId: current.context.deviceId,
    algorithmVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
    timeZone,
    rolloutMode: await getLocationRolloutMode(),
    semanticModeAcknowledgedAt: (await metadata(SEMANTIC_MODE_ACKNOWLEDGED_AT_KEY)) || undefined,
    historyMarker: (await metadata(historyMarkerKey(current.key))) || undefined,
    evidence
  });
  const now = new Date().toISOString();
  await db.withExclusiveTransactionAsync(async (transaction) => {
    await transaction.runAsync(
      `insert into location_upload_outbox
       (client_batch_id, account_key, body_json, state, created_at, updated_at)
       values (?, ?, ?, 'pending', ?, ?)`,
      clientBatchId,
      current.key,
      JSON.stringify(body),
      now,
      now
    );
    for (const item of evidence) {
      await transaction.runAsync(
        "update location_evidence_journal set client_batch_id = ?, upload_state = 'batched' where client_evidence_id = ?",
        clientBatchId,
        item.clientEvidenceId
      );
    }
  });
  recordSyncDiagnostic(diagnosticScope, { lane: "location_upload", event: "queued" }, clientBatchId);
  return {
    account_key: current.key,
    client_batch_id: clientBatchId,
    body_json: JSON.stringify(body),
    attempt_count: 0
  };
}

export type LocationSyncOptions = {
  forceReplay?: boolean;
  forceUploadRetry?: boolean;
  foregroundReplay?: boolean;
  signal?: AbortSignal;
  deadlineAt?: number;
};
type PermittedLocationSync = LocationSyncOptions & { capture: LocationCaptureSnapshot };
let lastSuccessfulReplay: { revision: number; mode: LocationRolloutMode; at: number } | undefined;

export async function locationSyncAllowed(capture: LocationCaptureSnapshot, checkingSignal?: AbortSignal) {
  const owner = capture.context;
  if (!owner) return false;
  let granted = false;
  try {
    if (isLocationCaptureSnapshotCurrent(capture) && await readLocationCaptureConsent(owner) &&
        isLocationCaptureSnapshotCurrent(capture)) {
      const [foreground, background] = await Promise.all([
        Location.getForegroundPermissionsAsync(),
        Location.getBackgroundPermissionsAsync()
      ]);
      granted = foreground.status === "granted" && background.status === "granted";
    }
  } catch {
    // An unreadable permission or consent leaves the durable queue untouched.
  }
  if (capture.revision !== captureRevision ||
      !mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), owner)) return false;
  const allowed = granted && isLocationCaptureSnapshotCurrent(capture);
  setAutomaticLocationTransferPaused(owner, !allowed);
  if (!allowed) {
    if (lastSuccessfulReplay?.revision === capture.revision) lastSuccessfulReplay = undefined;
    for (const [transfer, revision] of legacyLocationTransfers) {
      if (revision === capture.revision && transfer.signal !== checkingSignal) transfer.abort();
    }
    if (activeLocationSync?.capture.revision === capture.revision &&
        mobileAccountOwnersEqual(activeLocationSync.capture.context, owner) &&
        activeLocationSync.controller.signal !== checkingSignal) {
      activeLocationSync.permissionPaused = true;
      activeLocationSync.controller.abort();
    }
  }
  return allowed;
}

class LocationTransferPausedError extends Error {}

async function requireLocationTransferPermission(capture: LocationCaptureSnapshot, signal?: AbortSignal) {
  if (!await locationSyncAllowed(capture, signal)) throw new LocationTransferPausedError();
}

function assertLocationTransferCurrent(capture: LocationCaptureSnapshot, session: AuthenticatedSessionSnapshot) {
  if (!isAuthenticatedSessionSnapshotCurrent(session)) throw new StaleMobileSessionResponseError();
  if (!isLocationCaptureSnapshotCurrent(capture)) throw new LocationTransferPausedError();
}

/** The generic outbox still owns older automatic location events. Fence their network lease too. */
export async function openLegacyLocationTransfer(owner: MobileAccountOwner, signal?: AbortSignal) {
  const capture = await captureLocationOwnership();
  if (signal?.aborted || capture.revision !== captureRevision ||
      !mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), owner)) return undefined;
  if (!isLocationCaptureSnapshotCurrent(capture)) {
    setAutomaticLocationTransferPaused(owner, true);
    return undefined;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  const isCurrent = () => !controller.signal.aborted && isLocationCaptureSnapshotCurrent(capture);
  legacyLocationTransfers.set(controller, capture.revision);
  signal?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    isCurrent,
    mayDispatch: async () => {
      if (!await locationSyncAllowed(capture, controller.signal)) abort();
      return isCurrent();
    },
    release: () => {
      legacyLocationTransfers.delete(controller);
      signal?.removeEventListener("abort", abort);
    }
  };
}

export type LocationSyncResult = { synced: boolean; reason?: string; message?: string; outcome?: SyncLaneOutcome;
  acknowledgedCount?: number; uploadedBatchCount?: number; replayed?: boolean; finalisedSegmentCount?: number; semanticSegmentCount?: number; semanticChangeCount?: number;
  remainingEvidenceCount?:number|null; remainingBatchCount?:number|null; remainingPendingEvidence?: number|null; remainingBatches?: number|null; rejectedEvidenceCount?: number; nextRetryAt?: string|null; warnings?: string[] };
type LocationSyncPass = {
  result: LocationSyncResult;
  foregroundReplay: boolean;
  forceReplay: boolean;
  forceUploadRetry: boolean;
};
const locationCoalescer = createOwnerSyncCoalescer<LocationSyncPass>();

export { locationSyncChangedDashboard } from "./locationSyncChange";

export async function syncLocationEvidence(options: LocationSyncOptions = {}): Promise<LocationSyncResult> {
  const capture = await captureLocationOwnership();
  const owner = capture.context;
  if (!owner) return { synced: false, reason: "no_session", outcome: "authentication_required" };
  if (!await locationSyncAllowed(capture)) return { synced: true, reason: "location_paused", outcome: "complete" };
  const operation = async (): Promise<LocationSyncResult> => {
    if (!isLocationCaptureSnapshotCurrent(capture)) return { synced: true, reason: "location_paused", outcome: "complete" };
    if (!mobileAccountOwnersEqual(await getActiveLocationAccountIdentity(), owner)) {
      return { synced: false, reason: "session_changed", outcome: "cancelled" };
    }
    const controller = new AbortController();
    const active = { capture, controller, permissionPaused: false };
    activeLocationSync = active;
    const cancel = () => controller.abort();
    if (options.signal?.aborted) cancel();
    else options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      const bounded = { ...options, capture, signal: controller.signal, deadlineAt: Math.min(options.deadlineAt ?? Infinity, Date.now() + 45_000) };
      const result = await runPermittedLocationSync(owner, bounded);
      // An upload can bring word that the history was cleared elsewhere.
      await import("./historyClearing").then(({ finishLocationHistoryClearing }) => finishLocationHistoryClearing(owner))
        .catch(recordLocationStoreError);
      if (active.permissionPaused && !options.signal?.aborted && isLocationCaptureSnapshotCurrent(capture)) {
        // Permission denial completes this lane so unrelated sync can still publish its changes.
        return { ...result, synced: true, reason: "location_paused", outcome: "complete" };
      }
      return result;
    } finally {
      options.signal?.removeEventListener("abort", cancel);
      if (activeLocationSync === active) activeLocationSync = undefined;
    }
  };
  const forceReplay = Boolean(options.forceReplay);
  const forceUploadRetry = Boolean(options.forceUploadRetry);
  const foregroundReplay = Boolean(options.foregroundReplay);
  const run = (followUp: boolean) => locationCoalescer.run(accountKey(owner), followUp, async () => ({
    result: await operation(), foregroundReplay, forceReplay, forceUploadRetry
  }), async () => {});
  const pass = await run(forceReplay || forceUploadRetry);
  if (options.signal?.aborted || pass.result.reason === "location_paused" ||
      pass.result.outcome === "cancelled" || pass.result.outcome === "authentication_required") return pass.result;
  // A foreground caller that joined a plain pass still gets its replay policy checked.
  // An explicit retry can arrive while that automatic follow-up is pending.
  if ((forceReplay && !pass.forceReplay) || (forceUploadRetry && !pass.forceUploadRetry) ||
      (foregroundReplay && !pass.foregroundReplay && !await canReuseJoinedReplay(pass.result, capture))) {
    return (await run(true)).result;
  }
  return pass.result;
}

async function canReuseJoinedReplay(result: LocationSyncResult, capture: LocationCaptureSnapshot) {
  const completed = lastSuccessfulReplay;
  if (!result.replayed || completed?.revision !== capture.revision) return false;
  const mode = await getLocationRolloutMode();
  const age = Date.now() - completed.at;
  return lastSuccessfulReplay === completed && mode === completed.mode &&
    isLocationCaptureSnapshotCurrent(capture) && age >= 0 && age < LOCATION_FOREGROUND_REPLAY_COALESCE_MS;
}

async function runPermittedLocationSync(owner: MobileAccountOwner, options: PermittedLocationSync): Promise<LocationSyncResult> {
  const { warningsRequireFollowUp, ...result } = await synchroniseLocationEvidenceUnsafe(owner, options);
  if (result.reason === "location_paused") return result;
  if (!mobileAccountOwnersEqual(await getActiveLocationAccountIdentity(), owner)) {
    return { ...result, synced: false, reason: "session_changed", outcome: "cancelled" };
  }
  const db = await database();
  const counts = await db.getFirstAsync<{pending:number;rejected:number}>(`select count(*) filter(where upload_state in ('pending','batched')) as pending,
    count(*) filter(where upload_state='rejected') as rejected from location_evidence_journal where account_key=?`, accountKey(owner));
  const batches = await db.getFirstAsync<{pending:number;nextRetryAt:string|null}>(`select count(*) as pending,min(next_attempt_at) as nextRetryAt
    from location_upload_outbox where account_key=? and state='pending'`, accountKey(owner));
  const remaining = counts?.pending ?? 0;
  const remainingBatches = batches?.pending ?? 0;
  const outcome: SyncLaneOutcome = result.outcome ?? (!result.synced ? "server_busy" : counts?.rejected ? "needs_attention" : remaining > 0 || remainingBatches > 0 ?
    batches?.nextRetryAt && Date.parse(batches.nextRetryAt) > Date.now() ? "backoff" : "partial" : warningsRequireFollowUp ? "partial" : "complete");
  return { ...result, synced: outcome === "complete", outcome, remainingEvidenceCount: remaining, remainingBatchCount: remainingBatches,
    remainingPendingEvidence: remaining, remainingBatches, rejectedEvidenceCount: counts?.rejected ?? 0, nextRetryAt: batches?.nextRetryAt ?? null };
}

async function synchroniseLocationEvidenceUnsafe(
  owner: MobileAccountOwner,
  options: PermittedLocationSync
): Promise<LocationSyncResult & { warningsRequireFollowUp?: boolean }> {
  if (!await locationSyncAllowed(options.capture, options.signal)) return { synced: true, reason: "location_paused", outcome: "complete" };
  let sessionRead: Awaited<ReturnType<typeof readOwnedAuthenticatedSessionSnapshot>>;
  try {
    sessionRead = await readOwnedAuthenticatedSessionSnapshot(owner);
  } catch (error) {
    if (!(error instanceof SecureSessionUnavailableError)) throw error;
    await recordLocationStoreError(error).catch(() => undefined);
    return {
      synced: false,
      reason: "session_unavailable" as const,outcome:"backoff",
      message: error.message,
      acknowledgedCount: 0,
      uploadedBatchCount: 0,
      replayed: false
    };
  }
  if (sessionRead.status !== "authenticated") {
    return { synced: false, reason: "no_session" as const,outcome:"authentication_required" };
  }
  const session = sessionRead.snapshot;
  const db = await database();
  let acknowledgedCount = 0;
  let uploadedBatchCount = 0;
  let rejectedBatchCount = 0;
  let warningsRequireFollowUp = false;
  const attemptedBatches:string[]=[];const attemptedEvidence:string[]=[];const warnings:string[]=[];
  for (let batchIndex = 0; batchIndex < MAX_LOCATION_UPLOAD_BATCHES_PER_SYNC; batchIndex += 1) {
    if(options.signal?.aborted||Date.now()>=(options.deadlineAt??Infinity)) return {synced:false,outcome:"cancelled",acknowledgedCount,uploadedBatchCount,warnings};
    const preparation = await prepareOwnedLocationBatch({
      isCurrent: () => isLocationSyncOwnershipCurrent(owner, session),
      prepare: () => prepareLocationUploadBatch(owner,{forceUploadRetry:options.forceUploadRetry,excludeBatchIds:attemptedBatches,excludeEvidenceIds:attemptedEvidence})
    });
    if (preparation.status === "session_changed") {
      return interruptedLocationSyncResult(acknowledgedCount, uploadedBatchCount);
    }
    if (preparation.status === "empty") break;
    attemptedBatches.push(preparation.batch.client_batch_id);
    attemptedEvidence.push(...LocationEvidenceBatchRequestSchema.parse(JSON.parse(preparation.batch.body_json)).evidence.map(item=>item.clientEvidenceId));
    const attempt = await uploadLocationEvidenceBatch(
      owner,
      session,
      db,
      preparation.batch, options
    );
    if (attempt.status === "success") {
      warnings.push(...(attempt.warnings??[]));
      warningsRequireFollowUp ||= attempt.warningsRequireFollowUp;
      acknowledgedCount += attempt.acknowledgedCount;
      uploadedBatchCount += 1;
      lastSuccessfulReplay = undefined;
      continue;
    }
    if (attempt.status === "rejected") {
      rejectedBatchCount += 1;
      continue;
    }
    if (attempt.reason === "location_paused") {
      return { synced: true, reason: "location_paused", outcome: "complete", acknowledgedCount, uploadedBatchCount };
    }
    if (attempt.reason === "session_changed") {
      return interruptedLocationSyncResult(acknowledgedCount, uploadedBatchCount);
    }
    return {
      synced: false,
      reason: attempt.reason,
      outcome: attempt.outcome,
      warnings,
      message: attempt.message,
      acknowledgedCount,
      uploadedBatchCount,
      replayed: false
    };
  }

  const now = Date.now();
  const replayState = await serialiseOwnedLocationMutation(owner, session, async () => ({
    lastAttemptAt: await metadata("last_server_replay_attempt_at"),
    mode: await getLocationRolloutMode()
  }));
  if (!replayState) {
    return interruptedLocationSyncResult(acknowledgedCount, uploadedBatchCount);
  }
  // Upload already-queued legacy evidence for a safe receipt, but this device no longer
  // requests continuous replay after switching to the saved-place visit journal.
  const shouldReplay = !options.capture.context?.savedPlaceVisitsOnly && shouldRequestLocationReplay({
    force: Boolean(options.forceReplay),
    foreground: options.foregroundReplay,
    lastSuccessAt: lastSuccessfulReplay?.revision === options.capture.revision && lastSuccessfulReplay.mode === replayState.mode
      ? lastSuccessfulReplay.at : undefined,
    uploadedBatchCount,
    lastAttemptAt: replayState.lastAttemptAt,
    now
  });
  if (!shouldReplay) {
    return {
      synced: rejectedBatchCount === 0,
      ...(rejectedBatchCount ? { reason: "invalid_batch" as const } : {}),
      acknowledgedCount,
      uploadedBatchCount,
      replayed: false, warnings, warningsRequireFollowUp
    };
  }

  if (!await isLocationSyncOwnershipCurrent(owner, session)) {
    return interruptedLocationSyncResult(acknowledgedCount, uploadedBatchCount);
  }
  const replay = await requestServerLocationReplay(owner, session, options);
  if (!replay.ok && "reason" in replay && replay.reason === "location_paused") {
    return { synced: true, reason: "location_paused", outcome: "complete", acknowledgedCount, uploadedBatchCount };
  }
  return {
    synced: replay.ok && rejectedBatchCount === 0,
    warnings:[...new Set([...warnings,...(replay.ok?replay.warnings??[]:[])])],
    warningsRequireFollowUp: warningsRequireFollowUp || (replay.ok && replay.warningsRequireFollowUp),
    ...(!replay.ok&&"outcome" in replay?{outcome:replay.outcome}:{}),
    ...(!replay.ok
      ? {
          reason: replay.reason === "session_changed"
            ? "session_changed" as const
            : "replay_failed" as const,
          message: replay.message
        }
      : rejectedBatchCount
        ? { reason: "invalid_batch" as const }
        : {}),
    acknowledgedCount,
    uploadedBatchCount,
    replayed: replay.ok,
    ...(replay.ok
      ? {
          finalisedSegmentCount: replay.finalisedSegmentCount,
          semanticSegmentCount: replay.semanticSegmentCount,
          ...(replay.semanticChangeCount === undefined ? {} : { semanticChangeCount: replay.semanticChangeCount })
        }
      : {})
  };
}

function interruptedLocationSyncResult(
  acknowledgedCount: number,
  uploadedBatchCount: number
) {
  return {
    synced: false,
    reason: "session_changed" as const,
    acknowledgedCount,
    uploadedBatchCount,
    replayed: false
  };
}

async function isLocationSyncOwnershipCurrent(
  owner: MobileAccountOwner,
  session: AuthenticatedSessionSnapshot
) {
  if (!isAuthenticatedSessionSnapshotCurrent(session)) return false;
  const activeOwner = await getActiveLocationAccountIdentity();
  return isAuthenticatedSessionSnapshotCurrent(session) &&
    mobileAccountOwnersEqual(activeOwner, owner);
}

async function serialiseOwnedLocationMutation<Result>(
  owner: MobileAccountOwner,
  session: AuthenticatedSessionSnapshot,
  operation: () => Promise<Result>
) {
  return serialiseLocationMutation(async () => {
    if (!await isLocationSyncOwnershipCurrent(owner, session)) return null;
    return operation();
  });
}

async function uploadLocationEvidenceBatch(
  owner: MobileAccountOwner,
  session: AuthenticatedSessionSnapshot,
  db: SQLite.SQLiteDatabase,
  batch: OutboxRow, options:PermittedLocationSync
): Promise<
  | { status: "success"; acknowledgedCount: number; warnings?: string[]; warningsRequireFollowUp: boolean }
  | { status: "rejected" }
  | {
      status: "stopped";
      reason: "payload_too_large" | "request_failed" | "session_changed" | "cancelled" | "authentication_required" | "location_paused";
      outcome?:SyncLaneOutcome;
      message?: string;
    }
> {
  const diagnosticScope = captureSyncDiagnosticScope(owner);
  const lane = "location_upload";
  const attempt = batch.attempt_count + 1;
  const record = (event: "attempted" | "authentication_required" | "rebatched" | "rejected" |
      "delivered" | "partial" | "retry_scheduled" | "interrupted", status?: number, retryAt?: number, reason?: SyncDiagnosticReason) =>
    recordSyncDiagnostic(diagnosticScope, { lane, event, attempt, status, retryAt, reason }, batch.client_batch_id);
  if (
    batch.account_key !== accountKey(owner) ||
    !await isLocationSyncOwnershipCurrent(owner, session)
  ) {
    return { status: "stopped", reason: "session_changed" };
  }
  let outboxChanged = false;
  let attemptStartedAt: number | undefined;
  let attemptDetails: LocationSyncDiagnostics | undefined;
  let attemptOutcome: LocationSyncAttempt["outcome"] = "failed";
  try {
    const request = await executeOwnedLocationRequest({
      isCurrent: () => isLocationSyncOwnershipCurrent(owner, session),
      request: () => fetchLocationSync(`${DAYFRAME_API_BASE}/api/location/evidence`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
          // The reply's Review count counts cards, an outing once (PR 12c).
          [REVIEW_COUNT_REQUEST_HEADER]: REVIEW_COUNT_CARDS
        },
        body: batch.body_json,signal:options.signal
      }, Math.max(1, Math.min(15_000, (options.deadlineAt ?? Date.now() + 15_000) - Date.now())),
        () => !options.signal?.aborted && isLocationSyncOwnershipCurrent(owner, session), {
          beforeDispatch: () => requireLocationTransferPermission(options.capture, options.signal),
          onDispatch: () => {
            assertLocationTransferCurrent(options.capture, session);
            attemptStartedAt = Date.now();
            record("attempted");
          }
        })
    });
    if (request.status === "session_changed") {
      return { status: "stopped", reason: "session_changed" };
    }
    const {response,body} = request.response;
    if (response.status === 401 || response.status === 403) {
      record("authentication_required", response.status);
      await invalidateMobileSessionIfCurrent(session.token);
      return {status:"stopped",reason:"authentication_required",outcome:"authentication_required"};
    }
    attemptDetails = locationResponseDiagnostics("evidence", response, body);
    const disposition = locationUploadDisposition(response.status);
    if (disposition === "shrink") {
      const parsed = LocationEvidenceBatchRequestSchema.parse(JSON.parse(batch.body_json));
      const nextLimit = Math.max(1, Math.floor(parsed.evidence.length / 2));
      const applied = await serialiseOwnedLocationMutation(owner, session, () =>
        db.withExclusiveTransactionAsync(async (transaction) => {
          outboxChanged = (await transaction.runAsync(
            "update location_upload_outbox set state = 'rejected', last_error = 'payload_too_large', updated_at = ? where client_batch_id = ?",
            new Date().toISOString(),
            batch.client_batch_id
          )).changes > 0;
          await transaction.runAsync(
            `update location_evidence_journal
             set upload_state = ?, client_batch_id = null
             where client_batch_id = ?`,
            parsed.evidence.length > 1 ? "pending" : "rejected",
            batch.client_batch_id
          );
          if (outboxChanged && parsed.evidence.length > 1) {
            const currentLimit = await activeUploadBatchLimit(transaction, batch.account_key);
            await setMetadata(uploadBatchLimitKey(batch.account_key), String(Math.min(nextLimit, currentLimit)), transaction);
          }
          await setMetadata("last_upload_error", "payload_too_large", transaction);
        })
      );
      if (applied === null) return { status: "stopped", reason: "session_changed" };
      record(!outboxChanged ? "interrupted" : parsed.evidence.length > 1 ? "rebatched" : "rejected", response.status);
      return { status: "stopped", reason: "payload_too_large" };
    }
    if (disposition === "reject") {
      const applied = await serialiseOwnedLocationMutation(owner, session, () =>
        db.withExclusiveTransactionAsync(async (transaction) => {
          outboxChanged = (await transaction.runAsync(
            "update location_upload_outbox set state = 'rejected', last_error = 'invalid_batch', updated_at = ? where client_batch_id = ?",
            new Date().toISOString(),
            batch.client_batch_id
          )).changes > 0;
          await transaction.runAsync(
            "update location_evidence_journal set upload_state = 'rejected' where client_batch_id = ?",
            batch.client_batch_id
          );
          await setMetadata("last_upload_error", "invalid_batch", transaction);
        })
      );
      if (applied === null) return { status: "stopped", reason: "session_changed" };
      record(outboxChanged ? "rejected" : "interrupted", response.status);
      return { status: "rejected" };
    }
    if (!response.ok) throw new LocationHttpResponseError(attemptDetails);
    const payload = body as {
      acknowledgedEvidenceIds?: string[];
      replayVersion?: string;
      rolloutMode?: LocationRolloutMode;
      warnings?: string[];
      historyMarker?: string;
    };
    const parsedBatch = LocationEvidenceBatchRequestSchema.parse(JSON.parse(batch.body_json));
    const partition = partitionAcknowledgedEvidence(
      parsedBatch.evidence.map((item) => item.clientEvidenceId),
      payload.acknowledgedEvidenceIds ?? []
    );
    const acknowledged = partition.acknowledgedIds;
    const serverMode = LocationRolloutModeSchema.safeParse(payload.rolloutMode);
    const applied = await serialiseOwnedLocationMutation(owner, session, async () => {
      const eligibility = await readSemanticEligibility(accountKey(owner));
      const existingSemanticAcknowledgement = eligibility && isSemanticMode(eligibility.mode) ? eligibility.acknowledgedAt : null;
      return db.withExclusiveTransactionAsync(async (transaction) => {
        for (const id of acknowledged) {
          await transaction.runAsync(
            "update location_evidence_journal set upload_state = 'acknowledged' where client_evidence_id = ?",
            id
          );
        }
        for (const id of partition.retryIds) {
          await transaction.runAsync(
            "update location_evidence_journal set upload_state = 'pending', client_batch_id = null where client_evidence_id = ?",
            id
          );
        }
        outboxChanged = (await transaction.runAsync(
          `update location_upload_outbox set state = ?, updated_at = ? where client_batch_id = ?`,
          partition.retryIds.length ? "partial" : "acknowledged",
          new Date().toISOString(),
          batch.client_batch_id
        )).changes > 0;
        await setMetadata("last_upload_at", new Date().toISOString(), transaction);
        await setMetadata("last_server_replay_version", payload.replayVersion ?? LOCATION_ENGINE_V2_CONFIG.algorithmVersion, transaction);
        if (serverMode.success) {
          const acknowledgement = isSemanticMode(serverMode.data)
            ? existingSemanticAcknowledgement || new Date().toISOString()
            : "";
          await setSemanticEligibility(accountKey(owner), serverMode.data, acknowledgement, transaction);
        }
        await setMetadata("last_upload_error", partition.retryIds.length?"partial_acknowledgement":"", transaction);
        await setMetadata(`last_upload_warnings:${accountKey(owner)}`,JSON.stringify(payload.warnings??[]),transaction);
        await updateOwnedDiagnostics(accountKey(owner),{lastUploadAt:new Date().toISOString(),lastUploadError:partition.retryIds.length?"partial_acknowledgement":null},transaction);
        // The history was cleared somewhere else since this phone last heard: what it still holds goes too, and
        // later readings carry the new marker so the server can tell them apart.
        const marker = typeof payload.historyMarker === "string" ? payload.historyMarker : null;
        if (marker && marker !== parsedBatch.historyMarker) await applyHistoryMarker(transaction, accountKey(owner), marker);
      });
    });
    if (applied === null) return { status: "stopped", reason: "session_changed" };
    attemptOutcome = partition.retryIds.length ? "partial" : "success";
    record(!outboxChanged ? "interrupted" : partition.retryIds.length ? "partial" : "delivered", response.status);
    return {
      status: "success",
      acknowledgedCount: acknowledged.length,
      warnings: payload.warnings,
      warningsRequireFollowUp: payload.warnings?.some(warning =>
        !(serverMode.success && serverMode.data === "v2_shadow" && warning === SHADOW_UPLOAD_NOTICE)
      ) ?? false
    };
  } catch (error) {
    if (error instanceof LocationTransferPausedError || options.signal?.aborted ||
        error instanceof Error && error.name === "AbortError") {
      if (attemptStartedAt !== undefined) record("interrupted");
      return error instanceof LocationTransferPausedError
        ? { status: "stopped", reason: "location_paused" }
        : { status: "stopped", reason: "cancelled", outcome: "cancelled" };
    }
    if (!await isLocationSyncOwnershipCurrent(owner, session)) {
      return { status: "stopped", reason: "session_changed" };
    }
    attemptDetails = locationErrorDiagnostics(error, "evidence");
    const message = locationFailureSummary(error);
    const exponentialDelay = Math.min(3_600_000, 30_000 * 2 ** Math.min(batch.attempt_count, 7));
    const jitteredDelay = Math.round(exponentialDelay * (0.8 + Math.random() * 0.4));
    const retryAt = Date.now() + jitteredDelay;
    const applied = await serialiseOwnedLocationMutation(owner, session, () =>
      db.withExclusiveTransactionAsync(async (transaction) => {
        outboxChanged = (await transaction.runAsync(
          `update location_upload_outbox
           set attempt_count = attempt_count + 1, last_error = ?,
               next_attempt_at = ?, updated_at = ? where client_batch_id = ?`,
          message,
          new Date(retryAt).toISOString(),
          new Date().toISOString(),
          batch.client_batch_id
        )).changes > 0;
        await setMetadata("last_upload_error", message, transaction);
        await updateOwnedDiagnostics(accountKey(owner), {lastUploadError:message},transaction);
      })
    );
    if (applied === null) return { status: "stopped", reason: "session_changed" };
    const transport = isMobileTransportFailure(error);
    if (!outboxChanged) record("interrupted", attemptDetails.httpStatus ?? undefined);
    else record("retry_scheduled", attemptDetails.httpStatus ?? undefined, retryAt,
      error instanceof MobileRequestTimeoutError ? "timeout" :
        transport ? "transport" :
        error instanceof InvalidMobileAcknowledgementError ? "invalid_acknowledgement" :
        attemptDetails.httpStatus ? "server" : undefined);
    return { status: "stopped", reason: "request_failed", message, outcome: transport ? "transport_failure" : "server_busy" };
  } finally {
    if (attemptStartedAt !== undefined) {
      await recordLocationAttempt(owner, session, "evidence", attemptStartedAt, attemptOutcome, attemptDetails, options.signal);
    }
  }
}

async function requestServerLocationReplay(
  owner: MobileAccountOwner,
  session: AuthenticatedSessionSnapshot,
  options: PermittedLocationSync
) {
  if(options.signal?.aborted||Date.now()>=(options.deadlineAt??Infinity))return {ok:false as const,reason:"cancelled" as const,outcome:"cancelled" as const,message:"Location pass ended."};
  const prepared = await serialiseOwnedLocationMutation(owner, session, async () => {
    const current = await currentContextForOwner(owner);
    if (!current) return null;
    const requestedMode = await getLocationRolloutMode();
    const semanticModeAcknowledgedAt = await metadata(SEMANTIC_MODE_ACKNOWLEDGED_AT_KEY);
    return { current, requestedMode, semanticModeAcknowledgedAt };
  });
  if (!prepared) {
    return {
      ok: false as const,
      reason: "session_changed" as const,
      message: "Location account changed before replay."
    };
  }
  let attemptStartedAt: number | undefined;
  let attemptDetails: LocationSyncDiagnostics | undefined;
  let attemptOutcome: LocationSyncAttempt["outcome"] = "failed";
  try {
    const request = await executeOwnedLocationRequest({
      isCurrent: () => isLocationSyncOwnershipCurrent(owner, session),
      request: () => fetchLocationSync(`${DAYFRAME_API_BASE}/api/location/replay`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.token}`,
          "Content-Type": "application/json",
          // The reply then carries the Review count for the evening reminder, and what the replay changed.
          // Counted in cards, an outing once (PR 12c).
          [REVIEW_COUNT_REQUEST_HEADER]: REVIEW_COUNT_CARDS,
          [SEMANTIC_CHANGE_COUNT_REQUEST_HEADER]: "1"
        },
        signal:options.signal,
        body: JSON.stringify({
          deviceId: prepared.current.context.deviceId,
          algorithmVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
          rolloutMode: prepared.requestedMode,
          ...(prepared.semanticModeAcknowledgedAt
            ? { semanticModeAcknowledgedAt: prepared.semanticModeAcknowledgedAt }
            : {})
        })
      }, Math.max(1, Math.min(15_000, (options.deadlineAt ?? Date.now() + 15_000) - Date.now())),
        async () => !options.signal?.aborted && await isLocationSyncOwnershipCurrent(owner, session) &&
          isLocationCaptureSnapshotCurrent(options.capture),
        {
          beforeDispatch: () => requireLocationTransferPermission(options.capture, options.signal),
          onDispatch: () => {
            assertLocationTransferCurrent(options.capture, session);
            attemptStartedAt = Date.now();
            lastSuccessfulReplay = undefined;
          }
        })
    });
    if (request.status === "session_changed") {
      return {
        ok: false as const,
        reason: "session_changed" as const,
        message: "Location account changed while replay was running."
      };
    }
    const {response,body} = request.response;
    if (response.status === 401 || response.status === 403) {
      await invalidateMobileSessionIfCurrent(session.token);
      return {ok:false as const,reason:"authentication_required" as const,outcome:"authentication_required" as const,message:"Location requires a new login."};
    }
    attemptDetails = locationResponseDiagnostics("replay", response, body);
    if (!response.ok) throw new LocationHttpResponseError(attemptDetails);
    const payload = LocationReplayResponseSchema.parse(body);
    const completedAt = new Date().toISOString();
    const applied = await serialiseOwnedLocationMutation(owner, session, async () => {
      const eligibility = await readSemanticEligibility(accountKey(owner));
      const existingSemanticAcknowledgement = eligibility && isSemanticMode(eligibility.mode) ? eligibility.acknowledgedAt : null;
      const replayDb = await database();
      await replayDb.withExclusiveTransactionAsync(async (transaction) => {
        await setMetadata("last_server_replay_at", completedAt, transaction);
        await setMetadata("last_server_replay_status", "success", transaction);
        await setMetadata("last_server_replay_version", payload.replayVersion, transaction);
        await setMetadata("last_server_replay_finalised_count", String(payload.finalisedSegmentCount), transaction);
        await setMetadata("last_server_replay_semantic_count", String(payload.semanticSegmentCount), transaction);
        await setMetadata("last_server_replay_error", "", transaction);
        await setMetadata(`last_replay_warnings:${accountKey(owner)}`,JSON.stringify(payload.warnings),transaction);
        await updateOwnedDiagnostics(accountKey(owner), {lastServerReplayAt:completedAt,lastServerReplayStatus:"success",
          lastServerReplayVersion:payload.replayVersion,lastServerReplayFinalisedCount:payload.finalisedSegmentCount,
          lastServerReplaySemanticCount:payload.semanticSegmentCount,lastServerReplayError:null},transaction);
        const acknowledgement = isSemanticMode(payload.rolloutMode)
          ? existingSemanticAcknowledgement || completedAt
          : "";
        await setSemanticEligibility(accountKey(owner), payload.rolloutMode, acknowledgement, transaction);
      });
    });
    if (applied === null) {
      return {
        ok: false as const,
        reason: "session_changed" as const,
        message: "Location account changed before replay was accepted."
      };
    }
    // These describe completed output. Other warnings may mean work was deferred.
    const completedReplay = payload.warnings.every(warning => warning === EVIDENCE_GAP_NOTICE ||
      (payload.rolloutMode === "v2_shadow" && warning === SHADOW_REPLAY_NOTICE));
    if (!options.signal?.aborted && isLocationCaptureSnapshotCurrent(options.capture) &&
        payload.clientAcknowledgedMode && payload.rolloutMode === prepared.requestedMode &&
        completedReplay && (!isSemanticMode(payload.rolloutMode) || prepared.semanticModeAcknowledgedAt)) {
      lastSuccessfulReplay = { revision: options.capture.revision, mode: payload.rolloutMode, at: Date.parse(completedAt) };
    }
    attemptOutcome = "success";
    return {
      ok: true as const,
      finalisedSegmentCount: payload.finalisedSegmentCount,
      semanticSegmentCount: payload.semanticSegmentCount,
      ...(payload.semanticChangeCount === undefined ? {} : { semanticChangeCount: payload.semanticChangeCount }),
      warnings: payload.warnings,
      warningsRequireFollowUp: !completedReplay
    };
  } catch (error) {
    if(options.signal?.aborted||error instanceof Error&&error.name==="AbortError")return {ok:false as const,reason:"cancelled" as const,outcome:"cancelled" as const,message:"Location pass ended."};
    if (error instanceof LocationTransferPausedError || !isLocationCaptureSnapshotCurrent(options.capture)) {
      return { ok: false as const, reason: "location_paused" as const };
    }
    if (!await isLocationSyncOwnershipCurrent(owner, session)) {
      return {
        ok: false as const,
        reason: "session_changed" as const,
        message: "Location account changed while replay was running."
      };
    }
    attemptDetails = locationErrorDiagnostics(error, "replay");
    const message = locationFailureSummary(error);
    const applied = await serialiseOwnedLocationMutation(owner, session, async () => {
      const replayDb = await database();
      await replayDb.withExclusiveTransactionAsync(async (transaction) => {
        await setMetadata("last_server_replay_status", "failed", transaction);
        await setMetadata("last_server_replay_error", message, transaction);
        await updateOwnedDiagnostics(accountKey(owner), {lastServerReplayStatus:"failed",lastServerReplayError:message},transaction);
      });
    });
    if (applied === null) {
      return {
        ok: false as const,
        reason: "session_changed" as const,
        message: "Location account changed before replay failure was recorded."
      };
    }
    return { ok: false as const, message,outcome:(isMobileTransportFailure(error)?"transport_failure":"server_busy") as SyncLaneOutcome };
  } finally {
    if (attemptStartedAt !== undefined) {
      const dispatchedAt = new Date(attemptStartedAt).toISOString();
      await serialiseOwnedLocationMutation(owner, session, () =>
        setMetadata("last_server_replay_attempt_at", dispatchedAt)
      ).catch(() => undefined);
      await recordLocationAttempt(owner, session, "replay", attemptStartedAt, attemptOutcome, attemptDetails, options.signal);
    }
  }
}

export async function applyLocationRetention() {
  return serialiseLocationMutation(applyLocationRetentionUnsafe);
}

async function applyLocationRetentionUnsafe() {
  const db = await database();
  const now = new Date().toISOString();
  const expired = await db.runAsync(RETENTION_EXPIRY_SQL, now);
  for (const [motion, cap] of [[false, MAX_LOCAL_EVIDENCE_ITEMS], [true, MAX_LOCAL_MOTION_ITEMS]] as const) {
    const kind = `${MOTION_KIND_EXPRESSION} = ${motion ? 1 : 0}`;
    const count = await db.getFirstAsync<{ count: number }>(retentionKindCountSql(motion));
    const overflow = (count?.count ?? 0) - cap;
    if (overflow <= 0) continue;
    const result = await db.runAsync(
      `delete from location_evidence_journal where client_evidence_id in (
         select client_evidence_id from location_evidence_journal
         where upload_state in ('acknowledged', 'rejected') and ${kind}
         order by case upload_state when 'acknowledged' then 0 else 1 end, occurred_at
         limit ?
       )`,
      overflow
    );
    const prior = Number(await metadata("dropped_evidence_count") ?? 0);
    await setMetadata("dropped_evidence_count", String(prior + result.changes));
  }
  await db.runAsync(SETTLED_UPLOAD_EXPIRY_SQL,
    new Date(Date.parse(now) - SETTLED_UPLOAD_RETENTION_MS).toISOString(), SETTLED_UPLOAD_EXPIRY_BATCH);
  await setMetadata("retention_cleanup_deleted_count", String(expired.changes));
  await setMetadata("retention_cleanup_at", now);
  return { deletedCount: expired.changes, cleanedAt: now };
}

export async function clearActiveLocationAccountData() {
  const binding = await readLocationCaptureBinding();
  return endLocationOwnership(binding, true);
}

export function endLocationOwnership(expected: LocationCaptureBinding | null, deleteOwnedData = false,
  options: { owner?: MobileAccountOwner; isCurrent?: () => boolean; revision?: number } = {}) {
  const revision = options.revision ?? captureRevision;
  const isCurrent = () => revision === captureRevision && (options.isCurrent?.() ?? true);
  return serialiseLocationMutation(async () => {
    const db = await database();
    const binding = await readCaptureBinding();
    if (!isCurrent() || binding?.id !== expected?.id) return false;
    const key = options.owner ? accountKey(options.owner) : expected?.accountKey ?? await metadata(ACTIVE_ACCOUNT_KEY);
    if (binding && binding.accountKey !== key) return false;
    const eligibility = key && !deleteOwnedData ? await readSemanticEligibility(key) : null;
    try { await db.withExclusiveTransactionAsync(async (transaction) => {
      if (!isCurrent()) throw new StaleLocationCaptureError();
      if (key && deleteOwnedData) {
        for (const table of ["location_evidence_journal", "location_engine_state", "location_segment_snapshot", "location_upload_outbox", "location_account_context"]) {
          await transaction.runAsync(`delete from ${table} where account_key = ?`, key);
        }
        await transaction.runAsync("delete from location_store_metadata where key in (?, ?, ?, ?)",
          `${SEMANTIC_ELIGIBILITY_PREFIX}${key}`, `${MOTION_CAPTURE_PREFIX}${key}`, uploadBatchLimitKey(key), historyMarkerKey(key));
      } else if (key && eligibility) {
        await setMetadata(`${SEMANTIC_ELIGIBILITY_PREFIX}${key}`, JSON.stringify(eligibility), transaction);
      }
      if (key) await transaction.runAsync("delete from location_store_metadata where key = ?", `sync_diagnostics:${key}`);
      await transaction.runAsync("delete from location_store_metadata where key in (?, ?, ?, ?, ?, ?)",
        ACTIVE_ACCOUNT_KEY, ACTIVE_DEVICE_KEY, ACTIVE_TIME_ZONE_KEY, ROLLOUT_MODE_KEY,
        SEMANTIC_MODE_ACKNOWLEDGED_AT_KEY, CAPTURE_BINDING_KEY);
      if (!isCurrent()) throw new StaleLocationCaptureError();
    }); } catch (error) {
      if (!(error instanceof StaleLocationCaptureError)) throw error;
      return false;
    }
    return true;
  });
}

/** Coordinate-free: a Motion & Fitness history query or its admission failed and will be retried. */
export function recordMotionCaptureFailure() {
  return serialiseLocationMutation(async () => {
    const count = Number(await metadata("motion_capture_failure_count") ?? 0);
    await setMetadata("motion_capture_failure_count", String(count + 1));
  });
}

export function recordLocationCaptureCleanupFailure() {
  return serialiseLocationMutation(async () => {
    const count = Number(await metadata("capture_cleanup_failure_count") ?? 0);
    await setMetadata("capture_cleanup_failure_count", String(count + 1));
  });
}

/**
 * Clears the readings of the account that asked, whoever is signed in by the time this runs. Decided where it
 * clears: an answer that arrives after its sign-in ended, or after a newer clearing, takes nothing captured since.
 */
export async function deleteRetainedLocationEvidence(
  owner: MobileAccountOwner, historyMarker?: string, isCurrent: () => boolean = () => true
) {
  const key = accountKey(owner);
  return serialiseLocationMutation(async () => {
    const db = await database();
    let result = { deletedCount: 0, cleared: false, superseded: false };
    await db.withExclusiveTransactionAsync(async (transaction) => {
      if (!isCurrent()) {
        result.superseded = true;
        return;
      }
      if (!historyMarker) {
        result = { deletedCount: await clearRetainedEvidence(transaction, key), cleared: true, superseded: false };
        return;
      }
      const known = await readHistoryMarker(transaction, key);
      const deletedCount = await applyHistoryMarker(transaction, key, historyMarker);
      result = { deletedCount: deletedCount ?? 0, cleared: deletedCount !== null, superseded: deletedCount === null && known !== historyMarker };
    });
    return result;
  });
}

/** Clears for a marker later than the last one applied here, and keeps it with the clearing itself; null if it isn't later. */
async function applyHistoryMarker(transaction: SQLite.SQLiteDatabase, key: string, marker: string) {
  if (!isLaterHistoryMarker(marker, await readHistoryMarker(transaction, key))) return null;
  const deletedCount = await clearRetainedEvidence(transaction, key);
  await setMetadata(historyMarkerKey(key), marker, transaction);
  return deletedCount;
}

/** When the last clearing here happened, while its other copies are still to go. */
export function readUnfinishedHistoryClearing(owner: MobileAccountOwner) {
  return metadata(historyClearingKey(accountKey(owner)));
}

/** A clearing since then has its own copies to remove, and stays. */
export function settleHistoryClearing(owner: MobileAccountOwner, clearedAt: string) {
  return serialiseLocationMutation(async () => {
    await (await database()).runAsync("delete from location_store_metadata where key = ? and value = ?",
      historyClearingKey(accountKey(owner)), clearedAt);
  });
}

async function readHistoryMarker(transaction: SQLite.SQLiteDatabase, key: string) {
  const row = await transaction.getFirstAsync<MetadataRow>(
    "select value from location_store_metadata where key = ?", historyMarkerKey(key));
  return row?.value;
}

/** Markers are the server's own instants. */
function isLaterHistoryMarker(marker: string, known: string | undefined) {
  return !known || !(Date.parse(marker) <= Date.parse(known));
}

async function clearRetainedEvidence(transaction: SQLite.SQLiteDatabase, key: string) {
  const result = await transaction.runAsync(
    "delete from location_evidence_journal where account_key = ?",
    key
  );
  await transaction.runAsync("delete from location_upload_outbox where account_key = ?", key);
  await transaction.runAsync("delete from location_engine_state where account_key = ?", key);
  const clearedAt = new Date();
  await setMetadata(historyClearingKey(key), clearedAt.toISOString(), transaction);
  // iOS keeps a week of Motion & Fitness history: never read the deleted part back.
  const binding = await readCaptureBinding(transaction);
  if (binding?.accountKey === key) {
    // Readings iOS or the native journal still holds from before now are refused when they arrive.
    await setMetadata(CAPTURE_BINDING_KEY, JSON.stringify({ ...binding, boundAt: clearedAt.toISOString() }), transaction);
    await setMetadata(`${MOTION_CAPTURE_PREFIX}${key}`, JSON.stringify({
      version: 1, bindingId: binding.id, floorMs: clearedAt.getTime(), cursor: EMPTY_MOTION_CAPTURE_CURSOR
    } satisfies MotionCaptureState), transaction);
  }
  return result.changes;
}

/** With `owner`, only that account's location data is read (nothing when the store holds another). */
export async function getLocationStoreDiagnostics(owner?: MobileAccountOwner): Promise<LocationStoreDiagnostics> {
  const current = owner ? await currentContextForOwner(owner) : await currentContext();
  const diagnosticSession = current ? await readOwnedAuthenticatedSessionSnapshot(current.context) : null;
  const db = await database();
  const counts = current
    ? await db.getFirstAsync<{
        pending: number;
        acknowledged: number;
        segments: number;
        outbox: number;
        oldest: string | null;
        oldestUnsynchronised: string | null;
        lastAccepted: string | null;
      }>(
        `select
          (select count(*) from location_evidence_journal where account_key = ? and upload_state in ('pending', 'batched')) as pending,
          (select count(*) from location_evidence_journal where account_key = ? and upload_state = 'acknowledged') as acknowledged,
          (select count(*) from location_segment_snapshot where account_key = ?) as segments,
          (select count(*) from location_upload_outbox where account_key = ? and state = 'pending') as outbox,
          (select min(occurred_at) from location_evidence_journal where account_key = ?) as oldest,
          (select min(occurred_at) from location_evidence_journal where account_key = ? and upload_state in ('pending', 'batched')) as "oldestUnsynchronised",
          (select max(occurred_at) from location_evidence_journal where account_key = ? and upload_state != 'rejected') as "lastAccepted"`,
        current.key,
        current.key,
        current.key,
        current.key,
        current.key,
        current.key,
        current.key
      )
    : null;
  const retry=current?await db.getFirstAsync<{nextRetryAt:string|null;ready:number}>(`select
    (select min(next_attempt_at) from location_upload_outbox where account_key=? and state='pending') as nextRetryAt,
    (select count(*) from location_evidence_journal where account_key=? and upload_state='pending')+
    (select count(*) from location_upload_outbox where account_key=? and state='pending' and next_attempt_at is null) as ready`,current.key,current.key,current.key):null;
  const warningText=current?await metadata(`last_replay_warnings:${current.key}`):null;
  const owned = parseOwnedDiagnosticMetadata(current ? await metadata(`sync_diagnostics:${current.key}`) : null);
  let semanticWarnings:string[]=[];
  for(const raw of [warningText,current?await metadata(`last_upload_warnings:${current.key}`):null]) {try {const parsed=JSON.parse(raw??"[]");if(Array.isArray(parsed))semanticWarnings.push(...parsed.filter(value=>typeof value==="string"));} catch {}}
  const result: LocationStoreDiagnostics = {
    nextRetryAt:retry?.ready?null:retry?.nextRetryAt??null,semanticWarnings,
    engineVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
    rolloutMode: await getLocationRolloutMode(),
    accountConfigured: Boolean(current),
    savedPlaceCatalogueCount: current?.context.savedPlaces.length ?? 0,
    pendingEvidenceCount: counts?.pending ?? 0,
    acknowledgedEvidenceCount: counts?.acknowledged ?? 0,
    outboxCount: counts?.outbox ?? 0,
    segmentCount: counts?.segments ?? 0,
    oldestEvidenceAt: counts?.oldest ?? null,
    oldestUnsynchronisedAt: counts?.oldestUnsynchronised ?? null,
    lastAcceptedEvidenceAt: counts?.lastAccepted ?? null,
    lastEngineState: owned.lastEngineState ?? null,
    lastLocalReplayAt: owned.lastLocalReplayAt ?? null,
    lastLocalReplayComputeMs: owned.lastLocalReplayComputeMs ?? null,
    lastLocalReplayInputCount: owned.lastLocalReplayInputCount ?? null,
    lastLocalReplayFailedAt: owned.lastLocalReplayFailedAt ?? null,
    lastLocalReplayError: owned.lastLocalReplayError ?? null,
    localReplayFailureCount: owned.localReplayFailureCount ?? 0,
    activeProvisionalSegmentKind: owned.activeProvisionalSegmentKind ?? null,
    lastGapDurationSeconds: owned.lastGapDurationSeconds ?? null,
    rejectedEvidenceCounts: owned.rejectedEvidenceCounts ?? {},
    captureRejectedEvidenceCounts: parseDiagnosticCounts(await metadata("capture_rejections")),
    legacyUnboundDeletedCount: Number(await metadata("legacy_unbound_deleted_count") ?? 0),
    captureCleanupFailureCount: Number(await metadata("capture_cleanup_failure_count") ?? 0),
    motionCaptureFailureCount: Number(await metadata("motion_capture_failure_count") ?? 0),
    lastUploadAt: owned.lastUploadAt ?? null,
    lastServerReplayVersion: owned.lastServerReplayVersion ?? null,
    lastServerReplayAt: owned.lastServerReplayAt ?? null,
    lastServerReplayStatus: owned.lastServerReplayStatus ?? null,
    lastServerReplayFinalisedCount: owned.lastServerReplayFinalisedCount ?? 0,
    lastServerReplaySemanticCount: owned.lastServerReplaySemanticCount ?? 0,
    lastServerReplayError: owned.lastServerReplayError ?? null,
    lastUploadError: owned.lastUploadError ?? null,
    droppedEvidenceCount: Number(await metadata("dropped_evidence_count") ?? 0),
    retentionCleanupDeletedCount: Number(await metadata("retention_cleanup_deleted_count") ?? 0),
    retentionCleanupAt: await metadata("retention_cleanup_at")
  };
  const canReadAttempts = current && diagnosticsBelongTo(owned, current.key) &&
    diagnosticSession?.status === "authenticated" && await isLocationSyncOwnershipCurrent(current.context, diagnosticSession.snapshot);
  return {...result,
    uploadAttempt: canReadAttempts ? parseLocationSyncAttempt(owned.uploadAttempt, "evidence") : null,
    replayAttempt: canReadAttempts ? parseLocationSyncAttempt(owned.replayAttempt, "replay") : null};

}

function parseReplayStatus(value: string | null): LocationStoreDiagnostics["lastServerReplayStatus"] {
  return value === "success" || value === "failed" ? value : null;
}

function parseDiagnosticCounts(value: string | null) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([key, count]) =>
        typeof count === "number" && Number.isFinite(count) ? [[key, count]] : []
      )
    );
  } catch {
    return {};
  }
}

export async function recordLocationStoreError(error: unknown) {
  const message = error instanceof Error ? error.message.slice(0, 200) : "Location service failed.";
  await serialiseLocationMutation(() => setMetadata("last_upload_error", message));
}

export function evidenceFromExpoLocation(input: {
  coords: {
    latitude: number;
    longitude: number;
    accuracy?: number | null;
    altitude?: number | null;
    speed?: number | null;
    heading?: number | null;
  };
  timestamp: number;
  mocked?: boolean;
}, context: { deviceId: string; timeZone: string }, kind: LocationEvidence["kind"] = "standard_location") {
  const occurredAt = new Date(input.timestamp).toISOString();
  return LocationEvidenceSchema.parse({
    clientEvidenceId: `${context.deviceId}-${kind}-${input.timestamp}`,
    deviceId: context.deviceId,
    algorithmVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
    kind,
    occurredAt,
    latitude: input.coords.latitude,
    longitude: input.coords.longitude,
    horizontalAccuracyMeters: input.coords.accuracy ?? null,
    altitudeMeters: input.coords.altitude ?? null,
    speedMetersPerSecond: input.coords.speed != null && input.coords.speed >= 0 ? input.coords.speed : null,
    courseDegrees: input.coords.heading != null && input.coords.heading >= 0 ? input.coords.heading : null,
    sourceTimestamp: occurredAt,
    receivedAt: new Date().toISOString(),
    timeZone: context.timeZone,
    isSimulated: input.mocked ?? false
  });
}
