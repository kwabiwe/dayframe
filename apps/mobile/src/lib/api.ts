import { DAYFRAME_BACKEND_ID } from "./backendIdentity";
import { isPermanentlyFailedQueuedEvent, permanentStatusCodes } from "./queuePermanence";
import type { HealthCaptureOwner } from "./healthSyncStore";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { subscribeMobileSignedOut } from "./mobileSessionTransition";
import { AppState } from "react-native";
import {
  isLegacyAutomaticLocationSource,
  isPausedLegacyLocationEvent
} from "./location/automaticTransferPause";
import {
  ActivityEventInputSchema,
  LocationReviewEvidenceDtoSchema,
  TimelineItemEvidenceDtoSchema,
  type TimelineItemEvidenceDto,
  REVIEW_COUNT_CARDS,
  REVIEW_COUNT_REQUEST_HEADER,
  LIVE_ACTIVITY_START_HEADER,
  TIME_ENTRY_CACHE_RECEIPT_HEADER,
  TIME_ENTRY_CLIENT_COMMAND_ID_HEADER,
  type ActivityEventInput,
  type PlaceVisitStats,
  type ActivityEventType,
  type CategoryUsageRank,
  type EventSource,
  type HealthAutoLogMappings,
  type HealthImportPreferences,
  type LocationDisplayAddress,
  type LocationTimeline,
  type LocationRolloutMode,
  type LocationReviewAction,
  type LocationReviewEvidenceDto,
  type PlaceRole,
  type RecentActivitySuggestion,
  type RecentActivitySuggestionCandidate,
  type TimerStateFingerprint,
  DASHBOARD_REVISION_HEADER,
  DASHBOARD_SCOPE_HEADER
} from "@dayframe/shared";
import { DAYFRAME_API_BASE, IS_DAYFRAME_STAGING } from "./config";
import {
  MobileApiResponseError,
  MobileHttpResponseError,
  MobileRequestTimeoutError,
  StaleMobileSessionResponseError,
  isMobileTransportFailure,
  mobileFetch,
  mobileJsonRequest,
  InvalidMobileAcknowledgementError,
  mobileFetchWithTimeout,
  mobileResponseWithTimeout
} from "./mobile-network";
import {
  bindAuthenticatedSessionOwner,
  clearSessionToken,
  getSessionToken,
  isAuthenticatedSessionSnapshotCurrent,
  type AuthenticatedSessionSnapshot,
  readAuthenticatedSessionSnapshot,
  readOwnedAuthenticatedSessionSnapshot,
  setSessionToken,
  subscribeAuthenticatedSession
} from "./secure-session";
import { deliverSessionRevocations, recordSessionRevocation } from "./sessionRevocation";
import {
  activateMobileAccount,
  deactivateMobileAccount,
  getActiveMobileAccountSnapshot,
  subscribeActiveMobileAccount,
  mobileAccountKey,
  mobileAccountOwnersEqual,
  readActiveMobileAccount,
  type MobileAccountOwner
} from "./mobileAccount";
import {
  markPendingTimerStopFailure,
  readPendingTimerStops,
  removePendingTimerStop,
  timerStopOwnerMatches,
  type PendingTimerStop,
  type TimerStopOwner
} from "./timerStopOutbox";
import {
  endAllTimerBackgroundExecution,
  getTimerBackgroundExecutionSnapshot,
  reserveTimerBackgroundExecution,
  withTimerBackgroundExecutionReservation
} from "./timerBackgroundExecution";
import { isExplicitTimerMutationEventType } from "./timerMutationEvents";
import { withJsTask } from "./jsTasks";
import { captureSyncDiagnosticScope, MAX_SYNC_DIAGNOSTIC_RECORDS, recordSyncDiagnostic, type SyncDiagnosticReason } from "./syncDiagnosticHistory";
import { acknowledgeSupersededTimerStart, acknowledgeTimerCacheEffect, readTimerCacheRevision, timerCacheEntryEffect, type TimerCacheEffect } from "./timerCacheAcknowledgements";

const QUEUE_KEY = "dayframe.offlineQueue.v1";
const TIMER_ENTRY_ID_CORRELATIONS_KEY = "dayframe.timerEntryIdCorrelations.v1";
/**
 * Unreadable queue or correlation containers are moved here, never dropped (stability audit 22 Oct 2026,
 * iphone-timer-sync-12). Device-scoped: a corrupt blob has no trustworthy owner. At most
 * `STORAGE_QUARANTINE_MAX_PER_CONTAINER` raw blobs are kept per container; support details report only
 * their reason, time and size, never their contents.
 */
const STORAGE_QUARANTINE_KEY = "dayframe.offlineQueue.quarantine.v1";
const STORAGE_QUARANTINE_MAX_PER_CONTAINER = 2;
/**
 * A copy's contents are deleted after 7 days, before logout revokes the session, before another
 * account's session is installed, and at every launch for any copy the session authority's account
 * does not own (a copy made signed out survives only the launch that made it). A metadata note stays.
 */
const STORAGE_QUARANTINE_LAUNCH = `${Date.now()}:${Math.random().toString(36).slice(2)}`;
const STORAGE_QUARANTINE_RAW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const STORAGE_QUARANTINE_MAX_NOTES = 5;
let storageQuarantineMutationTail: Promise<void> = Promise.resolve();
/**
 * Correlation bound (stability audit 22 Oct 2026, iphone-timer-sync-7): a correlation is removed only
 * once it is more than 30 days old and nothing names it. See `pruneTimerEntryIdCorrelations`.
 */
const TIMER_ENTRY_ID_CORRELATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_PLACE_RADIUS_METERS = 100;
const DEFAULT_PLACE_PRIORITY = 5;
const MOBILE_OPENING_REQUEST_TIMEOUT_MS = 15_000;
const MOBILE_QUEUE_REQUEST_TIMEOUT_MS = 15_000;
const MOBILE_TIMER_STOP_REQUEST_TIMEOUT_MS = 8_000;
export const MOBILE_TIME_ENTRY_REQUEST_TIMEOUT_MS = 8_000;
export const MOBILE_LOCATION_REVIEW_EVIDENCE_TIMEOUT_MS = 10_000;
export const MOBILE_LOCATION_REVIEW_ACTION_TIMEOUT_MS = 15_000;
let queueMutationTail: Promise<void> = Promise.resolve();
let timerEntryIdCorrelationMutationTail: Promise<void> = Promise.resolve();
type ActiveActivityQueueSync = {
  promise: Promise<SyncQueueResult>;
};
/**
 * Timer events and the rest of the queue (Health, location) drain on separate per-owner lanes, so a
 * Start, Stop or Switch and its correlation never wait behind a slow non-timer upload (stability audit
 * 22 Oct 2026, iphone-timer-sync-5). Each lane stays serialised per owner; the two touch disjoint items.
 */
type ActivityQueueLane = "timer" | "non_timer";
const activityQueueSyncInFlightByLane = new Map<string, ActiveActivityQueueSync>();
const activityQueueListeners = new Set<() => void>();

// Request cancellation follows the existing captured session predicate. It is
// separate from Location's longer-lived, fail-closed cleanup/admission fence.
type BootstrapLogoutRequest = { revision: number; isSessionCurrent: () => boolean };
let latestBootstrapLogoutRequest: BootstrapLogoutRequest | null = null;
const activeBootstrapLogoutRequests = new Set<BootstrapLogoutRequest>();

function captureBootstrapLogoutGuard() {
  const revision = latestBootstrapLogoutRequest?.revision ?? 0;
  return () => ![...activeBootstrapLogoutRequests].some(request => request.isSessionCurrent()) &&
    (!latestBootstrapLogoutRequest || latestBootstrapLogoutRequest.revision === revision ||
      !latestBootstrapLogoutRequest.isSessionCurrent());
}

function beginBootstrapLogoutRequest(isSessionCurrent: () => boolean) {
  const request = { revision: (latestBootstrapLogoutRequest?.revision ?? 0) + 1, isSessionCurrent };
  latestBootstrapLogoutRequest = request;
  activeBootstrapLogoutRequests.add(request);
  // Keep the revision after settlement: a response started before this logout
  // cannot become current again just because the failed request has ended.
  return () => { activeBootstrapLogoutRequests.delete(request); };
}

export type MobileDateRange = {
  selectedDate: string;
  previousDate: string;
  nextDate: string;
  dayStart: string;
  dayEnd: string;
  weekStart: string;
  weekEnd: string;
};

export type MobileSeriesPoint = {
  key: string;
  label: string;
  seconds: number;
};

export type MobileStats = {
  todaySeconds: number;
  weekSeconds: number;
  todayCoveredSeconds?: number;
  weekCoveredSeconds?: number;
  todayAdditionalOverlapSeconds?: number;
  weekAdditionalOverlapSeconds?: number;
  reviewCount: number;
  /** Review cards, an outing once (PRD D19, PR 12c); absent from older servers. */
  reviewCardCount?: number;
  /** Each open Move folded into its outing's open Stay card (member → Stay), to move the count locally. */
  reviewOutingStays?: Record<string, string>;
  /** More open outing Moves than the server maps: it sent no map. */
  reviewOutingStaysOverflow?: boolean;
  /** Set on this iPhone when a local decision moved `reviewCardCount` without knowing by how much: not exact. */
  reviewCardCountApproximate?: boolean;
  /** Set on this iPhone: the cards already taken off `reviewCardCount` here, so a re-projection skips them. */
  reviewCardCountAppliedIds?: string[];
};

export type MobileTag = {
  id: string;
  name: string;
  normalizedName: string;
  usageCount?: number;
};

export type MobileTimeEntry = {
  id: string;
  projectId: string | null;
  projectName: string | null;
  projectColor: string | null;
  clientName: string | null;
  categoryId: string | null;
  categoryName: string | null;
  categoryColor?: string | null;
  placeName: string | null;
  placeId?: string | null;
  placeKind?: "saved" | "one_time" | null;
  /** For a block a Move logged by itself (PRD D19), its Move's event, for "Don't log trips like this". */
  automaticMoveEventId?: string | null;
  /** Stable Calendar identity; older servers supply it through the trip timeline or the receipt. */
  tripSegmentId?: string | null;
  /** A member of a named A → B → A (location v3 PR 14): Today shows adjacent members as one row. */
  locationGroup?: { key: string; name: string; parts?: number } | null;
  source: string;
  confidence: string;
  reviewStatus: string;
  /** Server-verified: an owner decision in Review created this block (Recent learns from such visits). */
  confirmedInReview?: boolean;
  /** Server-verified: the owner typed this description while making the Review decision. */
  ownerAuthoredInReview?: boolean;
  description: string | null;
  startedAt: string;
  stoppedAt: string | null;
  /** The version received from the server. A locally projected copy has no version yet. */
  updatedAt?: string;
  /** Local only. A split part or duplicate awaiting canonical data must not be edited. */
  pendingCompletedCopy?: true;
  /** Local only. The timer whose Live Activity a pending running Split replaces. */
  runningSplitSourceEntryId?: string;
  durationSeconds: number;
  tagNames?: string[];
  tags?: MobileTag[];
};

export type MobileReviewItem = {
  id: string;
  type?: string;
  /** Server-verified presentation discriminator for a cached targeted read. */
  presentationSourceKind?: "location_v2";
  title: string;
  eventSource: string | null;
  eventType: string | null;
  categoryName: string | null;
  categoryColor?: string | null;
  placeName: string | null;
  suggestedCategoryId: string | null;
  suggestedPlaceId: string | null;
  suggestedStartedAt: string | null;
  suggestedStoppedAt: string | null;
  confidence: string;
  status: string;
  notes: string | null;
  rawPayload: Record<string, unknown> | null;
  createdAt: string;
  /** Needs-review entries created from this suggestion (newer servers only). */
  linkedEntryIds?: string[];
  /**
   * "A block ran into your trip" only (location v4 design §7; newer servers): the proposal End it is sent with
   * (`expectedProposalHash`).
   */
  proposalHash?: string;
};

/**
 * The journey in progress (location v4 step 5, "Travelling since…"): never a block and never
 * logged. Older servers omit it.
 */
export type MobileOpenTrip = {
  startedAt: string;
  lastObservedAt: string;
  fromPlaceId: string | null;
  travelMode: "walking" | "running" | "cycling" | "automotive" | null;
};

export type MobileBootstrap = {
  /** Device-only watermark captured before the authenticated server read. */
  timerCacheAcknowledgementRevision?: number;
  completedEntryRevision?: string;
  dashboardRevision?: string;
  historyDays?: number;
  openTrip?: MobileOpenTrip | null;
  serverBuild?: {sourceSha:string|null;deploymentId:string|null;backendId:string|null;environment:string;syncContractVersion:number;loggedVisitPlaceCorrections?:boolean;completedEntryCopy?:boolean;runningEntrySplit?:boolean};
  user: {
    id: string;
    email: string;
    name: string;
    dailyGoalMinutes?: number;
    weeklyGoalMinutes?: number;
    /** "Log trips automatically" (PRD D19, A4); absent on servers before it. */
    logTripsAutomatically?: boolean;
    /** The server order of the Settings values on the user row (goals and the trips switch). */
    goalsRevision?: number;
  };
  workspace: { id: string; name: string };
  locationRolloutMode?: LocationRolloutMode;
  savedPlaceVisitsOnly?: boolean;
  /** This account's last Clear history, unless saved places are all this iPhone notices (no readings then). */
  locationHistoryMarker?: string;
  dateRange?: MobileDateRange;
  activeEntry: MobileTimeEntry | null;
  stats?: MobileStats;
  todaySeries?: MobileSeriesPoint[];
  weekSeries?: MobileSeriesPoint[];
  projects: Array<{
    id: string;
    name: string;
    color: string;
    categoryId: string | null;
    categoryName: string | null;
    clientName: string | null;
  }>;
  // countsTowardGoal: false leaves the activity's time out of goal progress (UIA-043); an older
  // server leaves it out, and then every activity counts.
  categories: Array<{ id: string; name: string; color: string; isPinned: boolean; icon?: string | null; starterKey?: string | null; countsTowardGoal?: boolean }>;
  // Every activity, active or archived, that doesn't count toward the goal; `categories` holds only
  // active ones, so an archived Sleep's history stays out of goal progress. Older servers omit it.
  goalExcludedCategoryIds?: string[];
  tags?: MobileTag[];
  entries: MobileTimeEntry[];
  historyEntries?: MobileTimeEntry[];
  calendarArchive?: { week: string; timeZone: string; start: string; end: string };
  dayEntries?: MobileTimeEntry[];
  weekEntries?: MobileTimeEntry[];
  places: Array<{
    id: string;
    name: string;
    /** Home or Work; older servers omit it. The interface shows the role label instead of the name. */
    role?: PlaceRole | null;
    latitude?: number | null;
    longitude?: number | null;
    radiusMeters: number;
    priority: number;
    defaultProjectId: string | null;
    defaultProjectName?: string | null;
    defaultCategoryId: string | null;
    defaultCategoryName?: string | null;
    defaultActivityDescription?: string | null;
    autoStart?: boolean;
    loggingEnabled?: boolean;
    autoLog?: boolean;
    visitCaptureOptIn?: boolean;
  }>;
  learnedPlaces?: Array<{
    id: string;
    name: string;
    latitude: number;
    longitude: number;
    radiusMeters: number;
    visitCount: number;
    distinctDayCount: number;
    sampleCount: number;
    totalDwellSeconds: number;
    longestDwellSeconds: number;
    averageAccuracyMeters: number | null;
    maxClusterSpreadMeters: number | null;
    firstSeenAt: string;
    lastSeenAt: string;
    lastStartedAt: string | null;
    lastStoppedAt: string | null;
    confidence: string;
    classification: "place_candidate" | "one_off_activity" | "noise";
    status: "candidate" | "accepted" | "ignored";
    address: Record<string, unknown> | null;
    poiName: string | null;
    formattedAddress: string | null;
    geocodedAt: string | null;
    rawPayload: Record<string, unknown> | null;
  }>;
  reviewItems: MobileReviewItem[];
  categoryUsage?: CategoryUsageRank[];
  taskSuggestions?: RecentActivitySuggestion[];
  taskSuggestionCandidates?: RecentActivitySuggestionCandidate[];
};

export type MobileCategoryResponse = {
  ok: true;
  category: MobileBootstrap["categories"][number];
};

export type MobileTagResponse = {
  ok: true;
  tag: MobileTag;
};

export type MobilePlace = MobileBootstrap["places"][number];
export type MobileLearnedPlace = NonNullable<MobileBootstrap["learnedPlaces"]>[number];

export type MobilePlaceResponse = {
  ok: true;
  /** `previousArchived`: a create into a Home/Work slot archived the old holder ("Replace the old place"). */
  place: MobilePlace & { previousArchived?: boolean };
};

export type PlaceMutationInput = {
  learnedPlaceId?: string;
  name?: string;
  latitude?: number | null;
  longitude?: number | null;
  radiusMeters?: number;
  priority?: number;
  defaultCategoryId?: string | null;
  defaultActivityDescription?: string | null;
  loggingEnabled?: boolean;
  visitCaptureOptIn?: boolean;
  /** "Log automatically" (owner decision 14 Oct 2026); the server keeps it off while logging is off. */
  autoLog?: boolean;
};

export type TimeEntryUpdatePatch = {
  categoryId?: string | null;
  description?: string | null;
  startedAt?: string;
  stoppedAt?: string | null;
  tagNames?: string[];
};

export type ManualTimeEntryInput = {
  categoryId?: string | null;
  description?: string | null;
  startedAt: string;
  stoppedAt: string;
  tagNames?: string[];
};

export type TimerActionResult = {
  eventId?: string;
  timeEntryId?: string;
};

export type PendingTimerStopDeliveryResult =
  | { status: "delivered"; pendingStop: PendingTimerStop }
  | { status: "waiting_for_canonical_target"; pendingStop: PendingTimerStop }
  | { status: "account_mismatch"; pendingStop: PendingTimerStop }
  | { status: "session_changed"; pendingStop: PendingTimerStop }
  | { status: "retryable_failure"; pendingStop: PendingTimerStop; error: Error }
  | { status: "permanent_failure"; pendingStop: PendingTimerStop; error: Error };

export type ReviewItemAction = "accept" | "ignore_once";

export type HealthReviewReprocessResult = {
  nextCursor?: string | null;
  ok: boolean;
  checkedCount: number;
  confirmedCount: number;
  ignoredCount: number;
  leftInReviewCount: number;
  skippedCount: number;
  failedCount: number;
  updatedCategoryCount: number;
  repairedSleepEntryCount: number;
  remainingReviewCount: number;
  batchSize?: number;
  partial?: boolean;
  hasMore?: boolean;
  errorSummary: string[];
  reasons?: Array<{
    reviewItemId: string;
    code: string;
    message: string;
    blockingEntry?: {
      id: string;
      description: string | null;
      source: string;
      reviewStatus: string;
      startedAt: string;
      stoppedAt: string | null;
      categoryName: string | null;
      stoppedAtIsNull: boolean;
    };
  }>;
};

export type MobileAuthSession = {
  token: string;
  user: { id: string; email: string; name: string };
  workspace: { id: string; name: string };
  expiresAt: string;
};

export type MobileAuthConfirmation = {
  requiresEmailConfirmation: true;
  message: string;
  user: { id: string; email: string; name: string };
  workspace: { id: string; name: string };
};

export type MobileAuthResult = MobileAuthSession | MobileAuthConfirmation;

export type QueuedEvent = Omit<ActivityEventInput, "occurredAt" | "workspaceId" | "userId" | "clientEventId"> & {
  occurredAt: Date;
  localId: string;
  queuedAt: string;
  userId: string;
  workspaceId: string;
  healthOwner?: HealthCaptureOwner;
  /** Local delivery dependencies. A Start admitted after a running Split cannot replace its source first. */
  afterRunningSplitIds?: string[];
  /** Local receipt for the exact active second block this Start replaced. */
  runningSplitPredecessorId?: string;
  failedAt?: string;
  failureCount?: number;
  lastError?: string;
  lastStatusCode?: number;
  lastAttemptedAt?: string;
  nextRetryAt?: string;
  failureKind?: QueueFailureKind;
  /** When the server first refused this queued Start; kept across Retries so it is announced once. */
  refusedStartAt?: string;
  /** Server error replies to a non-timer event, and when the first came; they bound its automatic retries. */
  serverFailureCount?: number;
  firstServerFailureAt?: string;
};

export type QueueFailureKind = "network" | "server" | "permanent";

export type QueueFailureReport = {
  localId: string;
  source: string;
  type: string;
  occurredAt: string;
  message: string;
  statusCode?: number;
  failureKind: QueueFailureKind;
};

export type SyncQueueResult = {
  synced: string[];
  timerEntryIdCorrelations: TimerEntryIdCorrelation[];
  remaining: QueuedEvent[];
  failed: QueuedEvent[];
  syncedCount: number;
  remainingCount: number;
  failedCount: number;
  firstError?: QueueFailureReport;
  stopped: boolean;
};

export type TimerEntryIdCorrelation = {
  localId: string;
  timeEntryId: string;
};

export type QueueDiagnostics = {
  queuedCount: number;
  failedCount: number;
  retryableFailedCount: number;
  permanentFailedCount: number;
  /** Of the permanent failures, those parked after repeated server errors (still slowly retried). */
  parkedFailedCount: number;
  clearableFailedCount: number;
  oldestQueuedAt?: string;
  nextRetryAt?: string;
  lastAttemptedAt?: string;
  firstFailed?: QueuedEvent;
};

export type QueueDiagnosticsSnapshot = {
  exportedAt: string;
  diagnostics: QueueDiagnostics;
  lastSyncResult?: {
    syncedCount: number;
    remainingCount: number;
    failedCount: number;
    stopped: boolean;
    firstError?: QueueFailureReport;
  };
  queue: Array<Omit<QueuedEvent, "occurredAt"> & { occurredAt: string }>;
};

export type SyncQueueOptions = {
  retryFailed?: boolean;
  onlyFailed?: boolean;
  forceRetry?: boolean;
  signal?: AbortSignal;
  /**
   * `health` sends only queued Apple Health events and, unlike the other non-timer work, also
   * while Dayframe is in the background: a HealthKit wake's bounded pass delivers its own capture.
   */
  eventScope?: "all" | "timer_mutations" | "non_timer" | "health";
};

type StoredQueuedEvent = Partial<Omit<QueuedEvent, "occurredAt">> & {
  occurredAt?: string | Date;
  workspaceId?: unknown;
  userId?: unknown;
  clientEventId?: unknown;
};

type QueueableEvent = Omit<
  QueuedEvent,
  | "localId"
  | "queuedAt"
  | "failedAt"
  | "failureCount"
  | "lastError"
  | "lastStatusCode"
  | "lastAttemptedAt"
  | "nextRetryAt"
  | "failureKind"
  | "serverFailureCount"
  | "firstServerFailureAt"
  | "userId"
  | "workspaceId"
>;

type ActivityEventDraft = {
  source: EventSource;
  type: ActivityEventType;
  occurredAt?: Date;
  localId?: string;
  deviceId?: string;
  projectId?: string;
  categoryId?: string;
  placeId?: string;
  description?: string;
  rawPayload?: Record<string, unknown>;
  owner?: MobileAccountOwner;
  healthOwner?: HealthCaptureOwner;
  requestImmediateDelivery?: boolean;
  replacesRunningSplitEntryId?: string;
};

type ApiErrorPayload = {
  code?: string;
  error?: string;
  message?: string;
  blockingEntry?: {
    description?: string | null;
    source?: string;
    reviewStatus?: string;
    startedAt?: string;
    stoppedAt?: string | null;
  };
  issues?: Array<{ path?: Array<string | number>; message?: string }>;
};

type ApiJsonRead<T> =
  | { ok: true; payload: T }
  | { ok: false; message: string };

export type MobilePlacesData = Pick<MobileBootstrap, "places" | "learnedPlaces" | "categories" | "savedPlaceVisitsOnly"> & {
  user: Pick<MobileBootstrap["user"], "id">;
  workspace: Pick<MobileBootstrap["workspace"], "id">;
};

export async function fetchPlacesBootstrap(): Promise<MobilePlacesData> {
  const logoutAllowsResponse = captureBootstrapLogoutGuard();
  const session = await readAuthenticatedSessionSnapshot();
  if (!logoutAllowsResponse() || session.status === "changed") throw new StaleMobileSessionResponseError();
  if (session.status !== "authenticated") throw new AuthRequiredError();
  const { snapshot } = session;
  // Older locally stored credentials bind an owner through the existing full bootstrap.
  if (!snapshot.owner) return fetchBootstrap();
  const { response, body } = await mobileJsonRequest<MobilePlacesData | null>(
    `${DAYFRAME_API_BASE}/api/bootstrap?scope=places`,
    { headers: { Authorization: `Bearer ${snapshot.token}` }, cache: "no-store" },
    {
      timeoutMilliseconds: MOBILE_OPENING_REQUEST_TIMEOUT_MS,
      isCurrent: () => logoutAllowsResponse() && isAuthenticatedSessionSnapshotCurrent(snapshot),
      validate: (payload, reply) => {
        if (!reply.ok) return null;
        const data = payload as MobilePlacesData | null;
        if (!data || !mobileAccountOwnersEqual(snapshot.owner, {
          userId: data.user?.id, workspaceId: data.workspace?.id
        }) || !Array.isArray(data.places) || !Array.isArray(data.categories)) {
          throw new InvalidMobileAcknowledgementError();
        }
        return data;
      },
      timeoutMessage: "tocblocs is taking too long to load places."
    }
  );
  if (response.status === 401) throw new AuthRequiredError();
  if (!response.ok) throw new MobileHttpResponseError(response.status, "Unable to load places");
  if (!body) throw new InvalidMobileAcknowledgementError();
  return body;
}

type MobileBootstrapRequest = {
  date?: string;
  signal?: AbortSignal;
  deadlineAt?: number;
  calendarArchive?: Pick<NonNullable<MobileBootstrap["calendarArchive"]>, "week" | "timeZone">;
};

export function fetchBootstrap(options: MobileBootstrapRequest = {}): Promise<MobileBootstrap> {
  return withJsTask("bootstrap", async () => {
    const bootstrap = await fetchBootstrapNow(options);
    if (!bootstrap) throw new InvalidMobileAcknowledgementError();
    return bootstrap;
  });
}

export function fetchBootstrapIfChanged(options: MobileBootstrapRequest, revision: string) {
  return withJsTask("bootstrap", () => fetchBootstrapNow(options, revision));
}

async function fetchBootstrapNow(options: MobileBootstrapRequest, revision?: string): Promise<MobileBootstrap | null> {
  const logoutAllowsResponse = captureBootstrapLogoutGuard();
  const requireLogoutAllowsResponse = () => { if (!logoutAllowsResponse()) throw new StaleMobileSessionResponseError(); };
  requireLogoutAllowsResponse();
  const params = new URLSearchParams();
  if (options.date) params.set("date", options.date);
  if (options.calendarArchive) {
    params.set("calendarWeek", options.calendarArchive.week);
    params.set("calendarTz", options.calendarArchive.timeZone);
  }
  const encodedParams = params.toString();
  const search = encodedParams ? `?${encodedParams}` : "";
  const sessionRead = await readAuthenticatedSessionSnapshot();
  if (sessionRead.status === "changed") {
    throw new StaleMobileSessionResponseError();
  }
  const requestOwner = sessionRead.status === "authenticated" ? sessionRead.snapshot.owner : null;
  const timerCacheAcknowledgementRevision = requestOwner
    ? await readTimerCacheRevision(requestOwner).catch(() => 0)
    : 0;
  const { response, body } = await mobileJsonRequest<MobileBootstrap | null>(
    `${DAYFRAME_API_BASE}/api/bootstrap${search}`,
    {
      signal: options.signal,
      headers: {
        "x-dayframe-bootstrap-scope": "mobile",
        [DASHBOARD_SCOPE_HEADER]: "1",
        ...(revision && requestOwner ? { [DASHBOARD_REVISION_HEADER]: revision } : {}),
        ...(sessionRead.status === "authenticated" ? { Authorization: `Bearer ${sessionRead.snapshot.token}` } : {})
      }
    },
    {
      timeoutMilliseconds: Math.max(1, Math.min(MOBILE_OPENING_REQUEST_TIMEOUT_MS, (options.deadlineAt ?? Date.now() + MOBILE_OPENING_REQUEST_TIMEOUT_MS) - Date.now())),
      isCurrent: () => logoutAllowsResponse() && (sessionRead.status !== "authenticated" || isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot)),
      validate: (body, response) => {
        if (!response.ok) return null;
        if (response.status === 204 && revision && requestOwner &&
          response.headers.get(DASHBOARD_REVISION_HEADER) === revision) return null;
        const value = body as MobileBootstrap | null;
        if (!value?.user?.id || !value.workspace?.id) throw new InvalidMobileAcknowledgementError();
        return value;
      },
      timeoutMessage: "tocblocs is taking too long to open. Check your connection and try again."
    }
  );
  if (response.status === 401) {
    const reviewStore = await reviewSyncStore();
    if (reviewStore) await reviewStore.synchroniseReviewMutations();
    throw new AuthRequiredError();
  }
  if (
    sessionRead.status === "authenticated" &&
    !isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot)
  ) {
    throw new StaleMobileSessionResponseError();
  }
  if (!response.ok) {
    throw new MobileHttpResponseError(
      response.status,
      "Unable to load tocblocs API"
    );
  }
  requireLogoutAllowsResponse();
  if (response.status === 204) {
    const reviewStore = await reviewSyncStore();
    requireLogoutAllowsResponse();
    void reviewStore?.synchroniseReviewMutations().catch(() => undefined);
    return null;
  }
  if (!body) throw new InvalidMobileAcknowledgementError();
  const bootstrap = { ...body, timerCacheAcknowledgementRevision };
  if (bootstrap.user?.id && bootstrap.workspace?.id) {
    const owner = {
      userId: bootstrap.user.id,
      workspaceId: bootstrap.workspace.id
    };
    // Refuse the departing response before even binding a legacy token's owner.
    if (!logoutAllowsResponse() || (sessionRead.status === "authenticated" &&
      !isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot))) throw new StaleMobileSessionResponseError();
    if (sessionRead.status === "authenticated") {
      if (
        sessionRead.snapshot.owner &&
        !mobileAccountOwnersEqual(sessionRead.snapshot.owner, owner)
      ) {
        throw new StaleMobileSessionResponseError();
      }
      if (!await bindAuthenticatedSessionOwner(sessionRead.snapshot, owner)) {
        throw new StaleMobileSessionResponseError();
      }
    }
    const requireBootstrapCurrent = () => {
      // Owner binding may have filled in a legacy ownerless token above. Its
      // original generation/token still identify this response's lifetime.
      if ((sessionRead.status === "authenticated" &&
        !isAuthenticatedSessionSnapshotCurrent({ ...sessionRead.snapshot, owner })) ||
        !logoutAllowsResponse()) throw new StaleMobileSessionResponseError();
    };
    requireBootstrapCurrent();
    await activateMobileAccount(owner);
    requireBootstrapCurrent();
  }
  const reviewStore = await reviewSyncStore();
  requireLogoutAllowsResponse();
  if (!reviewStore) return bootstrap;
  const projected = await reviewStore.processReviewBootstrap(bootstrap);
  requireLogoutAllowsResponse();
  void reviewStore.synchroniseReviewMutations().catch(() => undefined);
  return projected;
}

export async function fetchTimerState(): Promise<TimerStateFingerprint> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/timer-state`, {
    headers: await authHeaders(),
    cache: "no-store"
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) {
    throw await apiResponseError(response, "Couldn't check what's recording");
  }
  return readJsonResponse<TimerStateFingerprint>(response);
}

export async function registerLiveActivity(input: {
  token: string;
  activityId: string;
  activeEntryId: string;
  environment: "development" | "production";
}) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/live-activities`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...await authHeaders()
    },
    body: JSON.stringify(input)
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) {
    throw await apiResponseError(response, "Unable to register Live Activity");
  }
}

export async function loginSocial(provider: "apple" | "google") {
  const browser = await import("expo-web-browser");
  const path = "/api/auth/social";
  const { response, payload } = await mobileResponseWithTimeout(DAYFRAME_API_BASE + path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, mobile: true })
  }, { timeoutMilliseconds: MOBILE_OPENING_REQUEST_TIMEOUT_MS, timeoutMessage: "Sign-in timed out." },
  async (response) => ({ response, payload: await readJsonResponse<{url: string; verifier: string; error?: string}>(response) }));
  if (!response.ok) throw new MobileApiResponseError(response.status, payload.error ?? "Use email to log in.", true);
  const callback = (IS_DAYFRAME_STAGING ? "dayframe-staging" : "dayframe") + "://auth/callback";
  const result = await browser.openAuthSessionAsync(payload.url, callback);
  if (result.type !== "success") return null;
  const code = result.url.startsWith(callback + "?") && new URL(result.url).searchParams.get("code");
  if (!code) throw new MobileApiResponseError(403, "Use the email you joined with.", true);
  return authenticate(path, { provider, mobile: true, exchange: { code, verifier: payload.verifier } });
}

export async function login(email: string, password: string) {
  return authenticate("/api/auth/login", { email, password });
}

/** A new account gets its personal workspace, renamed later on the web (UIA-318). */
export async function signup(email: string, password: string, name?: string) {
  return authenticate("/api/auth/signup", { email, password, name });
}

/**
 * Forgot password (UIA-317): the server asks Supabase to email a reset link (the reset page is on
 * the web) and answers the same way for any address.
 */
export async function requestPasswordReset(email: string) {
  // The answer is read within the deadline too: a body that stalls must not leave the form waiting for ever.
  const { response, payload } = await mobileResponseWithTimeout(
    `${DAYFRAME_API_BASE}/api/auth/password-reset`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) },
    { timeoutMilliseconds: MOBILE_OPENING_REQUEST_TIMEOUT_MS, timeoutMessage: "This is taking too long. Check your connection and try again." },
    async (response) => ({ response, payload: await readJsonResponse<{ message?: string; error?: string }>(response) })
  );
  if (response.status === 404) throw new MobileApiResponseError(404, "Password reset isn't available here.", true);
  if (!response.ok) {
    throw new MobileApiResponseError(response.status, payload.error ?? "tocblocs couldn't send the reset email. Try again.", Boolean(payload.error));
  }
  return payload.message ?? "If an account uses that email, a reset link is on its way. Check your email.";
}

/** Sign-in failures in plain words (UIA-320); anything unrecognised keeps the server's sentence. */
export function plainAuthError(message: string | undefined, status: number) {
  const text = message ?? "";
  if (/invalid login credentials|invalid email or password/i.test(text)) return "That email and password don't match.";
  if (/email not confirmed/i.test(text)) return "Confirm your email first, then log in.";
  if (/already registered|already exists/i.test(text)) return "An account already uses that email. Log in instead.";
  // Only a password-only rule is rephrased; a combined email-and-password message stays whole.
  if (/password should be at least/i.test(text) || (/at least 8/i.test(text) && !/email/i.test(text))) {
    return "Use at least 8 characters for the password.";
  }
  if (status === 429) return "Too many tries. Wait a minute, then try again.";
  if (status >= 500 || !text) return "tocblocs couldn't sign you in. Try again in a moment.";
  return text;
}

// Any way the session ends (sign-out, expiry, a revoked session) takes the evening Review reminder
// with it: it belongs to the account that left. A rejected session is announced only through the
// signed-out event, a cleared token through the session listeners, so both are heard.
function cancelReviewNudgeAfterSignOut() {
  void import("./reviewNudge").then(({ cancelReviewNudgeForLogout }) => cancelReviewNudgeForLogout()).catch(() => undefined);
}
subscribeMobileSignedOut(cancelReviewNudgeAfterSignOut);
subscribeAuthenticatedSession(() => {
  void readAuthenticatedSessionSnapshot().then((read) => {
    if (read.status === "signed_out") cancelReviewNudgeAfterSignOut();
  }).catch(() => undefined);
});

export async function logout() {
  void endAllTimerBackgroundExecution("logout");
  // Capture the existing session authority before any await. A delayed logout
  // must not stop capture or clear a replacement login (including A -> B -> A).
  let sessionChanged = false;
  const unsubscribe = subscribeAuthenticatedSession(() => { sessionChanged = true; });
  const sessionRead = readAuthenticatedSessionSnapshot();
  const ownerRead = readActiveMobileAccount();
  let finishLocationLogout: (() => void) | undefined;
  let finishBootstrapLogoutRequest: (() => void) | undefined;
  let logoutSucceeded = false;
  let logoutSessionIsCurrent = () => false;
  try {
    const session = await sessionRead;
    const activeOwner = await ownerRead;
    const logoutOwner = session.status === "authenticated" ? session.snapshot.owner ?? activeOwner : activeOwner;
    if (activeOwner && logoutOwner && !mobileAccountOwnersEqual(activeOwner, logoutOwner)) throw new StaleMobileSessionResponseError();
    let accountDeactivated = false;
    const isSessionCurrent = () => session.status === "authenticated"
      ? isAuthenticatedSessionSnapshotCurrent(session.snapshot) ||
        (!session.snapshot.owner && Boolean(logoutOwner) &&
          isAuthenticatedSessionSnapshotCurrent({ ...session.snapshot, owner: logoutOwner }))
      : session.status === "signed_out" && !sessionChanged;
    const isCurrent = () => isSessionCurrent() &&
      mobileAccountOwnersEqual(getActiveMobileAccountSnapshot(), accountDeactivated ? null : activeOwner);
    logoutSessionIsCurrent = isCurrent;
    const requireCurrent = () => { if (!isCurrent()) throw new StaleMobileSessionResponseError(); };
    requireCurrent();
    finishBootstrapLogoutRequest = beginBootstrapLogoutRequest(isSessionCurrent);
    await import("./location/runtime").then(({ beginLocationLogout, endLocationCaptureOwnership }) => {
      requireCurrent();
      // Account removal is not a new authenticated lifetime. The bootstrap
      // fence remains valid through that I/O until this session is cleared.
      finishLocationLogout = beginLocationLogout(logoutOwner, isSessionCurrent);
      return endLocationCaptureOwnership("logout", logoutOwner ?? undefined, isCurrent);
    });
    requireCurrent();
    // Recorded before the server session is revoked, so the Health journal expiry started below is
    // retried at a later launch, signed out or not; a failed write fails logout while still signed in
    // (Codex r1 and r2 on #549).
    const healthExpiryMarker = await import("./healthSignOut")
      .then(({ markSignedOutHealthExpiryPending }) => markSignedOutHealthExpiryPending(logoutOwner ?? null));
    requireCurrent();
    // Quarantined queue/correlation contents leave with the account, before the session is revoked; a
    // failed delete fails logout while still signed in (Codex r2 on #552).
    await purgeStorageQuarantineContents({ removal: "logout" });
    requireCurrent();
    // Finish removing the departing owner's unconfirmed Review choices before revoking its session.
    const { clearActiveReviewAccountData } = await import("./reviewSyncStore");
    await clearActiveReviewAccountData({ owner: logoutOwner, requireCurrent });
    requireCurrent();
    // Location timeline corrections the phone still holds, and the answers waiting for them, leave with the
    // account (step 12); a failed delete fails logout while still signed in.
    const departingOwner = activeOwner ?? logoutOwner;
    if (departingOwner) {
      const { clearTimelineCorrectionsForOwner } = await import("./timelineCorrectionOutbox");
      requireCurrent();
      await clearTimelineCorrectionsForOwner(departingOwner);
      requireCurrent();
      await removeQueuedLocationReadings(departingOwner);
      requireCurrent();
    }
    const token = session.status === "authenticated" ? session.snapshot.token : null;
    if (token) {
      // Kept until the server confirms, so signing out offline still ends the session there.
      await recordSessionRevocation(token);
      requireCurrent();
      await deliverSessionRevocations();
      requireCurrent();
    }
    await import("./shortcuts").then(async ({ clearActiveOwnerNativeShortcutQueue, clearShortcutCatalog }) => {
      requireCurrent();
      if (departingOwner) await clearActiveOwnerNativeShortcutQueue(departingOwner).catch(() => 0);
      requireCurrent();
      clearShortcutCatalog();
    }).catch(() => undefined);
    requireCurrent();
    if (activeOwner) await deactivateMobileAccount(activeOwner);
    accountDeactivated = true;
    requireCurrent();
    await clearSessionToken();
    logoutSucceeded = true;
    // The evening Review reminder belongs to the account that just left.
    void import("./reviewNudge").then(({ cancelReviewNudgeForLogout }) => cancelReviewNudgeForLogout()).catch(() => undefined);
    // So do its Health journal and HealthKit's background wakes (health-3, health-4). Unsettled
    // Health deliveries stay with the durable queue that still holds them; the recorded expiry
    // survives a failure here.
    void import("./healthSignOut").then(({ endHealthCaptureAfterLogout }) => endHealthCaptureAfterLogout(healthExpiryMarker)).catch(() => undefined);
  } finally {
    unsubscribe();
    finishBootstrapLogoutRequest?.();
    // A failed local cleanup stays fenced until retry or a newer session.
    if (logoutSucceeded || !logoutSessionIsCurrent()) finishLocationLogout?.();
  }
}

export { clearSessionToken, getSessionToken };

export async function enqueueEvent(input: ActivityEventDraft) {
  const result = await enqueueActivityEvents([input]);
  if (result.error !== undefined) throw result.error;
  return result.queue;
}

export type EnqueueEventsResult = {
  /** How many events, from the start of the batch, are now queued (new or already there). */
  acceptedCount: number;
  /** Why the event at `acceptedCount` could not be queued; the ones before it were still written. */
  error?: unknown;
};

/**
 * Queues many events with one read and one write of the queue under the shared queue lock (stability
 * audit 22 Oct 2026, iphone-timer-sync-8: a Health handoff used to rewrite the whole queue per event).
 * Events are taken in order with `enqueueEvent`'s rules; the first one that cannot be queued stops the
 * batch, and the ones before it are kept, as a loop of `enqueueEvent` calls would.
 */
export async function enqueueEvents(inputs: readonly ActivityEventDraft[]): Promise<EnqueueEventsResult> {
  if (inputs.length === 0) return { acceptedCount: 0 };
  const { acceptedCount, error } = await enqueueActivityEvents(inputs);
  return error === undefined ? { acceptedCount } : { acceptedCount, error };
}

function enqueueActivityEvents(inputs: readonly ActivityEventDraft[]) {
  return withQueueMutation(async () => {
    const activeOwner = await readActiveMobileAccount();
    const diagnosticScope = captureSyncDiagnosticScope(activeOwner);
    const queuedDiagnostics: Array<{ lane: "timer_activity" | "legacy_location"; id: string }> = [];
    let all: QueuedEvent[] | null = null;
    let changed = false;
    let acceptedCount = 0;
    let error: unknown;
    let lastOwner: MobileAccountOwner | null = null;
    const reservationOwners = new Map<string, MobileAccountOwner>();
    const ownedLocalIds = new Map<string, Set<string>>();
    let untaggedByLocalId: Map<string, QueuedEvent> | null = null;
    const ownedIdsFor = (queue: readonly QueuedEvent[], owner: MobileAccountOwner) => {
      const key = mobileAccountKey(owner);
      let ids = ownedLocalIds.get(key);
      if (!ids) {
        ids = new Set(queue.filter((item) => queuedEventMatchesOwner(item, owner)).map((item) => item.localId));
        ownedLocalIds.set(key, ids);
      }
      return ids;
    };
    for (const input of inputs) {
      try {
        const owner = input.owner ?? activeOwner;
        if (!owner || !mobileAccountOwnersEqual(activeOwner, owner)) {
          throw new Error("An authenticated account is required to queue activity.");
        }
        const isHealth = input.source === "health_sleep" || input.source === "health_workout";
        const healthOwner = input.healthOwner ?? (isHealth && DAYFRAME_BACKEND_ID ? {...owner, backendId:DAYFRAME_BACKEND_ID} : undefined);
        if (isHealth && (!healthOwner || !DAYFRAME_BACKEND_ID || healthOwner.backendId !== DAYFRAME_BACKEND_ID || !mobileAccountOwnersEqual(owner,healthOwner))) {
          throw new StaleMobileSessionResponseError();
        }
        const {
          localId,
          owner: _owner,
          healthOwner: _healthOwner,
          requestImmediateDelivery,
          replacesRunningSplitEntryId,
          ...eventInput
        } = input;
        const parsed = ActivityEventInputSchema.parse({
          ...eventInput,
          occurredAt: input.occurredAt ?? new Date(),
          rawPayload: eventInput.rawPayload ?? {}
        });
        all ??= await readAllQueue();
        const queuedIds = ownedIdsFor(all, owner);
        const queuedLocalId = normalizeLocalId(localId) ?? generatedLocalId();
        const reserve = requestImmediateDelivery && isExplicitTimerMutationEventType(parsed.type);
        // A journal handoff is admitted only while its delivery is still owed, under this queue lock that
        // Clear's discard also holds: a handoff working from an earlier snapshot cannot re-add a cleared
        // event (Codex r3 on #549). A settled one counts as handled, as `enqueueEvent` returned for it.
        if (input.healthOwner && queuedLocalId.startsWith("healthkit:") && !queuedIds.has(queuedLocalId)) {
          const { isHealthDeliveryOpen } = await import("./healthSyncStore");
          if (!await isHealthDeliveryOpen(input.healthOwner, queuedLocalId)) {
            acceptedCount += 1;
            lastOwner = owner;
            continue;
          }
        }
        if (queuedIds.has(queuedLocalId)) {
          if (reserve) reservationOwners.set(mobileAccountKey(owner), owner);
          acceptedCount += 1;
          lastOwner = owner;
          continue;
        }
        const runningSplitOrdering = parsed.type === "timer_start"
          ? await runningSplitOrderingForStart(owner, queuedLocalId, replacesRunningSplitEntryId)
          : {};
        const nextItem: QueuedEvent = {
          ...queuedEventFromParsedEvent(parsed),
          localId: queuedLocalId,
          queuedAt: new Date().toISOString(),
          userId: owner.userId,
          workspaceId: owner.workspaceId,
          ...runningSplitOrdering,
          ...(healthOwner ? {healthOwner} : {})
        };
        // A journal-owned same-ID replay may repair a pre-upgrade untagged handoff only
        // when its complete immutable event body agrees. Owner UUIDs alone are not proof.
        let legacy: QueuedEvent | undefined;
        if (input.healthOwner && localId?.startsWith("healthkit:")) {
          if (!untaggedByLocalId) {
            untaggedByLocalId = new Map<string, QueuedEvent>();
            for (const item of all) {
              if (!item.healthOwner && !untaggedByLocalId.has(item.localId)) untaggedByLocalId.set(item.localId, item);
            }
          }
          const candidate: QueuedEvent | undefined = untaggedByLocalId.get(queuedLocalId);
          legacy = candidate && mobileAccountOwnersEqual(candidate, owner) ? candidate : undefined;
        }
        if (legacy) {
          const {canonicalHealthJson} = await import("./healthFingerprint");
          if (canonicalHealthJson(queuedEventRequestBody(legacy)) !== canonicalHealthJson(queuedEventRequestBody(nextItem))) {
            throw new Error("The retained Health event does not match its capture journal. It was preserved for review.");
          }
          const repaired: QueuedEvent = legacy;
          all = all.map((item): QueuedEvent => item === repaired ? {...item, healthOwner} : item);
          untaggedByLocalId?.delete(queuedLocalId);
        } else {
          all = [...all, nextItem];
          const lane = activityDiagnosticLane(nextItem);
          if (lane) {
            if (queuedDiagnostics.length === MAX_SYNC_DIAGNOSTIC_RECORDS) queuedDiagnostics.shift();
            queuedDiagnostics.push({ lane, id: nextItem.localId });
          }
        }
        queuedIds.add(queuedLocalId);
        changed = true;
        if (reserve) reservationOwners.set(mobileAccountKey(owner), owner);
        acceptedCount += 1;
        lastOwner = owner;
      } catch (caught) {
        error = caught;
        break;
      }
    }
    if (changed && all) {
      await writeAllQueue(all);
      for (const { lane, id } of queuedDiagnostics) {
        recordSyncDiagnostic(diagnosticScope, { lane, event: "queued" }, id);
      }
    }
    for (const owner of reservationOwners.values()) {
      await reserveTimerBackgroundExecution(
        activityQueueBackgroundExecutionKey(owner),
        "tocblocs timer Start sync"
      );
    }
    const resultOwner = lastOwner;
    const queue = all && resultOwner ? all.filter((item) => queuedEventMatchesOwner(item, resultOwner)) : [];
    return { queue, acceptedCount, error };
  });
}

// Explicitly omit Health and other unclassified sources from this history.
function activityDiagnosticLane(item: Pick<QueuedEvent, "source" | "type">) {
  if (item.source === "health_sleep" || item.source === "health_workout") return undefined;
  if (isQueuedTimerMutationEvent(item)) return "timer_activity";
  if (isLegacyAutomaticLocationSource(item.source)) return "legacy_location";
}

function queuedEventMatchesOwner(item: QueuedEvent, owner: MobileAccountOwner) {
  if (!mobileAccountOwnersEqual(item,owner)) return false;
  if (item.source !== "health_sleep" && item.source !== "health_workout") return true;
  return !!DAYFRAME_BACKEND_ID && item.healthOwner?.backendId === DAYFRAME_BACKEND_ID && mobileAccountOwnersEqual(item.healthOwner,owner);
}

export async function readQueue(owner?: MobileAccountOwner): Promise<QueuedEvent[]> {
  const resolvedOwner = owner ?? await readActiveMobileAccount();
  if (!resolvedOwner) return [];
  return (await readAllQueue({ unlocked: true }))
    .filter((item) => queuedEventMatchesOwner(item, resolvedOwner));
}

export async function readTimerEntryIdCorrelations(owner?: MobileAccountOwner) {
  const resolvedOwner = owner ?? await readActiveMobileAccount();
  if (!resolvedOwner) return new Map<string, string>();
  const records = await readAllTimerEntryIdCorrelations();
  return new Map(
    records
      .filter((record) => mobileAccountOwnersEqual(record, resolvedOwner))
      .map((record) => [record.localId, record.timeEntryId])
  );
}

export async function recordTimerEntryIdCorrelation(
  localId: string,
  timeEntryId: string,
  owner?: MobileAccountOwner
) {
  if (!localId || !timeEntryId) return false;
  return withTimerEntryIdCorrelationMutation(async () => {
    const resolvedOwner = owner ?? await readActiveMobileAccount();
    if (!resolvedOwner) return false;
    const records = await readAllTimerEntryIdCorrelations({ forWrite: true });
    const next = records.filter((record) =>
      !mobileAccountOwnersEqual(record, resolvedOwner) || record.localId !== localId
    );
    next.push({ ...resolvedOwner, localId, timeEntryId, recordedAt: new Date().toISOString() });
    await writeAllTimerEntryIdCorrelations(next);
    return true;
  });
}

export async function removeTimerEntryIdCorrelation(
  localId: string,
  owner?: MobileAccountOwner
) {
  return withTimerEntryIdCorrelationMutation(async () => {
    const resolvedOwner = owner ?? await readActiveMobileAccount();
    if (!resolvedOwner) return false;
    const records = await readAllTimerEntryIdCorrelations({ forWrite: true });
    const next = records.filter((record) =>
      !mobileAccountOwnersEqual(record, resolvedOwner) || record.localId !== localId
    );
    if (next.length === records.length) return false;
    await writeAllTimerEntryIdCorrelations(next);
    return true;
  });
}

/**
 * Drops the owner's correlations nothing needs any more (stability audit 22 Oct 2026,
 * iphone-timer-sync-7). Age-only and conservative: a correlation goes only when it is more than 30
 * days old, no queued activity, Edit/Delete, Stop or refusal-fence record names it, and no open
 * presentation holds it (`retainLocalIds`). A record from before `recordedAt` existed is stamped now
 * on first sight, so its 30 days start then. Durable work is read only when some record is old enough,
 * and read again just before the write, inside the correlation lock.
 *
 * Remaining race (accepted): a brand-new command naming an optimistic ID more than 30 days old,
 * admitted between that final check and the write, would lose its mapping. Today's UI cannot do that:
 * new commands come from blocks on screen or in an open editor, and those IDs are retained.
 * Returns the local IDs it removed.
 */
export async function pruneTimerEntryIdCorrelations(input: {
  owner: MobileAccountOwner;
  retainLocalIds?: Iterable<string>;
  now?: Date;
}): Promise<string[]> {
  const nowMs = (input.now ?? new Date()).getTime();
  void sweepStorageQuarantine().catch(() => undefined);
  return withTimerEntryIdCorrelationMutation(async () => {
    const stored = await readAllTimerEntryIdCorrelations({ forWrite: true });
    let stamped = false;
    const records = stored.map((record) => {
      if (record.recordedAt || !mobileAccountOwnersEqual(record, input.owner)) return record;
      stamped = true;
      return { ...record, recordedAt: new Date(nowMs).toISOString() };
    });
    const retained = new Set(input.retainLocalIds ?? []);
    const candidates = records.filter((record) =>
      mobileAccountOwnersEqual(record, input.owner) &&
      !retained.has(record.localId) &&
      timerEntryIdCorrelationAgeMs(record, nowMs) > TIMER_ENTRY_ID_CORRELATION_MAX_AGE_MS
    );
    let removed = new Set<string>();
    if (candidates.length > 0) {
      const referenced = await timerEntryIdsReferencedByDurableWork(input.owner);
      removed = new Set(candidates.map((record) => record.localId).filter((localId) => !referenced.has(localId)));
      if (removed.size > 0) {
        // Checked again as late as possible, so a command admitted during the first scan keeps its mapping.
        const latest = await timerEntryIdsReferencedByDurableWork(input.owner);
        for (const localId of latest) removed.delete(localId);
      }
    }
    if (removed.size === 0 && !stamped) return [];
    await writeAllTimerEntryIdCorrelations(records.filter((record) =>
      !mobileAccountOwnersEqual(record, input.owner) || !removed.has(record.localId)
    ));
    return [...removed];
  });
}

function timerEntryIdCorrelationAgeMs(record: TimerEntryIdCorrelationRecord, nowMs: number) {
  const recordedAtMs = record.recordedAt ? Date.parse(record.recordedAt) : Number.NaN;
  return Number.isFinite(recordedAtMs) ? nowMs - recordedAtMs : 0;
}

async function timerEntryIdsReferencedByDurableWork(owner: MobileAccountOwner) {
  const { readPendingTimeEntryCommands, readRefusedStartFenceEntryIds } = await import("./timeEntryOutbox");
  const [queue, commands, stops, fenced] = await Promise.all([
    readQueue(owner),
    readPendingTimeEntryCommands(owner),
    readPendingTimerStops(),
    readRefusedStartFenceEntryIds(owner)
  ]);
  const referenced = new Set<string>(fenced);
  for (const item of queue) {
    referenced.add(item.localId);
    // A queued event may name a block by its local ID in its payload (a Stop's target, say).
    for (const value of Object.values(item.rawPayload ?? {})) {
      if (typeof value === "string") referenced.add(value);
    }
  }
  for (const command of commands) {
    if (command.optimisticEntryId) referenced.add(command.optimisticEntryId);
  }
  for (const stop of stops) {
    if (stop.optimisticEntryId && timerStopOwnerMatches(stop, owner)) referenced.add(stop.optimisticEntryId);
  }
  return referenced;
}

export type StorageQuarantineDiagnostics = {
  count: number;
  /**
   * Reason, time and size only: a quarantined blob's contents never leave the iPhone. `contentsKept`
   * is false once they were deleted (after 7 days, or when the account changed).
   */
  records: Array<{
    container: StorageQuarantineContainer;
    quarantinedAt: string;
    reason: string;
    byteLength: number;
    contentsKept: boolean;
    removedAt: string | null;
    removal: StorageQuarantineRemoval | null;
  }>;
};

/** For Sync help's support details: queue and correlation containers that could not be read. */
export async function getStorageQuarantineDiagnostics(): Promise<StorageQuarantineDiagnostics> {
  const records = await sweepStorageQuarantine();
  return {
    count: records.length,
    records: records.map((record) => ({
      container: record.container,
      quarantinedAt: record.quarantinedAt,
      reason: record.reason,
      byteLength: record.byteLength,
      contentsKept: record.raw !== undefined,
      removedAt: record.removedAt ?? null,
      removal: record.removal ?? null
    }))
  };
}

/**
 * Waits behind any queue sync that may be turning a local timer-start ID into
 * a canonical entry ID, then reads that durable correlation under its own
 * storage lock. Callers can safely choose between canonical persistence and a
 * still-queued local mutation after this resolves.
 */
export async function resolveTimerEntryIdAfterQueueBarrier(localId: string) {
  if (!localId) return null;
  const { pendingSync } = await withQueueMutation(async () => {
    const owner = await readActiveMobileAccount();
    return {
      // Only the timer lane can record a correlation; a slow Health or location upload is not waited for.
      pendingSync: owner
        ? activityQueueSyncInFlightByLane.get(activityQueueLaneKey(owner, "timer"))?.promise ?? null
        : null
    };
  });
  await pendingSync?.catch(() => undefined);
  return withTimerEntryIdCorrelationMutation(async () => {
    const correlations = await readTimerEntryIdCorrelations();
    return correlations.get(localId) ?? null;
  });
}

export async function updateQueuedTimerStart(
  localId: string,
  patch: Pick<TimeEntryUpdatePatch, "categoryId" | "description" | "startedAt" | "tagNames">
) {
  return withQueueMutation(async () => {
    const owner = await readActiveMobileAccount();
    if (!owner) return false;
    const all = await readAllQueue();
    let updated = false;
    const next = all.map((item) => {
      if (
        !queuedEventMatchesOwner(item, owner) ||
        item.localId !== localId ||
        item.type !== "timer_start"
      ) return item;
      updated = true;
      return {
        ...item,
        categoryId: Object.prototype.hasOwnProperty.call(patch, "categoryId")
          ? patch.categoryId ?? undefined
          : item.categoryId,
        description: Object.prototype.hasOwnProperty.call(patch, "description")
          ? patch.description?.trim() || undefined
          : item.description,
        occurredAt: patch.startedAt ? new Date(patch.startedAt) : item.occurredAt,
        rawPayload: {
          ...item.rawPayload,
          ...(patch.startedAt ? { startedAt: patch.startedAt } : {}),
          ...(Object.prototype.hasOwnProperty.call(patch, "tagNames")
            ? { tagNames: patch.tagNames ?? [] }
            : {})
        }
      };
    });
    if (updated) await writeAllQueue(next);
    return updated;
  });
}

export async function removeQueuedEvent(localId: string) {
  return withQueueMutation(async () => {
    const owner = await readActiveMobileAccount();
    if (!owner) return false;
    const all = await readAllQueue();
    const target = all.find((item) => queuedEventMatchesOwner(item, owner) && item.localId === localId);
    if (!target) return false;
    // A refused Start leaves only once what waits on it is settled (Codex r2 on #532).
    if (isRefusedTimerStart(target) && !await settleRefusedTimerStart(refusedTimerStartOf(target, owner))) {
      return false;
    }
    await settleDiscardedHealthEvents([target]);
    await writeAllQueue(all.filter((item) => item !== target));
    return true;
  });
}

/**
 * A Health event the person removes from the queue is settled in its Health journal first
 * (`discarded`), so its payload and episode stop being protected as unsettled work (Codex r1 on #549).
 * A failure leaves the queue unchanged; Clear can be tried again.
 */
async function settleDiscardedHealthEvents(items: QueuedEvent[]) {
  const health = items.filter((item) =>
    item.healthOwner && (item.source === "health_sleep" || item.source === "health_workout"));
  if (!health.length) return;
  const { discardQueuedHealthDeliveries } = await import("./healthSyncStore");
  await discardQueuedHealthDeliveries(health.map((item) => ({ owner: item.healthOwner!, clientEventId: item.localId })));
}

export function subscribeActivityQueue(listener: () => void) {
  activityQueueListeners.add(listener);
  return () => activityQueueListeners.delete(listener);
}

export function getQueueDiagnostics(queue: QueuedEvent[]): QueueDiagnostics {
  const failed = queue.filter(hasQueueFailure);
  const retryableFailed = failed.filter((item) => !isPermanentlyFailedEvent(item));
  const permanentFailed = failed.filter(isPermanentlyFailedEvent);
  return {
    queuedCount: queue.length,
    failedCount: failed.length,
    retryableFailedCount: retryableFailed.length,
    permanentFailedCount: permanentFailed.length,
    parkedFailedCount: permanentFailed.filter(isParkedNonTimerEvent).length,
    clearableFailedCount: queue.filter(isClearableFailedEvent).length,
    oldestQueuedAt: earliestIso(queue.map((item) => item.queuedAt)),
    nextRetryAt: earliestIso(retryableFailed.map((item) => item.nextRetryAt)),
    lastAttemptedAt: latestIso(queue.map((item) => item.lastAttemptedAt)),
    firstFailed: failed[0]
  };
}

export function buildQueueDiagnosticsSnapshot(
  queue: QueuedEvent[],
  lastSyncResult?: SyncQueueResult | null
): QueueDiagnosticsSnapshot {
  return {
    exportedAt: new Date().toISOString(),
    diagnostics: getQueueDiagnostics(queue),
    lastSyncResult: lastSyncResult
      ? {
          syncedCount: lastSyncResult.syncedCount,
          remainingCount: lastSyncResult.remainingCount,
          failedCount: lastSyncResult.failedCount,
          stopped: lastSyncResult.stopped,
          firstError: lastSyncResult.firstError
        }
      : undefined,
    queue: queue.map((item) => ({
      ...item,
      occurredAt: item.occurredAt.toISOString()
    }))
  };
}

export async function retryFailedQueuedEvents() {
  return syncQueue({ retryFailed: true, onlyFailed: true, forceRetry: true });
}

export async function clearFailedQueuedEvents() {
  return withQueueMutation(async () => {
    const owner = await readActiveMobileAccount();
    if (!owner) {
      return { removed: [], remaining: [], removedCount: 0, remainingCount: 0, heldCount: 0 };
    }
    const all = await readAllQueue();
    const queue = all.filter((item) => queuedEventMatchesOwner(item, owner));
    // A refused Start leaves only once its Stops are removed and its Edits and Deletes settled; if
    // that storage write fails it stays (and the next pass or Clear settles it), so its Edit can never
    // be left waiting for a block that was never saved (Codex r2 on #532).
    const held = new Set<QueuedEvent>();
    for (const item of queue) {
      if (!isClearableFailedEvent(item) || !isRefusedTimerStart(item)) continue;
      if (!await settleRefusedTimerStart(refusedTimerStartOf(item, owner))) held.add(item);
    }
    const remaining = queue.filter((item) => !isClearableFailedEvent(item) || held.has(item));
    const removed = queue.filter((item) => isClearableFailedEvent(item) && !held.has(item));
    await settleDiscardedHealthEvents(removed);
    await writeAllQueue([
      ...all.filter((item) => !queuedEventMatchesOwner(item, owner)),
      ...remaining
    ]);
    return {
      removed,
      remaining,
      removedCount: removed.length,
      remainingCount: remaining.length,
      heldCount: held.size
    };
  });
}

export function syncQueue(options: SyncQueueOptions = {}): Promise<SyncQueueResult> {
  return withJsTask("sync-queue", () => syncQueueNow(options));
}

async function syncQueueNow(options: SyncQueueOptions): Promise<SyncQueueResult> {
  const scope = options.eventScope ?? "all";
  const first = await withQueueMutation(async () => {
    const owner = await readActiveMobileAccount();
    if (!owner) return null;
    const lane: ActivityQueueLane = scope === "non_timer" || scope === "health" ? "non_timer" : "timer";
    const phase = scope === "all" ? { ...options, eventScope: "timer_mutations" as const } : options;
    return { owner, sync: chainActivityQueueLaneSync(owner, lane, phase) };
  });
  if (!first) return queueSyncResult([], [], undefined, false);
  if (scope !== "all") return first.sync;

  // Timer events first, then the rest on its own lane: a later timer sync never waits for this half.
  const { owner } = first;
  const timerResult = await first.sync;
  if (options.signal?.aborted || timerResult.stopped) {
    return combineQueueSyncResults(
      [timerResult],
      await ownedQueueForScope(owner, "all"),
      options.signal?.aborted === true
    );
  }
  const foreground = await withQueueMutation(async () =>
    ({ sync: chainActivityQueueLaneSync(owner, "non_timer", { ...options, eventScope: "non_timer" }) })
  );
  const foregroundResult = await foreground.sync;
  return combineQueueSyncResults(
    [timerResult, foregroundResult],
    await ownedQueueForScope(owner, "all")
  );
}

/** Chains one pass behind the owner's earlier pass on the same lane. Call inside `withQueueMutation`. */
function chainActivityQueueLaneSync(
  owner: MobileAccountOwner,
  lane: ActivityQueueLane,
  options: SyncQueueOptions
) {
  const laneKey = activityQueueLaneKey(owner, lane);
  const previous = activityQueueSyncInFlightByLane.get(laneKey)?.promise;
  const active: ActiveActivityQueueSync = { promise: Promise.resolve(
    queueSyncResult([], [], undefined, false)
  ) };
  const nextSync = (previous?.catch(() => undefined) ?? Promise.resolve())
    .then(() => runActivityQueueSyncRequest(options, owner))
    .finally(() => {
      if (activityQueueSyncInFlightByLane.get(laneKey) === active) {
        activityQueueSyncInFlightByLane.delete(laneKey);
      }
    });
  active.promise = nextSync;
  activityQueueSyncInFlightByLane.set(laneKey, active);
  return nextSync;
}

function activityQueueLaneKey(owner: MobileAccountOwner, lane: ActivityQueueLane) {
  return `${lane}:${mobileAccountKey(owner)}`;
}

async function runActivityQueueSyncRequest(
  options: SyncQueueOptions,
  owner: MobileAccountOwner
) {
  if (options.eventScope === "health") {
    // Never alongside timer delivery's background assertion; the next wake or foreground sends it.
    if (getTimerBackgroundExecutionSnapshot().activeLeaseCount > 0) {
      return deferredQueueSyncResult(owner, "health");
    }
    return syncQueueUnlocked(options, owner);
  }
  if (options.eventScope === "non_timer") {
    if (
      getTimerBackgroundExecutionSnapshot().activeLeaseCount > 0 ||
      !foregroundActivitySyncAllowed()
    ) {
      return deferredQueueSyncResult(owner, "non_timer");
    }
    return syncQueueUnlocked(options, owner);
  }
  return syncQueueUnlocked({ ...options, eventScope: "timer_mutations" }, owner);
}

async function deferredQueueSyncResult(
  owner: MobileAccountOwner,
  scope: NonNullable<SyncQueueOptions["eventScope"]>
) {
  return combineQueueSyncResults(
    [],
    await ownedQueueForScope(owner, scope),
    true
  );
}

async function ownedQueueForScope(
  owner: MobileAccountOwner,
  scope: NonNullable<SyncQueueOptions["eventScope"]>
) {
  const all = await withQueueMutation(() => readAllQueue());
  return all.filter((item) =>
    queuedEventMatchesOwner(item, owner) && queueEventMatchesScope(item, scope)
  );
}

function foregroundActivitySyncAllowed() {
  return !AppState?.currentState || AppState.currentState === "active";
}

function combineQueueSyncResults(
  results: readonly SyncQueueResult[],
  remaining: QueuedEvent[],
  forceStopped = false
): SyncQueueResult {
  const synced = [...new Set(results.flatMap((result) => result.synced))];
  const correlations = new Map<string, string>();
  for (const result of results) {
    for (const correlation of result.timerEntryIdCorrelations) {
      correlations.set(correlation.localId, correlation.timeEntryId);
    }
  }
  const firstError = results.find((result) => result.firstError)?.firstError;
  return queueSyncResult(
    synced,
    remaining,
    firstError,
    forceStopped || results.some((result) => result.stopped),
    [...correlations].map(([localId, timeEntryId]) => ({ localId, timeEntryId }))
  );
}

async function syncQueueUnlocked(
  options: SyncQueueOptions,
  owner: MobileAccountOwner
): Promise<SyncQueueResult> {
  const diagnosticScope = options.eventScope === "health" ? undefined : captureSyncDiagnosticScope(owner);
  const all = await withQueueMutation(() => readAllQueue());
  const queue = all.filter((item) =>
    queuedEventMatchesOwner(item, owner) && queueEventMatchesScope(item, options.eventScope)
  );
  const hasDeliverableTimerMutation = queue.some((item) =>
    isQueuedTimerMutationEvent(item) && item.failureKind !== "permanent"
  );
  if (options.eventScope !== "non_timer" && options.eventScope !== "health") {
    return withTimerBackgroundExecutionReservation(
      activityQueueBackgroundExecutionKey(owner),
      "tocblocs timer Start sync",
      (reservedSignal) => syncQueueItems(
        queue,
        { ...options, signal: options.signal ?? reservedSignal },
        owner, diagnosticScope
      ),
      { beginIfMissing: !options.signal && hasDeliverableTimerMutation }
    );
  }
  return syncQueueItems(queue, options, owner, diagnosticScope);
}

function activityQueueBackgroundExecutionKey(owner: MobileAccountOwner) {
  return `activity_queue:${mobileAccountKey(owner)}`;
}

async function syncQueueItems(
  queue: QueuedEvent[],
  options: SyncQueueOptions,
  owner: MobileAccountOwner,
  diagnosticScope: ReturnType<typeof captureSyncDiagnosticScope>
): Promise<SyncQueueResult> {
  const acceptedStatuses = new Map<string, number>();
  const failureReasons = new Map<string, SyncDiagnosticReason | null>();
  const remaining: QueuedEvent[] = [];
  const synced: string[] = [];
  const timerEntryIdCorrelations: TimerEntryIdCorrelation[] = [];
  const refusedStarts: RefusedTimerStart[] = [];
  const supersededStarts: RefusedTimerStart[] = [];
  const dropped: string[] = [];
  let firstError: QueueFailureReport | undefined;
  let stopped = false;
  const now = new Date();
  // At most one slow retry of a parked Health or location event per pass (see isParkedRetryDue).
  let parkedRetryBudget = 1;
  let locationPausedThisPass = false;

  for (let index = 0; index < queue.length; index += 1) {
    const item = queue[index];
    if (options.signal?.aborted) {
      remaining.push(item, ...queue.slice(index + 1));
      stopped = true;
      break;
    }
    const legacyLocation = isLegacyAutomaticLocationSource(item.source);
    if (legacyLocation && (locationPausedThisPass ||
        (!options.forceRetry && !options.retryFailed && isPausedLegacyLocationEvent(item)))) {
      remaining.push(item);
      continue;
    }
    // A journal-owned Health event whose delivery is no longer owed (discarded, acknowledged or gone
    // with its account's journal) leaves the queue unsent (Codex r3 on #549).
    if (item.healthOwner && item.localId.startsWith("healthkit:") && queuedEventMatchesOwner(item, owner)) {
      const { isHealthDeliveryOpen } = await import("./healthSyncStore");
      // A journal that cannot be read now keeps the event: only a settled or missing row drops it.
      if (!await isHealthDeliveryOpen(item.healthOwner, item.localId).catch(() => true)) {
        dropped.push(item.localId);
        continue;
      }
    }
    if (options.onlyFailed && !hasQueueFailure(item)) {
      remaining.push(item);
      continue;
    }
    const parkedRetry = !options.retryFailed && parkedRetryBudget > 0 && isParkedRetryDue(item, now);
    if (parkedRetry) parkedRetryBudget -= 1;
    if (!options.retryFailed && !parkedRetry && isPermanentlyFailedEvent(item)) {
      remaining.push(item);
      firstError ??= queueFailureReport(
        item,
        item.lastError ?? "Queued event is marked invalid.",
        item.failureKind ?? "permanent",
        item.lastStatusCode
      );
      continue;
    }
    // Timer events keep strict order (a Stop waits for its Start). Health and location events are
    // independent, idempotent summaries, so one that is failing never holds back the next (stability
    // audit 22 Oct 2026, iphone-timer-sync-4).
    const isolated = !isQueuedTimerMutationEvent(item);
    if (hasQueueFailure(item) && !options.retryFailed && !options.forceRetry && !isQueueRetryDue(item, now)) {
      firstError ??= queueFailureReport(
        item,
        `Next retry ${formatRetryIso(item.nextRetryAt)}.`,
        item.failureKind ?? "network",
        item.lastStatusCode
      );
      if (isolated) {
        remaining.push(item);
        continue;
      }
      remaining.push(item, ...queue.slice(index + 1));
      stopped = true;
      break;
    }

    const attemptedAt = new Date().toISOString();
    const lane = activityDiagnosticLane(item);
    let locationTransfer: Awaited<ReturnType<typeof import("./location/store").openLegacyLocationTransfer>> = undefined;
    try {
      if (!queuedEventMatchesOwner(item,owner)) throw new StaleMobileSessionResponseError();
      if (item.type === "timer_start" && item.afterRunningSplitIds?.length &&
        !await deliverRunningSplitDependencies(item.afterRunningSplitIds, owner, options)) {
        remaining.push(item, ...queue.slice(index + 1));
        stopped = true;
        break;
      }
      const sessionRead = await readOwnedAuthenticatedSessionSnapshot(owner);
      if (sessionRead.status !== "authenticated") {
        remaining.push(item, ...queue.slice(index + 1));
        stopped = true;
        break;
      }
      if (legacyLocation) {
        const { openLegacyLocationTransfer } = await import("./location/store");
        locationTransfer = await openLegacyLocationTransfer(owner, options.signal);
        if (!locationTransfer) {
          locationPausedThisPass = true;
          if (parkedRetry) parkedRetryBudget += 1;
          remaining.push(item);
          continue;
        }
      }
      const transfer = locationTransfer;
      const watchStart = item.type === "timer_start" && item.rawPayload?.origin === "watch_timer_start";
      const {response,body:payload} = await mobileJsonRequest<Record<string,unknown> | null>(
        `${DAYFRAME_API_BASE}/api/${watchStart ? "time-entries" : "events"}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sessionRead.snapshot.token}`,
            // The reply's Review count counts cards, an outing once (PR 12c).
            [REVIEW_COUNT_REQUEST_HEADER]: REVIEW_COUNT_CARDS,
            ...(watchStart ? { [TIME_ENTRY_CLIENT_COMMAND_ID_HEADER]: item.localId } : {}),
            ...(item.type === "timer_start" || item.type === "timer_stop" ? { [TIME_ENTRY_CACHE_RECEIPT_HEADER]: "1" } : {}),
            // iOS lets only an app in front start a Live Activity; otherwise the server starts it by push.
            ...(watchStart && AppState.currentState !== "active" ? { [LIVE_ACTIVITY_START_HEADER]: "1" } : {})
          },
          body: JSON.stringify(watchStart ? {
            mode: "watch-start",
            source: "mobile_app",
            startedAt: item.occurredAt.toISOString(),
            categoryId: item.categoryId,
            description: item.description,
            tagNames: item.rawPayload?.tagNames,
            startCommand: { userId: item.userId, workspaceId: item.workspaceId, activeEntryId: null }
          } : queuedEventRequestBody(item)),
          signal: locationTransfer?.signal ?? options.signal
        },
        {
          isCurrent: async () => queuedEventMatchesOwner(item,owner) &&
            mobileAccountOwnersEqual(await readActiveMobileAccount(),owner) &&
            (!transfer || transfer.isCurrent()) &&
            isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot),
          beforeDispatch: transfer ? async () => {
            if (!await transfer.mayDispatch()) throw new StaleMobileSessionResponseError();
          } : undefined,
          onDispatch: () => {
            if (transfer && (!transfer.isCurrent() || !isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot))) {
              throw new StaleMobileSessionResponseError();
            }
            if (lane) recordSyncDiagnostic(diagnosticScope, { lane, event: "attempted", attempt: (item.failureCount ?? 0) + 1 }, item.localId);
          },
          onAuthenticationRejected: lane ? (status) => recordSyncDiagnostic(diagnosticScope, {
            lane, event: "authentication_required", status
          }, item.localId) : undefined,
          timeoutMilliseconds: MOBILE_QUEUE_REQUEST_TIMEOUT_MS,
          timeoutMessage: "Queued activity sync timed out. It will retry automatically."
        }
      );
      if (response.status === 401 || response.status === 403) {
        throw new AuthRequiredError();
      }
      if (
        !queuedEventMatchesOwner(item,owner) ||
        !isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot) ||
        !mobileAccountOwnersEqual(await readActiveMobileAccount(), owner)
      ) {
        remaining.push(item, ...queue.slice(index + 1));
        stopped = true;
        break;
      }
      if (!response.ok) {
        const message = formatApiError((payload ?? {}) as ApiErrorPayload) ?? "Unable to sync queued event";
        if (isolated && !permanentStatusCodes.has(response.status)) {
          const failedItem = markNonTimerServerFailure(item, message, attemptedAt, response.status);
          remaining.push(failedItem);
          firstError ??= queueFailureReport(failedItem, failedItem.lastError ?? message, failedItem.failureKind ?? "server", response.status);
          continue;
        }
        const watchStartConflict = watchStart && response.status === 409;
        const failureKind = watchStartConflict || permanentStatusCodes.has(response.status) ? "permanent" : "server";
        // Only a Start refused for the first time is announced: Sync help's Retry of one already refused
        // is refused again, and the person was already told (Codex r2 on #532). The refusal is kept on
        // the item, so a transient failure between Retries (422, 500, 422) can't announce it twice
        // (Codex r3 on #532).
        const refusedStart = failureKind === "permanent" && item.type === "timer_start";
        const firstRefusal = refusedStart && !item.refusedStartAt && !isPermanentlyFailedEvent(item);
        const failedItem = {
          ...markQueueFailure(item, message, attemptedAt, failureKind, response.status),
          ...(refusedStart && !item.refusedStartAt ? { refusedStartAt: attemptedAt } : {})
        };
        remaining.push(failedItem);
        firstError ??= queueFailureReport(failedItem, message, failureKind, response.status);
        if (firstRefusal) {
          refusedStarts.push({ localId: item.localId, message, owner });
        }
        if (failureKind !== "permanent") {
          remaining.push(...queue.slice(index + 1));
          stopped = true;
          break;
        }
        continue;
      }
      if (!payload || typeof payload.eventId !== "string" || !payload.eventId.trim() || payload.ok === false || payload.partial === true ||
          payload.clientEventId !== undefined && payload.clientEventId !== item.localId) {
        throw new InvalidMobileAcknowledgementError();
      }
      if (item.type === "timer_start" && payload.startOutcome === "superseded" && payload.timeEntryId == null) {
        const correlatedId = (await readTimerEntryIdCorrelations(owner)).get(item.localId);
        const removedEntryId = await acknowledgeSupersededTimerStart(owner, item.localId, correlatedId);
        const start = { localId: item.localId, owner, removedEntryId, message: "This block changed elsewhere and is no longer available." };
        if (!await settleRefusedTimerStart(start)) {
          throw new Error("tocblocs couldn't save the block's final state. It will retry automatically.");
        }
        if (correlatedId) await removeTimerEntryIdCorrelation(item.localId, owner);
        if (item.runningSplitPredecessorId) {
          await settleRunningSplitSwitchReceipt(owner, item.runningSplitPredecessorId, options.signal);
        }
        supersededStarts.push(start);
      } else if (item.type === "timer_start") {
        if (typeof payload.timeEntryId !== "string" || !payload.timeEntryId.trim()) {
          throw new Error("The server didn't return the started block.");
        }
        const entryId = payload.timeEntryId;
        const returned = timerCacheEntryEffect(entryId, payload.timerCacheEntry);
        const effect = returned ?? (payload.startOutcome === "recorded_completed" || payload.duplicate === true
          ? await fetchTimerCacheEntryEffect(entryId, owner, options.signal)
          : { kind: "start" as const, block: {
              id: entryId, projectId: item.projectId ?? null, categoryId: item.categoryId ?? null,
              description: item.description?.trim() || null, source: item.source,
              startedAt: validIsoString(item.rawPayload?.startedAt) ?? item.occurredAt.toISOString(),
              tagNames: Array.isArray(item.rawPayload?.tagNames) ? item.rawPayload.tagNames.filter((name): name is string => typeof name === "string") : []
            } });
        await acknowledgeTimerCacheEffect(owner, item.localId, effect);
        await recordTimerEntryIdCorrelation(item.localId, payload.timeEntryId, owner);
        timerEntryIdCorrelations.push({
          localId: item.localId,
          timeEntryId: payload.timeEntryId
        });
        if (item.runningSplitPredecessorId) {
          await settleRunningSplitSwitchReceipt(owner, item.runningSplitPredecessorId, options.signal);
        }
      }
      if (item.type === "timer_stop" && item.rawPayload?.stopScope === "entry" &&
        typeof item.rawPayload.targetEntryId === "string") {
        const targetId = item.rawPayload.targetEntryId;
        const returned = timerCacheEntryEffect(targetId, payload.timerCacheEntry);
        const settled = await settleRunningSplitSecondReceipt(owner, targetId, options.signal, returned);
        const effect = returned ?? settled ?? await stopCacheEffect(owner, targetId, item.occurredAt.toISOString(), payload, options.signal);
        await acknowledgeTimerCacheEffect(owner, item.localId, effect);
      }
      if (item.source === "health_sleep" || item.source === "health_workout") {
        if (item.healthOwner && queuedEventMatchesOwner(item,owner)) {
          const { recordHealthAcknowledgement } = await import("./healthSyncStore");
          await recordHealthAcknowledgement(item.healthOwner,item.localId,{
            eventId:payload.eventId,clientEventId:item.localId,
            processingDisposition:typeof payload.processingDisposition === "string" ? payload.processingDisposition : "legacy_unknown",
            reviewItemId:typeof payload.reviewItemId === "string" ? payload.reviewItemId : null,
            timeEntryId:typeof payload.timeEntryId === "string" ? payload.timeEntryId : null
          });
        } else if (item.localId.startsWith("healthkit:")) {
          throw new Error("The Health acknowledgement backend is not verified.");
        }
      }
      if (lane) acceptedStatuses.set(item.localId, response.status);
      synced.push(item.localId);
    } catch (error) {
      if (error instanceof AuthRequiredError) throw error;
      if (locationTransfer && !options.signal?.aborted && !locationTransfer.isCurrent()) {
        locationPausedThisPass = true;
        if (parkedRetry) parkedRetryBudget += 1;
        remaining.push(item);
        continue;
      }
      if (error instanceof StaleMobileSessionResponseError || options.signal?.aborted || error instanceof Error && error.name === "AbortError") {
        remaining.push(item,...queue.slice(index+1));stopped=true;break;
      }
      const message = error instanceof Error ? error.message : "Network request failed";
      const failureKind = isMobileTransportFailure(error) ? "network" : "server";
      if (lane) {
        const reason = error instanceof MobileRequestTimeoutError ? "timeout" :
          error instanceof InvalidMobileAcknowledgementError ? "invalid_acknowledgement" :
          failureKind === "network" ? "transport" : undefined;
        failureReasons.set(item.localId, reason ?? null);
      }
      const failedItem = keepParked(item, markQueueFailure(item, message, attemptedAt, failureKind));
      firstError ??= queueFailureReport(failedItem, message, failedItem.failureKind ?? failureKind);
      if (isolated && failureKind === "server") {
        remaining.push(failedItem);
        continue;
      }
      remaining.push(failedItem, ...queue.slice(index + 1));
      stopped = true;
      break;
    } finally {
      locationTransfer?.release();
    }
  }

  const reconciledRemaining = await reconcileActivityQueueDrain({
    owner,
    processed: queue,
    remaining,
    synced: [...synced, ...dropped], acceptedStatuses, failureReasons, diagnosticScope
  });
  for (const start of supersededStarts) notifyUnavailableTimerStart(start);
  // Every refused Start still in the queue is settled on every pass (idempotent), so a storage failure
  // is retried; only the newly refused are announced (Codex r1 on #532).
  const stillRefused = reconciledRemaining.filter((item) =>
    isRefusedTimerStart(item) && queuedEventMatchesOwner(item, owner)
  );
  if (stillRefused.length || refusedStarts.length) {
    await settleRefusedTimerStarts(
      stillRefused.map((item) => refusedTimerStartOf(item, owner)),
      new Set(refusedStarts.map((start) => start.localId))
    );
  }
  return queueSyncResult(
    synced,
    reconciledRemaining.filter((item) => queueEventMatchesScope(item, options.eventScope)),
    firstError,
    stopped,
    timerEntryIdCorrelations
  );
}

async function runningSplitOrderingForStart(owner: MobileAccountOwner, localId: string, replacesEntryId?: string) {
  const { readPendingTimeEntryCommands } = await import("./timeEntryOutbox");
  const commands = await readPendingTimeEntryCommands(owner, { includeRunningSplitReceipts: true });
  const afterRunningSplitIds: string[] = [];
  for (const command of commands) {
    if (!command.split || command.failureKind === "permanent") continue;
    // A recovered native Start can be admitted after the Split that depends on it.
    if (command.optimisticEntryId === localId) break;
    if (!command.split.receipt || command.split.receipt.correlationPending) {
      afterRunningSplitIds.push(command.clientCommandId);
    }
  }
  const predecessor = replacesEntryId && commands.find((command) => command.split &&
    (command.split.secondLocalId === replacesEntryId || command.split.receipt?.secondEntryId === replacesEntryId));
  return {
    ...(afterRunningSplitIds.length ? { afterRunningSplitIds } : {}),
    ...(predecessor ? { runningSplitPredecessorId: predecessor.clientCommandId } : {})
  };
}

async function deliverRunningSplitDependencies(
  commandIds: readonly string[],
  owner: MobileAccountOwner,
  options: SyncQueueOptions
) {
  const { readPendingTimeEntryCommands, synchroniseTimeEntryCommands } = await import("./timeEntryOutbox");
  const ids = new Set(commandIds);
  const stillWaiting = async () => (await readPendingTimeEntryCommands(owner)).some((command) =>
    command.split && command.failureKind !== "permanent" && ids.has(command.clientCommandId)
  );
  if (!await stillWaiting()) return true;
  await synchroniseTimeEntryCommands({
    owner,
    correlations: await readTimerEntryIdCorrelations(owner),
    force: options.forceRetry,
    signal: options.signal
  });
  return !options.signal?.aborted && !await stillWaiting();
}

export type RefusedTimerStart = { localId: string; message: string; owner: MobileAccountOwner; removedEntryId?: string };

const refusedTimerStartListeners = new Set<(start: RefusedTimerStart) => void>();

/** Told once when a queued Start is permanently refused or no longer owns a block. */
export function subscribeRefusedTimerStarts(listener: (start: RefusedTimerStart) => void) {
  refusedTimerStartListeners.add(listener);
  return () => {
    refusedTimerStartListeners.delete(listener);
  };
}

/**
 * A queued Start the server refused never gets a block, so what waits on it can never be delivered: its
 * Stops are removed, its Edits and Deletes become sync issues the person can see and discard, and the
 * Dashboard rolls the block back (stability audit 22 Oct 2026, iphone-timer-sync-3: the rollback had had
 * no caller since 22 Aug, and one such Edit held the account's whole Edit/Delete outbox).
 */
async function settleRefusedTimerStarts(refused: readonly RefusedTimerStart[], newlyRefused: ReadonlySet<string>) {
  for (const start of refused) {
    // Storage failed: the Start stays queued, so the next pass (or a Clear) settles it again.
    await settleRefusedTimerStart(start);
    if (newlyRefused.has(start.localId)) notifyUnavailableTimerStart(start);
  }
}

function notifyUnavailableTimerStart(start: RefusedTimerStart) {
  for (const listener of refusedTimerStartListeners) {
    try {
      listener(start);
    } catch {
      // A listener's failure never stops the others or the sync pass.
    }
  }
}

/** Removes a refused Start's Stops and settles its Edits and Deletes; false when storage failed. */
async function settleRefusedTimerStart(start: RefusedTimerStart) {
  try {
    const [{ removePendingTimerStopsForTarget }, { refuseTimeEntryCommandsForOptimisticEntry }] = await Promise.all([
      import("./timerStopOutbox"),
      import("./timeEntryOutbox")
    ]);
    await removePendingTimerStopsForTarget(start.owner, { optimisticEntryId: start.localId });
    if (start.removedEntryId && start.removedEntryId !== start.localId) {
      await removePendingTimerStopsForTarget(start.owner, { targetEntryId: start.removedEntryId });
    }
    // Also fences the block's ID, so an Edit or Delete written for it later is refused as it is
    // written, even after Clear has removed the Start (Codex r3 on #532).
    await refuseTimeEntryCommandsForOptimisticEntry(start.owner, start.localId, start.removedEntryId ? start.message : undefined);
    return true;
  } catch {
    return false;
  }
}

function isRefusedTimerStart(item: QueuedEvent) {
  return item.type === "timer_start" && isPermanentlyFailedEvent(item);
}

function refusedTimerStartOf(item: QueuedEvent, owner: MobileAccountOwner): RefusedTimerStart {
  return { localId: item.localId, message: item.lastError ?? "", owner };
}

function queueEventMatchesScope(
  event: Pick<QueuedEvent, "type" | "source">,
  scope: SyncQueueOptions["eventScope"] = "all"
) {
  if (scope === "timer_mutations") return isQueuedTimerMutationEvent(event);
  if (scope === "health") return event.source === "health_sleep" || event.source === "health_workout";
  if (scope === "non_timer") return !isQueuedTimerMutationEvent(event);
  return true;
}

export function isQueuedTimerMutationEvent(event: Pick<QueuedEvent, "type">) {
  return isExplicitTimerMutationEventType(event.type);
}

export async function startTimer(
  categoryId?: string | null,
  description?: string,
  startedAt?: string,
  tagNames?: string[]
) {
  const trimmedDescription = description?.trim();
  return postTimerAction({
    mode: "start",
    source: "mobile_app",
    categoryId: categoryId ?? undefined,
    description: trimmedDescription || undefined,
    startedAt,
    ...(tagNames ? { tagNames } : {})
  });
}

export async function stopTimer() {
  return postTimerAction({
    mode: "stop",
    source: "mobile_app"
  });
}

export async function deliverPendingTimerStop(
  pendingStop: PendingTimerStop,
  owner: TimerStopOwner,
  signal?: AbortSignal
): Promise<PendingTimerStopDeliveryResult> {
  const diagnosticScope = captureSyncDiagnosticScope(owner);
  if (!timerStopOwnerMatches(pendingStop, owner)) {
    return { status: "account_mismatch", pendingStop };
  }
  if (!pendingStop.targetEntryId) {
    return { status: "waiting_for_canonical_target", pendingStop };
  }
  if (!mobileAccountOwnersEqual(await readActiveMobileAccount(), owner)) {
    return { status: "session_changed", pendingStop };
  }

  const sessionRead = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (sessionRead.status === "changed" || sessionRead.status === "owner_mismatch") {
    return { status: "session_changed", pendingStop };
  }
  if (sessionRead.status === "signed_out") {
    throw new AuthRequiredError();
  }
  if (!isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot)) {
    return { status: "session_changed", pendingStop };
  }

  const attempt = (pendingStop.failureCount ?? 0) + 1;
  const lane = "timer_stop";
  const isCurrent = async () => isAuthenticatedSessionSnapshotCurrent(sessionRead.snapshot) &&
    mobileAccountOwnersEqual(await readActiveMobileAccount(), owner);
  try {
    const { response, failureMessage, payload } = await mobileResponseWithTimeout(
      `${DAYFRAME_API_BASE}/api/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionRead.snapshot.token}`,
          [TIME_ENTRY_CACHE_RECEIPT_HEADER]: "1"
        },
        body: JSON.stringify({
          source: "mobile_app",
          type: "timer_stop",
          occurredAt: pendingStop.occurredAt,
          clientEventId: pendingStop.clientEventId,
          rawPayload: {
            origin: "mobile_timer_stop",
            stopScope: "entry",
            targetEntryId: pendingStop.targetEntryId
          }
        }),
        signal
      },
      {
        onDispatch: () => recordSyncDiagnostic(diagnosticScope, {
          lane, event: "attempted", attempt
        }, pendingStop.clientEventId),
        onAuthenticationRejected: (status) => recordSyncDiagnostic(diagnosticScope, {
          lane, event: "authentication_required", attempt, status
        }, pendingStop.clientEventId),
        timeoutMilliseconds: MOBILE_TIMER_STOP_REQUEST_TIMEOUT_MS,
        timeoutMessage: "Timer Stop is still pending. tocblocs will retry automatically."
      },
      async (response) => ({
        response,
        payload: response.ok ? await response.json().catch(() => null) as Record<string, unknown> | null : null,
        failureMessage: response.ok || response.status === 401 || response.status === 403
          ? null
          : await errorMessage(response, "Couldn't sync the Stop")
      })
    );
    if (response.status === 401 || response.status === 403) {
      throw new AuthRequiredError();
    }
    if (!await isCurrent()) {
      return { status: "session_changed", pendingStop };
    }
    if (response.ok) {
      const targetId = pendingStop.targetEntryId;
      const returned = timerCacheEntryEffect(targetId, payload?.timerCacheEntry);
      const settled = await settleRunningSplitSecondReceipt(owner, targetId, signal, returned);
      const effect = returned ?? settled ?? await stopCacheEffect(owner, targetId, pendingStop.occurredAt, payload, signal);
      if (!await isCurrent()) return { status: "session_changed", pendingStop };
      await acknowledgeTimerCacheEffect(owner, pendingStop.clientEventId, effect);
      if (await removePendingTimerStop(pendingStop.clientEventId)) {
        recordSyncDiagnostic(diagnosticScope, { lane, event: "delivered", attempt, status: response.status }, pendingStop.clientEventId);
      }
      return { status: "delivered", pendingStop };
    }

    const message = failureMessage ?? "Couldn't sync the Stop";
    const failureKind = permanentStatusCodes.has(response.status) ? "permanent" : "retryable";
    const updated = await markPendingTimerStopFailure(pendingStop.clientEventId, {
      message,
      failureKind,
      statusCode: response.status
    });
    if (updated) recordSyncDiagnostic(diagnosticScope, {
      lane, event: failureKind === "permanent" ? "rejected" : "retry_pending", reason: "server", attempt, status: response.status
    }, pendingStop.clientEventId);
    const failedStop = updated ?? pendingStop;
    const error = new Error(message);
    return failureKind === "permanent"
      ? { status: "permanent_failure", pendingStop: failedStop, error }
      : { status: "retryable_failure", pendingStop: failedStop, error };
  } catch (error) {
    if (error instanceof AuthRequiredError) throw error;
    if (!await isCurrent()) return { status: "session_changed", pendingStop };
    const failure = error instanceof Error ? error : new Error("Network request failed");
    const updated = await markPendingTimerStopFailure(pendingStop.clientEventId, {
      message: failure.message,
      failureKind: "retryable"
    });
    if (updated) recordSyncDiagnostic(diagnosticScope, {
      lane, event: "retry_pending", attempt,
      reason: error instanceof MobileRequestTimeoutError ? "timeout" : isMobileTransportFailure(error) ? "transport" : undefined
    }, pendingStop.clientEventId);
    return {
      status: "retryable_failure",
      pendingStop: updated ?? pendingStop,
      error: failure
    };
  }
}

async function stopCacheEffect(owner: MobileAccountOwner, entryId: string, stoppedAt: string, payload: Record<string, unknown> | null, signal?: AbortSignal): Promise<TimerCacheEffect> {
  return payload?.stopOutcome === "superseded" || payload?.stopOutcome === "ignored_unscoped" || payload?.duplicate === true
    ? fetchTimerCacheEntryEffect(entryId, owner, signal) : { kind: "stop", entryId, stoppedAt };
}

export type EntryLastStop = { id: string; stoppedAt: string };
export type EntryLastStopPage = { rows: EntryLastStop[]; truncated: boolean };

export async function fetchEntryLastStops(input: {
  owner: MobileAccountOwner;
  fromMs: number;
  throughMs: number;
  excludeId?: string;
  signal: AbortSignal;
}): Promise<EntryLastStopPage> {
  const { owner, fromMs, throughMs, excludeId, signal } = input;
  const session = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (session.status === "changed" || session.status === "owner_mismatch") throw new StaleMobileSessionResponseError();
  if (session.status !== "authenticated") throw new AuthRequiredError();
  const params = new URLSearchParams({ from: new Date(fromMs).toISOString(), through: new Date(throughMs).toISOString() });
  // Local provisional IDs never address server rows. The editor still excludes them locally.
  if (excludeId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(excludeId)) params.set("exclude", excludeId);
  const { response, body } = await mobileJsonRequest<EntryLastStopPage | null>(
    `${DAYFRAME_API_BASE}/api/time-entries/last-stops?${params}`,
    { headers: { Authorization: `Bearer ${session.snapshot.token}` }, cache: "no-store", signal },
    { timeoutMilliseconds: MOBILE_TIME_ENTRY_REQUEST_TIMEOUT_MS, timeoutMessage: "Previous blocks are taking too long to load.",
      isCurrent: () => isAuthenticatedSessionSnapshotCurrent(session.snapshot),
      validate: (value, response) => {
        if (!response.ok) return null;
        const page = value as EntryLastStopPage | null;
        if (!Array.isArray(page?.rows) || typeof page.truncated !== "boolean" || page.rows.length > 128 ||
          page.rows.some((row) => {
            if (typeof row?.id !== "string" || typeof row.stoppedAt !== "string") return true;
            const stop = Date.parse(row.stoppedAt);
            return !Number.isFinite(stop) || stop < fromMs || stop > throughMs;
          })) throw new InvalidMobileAcknowledgementError();
        return page;
      }
    }
  );
  if (response.status === 401 || response.status === 403) throw new AuthRequiredError();
  if (!response.ok) throw new MobileHttpResponseError(response.status, "Couldn't load previous blocks.");
  if (!body) throw new InvalidMobileAcknowledgementError();
  return body;
}

export async function fetchOwnedTimeEntry(id: string, owner: MobileAccountOwner, signal?: AbortSignal): Promise<MobileTimeEntry> {
  const session = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (session.status === "changed" || session.status === "owner_mismatch") throw new StaleMobileSessionResponseError();
  if (session.status !== "authenticated") throw new AuthRequiredError();
  const { response, body } = await mobileJsonRequest<MobileTimeEntry | null>(
    `${DAYFRAME_API_BASE}/api/time-entries/${encodeURIComponent(id)}`,
    { headers: { Authorization: `Bearer ${session.snapshot.token}` }, cache: "no-store", signal },
    { timeoutMilliseconds: MOBILE_TIME_ENTRY_REQUEST_TIMEOUT_MS, timeoutMessage: "This block is taking too long to load.",
      isCurrent: () => isAuthenticatedSessionSnapshotCurrent(session.snapshot),
      validate: (value, response) => {
        if (!response.ok) return null;
        const entry = (value as { entry?: MobileTimeEntry } | null)?.entry;
        if (entry?.id !== id || typeof entry.startedAt !== "string") throw new InvalidMobileAcknowledgementError();
        return entry;
      } }
  );
  if (response.status === 401 || response.status === 403) throw new AuthRequiredError();
  if (!response.ok) throw new MobileHttpResponseError(response.status, "Couldn't open this block.");
  if (!body) throw new InvalidMobileAcknowledgementError();
  return body;
}

/** Older servers omit the receipt row on a replay or when a timer did not end at this command's time. */
export async function fetchTimerCacheEntryEffect(id: string, owner: MobileAccountOwner, signal?: AbortSignal): Promise<TimerCacheEffect> {
  try {
    const entry = await fetchOwnedTimeEntry(id, owner, signal);
    const effect = timerCacheEntryEffect(id, entry);
    if (!effect) throw new InvalidMobileAcknowledgementError();
    return effect;
  } catch (error) {
    if (!(error instanceof MobileHttpResponseError) || error.statusCode !== 404) throw error;
    return { kind: "delete", entryId: id };
  }
}

/** Settle only the exact Split second block that was active when the user tapped Switch. */
async function settleRunningSplitSwitchReceipt(owner: MobileAccountOwner, commandId: string, signal?: AbortSignal) {
  const { readPendingTimeEntryCommands } = await import("./timeEntryOutbox");
  const commands = await readPendingTimeEntryCommands(owner, { includeRunningSplitReceipts: true });
  const receipt = commands.find((command) => command.clientCommandId === commandId)?.split?.receipt;
  if (receipt) await settleRunningSplitSecondReceipt(owner, receipt.secondEntryId, signal);
}

/** Keep the canonical state for a retained Split receipt before dropping the operation that ended it. */
async function settleRunningSplitSecondReceipt(owner: MobileAccountOwner, entryId: string, signal?: AbortSignal, returned?: TimerCacheEffect): Promise<TimerCacheEffect | undefined> {
  const { hasRunningSplitReceiptForSecondEntry, recordRunningSplitSecondState } = await import("./timeEntryOutbox");
  if (!await hasRunningSplitReceiptForSecondEntry(owner, entryId)) return;
  if (returned?.kind === "delete") {
    await recordRunningSplitSecondState(owner, entryId, { removed: true });
    return returned;
  }
  try {
    const entry = returned?.kind === "entry" ? returned.entry : await fetchOwnedTimeEntry(entryId, owner, signal);
    const updatedAt = validIsoString(entry.updatedAt);
    const stoppedAt = entry.stoppedAt === null ? null : validIsoString(entry.stoppedAt);
    if (!updatedAt || stoppedAt === undefined) throw new InvalidMobileAcknowledgementError();
    await recordRunningSplitSecondState(owner, entryId, { updatedAt, stoppedAt });
    return timerCacheEntryEffect(entryId, entry) ?? (stoppedAt ? { kind: "stop", entryId, stoppedAt } : undefined);
  } catch (error) {
    if (!(error instanceof MobileHttpResponseError) || error.statusCode !== 404) throw error;
    await recordRunningSplitSecondState(owner, entryId, { removed: true });
    return { kind: "delete", entryId };
  }
}

export async function deleteTimeEntry(id: string) {
  const response = await mobileFetchWithTimeout(
    `${DAYFRAME_API_BASE}/api/time-entries/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
      headers: await authHeaders()
    },
    {
      timeoutMilliseconds: MOBILE_TIME_ENTRY_REQUEST_TIMEOUT_MS,
      timeoutMessage: "This deletion is taking too long. It can be retried safely."
    }
  );
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Couldn't delete the block");
  return readJsonResponse(response);
}

export async function updateTimeEntry(id: string, patch: TimeEntryUpdatePatch) {
  const response = await mobileFetchWithTimeout(
    `${DAYFRAME_API_BASE}/api/time-entries/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        ...(await authHeaders())
      },
      body: JSON.stringify(patch)
    },
    {
      timeoutMilliseconds: MOBILE_TIME_ENTRY_REQUEST_TIMEOUT_MS,
      timeoutMessage: "This edit is taking too long. It can be retried safely."
    }
  );
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Couldn't update the block");
  return readJsonResponse(response);
}

export class ManualEntryAlreadySavedError extends Error {
  constructor() {
    super("This block was already added.");
    this.name = "ManualEntryAlreadySavedError";
  }
}

/** `commandId` names one draft: the server answers a repeat with the block it already saved. */
export async function createManualTimeEntry(input: ManualTimeEntryInput, commandId: string) {
  return mobileResponseWithTimeout(`${DAYFRAME_API_BASE}/api/time-entries`, {
    method: "POST",
    headers: {
      [TIME_ENTRY_CLIENT_COMMAND_ID_HEADER]: commandId,
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({
      mode: "manual",
      categoryId: input.categoryId ?? null,
      description: input.description?.trim() || null,
      ...(input.tagNames ? { tagNames: input.tagNames } : {}),
      startedAt: input.startedAt,
      stoppedAt: input.stoppedAt
    })
  }, { timeoutMilliseconds: MOBILE_TIME_ENTRY_REQUEST_TIMEOUT_MS, timeoutMessage: "Adding this block is taking too long." }, async (response) => {
    // The answer is read inside the deadline too: a reply cut off half-way ends like a lost one.
    if (response.status === 401) throw new AuthRequiredError();
    if (response.status === 409) throw new ManualEntryAlreadySavedError();
    if (!response.ok) throw await apiResponseError(response, "Couldn't add the block");
    return readJsonResponse(response);
  });
}

export async function resolveReviewItem(id: string, action: ReviewItemAction) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/review/${encodeURIComponent(id)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ action })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (response.status === 409) {
    const result = await readApiJson<ApiErrorPayload>(response, "Unable to update review item");
    if (result.ok && result.payload.code === "already_resolved") {
      return {
        ok: true,
        alreadyResolved: true,
        status: "accepted"
      };
    }
    throw new Error(result.ok ? formatApiError(result.payload) ?? "Unable to update review item" : result.message);
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to update review item");
  return readJsonResponse(response);
}

export async function resolveLocationReviewItem(id: string, action: LocationReviewAction) {
  const response = await mobileFetchWithTimeout(
    `${DAYFRAME_API_BASE}/api/review/${encodeURIComponent(id)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(await authHeaders())
      },
      body: JSON.stringify(action)
    },
    {
      timeoutMilliseconds: MOBILE_LOCATION_REVIEW_ACTION_TIMEOUT_MS,
      timeoutMessage: "This location Review action is taking too long. Your changes are still here."
    }
  );
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to update location review");
  return readJsonResponse(response);
}

export async function fetchLocationReviewEvidence(
  id: string,
  options: { signal?: AbortSignal; owner?: MobileAccountOwner } = {}
): Promise<LocationReviewEvidenceDto> {
  // With an owner, the read goes only under that account's own session: evidence cached and shown
  // for one account is never read with another's bearer during an account handover (Codex r3 on #522).
  const session = options.owner
    ? await readOwnedAuthenticatedSessionSnapshot(options.owner)
    : await readAuthenticatedSessionSnapshot();
  if (session.status === "changed" || session.status === "owner_mismatch") throw new StaleMobileSessionResponseError();
  if (session.status !== "authenticated") throw new AuthRequiredError();
  const { response, body } = await mobileJsonRequest<LocationReviewEvidenceDto | null>(
    `${DAYFRAME_API_BASE}/api/review/${encodeURIComponent(id)}/location-evidence`,
    { headers: { Authorization: `Bearer ${session.snapshot.token}` }, cache: "no-store", signal: options.signal },
    { timeoutMilliseconds: MOBILE_LOCATION_REVIEW_EVIDENCE_TIMEOUT_MS,
      timeoutMessage: "Location evidence is taking too long to load.",
      isCurrent: () => isAuthenticatedSessionSnapshotCurrent(session.snapshot),
      validate: (body, response) => response.ok ? LocationReviewEvidenceDtoSchema.parse(body) : null }
  );
  if (response.status === 401 || response.status === 403) throw new AuthRequiredError();
  if (!response.ok) throw new MobileHttpResponseError(response.status, "Unable to load location evidence");
  if (!body) throw new InvalidMobileAcknowledgementError();
  return body;
}

/**
 * A timeline item's evidence (location v4 step 12, `GET /api/timeline/items/{id}/evidence`): the map at the
 * top of a place, trip or leg correction sheet. Read only under the owner's own session, as a Review
 * item's evidence is.
 */
export async function fetchTimelineItemEvidence(
  item: { id: string; kind: "place" | "trip"; startedAt: string },
  options: { signal?: AbortSignal; owner: MobileAccountOwner }
): Promise<TimelineItemEvidenceDto> {
  const session = await readOwnedAuthenticatedSessionSnapshot(options.owner);
  if (session.status === "changed" || session.status === "owner_mismatch") throw new StaleMobileSessionResponseError();
  if (session.status !== "authenticated") throw new AuthRequiredError();
  const { response, body } = await mobileJsonRequest<TimelineItemEvidenceDto | null>(
    // Its kind and start pick it exactly: a client segment id is unique per device only.
    `${DAYFRAME_API_BASE}/api/timeline/items/${encodeURIComponent(item.id)}/evidence?kind=${item.kind}&startedAt=${encodeURIComponent(item.startedAt)}`,
    { headers: { Authorization: `Bearer ${session.snapshot.token}` }, cache: "no-store", signal: options.signal },
    { timeoutMilliseconds: MOBILE_LOCATION_REVIEW_EVIDENCE_TIMEOUT_MS,
      timeoutMessage: "Location evidence is taking too long to load.",
      isCurrent: () => isAuthenticatedSessionSnapshotCurrent(session.snapshot),
      validate: (body, response) => response.ok ? TimelineItemEvidenceDtoSchema.parse(body) : null }
  );
  if (response.status === 401 || response.status === 403) throw new AuthRequiredError();
  if (!response.ok) throw new MobileHttpResponseError(response.status, "Unable to load location evidence");
  if (!body) throw new InvalidMobileAcknowledgementError();
  return body;
}

export function normaliseLocationReviewRequestError(
  error: unknown,
  kind: "evidence" | "action"
) {
  if (error instanceof MobileRequestTimeoutError) return error.message;
  const message = error instanceof Error ? error.message : "";
  if (
    /ExpoModulesCore|UnexpectedException|network connection was lost|Network request failed|failed to fetch|offline|internet connection/i.test(
      message
    )
  ) {
    return kind === "evidence"
      ? "Detailed location evidence could not be refreshed. Check your connection and try again."
      : "This action needs a connection and could not be completed. Your changes are still here.";
  }
  return kind === "evidence"
    ? "Detailed location evidence could not be loaded. Try again when you have a connection."
    : "This action could not be completed. Your changes are still here.";
}

let historyClears: Promise<unknown> = Promise.resolve();

export async function deleteRecentLocationEvidence() {
  // The account that asked: a late answer never clears the readings of one that has signed in since.
  const session = await readAuthenticatedSessionSnapshot();
  const owner = session.status === "authenticated" ? session.snapshot.owner ?? await readActiveMobileAccount() : null;
  if (session.status !== "authenticated" || !owner || !isAuthenticatedSessionSnapshotCurrent(session.snapshot)) {
    throw new AuthRequiredError();
  }
  // One clearing at a time: the end of an earlier one never reaches what was captured after a later one.
  const clear = historyClears.then(() => clearLocationHistoryFor(owner, session.snapshot));
  historyClears = clear.catch(() => undefined);
  return clear;
}

async function clearLocationHistoryFor(owner: MobileAccountOwner, session: AuthenticatedSessionSnapshot) {
  if (!isAuthenticatedSessionSnapshotCurrent(session)) throw new AuthRequiredError();
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/location/evidence`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${session.token}` }
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to delete recent location evidence");
  const server = await readJsonResponse<{ ok: true; deletedEvidenceCount: number; historyMarker?: string }>(response);
  const local = await import("./location/runtime").then(({ deleteLocationHistoryFor }) =>
    deleteLocationHistoryFor(owner, server.historyMarker, () => isAuthenticatedSessionSnapshotCurrent(session))
  );
  await import("./location/historyClearing").then(({ finishLocationHistoryClearing }) => finishLocationHistoryClearing(owner));
  return { ok: server.ok, deletedEvidenceCount: server.deletedEvidenceCount, localDeletedEvidenceCount: local.deletedCount };
}

/** Learned visits and trips still waiting to be sent carry where the phone was; they go with the readings.
 * `queuedBy`: only those already waiting then. */
export function removeQueuedLocationReadings(owner: MobileAccountOwner, queuedBy?: string) {
  return withQueueMutation(async () => {
    const all = await readAllQueue();
    const kept = all.filter((item) =>
      !mobileAccountOwnersEqual(item, owner) || item.source !== "location_learning" || !carriesCoordinates(item.rawPayload) ||
      Boolean(queuedBy && Date.parse(item.queuedAt) > Date.parse(queuedBy))
    );
    if (kept.length !== all.length) await writeAllQueue(kept);
    // A queue this build could not read is kept aside whole; a copy that names a position goes too.
    await updateStorageQuarantine(() => (record) =>
      record.container === "activity_queue" && /latitude|longitude/i.test(record.raw ?? "") ? "location_cleared" : null
    );
  });
}

function carriesCoordinates(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(carriesCoordinates);
  return isRecord(value) && Object.entries(value).some(([key, item]) =>
    (/(latitude|longitude)$/i.test(key) && typeof item === "number") || carriesCoordinates(item)
  );
}

export function confirmReviewItem(id: string) {
  return resolveReviewItem(id, "accept");
}

export function dismissReviewItem(id: string) {
  return resolveReviewItem(id, "ignore_once");
}

/** A Health reprocess batch its callers no longer want, stopped before it was sent or while in flight (Codex r5 on #615). */
export class HealthReprocessCancelledError extends Error {
  constructor() {
    super("Health processing was stopped.");
    this.name = "HealthReprocessCancelledError";
  }
}

export async function reprocessHealthReviewItems(
  preferences: HealthImportPreferences,
  options: {
    limit?: number; force?: boolean; mappings?: HealthAutoLogMappings; cursor?: string | null; signal?: AbortSignal; deadlineAt?: number;
    /**
     * Read synchronously after the session read, immediately before the request is sent: false stops it there
     * (every caller's abort and foreground predicate; Codex r5 on #615). `signal` cancels it in flight.
     */
    beforeSend?: () => boolean;
    /** The session the whole pass belongs to: a later batch never goes to whoever signed in meanwhile. */
    session?: AuthenticatedSessionSnapshot;
  } = {}
): Promise<HealthReviewReprocessResult> {
  const session = options.session
    ? { status: "authenticated" as const, snapshot: options.session }
    : await readAuthenticatedSessionSnapshot();
  if(session.status!=="authenticated") throw new AuthRequiredError();
  if(!isAuthenticatedSessionSnapshotCurrent(session.snapshot)) throw new HealthReprocessCancelledError();
  if(options.signal?.aborted || (options.beforeSend && !options.beforeSend())) throw new HealthReprocessCancelledError();
  const {response,body} = await mobileJsonRequest<Record<string,unknown> | null>(`${DAYFRAME_API_BASE}/api/review/reprocess-health`, {
    method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${session.snapshot.token}`},signal:options.signal,
    body:JSON.stringify({preferences,limit:options.limit,force:options.force,mappings:options.mappings,cursor:options.cursor})
  }, {timeoutMilliseconds:Math.max(1,Math.min(15_000,(options.deadlineAt??Date.now()+15_000)-Date.now())),timeoutMessage:"Health processing timed out. Captured activity remains saved.",
    isCurrent:()=>isAuthenticatedSessionSnapshotCurrent(session.snapshot)});
  if(response.status===401||response.status===403) throw new AuthRequiredError();
  if(!response.ok) throw new MobileHttpResponseError(response.status,typeof body?.message==="string"?body.message:"Unable to reprocess Health review items");
  if(!body || typeof body.checkedCount!=="number" || body.ok===false) throw new InvalidMobileAcknowledgementError();
  return body as unknown as HealthReviewReprocessResult;
}

export async function saveEditedReviewItem(
  id: string,
  input: ManualTimeEntryInput,
  options: { atomicLocation?: boolean; clientMutationId?: string } = {}
) {
  void options.atomicLocation;
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/review/${encodeURIComponent(id)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({
      clientMutationId: options.clientMutationId ?? generatedUuid(),
      mutation: {
        action: "edit_and_confirm",
        edit: {
          categoryId: input.categoryId ?? null,
          description: input.description?.trim() || undefined,
          startedAt: input.startedAt,
          stoppedAt: input.stoppedAt,
          tags: input.tagNames
        }
      }
    })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to save reviewed activity");
  return readJsonResponse(response);
}

export async function createCategory(
  name: string,
  options: { color?: string; isPinned?: boolean; icon?: string | null; countsTowardGoal?: boolean } = {}
): Promise<MobileCategoryResponse> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/categories`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    // Without a chosen colour the server picks the name's automatic palette colour (as on the web).
    body: JSON.stringify({
      name,
      ...(options.color ? { color: options.color } : {}),
      // An icon key from the shared set; left out, the name decides the icon.
      ...(options.icon !== undefined ? { icon: options.icon } : {}),
      // Left out, the server counts a new activity toward the goal.
      ...(options.countsTowardGoal !== undefined ? { countsTowardGoal: options.countsTowardGoal } : {}),
      isPinned: Boolean(options.isPinned)
    })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (response.status === 409) throw new ActivityNameTakenError(await errorMessage(response, "An activity with that name already exists."));
  if (!response.ok) throw await apiResponseError(response, "Unable to create activity");
  return readJsonResponse(response);
}

export async function createTag(name: string): Promise<MobileTagResponse> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/tags`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ name })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to create tag");
  return readJsonResponse(response);
}

export async function ensureAutomaticLoggingCategories(
  kinds: Array<"sleep" | "health" | "commute">
): Promise<MobileCategoryResponse[]> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/categories/automatic`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ kinds })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) {
    throw await apiResponseError(response, "Unable to prepare automatic logging activities");
  }
  const payload = await readJsonResponse<{ categories: MobileCategoryResponse[] }>(response);
  return payload.categories;
}

export async function updateCategory(
  id: string,
  options: { name?: string; color?: string; isPinned?: boolean; icon?: string | null; countsTowardGoal?: boolean }
): Promise<MobileCategoryResponse> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/categories`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ id, ...options })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to update activity");
  return readJsonResponse(response);
}

/** Settings › Your day: the daily and weekly goals (stored on the account, shared with the web). */
export async function updateTimeGoals(goals: { dailyGoalMinutes?: number; weeklyGoalMinutes?: number }) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/profile`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify(goals)
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to save your goal");
}

/**
 * Settings › Automatic tracking › "Log trips automatically" (PRD D19, A4). Returns the stored value
 * and its server revision (null from a server without one).
 */
export async function updateLogTripsAutomatically(enabled: boolean, expectedUserId?: string) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/profile`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ logTripsAutomatically: enabled, ...(expectedUserId ? { expectedUserId } : {}) })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to save this setting");
  const body = await readJsonResponse<{ logTripsAutomatically?: unknown; settingsRevision?: unknown }>(response);
  return {
    value: typeof body.logTripsAutomatically === "boolean" ? body.logTripsAutomatically : enabled,
    revision: typeof body.settingsRevision === "number" ? body.settingsRevision : null
  };
}

/** A trip pattern the person stopped logging automatically (Places › Trips, PRD D19 A4). */
export type StoppedTrip = { patternKey: string; label: string; stoppedAt: string };

/** "Don't log trips like this": stops the pattern of the Move a deleted automatic block came from. */
export async function stopLoggingTripsLike(eventId: string) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/location/name-patterns`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify({ action: "stop_trips", eventId })
  });
  if (response.status === 401) throw new AuthRequiredError();
  if (!response.ok) throw await apiResponseError(response, "Unable to stop logging trips like this");
}

/** Places › Trips: the trips the person stopped logging automatically. */
export async function listStoppedTrips(): Promise<StoppedTrip[]> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/location/name-patterns`, { headers: await authHeaders() });
  if (response.status === 401) throw new AuthRequiredError();
  if (!response.ok) throw await apiResponseError(response, "Unable to load trips");
  const body = await readJsonResponse<{ trips?: StoppedTrip[] }>(response);
  return body.trips ?? [];
}

/** Places › Trips: "Log automatically again". */
export async function resumeLoggingTrips(patternKey: string) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/location/name-patterns`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify({ action: "resume_trips", patternKey })
  });
  if (response.status === 401) throw new AuthRequiredError();
  if (!response.ok) throw await apiResponseError(response, "Unable to change this trip");
}

/** Settings › Activities › Archived (Blocks 6b-2): the workspace's archived activities. */
export async function listArchivedCategories(): Promise<MobileBootstrap["categories"]> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/categories?archived=1`, {
    headers: await authHeaders()
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to load archived activities");
  const body = await readJsonResponse<{ categories: MobileBootstrap["categories"] }>(response);
  return body.categories;
}

/** Restores an archived activity (unpinned; a name now taken by another activity is refused). */
export async function restoreCategory(id: string): Promise<MobileCategoryResponse> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/categories`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ id, isArchived: false })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to restore the activity");
  return readJsonResponse(response);
}

export async function archiveCategory(id: string) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/categories?id=${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: await authHeaders()
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to delete activity");
  return readJsonResponse(response);
}

export type NewPlaceRole = {
  role: PlaceRole;
  previousPlaceName?: string | null;
  /** "Replace the old place" (PRD D19 A10): archive the old holder when it is within 300 m. */
  archivePrevious?: boolean;
};

/**
 * Creates a place in one request that returns it, so an accepted save never depends on a later
 * read (a retry after a failed follow-up read would add the place twice).
 */
export async function createPlace(input: { name: string } & PlaceMutationInput, newRole?: NewPlaceRole,
  /**
   * The account the place is for: it is sent under that account's own session, or not at all, however the
   * session changes meanwhile (step 12 part 4b, Codex r1 on #606).
   */
  owner?: MobileAccountOwner) {
  let headers: Record<string, string>;
  if (owner) {
    const session = await readOwnedAuthenticatedSessionSnapshot(owner);
    if (session.status === "changed" || session.status === "owner_mismatch") throw new StaleMobileSessionResponseError();
    if (session.status !== "authenticated") throw new AuthRequiredError();
    headers = { Authorization: `Bearer ${session.snapshot.token}` };
  } else {
    headers = await authHeaders();
  }
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/places`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers
    },
    body: JSON.stringify({
      name: input.name.trim(),
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
      radiusMeters: input.radiusMeters ?? DEFAULT_PLACE_RADIUS_METERS,
      priority: input.priority ?? DEFAULT_PLACE_PRIORITY,
      defaultCategoryId: input.loggingEnabled === false ? null : input.defaultCategoryId ?? null,
      defaultActivityDescription: input.loggingEnabled === false ? null : input.defaultActivityDescription?.trim() || null,
      autoStart: false,
      loggingEnabled: input.loggingEnabled !== false,
      visitCaptureOptIn: input.visitCaptureOptIn,
      // Log automatically (owner decision 14 Oct 2026): only with logging on (Codex r1 on #434).
      autoLog: input.loggingEnabled !== false && input.autoLog === true,
      ...(input.learnedPlaceId ? { learnedPlaceId: input.learnedPlaceId } : {}),
      // Added straight into the Home or Work slot, renaming (or archiving) the old holder if asked.
      ...(newRole ? {
        role: newRole.role,
        previousPlaceName: newRole.previousPlaceName ?? null,
        ...(newRole.archivePrevious ? { archivePrevious: true } : {})
      } : {})
    })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  const fallback = input.learnedPlaceId ? "Unable to save learned place" : "Unable to save place";
  if (!response.ok) throw await apiResponseError(response, fallback);
  return readPlaceResponse(response, fallback);
}

/**
 * Moves the Home or Work role to `placeId` (null empties the slot); past entries never move.
 * `archivePrevious` ("Replace the old place", PRD D19 A10) archives the old holder in the same step
 * when the server finds it within 300 m of the new place; `previousArchived` says whether it did.
 */
export async function setPlaceRole(input: {
  role: PlaceRole;
  placeId: string | null;
  previousPlaceName: string | null;
  archivePrevious?: boolean;
}) {
  const { archivePrevious, ...request } = input;
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/places/role`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify(archivePrevious ? { ...request, archivePrevious: true } : request)
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to update this place");
  const result = await readApiJson<{
    role: PlaceRole;
    placeId: string | null;
    previousPlaceId: string | null;
    previousArchived?: boolean;
  }>(
    response,
    "Unable to update this place"
  );
  if (!result.ok) throw new Error(result.message);
  return result.payload;
}

/** An archived place (PRD D19 A10): out of every list and matcher, its history kept, restorable. */
export type MobileArchivedPlace = { id: string; name: string; archivedAt: string };

/** Places › Archived: the workspace's archived places, newest first. */
export async function fetchArchivedPlaces(): Promise<MobileArchivedPlace[]> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/places/archive`, {
    headers: await authHeaders()
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to load archived places");
  const result = await readApiJson<{ places?: MobileArchivedPlace[] }>(response, "Unable to load archived places");
  if (!result.ok) throw new Error(result.message);
  return result.payload.places ?? [];
}

/**
 * Places' last visit and sections (location v3 PR 16c): the person's last visit and visits in the
 * last 30 days for each active saved place. Times and counts only; a failure only means the rows
 * show no visit line.
 */
/**
 * The day's location timeline for Calendar › List (location v4 step 9, `GET /api/timeline`): places, trips
 * with their legs, the journey in progress and the gaps, cut in the phone's own zone. Never coordinates.
 */
export async function fetchLocationTimeline(date: string, options: { signal?: AbortSignal } = {}): Promise<LocationTimeline> {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/timeline?date=${encodeURIComponent(date)}&tz=${encodeURIComponent(zone)}`, {
    headers: await authHeaders(),
    signal: options.signal
  });
  if (response.status === 401) throw new AuthRequiredError();
  if (!response.ok) throw await apiResponseError(response, "Unable to load the day's places");
  const result = await readApiJson<LocationTimeline>(response, "Unable to load the day's places");
  if (!result.ok) throw new Error(result.message);
  return result.payload;
}

export async function fetchPlaceVisits(): Promise<PlaceVisitStats[]> {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/places/visits`, {
    headers: await authHeaders()
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to load place visits");
  const result = await readApiJson<{ visits?: PlaceVisitStats[] }>(response, "Unable to load place visits");
  if (!result.ok) throw new Error(result.message);
  return (result.payload.visits ?? []).filter((row) =>
    typeof row?.placeId === "string" && (row.lastVisitAt === null || typeof row.lastVisitAt === "string") &&
    Number.isFinite(row.visitsLast30Days));
}

/**
 * Archives (true) or restores (false) a place. Archiving clears its Home/Work role; restoring brings
 * it back without one. A busy place (409) or a missing one (404) says why in the server's words.
 */
export async function setPlaceArchived(id: string, archived: boolean) {
  const fallback = archived ? "Unable to archive this place" : "Unable to restore this place";
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/places/archive`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ id, archived })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, fallback);
  const result = await readApiJson<{ ok?: boolean; place?: { id: string; name: string; archivedAt: string | null } }>(
    response,
    fallback
  );
  if (!result.ok) throw new Error(result.message);
  if (!result.payload.place || result.payload.place.id !== id) throw new Error(fallback);
  return result.payload.place;
}

export async function ignoreLearnedPlace(id: string) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/learned-places`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ id, status: "ignored" })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to ignore learned place");
  return readApiJson<{ ok: true; id: string; status: "ignored" }>(response, "Unable to ignore learned place");
}

export async function resolveLearnedPlaceLocation(id: string, address: LocationDisplayAddress) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/learned-places`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({ id, action: "resolve_location", address })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to resolve learned place");
  return readJsonResponse<{
    ok: true;
    learnedPlace: Pick<
      MobileLearnedPlace,
      "id" | "name" | "address" | "poiName" | "formattedAddress" | "geocodedAt"
    >;
  }>(response);
}

export async function forgetLearnedPlace(id: string) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/learned-places?id=${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: await authHeaders()
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to forget learned place");
  return readApiJson<{ ok: true; id: string; status: "forgotten" }>(response, "Unable to forget learned place");
}

export async function updatePlace(id: string, input: PlaceMutationInput) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/places`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify({
      id,
      ...input,
      autoStart: false
    })
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to update place");
  return readPlaceResponse(response, "Unable to update place");
}

export async function deletePlace(id: string) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/places?id=${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: await authHeaders()
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "Unable to delete place");
  const payload = await readApiJson<{ ok?: boolean } & ApiErrorPayload>(response, "Unable to delete place");
  if (!payload.ok) throw new Error(payload.message);
  const apiError = formatApiError(payload.payload);
  if (apiError) throw new Error(apiError);
  return payload.payload;
}

export async function queueStopTimer() {
  return enqueueEvent({
    source: "mobile_app",
    type: "timer_stop",
    rawPayload: { origin: "mobile_home" }
  });
}

export function isNetworkTimerError(error: unknown) {
  if (!(error instanceof Error)) return false;
  return (
    error instanceof MobileRequestTimeoutError ||
    isMobileTransportFailure(error)
  );
}


function migrateQueuedEvent(
  item: StoredQueuedEvent,
  index: number
): QueuedEvent | null {
  const queueItem = { ...item };
  delete queueItem.workspaceId;
  delete queueItem.userId;
  delete queueItem.clientEventId;
  delete queueItem.afterRunningSplitIds;
  delete queueItem.runningSplitPredecessorId;
  const userId = optionalQueueOwnerText(item.userId);
  const workspaceId = optionalQueueOwnerText(item.workspaceId);
  if (!userId || !workspaceId) return null;

  const queuedAt = validIsoString(item.queuedAt) ?? new Date().toISOString();
  const localId = typeof item.localId === "string" && item.localId.trim()
    ? item.localId
    : `migrated-${queuedAt}-${index}`;
  const failureCount = typeof item.failureCount === "number" && Number.isFinite(item.failureCount)
    ? Math.max(0, Math.trunc(item.failureCount))
    : item.lastError || item.failedAt
      ? 1
      : undefined;
  const lastStatusCode = typeof item.lastStatusCode === "number" && Number.isFinite(item.lastStatusCode)
    ? Math.trunc(item.lastStatusCode)
    : undefined;
  const unscopedLegacyTimerStop = item.type === "timer_stop" && !hasCanonicalStopTarget(item.rawPayload);
  const failureKind = unscopedLegacyTimerStop
    ? "permanent"
    : isQueueFailureKind(item.failureKind)
    ? item.failureKind
    : lastStatusCode && permanentStatusCodes.has(lastStatusCode)
      ? "permanent"
      : undefined;
  const afterRunningSplitIds = item.type === "timer_start" && Array.isArray(item.afterRunningSplitIds)
    ? item.afterRunningSplitIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];

  return {
    ...queueItem,
    source: item.source as EventSource,
    type: item.type as ActivityEventType,
    occurredAt: coerceQueuedDate(item.occurredAt),
    rawPayload: isRecord(item.rawPayload) ? item.rawPayload : {},
    localId,
    queuedAt,
    userId,
    workspaceId,
    ...(afterRunningSplitIds.length ? { afterRunningSplitIds } : {}),
    ...(item.type === "timer_start" && typeof item.runningSplitPredecessorId === "string" && item.runningSplitPredecessorId
      ? { runningSplitPredecessorId: item.runningSplitPredecessorId } : {}),
    failedAt: unscopedLegacyTimerStop
      ? validIsoString(item.failedAt) ?? queuedAt
      : validIsoString(item.failedAt),
    failureCount: unscopedLegacyTimerStop ? Math.max(1, failureCount ?? 0) : failureCount,
    lastError: unscopedLegacyTimerStop
      ? "Legacy timer Stop has no canonical target and cannot be replayed safely."
      : typeof item.lastError === "string" && item.lastError.trim() ? item.lastError : undefined,
    lastStatusCode,
    lastAttemptedAt: validIsoString(item.lastAttemptedAt),
    nextRetryAt: validIsoString(item.nextRetryAt),
    failureKind,
    serverFailureCount: typeof item.serverFailureCount === "number" && Number.isFinite(item.serverFailureCount)
      ? Math.max(0, Math.trunc(item.serverFailureCount))
      : undefined,
    firstServerFailureAt: validIsoString(item.firstServerFailureAt)
  };
}

function hasCanonicalStopTarget(rawPayload: unknown) {
  if (!isRecord(rawPayload)) return false;
  // A Shortcut Stop names its own time instead of an entry: the server stops only what was running then.
  if (rawPayload.stopScope === "running_at") return true;
  return rawPayload.stopScope === "entry" && isCanonicalEntryId(rawPayload.targetEntryId);
}

function isCanonicalEntryId(value: unknown) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function queuedEventFromParsedEvent(
  event: ReturnType<typeof ActivityEventInputSchema.parse>
): QueueableEvent {
  return {
    source: event.source,
    type: event.type,
    occurredAt: event.occurredAt,
    deviceId: event.deviceId,
    projectId: event.projectId,
    categoryId: event.categoryId,
    placeId: event.placeId,
    description: event.description,
    rawPayload: event.rawPayload
  };
}

function queuedEventRequestBody(item: QueuedEvent) {
  return {
    source: item.source,
    type: item.type,
    occurredAt: item.occurredAt.toISOString(),
    deviceId: item.deviceId,
    clientEventId: item.localId,
    projectId: item.projectId,
    categoryId: item.categoryId,
    placeId: item.placeId,
    description: item.description,
    rawPayload: item.rawPayload
  };
}

function markQueueFailure(
  item: QueuedEvent,
  message: string,
  attemptedAt: string,
  failureKind: QueueFailureKind,
  statusCode?: number
): QueuedEvent {
  const nextRetryAt = nextQueueRetryAt(attemptedAt, (item.failureCount ?? 0) + 1, failureKind);
  return {
    ...item,
    failedAt: new Date().toISOString(),
    failureCount: (item.failureCount ?? 0) + 1,
    lastError: message,
    lastStatusCode: statusCode,
    lastAttemptedAt: attemptedAt,
    nextRetryAt,
    failureKind
  };
}

/**
 * A Health or location event the server keeps answering with an error is retried with backoff, then
 * parked as a Sync help issue ("Couldn't be sent": Try again or Clear) once it has had
 * NON_TIMER_SERVER_FAILURE_CAP error replies over at least NON_TIMER_SERVER_FAILURE_WINDOW_MS. It is
 * never dropped on its own (only the person's Clear removes it). Offline attempts and timeouts don't
 * count: only replies from the server do. A parked event keeps its Sync help issue but is still retried slowly (PARKED_RETRY_INTERVAL_MS, one per pass,
 * only on passes that run anyway: parked work never schedules a wake), and leaves once one succeeds.
 */
const NON_TIMER_SERVER_FAILURE_CAP = 8;
const NON_TIMER_SERVER_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A parked event is still retried on passes that run anyway, at most once per this interval. */
const PARKED_RETRY_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Parked by the server-error cap (not refused as invalid), and its slow retry is due. */
function isParkedRetryDue(item: QueuedEvent, now: Date) {
  if (!isParkedNonTimerEvent(item)) return false;
  const lastAttempt = new Date(item.lastAttemptedAt ?? "").getTime();
  return Number.isNaN(lastAttempt) || now.getTime() - lastAttempt >= PARKED_RETRY_INTERVAL_MS;
}

/** Parked by the server-error cap, as opposed to refused as invalid (400/413/422). */
function isParkedNonTimerEvent(item: QueuedEvent) {
  return !isQueuedTimerMutationEvent(item) &&
    item.failureKind === "permanent" &&
    !(item.lastStatusCode !== undefined && permanentStatusCodes.has(item.lastStatusCode)) &&
    (item.serverFailureCount ?? 0) >= NON_TIMER_SERVER_FAILURE_CAP;
}

/**
 * A parked event's unsuccessful retry (offline, timeout, invalid acknowledgement) keeps it parked: its
 * Sync help issue stays and its next automatic retry is again six hours on (Codex r1 on #547).
 */
function keepParked(item: QueuedEvent, failed: QueuedEvent): QueuedEvent {
  if (!isParkedNonTimerEvent(item)) return failed;
  return { ...failed, failureKind: "permanent", nextRetryAt: undefined, lastStatusCode: item.lastStatusCode };
}

function markNonTimerServerFailure(
  item: QueuedEvent,
  message: string,
  attemptedAt: string,
  statusCode: number
): QueuedEvent {
  const serverFailureCount = (item.serverFailureCount ?? 0) + 1;
  const firstServerFailureAt = validIsoString(item.firstServerFailureAt) ?? attemptedAt;
  const elapsedMs = new Date(attemptedAt).getTime() - new Date(firstServerFailureAt).getTime();
  const parked = serverFailureCount >= NON_TIMER_SERVER_FAILURE_CAP &&
    elapsedMs >= NON_TIMER_SERVER_FAILURE_WINDOW_MS;
  return {
    ...markQueueFailure(
      item,
      parked ? `${message} tocblocs stopped retrying it after repeated server errors.` : message,
      attemptedAt,
      parked ? "permanent" : "server",
      statusCode
    ),
    serverFailureCount,
    firstServerFailureAt
  };
}

function hasQueueFailure(item: QueuedEvent) {
  return Boolean(item.failedAt || item.lastError || (item.failureCount ?? 0) > 0);
}

function isPermanentlyFailedEvent(item: QueuedEvent) {
  return isPermanentlyFailedQueuedEvent(item);
}

/**
 * Every item Sync help shows as "Couldn't be sent" can be cleared, a parked Apple Health event too: Clear
 * settles its source-journal delivery as `discarded` before the queue write (`settleDiscardedHealthEvents`),
 * so it no longer counts as unsettled work, and if that settlement fails Clear fails with nothing removed.
 * A later source change of that episode is a new revision and is sent as usual.
 */
function isClearableFailedEvent(item: QueuedEvent) {
  return isPermanentlyFailedEvent(item);
}

const retryBackoffSeconds = [30, 120, 300, 900, 1800, 3600];

function nextQueueRetryAt(attemptedAt: string, failureCount: number, failureKind: QueueFailureKind) {
  if (failureKind === "permanent") return undefined;
  const attemptedDate = new Date(attemptedAt);
  const baseMs = Number.isNaN(attemptedDate.getTime()) ? Date.now() : attemptedDate.getTime();
  const backoffSeconds = retryBackoffSeconds[Math.min(Math.max(failureCount, 1), retryBackoffSeconds.length) - 1];
  return new Date(baseMs + backoffSeconds * 1000).toISOString();
}

function isQueueRetryDue(item: QueuedEvent, now: Date) {
  if (!item.nextRetryAt) return true;
  const retryAt = new Date(item.nextRetryAt);
  if (Number.isNaN(retryAt.getTime())) return true;
  return retryAt.getTime() <= now.getTime();
}

function queueFailureReport(
  item: QueuedEvent,
  message: string,
  failureKind: QueueFailureKind,
  statusCode?: number
): QueueFailureReport {
  return {
    localId: item.localId,
    source: String(item.source ?? "unknown"),
    type: String(item.type ?? "unknown"),
    occurredAt: item.occurredAt.toISOString(),
    message,
    statusCode,
    failureKind
  };
}

function earliestIso(values: Array<string | undefined>) {
  return values
    .filter((value): value is string => Boolean(validIsoString(value)))
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
}

function latestIso(values: Array<string | undefined>) {
  return values
    .filter((value): value is string => Boolean(validIsoString(value)))
    .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0];
}

function reconcileActivityQueueDrain(input: {
  owner: MobileAccountOwner;
  processed: readonly QueuedEvent[];
  remaining: readonly QueuedEvent[];
  synced: readonly string[];
  acceptedStatuses: ReadonlyMap<string, number>;
  failureReasons: ReadonlyMap<string, SyncDiagnosticReason | null>;
  diagnosticScope: ReturnType<typeof captureSyncDiagnosticScope>;
}) {
  return withQueueMutation(async () => {
    const current = await readAllQueue();
    const previousById = new Map(input.processed.map((item) => [item.localId, item]));
    const syncedIds = new Set(input.synced);
    const remainingById = new Map(input.remaining.map((item) => [item.localId, item]));
    const outcomes: { item: QueuedEvent; status?: number; failed?: QueuedEvent }[] = [];
    const keepOutcome = (outcome: typeof outcomes[number]) => {
      if (outcomes.length === MAX_SYNC_DIAGNOSTIC_RECORDS) outcomes.shift();
      outcomes.push(outcome);
    };
    const next = current.flatMap((item) => {
      const previous = previousById.get(item.localId);
      if (!previous || !queuedEventMatchesOwner(item, input.owner)) return [item];
      const audited = input.diagnosticScope && activityDiagnosticLane(item);
      if (syncedIds.has(item.localId)) {
        const status = input.acceptedStatuses.get(item.localId);
        if (audited && status !== undefined) keepOutcome({ item, status });
        return [];
      }
      const processed = remainingById.get(item.localId);
      if (!processed) return [item];
      if (audited && processed.failureCount !== previous.failureCount) keepOutcome({ item, failed: processed });
      return [{
        ...item,
        ...(processed.failedAt ? { failedAt: processed.failedAt } : {}),
        ...(processed.failureCount === undefined ? {} : { failureCount: processed.failureCount }),
        ...(processed.lastError ? { lastError: processed.lastError } : {}),
        ...(processed.lastStatusCode === undefined
          ? {}
          : { lastStatusCode: processed.lastStatusCode }),
        ...(processed.lastAttemptedAt ? { lastAttemptedAt: processed.lastAttemptedAt } : {}),
        ...(processed.nextRetryAt ? { nextRetryAt: processed.nextRetryAt } : {}),
        ...(processed.failureKind ? { failureKind: processed.failureKind } : {}),
        ...(processed.refusedStartAt ? { refusedStartAt: processed.refusedStartAt } : {}),
        ...(processed.serverFailureCount === undefined
          ? {}
          : { serverFailureCount: processed.serverFailureCount }),
        ...(processed.firstServerFailureAt ? { firstServerFailureAt: processed.firstServerFailureAt } : {})
      }];
    });
    await writeAllQueue(next);
    for (const { item, status, failed } of outcomes) {
      const lane = activityDiagnosticLane(item);
      if (!lane) continue;
      if (status !== undefined) {
        recordSyncDiagnostic(input.diagnosticScope, { lane, event: "delivered", status }, item.localId);
        continue;
      }
      if (!failed) continue;
      const retryAt = failed.nextRetryAt ? Date.parse(failed.nextRetryAt) : undefined;
      // A parked event retains its previous HTTP status for the issue row. It does not describe
      // a new failure thrown before this attempt's response was read.
      const statusCode = input.failureReasons.has(item.localId) ? undefined : failed.lastStatusCode;
      recordSyncDiagnostic(input.diagnosticScope, {
        lane, event: isPermanentlyFailedEvent(failed) && !isParkedNonTimerEvent(failed) ? "rejected"
          : retryAt === undefined ? "retry_pending" : "retry_scheduled",
        attempt: failed.failureCount, status: statusCode, retryAt,
        reason: input.failureReasons.get(item.localId) ?? (statusCode === undefined ? undefined : "server")
      }, item.localId);
    }
    return next.filter((item) => queuedEventMatchesOwner(item, input.owner));
  });
}

function formatRetryIso(value?: string) {
  return value ?? "after the retry window";
}

function queueSyncResult(
  synced: string[],
  remaining: QueuedEvent[],
  firstError: QueueFailureReport | undefined,
  stopped: boolean,
  timerEntryIdCorrelations: TimerEntryIdCorrelation[] = []
): SyncQueueResult {
  const failed = remaining.filter(hasQueueFailure);
  return {
    synced,
    timerEntryIdCorrelations,
    remaining,
    failed,
    syncedCount: synced.length,
    remainingCount: remaining.length,
    failedCount: failed.length,
    firstError,
    stopped
  };
}

function normalizeLocalId(value?: string) {
  const localId = value?.trim();
  return localId ? localId.slice(0, 160) : undefined;
}

function generatedLocalId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function generatedUuid() {
  const bytes = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join("-");
}

function withQueueMutation<Result>(operation: () => Promise<Result>) {
  const result = queueMutationTail.catch(() => undefined).then(operation);
  queueMutationTail = result.then(() => undefined, () => undefined);
  return result;
}

function withTimerEntryIdCorrelationMutation<Result>(operation: () => Promise<Result>) {
  const result = timerEntryIdCorrelationMutationTail
    .catch(() => undefined)
    .then(operation);
  timerEntryIdCorrelationMutationTail = result.then(() => undefined, () => undefined);
  return result;
}

/**
 * `unlocked` readers (`readQueue`) never write the queue themselves: they schedule the quarantine of an
 * unreadable queue, or of records without an account, under the queue lock, which reads it again, so it
 * cannot race a locked writer's fresh queue.
 */
async function readAllQueue(
  options: { unlocked?: boolean } = {}
): Promise<QueuedEvent[]> {
  const raw = await AsyncStorage.getItem(QUEUE_KEY);
  if (!raw) return [];
  let value: unknown;
  let unreadable: string | null = null;
  try {
    value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) unreadable = "The queue container was not an array.";
  } catch {
    unreadable = "The queue JSON could not be parsed.";
  }
  if (unreadable) {
    if (options.unlocked) {
      void withQueueMutation(() => readAllQueue()).catch(() => undefined);
      return [];
    }
    // Kept before the queue starts again: if the copy cannot be written, this throws and nothing
    // is overwritten (stability audit 22 Oct 2026, iphone-timer-sync-12).
    await quarantineStorageContainer("activity_queue", raw, unreadable);
    await AsyncStorage.removeItem(QUEUE_KEY);
    for (const listener of activityQueueListeners) listener();
    return [];
  }
  const parsed = value as StoredQueuedEvent[];
  const migrated = parsed.flatMap((item, index) => {
    const event = migrateQueuedEvent(item, index);
    return event ? [event] : [];
  });
  if (migrated.length !== parsed.length) {
    if (options.unlocked) {
      void withQueueMutation(() => readAllQueue()).catch(() => undefined);
      return migrated;
    }
    // Whose they are can't be shown, so they are kept aside and never sent for whoever is signed in now.
    const unowned = parsed.filter((item) => !hasQueueOwner(item));
    await quarantineStorageContainer("activity_queue", JSON.stringify(unowned), "Queued records had no account.");
    await writeAllQueue(migrated);
  }
  return migrated;
}

async function writeAllQueue(queue: QueuedEvent[]) {
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  for (const listener of activityQueueListeners) listener();
}

function coerceQueuedDate(value: StoredQueuedEvent["occurredAt"]) {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function validIsoString(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return Number.isNaN(new Date(value).getTime()) ? undefined : value;
}

function isQueueFailureKind(value: unknown): value is QueueFailureKind {
  return value === "network" || value === "server" || value === "permanent";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

type TimerEntryIdCorrelationRecord = MobileAccountOwner & {
  localId: string;
  timeEntryId: string;
  recordedAt?: string;
};

/**
 * The parsed container, keyed by its exact stored text: hot-path readers (every durable-work refresh,
 * Stop delivery and Edit) parse it once per change rather than on every read (iphone-timer-sync-7).
 * Readers never mutate the cached array.
 */
let timerEntryIdCorrelationCache: { raw: string; records: TimerEntryIdCorrelationRecord[] } | null = null;

/**
 * `forWrite` callers hold the correlation lock and are about to replace the container: an unreadable
 * one must be copied aside first, or they throw. Plain readers never change it.
 */
async function readAllTimerEntryIdCorrelations(
  options: { forWrite?: boolean } = {}
): Promise<TimerEntryIdCorrelationRecord[]> {
  const raw = await AsyncStorage.getItem(TIMER_ENTRY_ID_CORRELATIONS_KEY);
  if (!raw) return [];
  if (timerEntryIdCorrelationCache?.raw === raw) return timerEntryIdCorrelationCache.records;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    // Copied aside before any writer replaces it (iphone-timer-sync-12): commands waiting on an
    // optimistic ID stay explainable.
    try {
      await quarantineStorageContainer(
        "timer_entry_id_correlations",
        raw,
        "The correlation JSON could not be parsed."
      );
    } catch (error) {
      if (options.forWrite) throw error;
      return [];
    }
    timerEntryIdCorrelationCache = { raw, records: [] };
    return [];
  }
  if (Array.isArray(parsed)) {
    const records = parsed.flatMap((value): TimerEntryIdCorrelationRecord[] => {
      if (!isRecord(value)) return [];
      const userId = optionalQueueOwnerText(value.userId);
      const workspaceId = optionalQueueOwnerText(value.workspaceId);
      const localId = optionalQueueOwnerText(value.localId);
      const timeEntryId = optionalQueueOwnerText(value.timeEntryId);
      const recordedAt = validIsoString(value.recordedAt);
      return userId && workspaceId && localId && timeEntryId
        ? [{ userId, workspaceId, localId, timeEntryId, ...(recordedAt ? { recordedAt } : {}) }]
        : [];
    });
    timerEntryIdCorrelationCache = { raw, records };
    return records;
  }
  // Valid JSON of a shape this build cannot read, or an old map without accounts, is kept aside like
  // unparseable text (Codex r1 on #552).
  try {
    await quarantineStorageContainer(
      "timer_entry_id_correlations",
      raw,
      "The correlation container had an unsupported shape."
    );
  } catch (error) {
    if (options.forWrite) throw error;
    return [];
  }
  timerEntryIdCorrelationCache = { raw, records: [] };
  return [];
}

async function writeAllTimerEntryIdCorrelations(records: TimerEntryIdCorrelationRecord[]) {
  const raw = JSON.stringify(records);
  await AsyncStorage.setItem(TIMER_ENTRY_ID_CORRELATIONS_KEY, raw);
  timerEntryIdCorrelationCache = { raw, records };
}

const STORAGE_QUARANTINE_CONTAINERS = ["activity_queue", "timer_entry_id_correlations", "native_shortcuts"] as const;
const STORAGE_QUARANTINE_REMOVALS = ["expired", "account_changed", "logout", "location_cleared"] as const;
type StorageQuarantineContainer = (typeof STORAGE_QUARANTINE_CONTAINERS)[number];
type StorageQuarantineRemoval = (typeof STORAGE_QUARANTINE_REMOVALS)[number];
type StorageQuarantineRecord = {
  container: StorageQuarantineContainer;
  quarantinedAt: string;
  reason: string;
  byteLength: number;
  /** The session authority's account when it was kept (null: signed out or undecided). */
  ownerKey: string | null;
  /** The launch that kept it: a copy without an account lives only for that launch. */
  launch: string;
  /** Absent once deleted; the record then stays as a note that a copy existed. */
  raw?: string;
  removedAt?: string;
  removal?: StorageQuarantineRemoval;
};

/** Every read-modify-write of the quarantine key runs here, whichever container is recovering. */
function withStorageQuarantineMutation<Result>(operation: () => Promise<Result>) {
  const result = storageQuarantineMutationTail.catch(() => undefined).then(operation);
  storageQuarantineMutationTail = result.then(() => undefined, () => undefined);
  return result;
}

async function readStorageQuarantine(): Promise<StorageQuarantineRecord[]> {
  return parseStorageQuarantine(await AsyncStorage.getItem(STORAGE_QUARANTINE_KEY));
}

function parseStorageQuarantine(raw: string | null): StorageQuarantineRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((value): StorageQuarantineRecord[] => {
      if (!isRecord(value)) return [];
      const container = STORAGE_QUARANTINE_CONTAINERS.find((name) => name === value.container);
      const quarantinedAt = validIsoString(value.quarantinedAt);
      const reason = optionalQueueOwnerText(value.reason);
      const removal = STORAGE_QUARANTINE_REMOVALS.find((name) => name === value.removal);
      const removedAt = validIsoString(value.removedAt);
      const contents = typeof value.raw === "string" ? value.raw : undefined;
      if (!container || !quarantinedAt || !reason || (contents === undefined && !removal)) return [];
      return [{
        container,
        quarantinedAt,
        reason,
        byteLength: typeof value.byteLength === "number" ? value.byteLength : contents?.length ?? 0,
        ownerKey: typeof value.ownerKey === "string" ? value.ownerKey : null,
        launch: typeof value.launch === "string" ? value.launch : "",
        ...(contents !== undefined ? { raw: contents } : {}),
        ...(removedAt ? { removedAt } : {}),
        ...(removal ? { removal } : {})
      }];
    });
  } catch {
    return [];
  }
}

/**
 * The account whose copies may keep their contents, from the session authority (as the Health journal
 * expiry decides, #549): null when signed out, undefined while undecided (a session change in flight,
 * an unreadable Keychain or an unbound legacy session), when only expiry applies.
 */
async function storageQuarantineKeeper(): Promise<{ ownerKey: string | null } | undefined> {
  let session: Awaited<ReturnType<typeof readAuthenticatedSessionSnapshot>>;
  try {
    session = await readAuthenticatedSessionSnapshot();
  } catch {
    return undefined;
  }
  if (session.status === "signed_out") return { ownerKey: null };
  if (session.status !== "authenticated" || !session.snapshot.owner) return undefined;
  return { ownerKey: mobileAccountKey(session.snapshot.owner) };
}

type StorageQuarantineRule = (record: StorageQuarantineRecord) => StorageQuarantineRemoval | null;

/** Deletes contents the rule (or the 7-day limit) removes, keeping a metadata note; bounds copies and notes. */
function retainStorageQuarantine(
  records: readonly StorageQuarantineRecord[],
  rule: StorageQuarantineRule,
  nowMs: number
) {
  const swept = records.map((record): StorageQuarantineRecord => {
    if (record.raw === undefined) return record;
    const removal = nowMs - Date.parse(record.quarantinedAt) > STORAGE_QUARANTINE_RAW_MAX_AGE_MS
      ? "expired"
      : rule(record);
    if (!removal) return record;
    const { raw: _raw, ...note } = record;
    return { ...note, removedAt: new Date(nowMs).toISOString(), removal };
  });
  const kept: StorageQuarantineRecord[] = [];
  const copies = new Map<StorageQuarantineContainer, number>();
  let notes = 0;
  for (const record of [...swept].reverse()) {
    if (record.raw !== undefined) {
      const count = copies.get(record.container) ?? 0;
      if (count >= STORAGE_QUARANTINE_MAX_PER_CONTAINER) continue;
      copies.set(record.container, count + 1);
    } else {
      if (notes >= STORAGE_QUARANTINE_MAX_NOTES) continue;
      notes += 1;
    }
    kept.unshift(record);
  }
  return kept;
}

/** Keeps contents only where the keeper owns them; a copy without an account only in its own launch. */
function storageQuarantineKeeperRule(keeper: { ownerKey: string | null } | undefined): StorageQuarantineRule {
  return (record) => {
    if (!keeper) return null;
    if (record.ownerKey === null) return record.launch === STORAGE_QUARANTINE_LAUNCH ? null : "account_changed";
    return record.ownerKey === keeper.ownerKey ? null : "account_changed";
  };
}

async function writeStorageQuarantine(records: readonly StorageQuarantineRecord[]) {
  if (records.length === 0) await AsyncStorage.removeItem(STORAGE_QUARANTINE_KEY);
  else await AsyncStorage.setItem(STORAGE_QUARANTINE_KEY, JSON.stringify(records));
}

/** The rule is built only when a copy exists, so the common empty case never reads the session. */
function updateStorageQuarantine(rule: () => Promise<StorageQuarantineRule> | StorageQuarantineRule) {
  return withStorageQuarantineMutation(async () => {
    const raw = await AsyncStorage.getItem(STORAGE_QUARANTINE_KEY);
    if (raw === null) return [];
    const current = parseStorageQuarantine(raw);
    const next = current.length ? retainStorageQuarantine(current, await rule(), Date.now()) : current;
    // Compared with what is stored: a copy that can't be read could never be shown, expired or cleared by a rule,
    // so it goes with the first pass that finds it.
    if (JSON.stringify(next) !== raw) await writeStorageQuarantine(next);
    return next;
  });
}

/** Keeps the newest blobs per container; a blob already kept (a second reader of the same text) is not added twice. */
function quarantineStorageContainer(
  container: StorageQuarantineContainer,
  raw: string,
  reason: string
) {
  return withStorageQuarantineMutation(async () => {
    const keeper = await storageQuarantineKeeper();
    const current = await readStorageQuarantine();
    if (current.some((record) => record.container === container && record.raw === raw)) return;
    await writeStorageQuarantine(retainStorageQuarantine([
      ...current,
      {
        container,
        quarantinedAt: new Date().toISOString(),
        reason,
        byteLength: raw.length,
        ownerKey: keeper?.ownerKey ?? null,
        launch: STORAGE_QUARANTINE_LAUNCH,
        raw
      }
    ], storageQuarantineKeeperRule(keeper), Date.now()));
  });
}

/** Shortcut actions saved without an account are kept aside, never sent: nothing says whose they were. */
export function quarantineUnownedShortcutActions(actions: readonly unknown[]) {
  return quarantineStorageContainer("native_shortcuts", JSON.stringify(actions), "The actions named no account.");
}

/** Applies the retention rules for the session authority's account (launch, account changes, diagnostics, pruning). */
export function sweepStorageQuarantine() {
  return updateStorageQuarantine(async () => storageQuarantineKeeperRule(await storageQuarantineKeeper()));
}

/**
 * Deletes every copy's contents (logout, before it revokes the session) or every copy another account
 * owns (before a new account's session is installed). Awaited: a failure fails that logout or sign-in.
 */
function purgeStorageQuarantineContents(input: { keepOwner?: MobileAccountOwner; removal: StorageQuarantineRemoval }) {
  const keepKey = input.keepOwner ? mobileAccountKey(input.keepOwner) : undefined;
  return updateStorageQuarantine(() => (record) =>
    keepKey !== undefined && record.ownerKey === keepKey ? null : input.removal
  );
}

/** Account changes re-apply the rules; `app/_layout.tsx` also runs the sweep at every launch. */
export function watchStorageQuarantineAccountChanges() {
  return subscribeActiveMobileAccount(() => {
    void sweepStorageQuarantine().catch(() => undefined);
  });
}
watchStorageQuarantineAccountChanges();

function hasQueueOwner(item: unknown) {
  return isRecord(item) && Boolean(optionalQueueOwnerText(item.userId) && optionalQueueOwnerText(item.workspaceId));
}

function optionalQueueOwnerText(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The server already has an active activity with this name (case-insensitive). */
export class ActivityNameTakenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActivityNameTakenError";
  }
}

export class AuthRequiredError extends Error {
  constructor() {
    super("Login required");
    this.name = "AuthRequiredError";
  }
}

async function authenticate(path: string, body: Record<string, unknown>): Promise<MobileAuthResult> {
  const { response, payload } = await mobileResponseWithTimeout(
    `${DAYFRAME_API_BASE}${path}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    },
    {
      timeoutMilliseconds: MOBILE_OPENING_REQUEST_TIMEOUT_MS,
      timeoutMessage: `${path.endsWith("/login") ? "Login" : "Account creation"} is taking too long. Check your connection and try again.`
    },
    async (response) => ({ response, payload: await readJsonResponse<MobileAuthResult & { error?: string }>(response) })
  );
  // Already plain words (UIA-320), so they are shown as they are.
  if (!response.ok) throw new MobileApiResponseError(response.status, plainAuthError(payload.error, response.status), true);
  if ("requiresEmailConfirmation" in payload) return payload;
  const owner = {
    userId: payload.user.id,
    workspaceId: payload.workspace.id
  };
  // Another account's quarantined contents go before this session is installed (Codex r2 on #552).
  await purgeStorageQuarantineContents({ keepOwner: owner, removal: "account_changed" });
  await setSessionToken(payload.token, owner);
  await activateMobileAccount(owner);
  await import("./location/runtime")
    .then(({ bindLocationCaptureOwner }) => bindLocationCaptureOwner(owner));
  const reviewStore = await reviewSyncStore();
  if (reviewStore) {
    await reviewStore.activateReviewAccount({
      userId: payload.user.id,
      workspaceId: payload.workspace.id,
      workspaceName: payload.workspace.name
    });
    void reviewStore.synchroniseReviewMutations().catch(() => undefined);
  }
  return payload;
}

async function reviewSyncStore() {
  // Expo SQLite loads native React Native modules that are intentionally absent
  // from the Node-only API-client unit-test runtime.
  if (typeof process !== "undefined" && process.env.VITEST) return null;
  return import("./reviewSyncStore");
}

async function postTimerAction(body: Record<string, unknown>) {
  const response = await mobileFetch(`${DAYFRAME_API_BASE}/api/time-entries`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(await authHeaders())
    },
    body: JSON.stringify(body)
  });
  if (response.status === 401) {
    throw new AuthRequiredError();
  }
  if (!response.ok) throw await apiResponseError(response, "The block action failed");
  return readJsonResponse<TimerActionResult>(response);
}

async function authHeaders(): Promise<Record<string, string>> {
  const owner = await readActiveMobileAccount();
  if (!owner) return {};
  const sessionRead = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (sessionRead.status === "signed_out") return {};
  if (sessionRead.status !== "authenticated") {
    throw new StaleMobileSessionResponseError();
  }
  return { Authorization: `Bearer ${sessionRead.snapshot.token}` };
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const result = await readApiJson<T>(response, "Unexpected server response");
  if (result.ok) return result.payload;
  return { error: result.message } as T;
}

async function readApiJson<T>(response: Response, fallback: string): Promise<ApiJsonRead<T>> {
  const text = await response.text();
  if (!text) return { ok: true, payload: {} as T };
  try {
    return { ok: true, payload: JSON.parse(text) as T };
  } catch {
    logNonJsonApiResponse(response, text);
    return { ok: false, message: nonJsonApiMessage(response, text, fallback) };
  }
}

async function readPlaceResponse(response: Response, fallback: string): Promise<MobilePlaceResponse> {
  const result = await readApiJson<Partial<MobilePlaceResponse> & ApiErrorPayload>(response, fallback);
  if (!result.ok) throw new Error(result.message);
  const payload = result.payload;
  if (!payload.place || typeof payload.place.id !== "string" || !payload.place.id.trim()) {
    throw new Error(formatApiError(payload) ?? fallback);
  }
  return payload as MobilePlaceResponse;
}

/**
 * A failed reply as an error: the server's own sentence (from its JSON error body) when it gave
 * one, otherwise this call's fallback, marked so the iPhone shows only the server's words as they are.
 */
async function apiResponseError(response: Response, fallback: string) {
  const result = await readApiJson<ApiErrorPayload>(response, fallback);
  const serverMessage = result.ok ? formatApiError(result.payload) : undefined;
  return new MobileApiResponseError(
    response.status,
    blockWordingForServerMessage(serverMessage ?? (result.ok ? `${fallback}: ${response.status}` : result.message)),
    Boolean(serverMessage)
  );
}

async function errorMessage(response: Response, fallback: string) {
  const result = await readApiJson<ApiErrorPayload>(response, fallback);
  if (!result.ok) return blockWordingForServerMessage(result.message);
  const payload = result.payload;
  return blockWordingForServerMessage(formatApiError(payload) ?? `${fallback}: ${response.status}`);
}

/**
 * Server messages reach alerts as they are; an older server may still say "time entry", "entry" or
 * "timer", so the iPhone says block instead (UIA-100). Only these nouns change.
 */
export function blockWordingForServerMessage(message: string) {
  return message
    .replace(/\bTime entries\b/g, "Blocks").replace(/\btime entries\b/g, "blocks")
    .replace(/\bTime entry\b/g, "Block").replace(/\btime entry\b/g, "block")
    .replace(/\bEntries\b/g, "Blocks").replace(/\bentries\b/g, "blocks")
    .replace(/\bEntry\b/g, "Block").replace(/\bentry\b/g, "block")
    .replace(/\bTimers\b/g, "Blocks").replace(/\btimers\b/g, "blocks")
    .replace(/\bTimer\b/g, "Block").replace(/\btimer\b/g, "block");
}

function formatApiError(payload: ApiErrorPayload) {
  if (payload.issues?.length) {
    return formatIssue(payload.issues[0]);
  }

  const message = payload.error ?? payload.message;
  if (!message) return formatBlockingEntry(payload);

  try {
    const parsed = JSON.parse(message) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      const issue = parsed[0] as { path?: Array<string | number>; message?: string };
      return formatIssue(issue);
    }
  } catch {
    return [message, formatBlockingEntry(payload)].filter(Boolean).join(" ");
  }

  return [message, formatBlockingEntry(payload)].filter(Boolean).join(" ");
}

function formatBlockingEntry(payload: ApiErrorPayload) {
  const blockingEntry = payload.blockingEntry;
  if (!blockingEntry) return undefined;
  const label = blockingEntry.description?.trim() || blockingEntry.source || "an existing block";
  const status = blockingEntry.reviewStatus ? ` (${blockingEntry.reviewStatus})` : "";
  return `Blocked by ${label}${status}.`;
}

function nonJsonApiMessage(response: Response, text: string, fallback: string) {
  if (isRouteNotFoundHtml(response, text)) {
    return `${fallback}. The server route was not found.`;
  }
  return `${fallback}. The server returned an unexpected response.`;
}

function isRouteNotFoundHtml(response: Response, text: string) {
  return response.status === 404 || /404:\s*this page could not be found/i.test(text);
}

function logNonJsonApiResponse(response: Response, text: string) {
  const bodyPreview = text.replace(/\s+/g, " ").slice(0, 500);
  console.warn("Dayframe API returned a non-JSON response.", {
    status: response.status,
    url: response.url || undefined,
    contentType: response.headers.get("content-type") ?? undefined,
    bodyPreview
  });
}

function formatIssue(issue: { path?: Array<string | number>; message?: string }) {
  const path = issue.path?.length ? issue.path.join(".") : "event";
  return issue.message ? `${path}: ${issue.message}` : "Invalid event payload";
}
