import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  DEFAULT_HEALTH_IMPORT_PREFERENCES,
  DEFAULT_HEALTH_WORKOUT_IMPORT_PREFERENCES,
  HEALTH_SLEEP_SESSION_GAP_MS,
  HEALTH_IMPORT_PREFERENCE_OPTIONS as SHARED_HEALTH_IMPORT_PREFERENCE_OPTIONS,
  HEALTH_WORKOUT_TYPE_OPTIONS,
  healthAutoLogMappingFor,
  healthWorkoutLabel,
  mapHealthKitSleepStage,
  normalizeHealthAutoLogMappings,
  normalizeHealthWorkoutType,
  shouldAutoConfirmHealthSleep,
  shouldAutoConfirmHealthWorkout,
  type HealthAutoLogMapping,
  type HealthAutoLogMappings,
  type HealthImportPreferenceKey,
  type HealthImportPreferences,
  type HealthWorkoutImportPreferences,
  type HealthWorkoutType,
  type SleepStage,
} from "@dayframe/shared";
import {
  enqueueEvents,
  HealthReprocessCancelledError,
  reprocessHealthReviewItems,
  type HealthReviewReprocessResult,
} from "./api";
import { DAYFRAME_API_BASE } from "./config";
import {
  readActiveMobileAccount,
  mobileAccountOwnersEqual,
  type MobileAccountOwner,
} from "./mobileAccount";
import { StaleMobileSessionResponseError } from "./mobile-network";
import {
  boundedHealthQuery,
  createHealthCaptureCoalescer,
  HealthQueryDeadlineError,
} from "./healthCaptureLifecycle";
import { requireBackendIdentity } from "./backendIdentity";
import {
  currentSessionGeneration,
  readAuthenticatedSessionSnapshot,
  readOwnedAuthenticatedSessionSnapshot,
  type AuthenticatedSessionSnapshot,
  isAuthenticatedSessionSnapshotCurrent,
} from "./secure-session";
import {
  getHealthCheckpoint,
  beginOrResumeHealthRepair,
  completeSkippedHealthRepairKind,
  commitHealthCapturePage,
  handoffHealthEvents,
  saveHealthChoice,
  healthOwnerKey,
  pruneAcknowledgedHealthCaptureIfDue,
  recordHealthQueryFailure,
  type HealthCaptureOwner,
  type HealthCaptureKind,
  type HealthJournalSample,
  type HealthEpisodeDraft,
} from "./healthSyncStore";
import {
  enableHealthBackgroundDeliveryForSession,
  expireSignedOutHealthJournalsOncePerLaunch,
} from "./healthSignOut";

const HEALTHKIT_SLEEP_TYPE = "HKCategoryTypeIdentifierSleepAnalysis";
const HEALTHKIT_WORKOUT_TYPE = "HKWorkoutTypeIdentifier";
const HEALTHKIT_READ_TYPES = [
  HEALTHKIT_SLEEP_TYPE,
  HEALTHKIT_WORKOUT_TYPE,
] as const;
const HEALTHKIT_ANCHOR_KEY = "dayframe.healthkit.sleepAnchor.v1";
const HEALTHKIT_SEEN_KEY = "dayframe.healthkit.sleepSeen.v1";
const HEALTHKIT_WORKOUT_ANCHOR_KEY = "dayframe.healthkit.workoutAnchor.v1";
const HEALTHKIT_WORKOUT_SEEN_KEY = "dayframe.healthkit.workoutSeen.v1";
const HEALTHKIT_IMPORT_PREFERENCES_KEY =
  "dayframe.healthkit.importPreferences.v1";
/** One list for whoever was signed in: read once, for the account signed in when the app was updated. */
const LEGACY_AUTO_LOG_MAPPINGS_KEY = "dayframe.healthkit.autoLogMappings.v1";
/** Each account's own names and activities for Health blocks; another account never sees or uses them. */
const AUTO_LOG_MAPPINGS_PREFIX = "dayframe.healthkit.autoLogMappings.v2:";
const HEALTHKIT_WORKOUT_PREFERENCES_KEY =
  "dayframe.healthkit.workoutPreferences.v1";
const HEALTHKIT_AUTOMATIC_SYNC_KEY = "dayframe.healthkit.automaticSync.v1";
const HEALTHKIT_BACKGROUND_DELIVERY_KEY =
  "dayframe.healthkit.backgroundDelivery.v2";
const HEALTH_REPROCESS_THROTTLE_MS = 5 * 60 * 1000;
const HEALTH_REPROCESS_BACKOFF_MS = 10 * 60 * 1000;
const HEALTH_REPROCESS_BATCH_SIZE = 25;
const HEALTH_REPROCESS_MAX_BATCHES = 10;
const HEALTH_CHOICES_MAX_RESTARTS = 3;
const HEALTH_REPROCESS_MAX_DURATION_MS = 25_000;
const HEALTH_DEBUG_LOOKBACK_DAYS = 14;
const HEALTH_DEBUG_SAMPLE_LIMIT = 100;

/**
 * Every caller's guards on the pass in flight, its starter's and those that joined it (Codex r3 on #615): before each
 * further batch every one is checked, so a caller that asked only while in front (Calendar › List) stops a pass it
 * joined when it leaves the front, instead of riding along without its guards.
 */
type HealthReprocessGuard = { signal?: AbortSignal; beforeRequest?: () => Promise<boolean>; isWanted?: () => boolean };
/** One sign-in's pass, throttle and backoff: another account never joins, waits for or is held back by them. */
type HealthReprocessState = {
  generation: number;
  inFlight: Promise<HealthReviewReprocessResult> | null;
  /** Adds a caller's guard to the pass in flight (its abort joined to the pass's own), or null with none in flight. */
  join: ((guard: HealthReprocessGuard) => void) | null;
  lastAt: number;
  backoffUntil: number;
};
let healthReprocess: HealthReprocessState = { generation: -1, inFlight: null, join: null, lastAt: 0, backoffUntil: 0 };

export const HEALTH_IMPORT_PREFERENCE_OPTIONS =
  SHARED_HEALTH_IMPORT_PREFERENCE_OPTIONS;
export const HEALTH_WORKOUT_PREFERENCE_OPTIONS = HEALTH_WORKOUT_TYPE_OPTIONS;

export type HealthImportStatus = {
  provider: "healthkit";
  kind?: "availability" | "permissions" | "sleep" | "workout";
  status:
    | "available"
    | "unavailable"
    | "needs_permission"
    | "synced"
    | "error"
    | "planned"
    | "query_completed"
    | "captured"
    | "queued"
    | "uploaded"
    | "processed"
    | "visible"
    | "disabled"
    | "query_failed"
    | "no_readable_samples";
  notes: string;
  importedCount?: number;
  lastSync?: string;
  deletionCount?: number;
  capturedCount?: number;
  partial?: boolean;
};

export type DayframeSleepSample = {
  externalSampleId: string;
  stage: SleepStage;
  startedAt: string;
  stoppedAt: string;
  sourceName?: string;
  rawPayload: Record<string, unknown>;
};

export type DayframeSleepSession = {
  externalSessionId: string;
  startedAt: string;
  stoppedAt: string;
  sourceName?: string;
  samples: DayframeSleepSample[];
};

type HealthKitModule = typeof import("@kingstinct/react-native-healthkit");

type HealthKitSleepSample = {
  uuid?: string;
  value?: number | string;
  startDate: Date | string;
  endDate: Date | string;
  sourceRevision?: { source?: { name?: string; bundleIdentifier?: string } };
  metadata?: Record<string, unknown>;
};

export type DayframeWorkoutSample = {
  externalSampleId: string;
  workoutType: HealthWorkoutType;
  workoutLabel: string;
  startedAt: string;
  stoppedAt: string;
  durationSeconds: number | null;
  distanceMeters: number | null;
  energyKcal: number | null;
  sourceName?: string;
  rawPayload: Record<string, unknown>;
};

type HealthKitWorkoutSample = {
  uuid?: string;
  workoutActivityType?: number | string;
  startDate: Date | string;
  endDate: Date | string;
  duration?: { quantity?: number; unit?: string } | number;
  totalDistance?: { quantity?: number; unit?: string };
  totalEnergyBurned?: { quantity?: number; unit?: string };
  sourceRevision?: { source?: { name?: string; bundleIdentifier?: string } };
  metadata?: Record<string, unknown>;
  toJSON?: () => HealthKitWorkoutSample;
};

export type HealthDebugExportOptions = {
  lookbackDays?: number;
  limit?: number;
};

export type HealthDebugExport = {
  exportedAt: string;
  apiBase: string;
  lookback: {
    startedAt: string;
    stoppedAt: string;
    days: number;
    limit: number;
  };
  storedState: {
    sleepAnchorPresent: boolean;
    workoutAnchorPresent: boolean;
    sleepSeenCount: number;
    workoutSeenCount: number;
    preferences: HealthImportPreferences;
    mappings: HealthAutoLogMappings;
  };
  healthKit: {
    sleep: {
      sampleCount: number;
      deletedSampleCount: number;
      stageCounts: Record<string, number>;
      sessions: Array<{
        externalSessionId: string;
        startedAt: string;
        stoppedAt: string;
        durationSeconds: number | null;
        sampleCount: number;
        stages: string[];
        autoConfirm: boolean;
      }>;
      samples: DayframeSleepSample[];
    };
    workouts: {
      sampleCount: number;
      deletedSampleCount: number;
      typeCounts: Record<string, number>;
      samples: DayframeWorkoutSample[];
    };
  };
  generatedEvents: {
    sleep: Array<ReturnType<typeof healthKitSleepSessionEvent>>;
    workouts: Array<ReturnType<typeof healthKitWorkoutEvent>>;
  };
};

export async function getHealthImportStatus(): Promise<HealthImportStatus[]> {
  if (Platform.OS !== "ios") {
    return [
      {
        provider: "healthkit",
        kind: "availability",
        status: "unavailable",
        notes: "Apple Health is only available on native iOS builds.",
      },
    ];
  }

  try {
    const healthkit = await loadHealthKit();
    const available = await Promise.resolve(healthkit.isHealthDataAvailable());
    return [
      {
        provider: "healthkit",
        kind: "availability",
        status: available ? "available" : "unavailable",
        notes: available
          ? "Apple Health can be connected from this native build."
          : "Health data is not available on this device.",
      },
    ];
  } catch (error) {
    return [
      {
        provider: "healthkit",
        kind: "availability",
        status: "error",
        notes: friendlyHealthKitError(error, "check Apple Health availability"),
      },
    ];
  }
}

export async function requestHealthKitPermissions() {
  ensureIos();
  const healthkit = await loadHealthKit();
  const available = await Promise.resolve(healthkit.isHealthDataAvailable());
  if (!available) {
    return {
      provider: "healthkit" as const,
      kind: "permissions" as const,
      status: "unavailable" as const,
      notes: "Health data is not available on this device.",
    };
  }

  const granted = await healthkit.requestAuthorization({
    toRead: HEALTHKIT_READ_TYPES,
  });
  if (granted) {
    await AsyncStorage.setItem(HEALTHKIT_AUTOMATIC_SYNC_KEY, "true");
    await configureHealthKitAutomaticSync().catch(() => undefined);
  }
  return {
    provider: "healthkit" as const,
    kind: "permissions" as const,
    status: granted ? ("available" as const) : ("needs_permission" as const),
    notes: granted
      ? "Apple Health read access was requested for sleep and workouts."
      : "Apple Health access was not granted.",
  };
}

export async function isHealthKitAutomaticSyncEnabled() {
  return AsyncStorage.getItem(HEALTHKIT_AUTOMATIC_SYNC_KEY).then(
    (value) => value === "true",
  );
}

let libraryBackgroundManagerRetired = false;

export async function configureHealthKitAutomaticSync() {
  ensureIos();
  // Enable is bound to the session that asked: a logout while this runs keeps delivery off (Codex r1 on #549).
  const generation = currentSessionGeneration();
  const healthkit = await loadHealthKit();
  const available = await Promise.resolve(healthkit.isHealthDataAvailable());
  if (!available) return false;

  // Dayframe's own module owns the sleep/workout observers and background delivery, keeping each
  // wake open until its bounded Health pass finishes. Retire the library's launch-time manager
  // (older builds configured it), which finished every wake at once and never reached JS.
  if (!libraryBackgroundManagerRetired) {
    libraryBackgroundManagerRetired = true;
    await Promise.resolve(healthkit.clearBackgroundTypes?.()).catch(() => undefined);
  }
  const native = await import("../../modules/dayframe-health-background");
  const enabled = await enableHealthBackgroundDeliveryForSession(generation, native).catch(() => false);
  await AsyncStorage.setItem(
    HEALTHKIT_BACKGROUND_DELIVERY_KEY,
    enabled ? "true" : "false",
  );
  return enabled;
}

export type HealthCaptureOptions = {
  signal?: AbortSignal;
  observerChange?: boolean;
  /** Query pages per pass (250 samples each), 20 at most; a background wake reads fewer. */
  maxPages?: number;
  /** A background wake's capture: starts after the call instead of joining one already running. */
  fresh?: boolean;
  /** Runs inside a background wake: skips journal maintenance (the at-most-daily prune). */
  background?: boolean;
  repairWindow?: { startedAt: string; stoppedAt: string };
};
const HEALTH_QUERY_PAGE_SIZE = 250;
const HEALTH_CAPTURE_PASS_MS = 15_000;
const activeHealthCaptures = createHealthCaptureCoalescer();

export async function currentHealthCaptureOwner(): Promise<HealthCaptureOwner | null> {
  const owner = await readActiveMobileAccount();
  if (!owner) return null;
  return { ...owner, backendId: requireBackendIdentity() };
}

export function importHealthKitSleep(options: HealthCaptureOptions = {}) {
  return captureHealthKind("sleep", options);
}
export function importHealthKitWorkouts(options: HealthCaptureOptions = {}) {
  return captureHealthKind("workout", options);
}

async function captureHealthKind(
  kind: HealthCaptureKind,
  options: HealthCaptureOptions,
): Promise<HealthImportStatus> {
  ensureIos();
  const owner = await currentHealthCaptureOwner();
  if (!owner) throw new Error("Sign in before capturing Apple Health data.");
  const key = JSON.stringify([owner, kind, options.repairWindow ?? "delta"]);
  const capture = () => captureHealthKindUnsafe(owner, kind, options);
  const shared = options.fresh
    ? activeHealthCaptures.runFresh(key, capture, options.signal)
    : activeHealthCaptures.run(key, capture, options.observerChange);
  if (options.background) return shared;
  try {
    return await shared;
  } finally {
    // A foreground caller may have joined a background wake's capture, which skips maintenance:
    // ask for the due prune once the shared capture settles (a no-op read when it already ran).
    await pruneAcknowledgedHealthCaptureIfDue(owner).catch(() => undefined);
    // A replaced or signed-out account's journal is never pruned by its own captures (health-3).
    await expireSignedOutHealthJournalsOncePerLaunch().catch(() => undefined);
  }
}

/** A pass that began with choices saved over since stops where it is, and runs again with the current ones. */
async function captureHealthKindUnsafe(
  owner: HealthCaptureOwner,
  kind: HealthCaptureKind,
  options: HealthCaptureOptions,
): Promise<HealthImportStatus> {
  const deadlineAt = Date.now() + HEALTH_CAPTURE_PASS_MS;
  for (let restarts = 0; ; restarts += 1) {
    const choicesRevision = healthChoicesRevision;
    const restart = () => healthChoicesRevision !== choicesRevision && restarts < HEALTH_CHOICES_MAX_RESTARTS
      && !options.signal?.aborted && Date.now() < deadlineAt;
    try {
      const status = await captureHealthKindWithChoices(owner, kind, options, choicesRevision, deadlineAt);
      if (!status.partial || !restart()) return status;
    } catch (error) {
      if (!(error instanceof StaleMobileSessionResponseError) || !restart()) throw error;
    }
  }
}

async function captureHealthKindWithChoices(
  owner: HealthCaptureOwner,
  kind: HealthCaptureKind,
  options: HealthCaptureOptions,
  choicesRevision: number,
  deadlineAt: number,
): Promise<HealthImportStatus> {
  const preferences = await getHealthImportPreferences();
  const enabled =
    kind === "sleep"
      ? preferences.sleep
      : Object.entries(preferences).some(
          ([type, value]) => type !== "sleep" && value,
        );
  const session = await readOwnedAuthenticatedSessionSnapshot(owner);
  if (session.status !== "authenticated")
    throw new StaleMobileSessionResponseError();
  const isCurrent = async () =>
    !options.signal?.aborted &&
    healthChoicesRevision === choicesRevision &&
    Date.now() < deadlineAt &&
    isAuthenticatedSessionSnapshotCurrent(session.snapshot) &&
    mobileAccountOwnersEqual(owner, await readActiveMobileAccount());
  if (!enabled) {
    if (options.repairWindow)
      await completeSkippedHealthRepairKind(
        owner,
        kind,
        options.repairWindow,
        isCurrent,
      );
    return {
      provider: "healthkit",
      kind,
      status: "disabled",
      notes: `${kind === "sleep" ? "Sleep" : "Workout"} import is off.`,
      importedCount: 0,
    };
  }
  const healthkit = await loadHealthKit();
  const mappings = await getHealthAutoLogMappings(owner);
  // Journal maintenance is foreground-owned and at most daily: a background wake's bounded
  // budget goes to capture and handoff only.
  if (!options.background) await pruneAcknowledgedHealthCaptureIfDue(owner);
  let importedCount = 0,
    capturedCount = 0,
    deletionCount = 0,
    partial = false,
    queried = false;
  // Recover a committed source page even when its former process died before enqueue.
  importedCount += (await handoffHealthEvents(owner, enqueueEvents, isCurrent))
    .queuedCount;
  const maxPages = Math.min(20, Math.max(1, options.maxPages ?? 20));
  for (let page = 0; page < maxPages; page++) {
    if (!(await isCurrent())) {
      partial = true;
      break;
    }
    const checkpoint = await getHealthCheckpoint(
      owner,
      kind,
      options.repairWindow,
    );
    const startedAt = new Date().toISOString();
    const runId = `${kind}:${startedAt}:${page}:${Math.random().toString(36).slice(2)}`;
    try {
      const query = {
        anchor: checkpoint.anchor ?? undefined,
        limit: HEALTH_QUERY_PAGE_SIZE,
        filter: {
          date: {
            startDate: new Date(checkpoint.contract.startedAt),
            ...(checkpoint.contract.stoppedAt
              ? { endDate: new Date(checkpoint.contract.stoppedAt) }
              : {}),
          },
        },
      };
      const result =
        kind === "sleep"
          ? await boundedHealthQuery(
              healthkit.queryCategorySamplesWithAnchor(
                HEALTHKIT_SLEEP_TYPE,
                query,
              ),
              deadlineAt,
              options.signal,
            )
          : await boundedHealthQuery(
              healthkit.queryWorkoutSamplesWithAnchor(query),
              deadlineAt,
              options.signal,
            );
      if (!(await isCurrent())) throw new StaleMobileSessionResponseError();
      queried = true;
      const rawSamples = "samples" in result ? result.samples : result.workouts;
      const additions: HealthJournalSample[] = [];
      let ignoredCount = 0;
      for (const raw of rawSamples) {
        const sample =
          "toJSON" in raw && typeof raw.toJSON === "function"
            ? raw.toJSON()
            : raw;
        if (
          !sample.uuid ||
          !validDate(String(sample.startDate)) ||
          !validDate(String(sample.endDate))
        ) {
          ignoredCount++;
          continue;
        }
        const mapped =
          kind === "sleep"
            ? mapHealthKitSleepSample(sample as HealthKitSleepSample)
            : mapHealthKitWorkoutSample(sample as HealthKitWorkoutSample);
        if (
          !validDate(mapped.startedAt) ||
          !validDate(mapped.stoppedAt) ||
          Date.parse(mapped.stoppedAt) <= Date.parse(mapped.startedAt)
        ) {
          ignoredCount++;
          continue;
        }
        // Native arbitrary metadata never enters the durable capture store.
        mapped.rawPayload = {
          uuid: sample.uuid,
          sourceRevision: {
            source: {
              name: sample.sourceRevision?.source?.name,
              bundleIdentifier: sample.sourceRevision?.source?.bundleIdentifier,
            },
          },
          ...(kind === "workout"
            ? {
                workoutActivityType: (sample as HealthKitWorkoutSample)
                  .workoutActivityType,
              }
            : {}),
        };
        additions.push({
          id: mapped.externalSampleId,
          sourceKey: sleepSampleSourceKey(mapped as DayframeSleepSample),
          startedAt: mapped.startedAt,
          stoppedAt: mapped.stoppedAt,
          value: mapped as unknown as Record<string, unknown>,
        });
      }
      const deletedIds = result.deletedSamples.map((sample) => sample.uuid);
      const complete =
        rawSamples.length + deletedIds.length < HEALTH_QUERY_PAGE_SIZE;
      const committed = await commitHealthCapturePage({
        owner,
        ...checkpoint,
        previousAnchor: checkpoint.anchor,
        newAnchor: result.newAnchor,
        runId,
        startedAt,
        additions,
        deletedIds,
        returnedCount: rawSamples.length,
        ignoredCount,
        complete,
        isCurrent,
        derive: (samples) => {
          if (kind === "sleep")
            return groupSleepSamplesIntoSessions(
              samples.map(
                (sample) => sample.value as unknown as DayframeSleepSample,
              ),
            ).map((group) => ({
              sourceKey: sleepSampleSourceKey(group.samples[0]),
              sampleIds: group.samples.map((sample) => sample.externalSampleId),
              startedAt: group.startedAt,
              stoppedAt: group.stoppedAt,
              event: {
                ...healthKitSleepSessionEvent(
                  group,
                  healthAutoLogMappingFor("sleep", mappings),
                ),
                rawPayload: {
                  ...healthKitSleepSessionEvent(
                    group,
                    healthAutoLogMappingFor("sleep", mappings),
                  ).rawPayload,
                  sourceSampleIds: group.samples.map(
                    (sample) => sample.externalSampleId,
                  ),
                },
              },
            }));
          return samples.flatMap((sample) => {
            const workout = sample.value as unknown as DayframeWorkoutSample;
            if (!preferences[workout.workoutType]) return [];
            const event = healthKitWorkoutEvent(
              workout,
              healthAutoLogMappingFor(workout.workoutType, mappings),
            );
            return [
              {
                sourceKey: sample.sourceKey,
                sampleIds: [sample.id],
                startedAt: sample.startedAt,
                stoppedAt: sample.stoppedAt,
                event: {
                  ...event,
                  rawPayload: {
                    ...event.rawPayload,
                    sourceSampleIds: [sample.id],
                  },
                },
              } satisfies HealthEpisodeDraft,
            ];
          });
        },
      });
      capturedCount += committed.usableSampleCount;
      deletionCount += committed.deletionCount;
      importedCount += (
        await handoffHealthEvents(owner, enqueueEvents, isCurrent)
      ).queuedCount;
      partial = !complete;
      if (complete) break;
      if (result.newAnchor === checkpoint.anchor) {
        partial = true;
        break;
      }
    } catch (error) {
      if (error instanceof HealthQueryDeadlineError) {
        await recordHealthQueryFailure({
          owner,
          contract: checkpoint.contract,
          runId,
          startedAt,
          reason: "query_failed",
        });
        throw error;
      }
      if (
        error instanceof StaleMobileSessionResponseError ||
        !(await isCurrent())
      )
        throw new StaleMobileSessionResponseError();
      const reason =
        error instanceof Error &&
        /invalid.*anchor|anchor.*invalid/i.test(error.message)
          ? "invalid_anchor"
          : error instanceof Error &&
              /capacity|storage is full/i.test(error.message)
            ? "storage_full"
            : "query_failed";
      await recordHealthQueryFailure({
        owner,
        contract: checkpoint.contract,
        runId,
        startedAt,
        reason,
      });
      throw error;
    }
  }
  return {
    provider: "healthkit",
    kind,
    status: importedCount
      ? "queued"
      : capturedCount
        ? "captured"
        : queried
          ? "query_completed"
          : "query_failed",
    notes: importedCount
      ? `${importedCount} Health ${importedCount === 1 ? "event is" : "events are"} saved for delivery.${partial ? " More source pages remain." : ""}`
      : capturedCount
        ? "Health samples were captured locally. Source corrections may still need review."
        : "The Health query completed without new usable samples. This does not establish read permission or server visibility.",
    importedCount,
    capturedCount,
    deletionCount,
    partial,
    lastSync: new Date().toISOString(),
  };
}

export async function repairRecentHealthCapture(
  options: { days?: 7 | 14; signal?: AbortSignal } = {},
) {
  const owner = await currentHealthCaptureOwner();
  if (!owner) throw new Error("Sign in before repairing Health capture.");
  const days = options.days ?? 7;
  const repairWindow = await beginOrResumeHealthRepair(owner, days);
  const results = await Promise.allSettled([
    importHealthKitSleep({ signal: options.signal, repairWindow }),
    importHealthKitWorkouts({ signal: options.signal, repairWindow }),
  ]);
  return { days, window: repairWindow, results };
}

export async function getHealthImportPreferences(): Promise<HealthImportPreferences> {
  const raw = await AsyncStorage.getItem(HEALTHKIT_IMPORT_PREFERENCES_KEY);
  if (raw) {
    try {
      return healthImportPreferencesFromPartial(
        JSON.parse(raw) as Partial<Record<HealthImportPreferenceKey, unknown>>,
      );
    } catch {
      return { ...DEFAULT_HEALTH_IMPORT_PREFERENCES };
    }
  }

  const legacyWorkoutRaw = await AsyncStorage.getItem(
    HEALTHKIT_WORKOUT_PREFERENCES_KEY,
  );
  if (!legacyWorkoutRaw) return { ...DEFAULT_HEALTH_IMPORT_PREFERENCES };
  try {
    const legacyWorkouts = JSON.parse(legacyWorkoutRaw) as Partial<
      Record<HealthWorkoutType, unknown>
    >;
    return healthImportPreferencesFromPartial(legacyWorkouts);
  } catch {
    return { ...DEFAULT_HEALTH_IMPORT_PREFERENCES };
  }
}

let importPreferencesTail: Promise<unknown> = Promise.resolve();

/** One switch at a time: every type lives in one stored object, which each change reads and writes whole. */
/** Moves on with every saved Health choice, so a pass that began with older ones stops. */
let healthChoicesRevision = 0;

export function setHealthImportPreference(
  type: HealthImportPreferenceKey,
  enabled: boolean,
): Promise<HealthImportPreferences> {
  const save = async () => saveHealthChoice(await currentHealthCaptureOwner(), async () => {
    const current = await getHealthImportPreferences();
    const next = { ...current, [type]: enabled };
    await AsyncStorage.setItem(
      HEALTHKIT_IMPORT_PREFERENCES_KEY,
      JSON.stringify(next),
    );
    healthChoicesRevision += 1;
    return next;
  });
  const saved = importPreferencesTail.then(save, save);
  importPreferencesTail = saved.catch(() => undefined);
  return saved;
}

let mappingsTail: Promise<unknown> = Promise.resolve();
function serialMappings<Result>(work: () => Promise<Result>) {
  const result = mappingsTail.then(work, work);
  mappingsTail = result.catch(() => undefined);
  return result;
}

/** Signed out: mappings saved before they belonged to an account have no account left to go to. */
export function forgetUnownedHealthAutoLogMappings() {
  return serialMappings(() => AsyncStorage.removeItem(LEGACY_AUTO_LOG_MAPPINGS_KEY));
}

export async function getHealthAutoLogMappings(owner?: HealthCaptureOwner): Promise<HealthAutoLogMappings> {
  const account = owner ?? (await currentHealthCaptureOwner());
  return account ? serialMappings(() => readHealthAutoLogMappings(account)) : {};
}

async function readHealthAutoLogMappings(account: HealthCaptureOwner): Promise<HealthAutoLogMappings> {
  const key = AUTO_LOG_MAPPINGS_PREFIX + healthOwnerKey(account);
  // Mappings from before they belonged to an account may be another person's words, so nobody inherits them.
  await AsyncStorage.removeItem(LEGACY_AUTO_LOG_MAPPINGS_KEY);
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return {};
  try {
    return normalizeHealthAutoLogMappings(JSON.parse(raw));
  } catch {
    return {};
  }
}

export async function setHealthAutoLogMapping(
  type: HealthImportPreferenceKey,
  mapping: HealthAutoLogMapping,
  owner?: MobileAccountOwner,
) {
  const account = owner ? { ...owner, backendId: requireBackendIdentity() } : await currentHealthCaptureOwner();
  if (!account) throw new Error("Sign in before changing Apple Health blocks.");
  return serialMappings(() => saveHealthChoice(account, async () => {
    const normalized =
      normalizeHealthAutoLogMappings({ [type]: mapping })[type] ?? {};
    const next = { ...(await readHealthAutoLogMappings(account)) };
    if (normalized.categoryId || normalized.description) {
      next[type] = normalized;
    } else {
      delete next[type];
    }
    await AsyncStorage.setItem(AUTO_LOG_MAPPINGS_PREFIX + healthOwnerKey(account), JSON.stringify(next));
    healthChoicesRevision += 1;
    return next;
  }));
}

export async function getHealthWorkoutImportPreferences(): Promise<HealthWorkoutImportPreferences> {
  return healthWorkoutPreferencesFromPartial(
    await getHealthImportPreferences(),
  );
}

export async function setHealthWorkoutImportPreference(
  type: HealthWorkoutType,
  enabled: boolean,
) {
  await setHealthImportPreference(type, enabled);
  return getHealthWorkoutImportPreferences();
}

/**
 * Always works from the choices saved on this iPhone. Choices saved while a pass runs stop its remaining batches,
 * and the same pass starts again with the new ones, so a switch turned off is never followed by more blocks.
 */
export async function reprocessExistingHealthReviewItems(
  options: {
    force?: boolean;
    signal?: AbortSignal;
    deadlineAt?: number;
    /** Checked before each batch request; false stops the run there (a session that changed). */
    beforeRequest?: () => Promise<boolean>;
    /**
     * Read synchronously right before each request is sent, after the session read (Calendar's "still in front";
     * Codex r5 on #615): false stops the run there.
     */
    isWanted?: () => boolean;
  } = {},
) {
  const now = Date.now();
  const guard: HealthReprocessGuard | null = options.signal || options.beforeRequest || options.isWanted
    ? { signal: options.signal, beforeRequest: options.beforeRequest, isWanted: options.isWanted } : null;
  const generation = currentSessionGeneration();
  if (healthReprocess.generation !== generation) {
    healthReprocess = { generation, inFlight: null, join: null, lastAt: 0, backoffUntil: 0 };
  }
  const state = healthReprocess;
  if (state.inFlight) {
    if (guard) state.join?.(guard);
    return state.inFlight;
  }
  if (!options.force && now < state.backoffUntil)
    return skippedHealthReprocessResult("Backoff active.");
  if (
    !options.force &&
    now - state.lastAt < HEALTH_REPROCESS_THROTTLE_MS
  ) {
    return skippedHealthReprocessResult("Recently checked.");
  }

  const guards: HealthReprocessGuard[] = [];
  // One abort for the whole pass, fired by any caller's (Codex r5 on #615): it cancels a batch during its session read
  // or in flight, not only the next one.
  const passAbort = new AbortController();
  const join = (each: HealthReprocessGuard) => {
    guards.push(each);
    if (each.signal?.aborted) passAbort.abort();
    else each.signal?.addEventListener("abort", () => passAbort.abort(), { once: true });
  };
  if (guard) join(guard);
  state.join = join;
  // Every caller's abort and synchronous predicate, read at the transport immediately before a request is sent.
  let choicesRevision = healthChoicesRevision;
  const everyCallerWants = () => !passAbort.signal.aborted && currentSessionGeneration() === generation
    && healthChoicesRevision === choicesRevision
    && guards.every((each) => !each.signal?.aborted && (each.isWanted?.() ?? true));
  // The live set (Codex r4 on #615): a caller joining while another guard is awaited is checked too, and every abort
  // signal is read again after the last await, immediately before the batch is sent.
  let checkedGuards = 0;
  const everyGuardWants = async () => {
    const count = guards.length;
    for (let index = 0; index < count; index += 1) {
      const each = guards[index];
      if (each.signal?.aborted) return false;
      if (each.beforeRequest && !(await each.beforeRequest().catch(() => false))) return false;
    }
    checkedGuards = count;
    return everyCallerWants();
  };
  state.inFlight = (async () => {
    try {
      // The whole pass, its settings and every batch belong to the sign-in that asked for it.
      const session = await readAuthenticatedSessionSnapshot();
      if (session.status !== "authenticated" || session.snapshot.generation !== generation)
        return skippedHealthReprocessResult("Signed out or switched account.");
      let result: HealthReviewReprocessResult;
      let attempts = 0;
      do {
        attempts += 1;
        choicesRevision = healthChoicesRevision;
        result = await reprocessHealthReviewItemBatches(
          await getHealthImportPreferences(),
          await getHealthAutoLogMappings(),
          options.force === true,
          { ...options, signal: passAbort.signal, beforeRequest: everyGuardWants, isAborted: () => !everyCallerWants(),
            beforeSend: everyCallerWants, guardsPending: () => checkedGuards < guards.length, session: session.snapshot },
        );
      } while (healthChoicesRevision !== choicesRevision && attempts < HEALTH_CHOICES_MAX_RESTARTS);
      state.lastAt = result.hasMore ? 0 : Date.now();
      state.backoffUntil = 0;
      return result;
    } catch (error) {
      state.lastAt = Date.now();
      state.backoffUntil = Date.now() + HEALTH_REPROCESS_BACKOFF_MS;
      return failedHealthReprocessResult(error);
    } finally {
      state.inFlight = null;
      state.join = null;
    }
  })();
  return state.inFlight;
}

async function reprocessHealthReviewItemBatches(
  preferences: HealthImportPreferences,
  mappings: HealthAutoLogMappings,
  force: boolean,
  options: {
    signal?: AbortSignal;
    deadlineAt?: number;
    beforeRequest?: () => Promise<boolean>;
    /** Read synchronously right before each request: any caller's abort stops it. */
    isAborted?: () => boolean;
    /** A caller joined after the last check: its guards are checked before the request goes. */
    guardsPending?: () => boolean;
    /** Handed to the transport, read after its session read immediately before sending. */
    beforeSend?: () => boolean;
    session?: AuthenticatedSessionSnapshot;
  } = {},
) {
  const startedAt = Date.now();
  let combined: HealthReviewReprocessResult | null = null;
  let cursor: string | null = null;
  const deadlineAt = Math.min(
    options.deadlineAt ?? Infinity,
    startedAt + HEALTH_REPROCESS_MAX_DURATION_MS,
  );

  for (let batch = 0; batch < HEALTH_REPROCESS_MAX_BATCHES; batch += 1) {
    let wanted = true;
    if (options.beforeRequest) {
      wanted = await options.beforeRequest().catch(() => false);
      // Every caller that joined meanwhile is checked as well (Codex r4 on #615).
      while (wanted && options.guardsPending?.()) wanted = await options.beforeRequest().catch(() => false);
    }
    // And, with no await left before the request, every abort signal once more.
    if (wanted && options.isAborted?.()) wanted = false;
    if (!wanted) {
      if (combined) {
        combined.partial = true;
        combined.hasMore = true;
      }
      break;
    }
    let result: HealthReviewReprocessResult;
    try {
      result = await reprocessHealthReviewItems(preferences, {
        limit: HEALTH_REPROCESS_BATCH_SIZE,
        force,
        mappings,
        cursor,
        signal: options.signal,
        deadlineAt,
        beforeSend: options.beforeSend,
        session: options.session,
      });
    } catch (error) {
      // Stopped by a caller at the transport (before sending, or in flight): what was done stands, the rest waits.
      if (error instanceof HealthReprocessCancelledError || (options.signal?.aborted && error instanceof Error && error.name === "AbortError")) {
        combined ??= skippedHealthReprocessResult("Stopped before sending.");
        combined.partial = true;
        combined.hasMore = true;
        break;
      }
      throw error;
    }
    cursor = result.nextCursor ?? null;
    combined = mergeHealthReprocessResults(combined, result);
    if (!result.hasMore && !result.partial) break;
    if ("nextCursor" in result && !result.nextCursor) break;
    if (options.signal?.aborted || options.isAborted?.() || Date.now() >= deadlineAt) {
      combined.partial = true;
      combined.hasMore = true;
      break;
    }
    if (
      result.checkedCount === 0 &&
      result.confirmedCount === 0 &&
      result.ignoredCount === 0
    )
      break;
  }

  return (
    combined ?? skippedHealthReprocessResult("No Health review work returned.")
  );
}

export async function exportHealthDebugSnapshot(
  options: HealthDebugExportOptions = {},
): Promise<HealthDebugExport> {
  ensureIos();
  const healthkit = await loadHealthKit();
  const exportedAt = new Date();
  const days = sanitizeDebugLookbackDays(options.lookbackDays);
  const limit = sanitizeDebugLimit(options.limit);
  const startedAt = new Date(exportedAt.getTime() - days * 24 * 60 * 60 * 1000);

  const [
    preferences,
    mappings,
    sleepAnchor,
    workoutAnchor,
    sleepSeen,
    workoutSeen,
    sleepResult,
    workoutResult,
  ] = await Promise.all([
    getHealthImportPreferences(),
    getHealthAutoLogMappings(),
    AsyncStorage.getItem(HEALTHKIT_ANCHOR_KEY),
    AsyncStorage.getItem(HEALTHKIT_WORKOUT_ANCHOR_KEY),
    readSeenSampleIds(),
    readSeenSampleIds(HEALTHKIT_WORKOUT_SEEN_KEY),
    healthkit.queryCategorySamplesWithAnchor(HEALTHKIT_SLEEP_TYPE, {
      filter: { date: { startDate: startedAt, endDate: exportedAt } },
      limit,
    }),
    healthkit.queryWorkoutSamplesWithAnchor({
      filter: { date: { startDate: startedAt, endDate: exportedAt } },
      limit,
    }),
  ]);

  const sleepSamples = (sleepResult.samples as readonly HealthKitSleepSample[])
    .map(mapHealthKitSleepSample)
    .filter(
      (sample) => validDate(sample.startedAt) && validDate(sample.stoppedAt),
    );
  const sessions = groupSleepSamplesIntoSessions(sleepSamples);
  const workoutSamples = (
    workoutResult.workouts as readonly HealthKitWorkoutSample[]
  )
    .map((sample) => mapHealthKitWorkoutSample(sample.toJSON?.() ?? sample))
    .filter(
      (sample) => validDate(sample.startedAt) && validDate(sample.stoppedAt),
    );
  const sleepEvents = preferences.sleep
    ? sessions.map((session) =>
        healthKitSleepSessionEvent(
          session,
          healthAutoLogMappingFor("sleep", mappings),
        ),
      )
    : [];
  const workoutEvents = workoutSamples
    .filter((sample) => preferences[sample.workoutType])
    .map((sample) =>
      healthKitWorkoutEvent(
        sample,
        healthAutoLogMappingFor(sample.workoutType, mappings),
      ),
    );

  return {
    exportedAt: exportedAt.toISOString(),
    apiBase: DAYFRAME_API_BASE,
    lookback: {
      startedAt: startedAt.toISOString(),
      stoppedAt: exportedAt.toISOString(),
      days,
      limit,
    },
    storedState: {
      sleepAnchorPresent: Boolean(sleepAnchor),
      workoutAnchorPresent: Boolean(workoutAnchor),
      sleepSeenCount: sleepSeen.length,
      workoutSeenCount: workoutSeen.length,
      preferences,
      mappings,
    },
    healthKit: {
      sleep: {
        sampleCount: sleepSamples.length,
        deletedSampleCount: sleepResult.deletedSamples.length,
        stageCounts: countBy(sleepSamples, (sample) => sample.stage),
        sessions: sessions.map((session) => {
          const durationSeconds = sessionDurationSeconds(session);
          return {
            externalSessionId: session.externalSessionId,
            startedAt: session.startedAt,
            stoppedAt: session.stoppedAt,
            durationSeconds,
            sampleCount: session.samples.length,
            stages: [...new Set(session.samples.map((sample) => sample.stage))],
            autoConfirm:
              preferences.sleep &&
              shouldAutoConfirmHealthSleep({
                durationSeconds,
                startedAt: session.startedAt,
                stoppedAt: session.stoppedAt,
              }),
          };
        }),
        samples: sleepSamples,
      },
      workouts: {
        sampleCount: workoutSamples.length,
        deletedSampleCount: workoutResult.deletedSamples.length,
        typeCounts: countBy(workoutSamples, (sample) => sample.workoutType),
        samples: workoutSamples,
      },
    },
    generatedEvents: {
      sleep: sleepEvents,
      workouts: workoutEvents,
    },
  };
}

export function mapHealthKitSleepSample(
  sample: HealthKitSleepSample,
): DayframeSleepSample {
  const startedAt = new Date(sample.startDate).toISOString();
  const stoppedAt = new Date(sample.endDate).toISOString();
  const externalSampleId =
    sample.uuid ?? `${startedAt}:${stoppedAt}:${String(sample.value ?? "")}`;

  return {
    externalSampleId,
    stage: mapHealthKitSleepStage(sample.value),
    startedAt,
    stoppedAt,
    sourceName:
      sample.sourceRevision?.source?.name ??
      sample.sourceRevision?.source?.bundleIdentifier ??
      undefined,
    rawPayload: {
      uuid: sample.uuid,
      value: sample.value,
      metadata: safeHealthMetadata(sample.metadata),
      sourceRevision: sample.sourceRevision,
    },
  };
}

export function mapHealthKitWorkoutSample(
  sample: HealthKitWorkoutSample,
): DayframeWorkoutSample {
  const startedAt = new Date(sample.startDate).toISOString();
  const stoppedAt = new Date(sample.endDate).toISOString();
  const workoutType = normalizeHealthWorkoutType(sample.workoutActivityType);
  const durationSeconds = wholeSecondsOrNull(
    quantityValue(sample.duration) ??
      Math.max(
        0,
        Math.round(
          (new Date(stoppedAt).getTime() - new Date(startedAt).getTime()) /
            1000,
        ),
      ),
  );
  const externalSampleId =
    sample.uuid ?? `${startedAt}:${stoppedAt}:${workoutType}`;

  return {
    externalSampleId,
    workoutType,
    workoutLabel: healthWorkoutLabel(workoutType),
    startedAt,
    stoppedAt,
    durationSeconds,
    distanceMeters: quantityValue(sample.totalDistance),
    energyKcal: quantityValue(sample.totalEnergyBurned),
    sourceName:
      sample.sourceRevision?.source?.name ??
      sample.sourceRevision?.source?.bundleIdentifier ??
      undefined,
    rawPayload: {
      uuid: sample.uuid,
      workoutActivityType: sample.workoutActivityType,
      metadata: safeHealthMetadata(sample.metadata),
      sourceRevision: sample.sourceRevision,
    },
  };
}

export function healthKitWorkoutEvent(
  sample: DayframeWorkoutSample,
  mapping: HealthAutoLogMapping = {},
) {
  return {
    localId: `healthkit-workout:${sample.externalSampleId}`,
    source: "health_workout" as const,
    type: "health_workout_import" as const,
    occurredAt: new Date(sample.startedAt),
    categoryId: mapping.categoryId ?? undefined,
    description: mapping.description ?? sample.workoutLabel,
    rawPayload: {
      provider: "healthkit",
      externalSampleId: sample.externalSampleId,
      workoutType: sample.workoutType,
      workoutLabel: sample.workoutLabel,
      startedAt: sample.startedAt,
      stoppedAt: sample.stoppedAt,
      durationSeconds: sample.durationSeconds,
      distanceMeters: sample.distanceMeters,
      energyKcal: sample.energyKcal,
      autoConfirm: shouldAutoConfirmHealthWorkout({
        durationSeconds: sample.durationSeconds,
        workoutType: sample.workoutType,
      }),
      sourceName: sample.sourceName,
      sample: sample.rawPayload,
    },
  };
}

export function groupSleepSamplesIntoSessions(
  samples: DayframeSleepSample[],
): DayframeSleepSession[] {
  const asleepSamples = samples
    .filter((sample) => isAsleepStage(sample.stage))
    .filter(
      (sample) => validDate(sample.startedAt) && validDate(sample.stoppedAt),
    );

  const sessions: DayframeSleepSample[][] = [];
  const samplesBySource = new Map<string, DayframeSleepSample[]>();
  for (const sample of asleepSamples) {
    const sourceKey = sleepSampleSourceKey(sample);
    const sourceSamples = samplesBySource.get(sourceKey) ?? [];
    sourceSamples.push(sample);
    samplesBySource.set(sourceKey, sourceSamples);
  }
  for (const sourceSamples of samplesBySource.values()) {
    sourceSamples.sort(
      (left, right) =>
        new Date(left.startedAt).getTime() -
        new Date(right.startedAt).getTime(),
    );
    const sourceSessions: DayframeSleepSample[][] = [];
    for (const sample of sourceSamples) {
      const current = sourceSessions.at(-1);
      if (!current) {
        sourceSessions.push([sample]);
        continue;
      }

      const currentStop = Math.max(
        ...current.map((item) => new Date(item.stoppedAt).getTime()),
      );
      const nextStart = new Date(sample.startedAt).getTime();
      if (nextStart - currentStop <= HEALTH_SLEEP_SESSION_GAP_MS) {
        current.push(sample);
      } else {
        sourceSessions.push([sample]);
      }
    }
    sessions.push(...sourceSessions);
  }

  return sessions
    .map((sessionSamples) => {
      const startedAt = new Date(
        Math.min(
          ...sessionSamples.map((sample) =>
            new Date(sample.startedAt).getTime(),
          ),
        ),
      ).toISOString();
      const stoppedAt = new Date(
        Math.max(
          ...sessionSamples.map((sample) =>
            new Date(sample.stoppedAt).getTime(),
          ),
        ),
      ).toISOString();
      const sourceName = sessionSamples.find(
        (sample) => sample.sourceName,
      )?.sourceName;
      const stableSource = sessionSamples
        .map((sample) => sample.externalSampleId)
        .sort()
        .join("|");
      return {
        externalSessionId: `sleep-session-${stableHash(`${startedAt}|${stoppedAt}|${stableSource}`)}`,
        startedAt,
        stoppedAt,
        sourceName,
        samples: sessionSamples,
      };
    })
    .sort(
      (left, right) =>
        new Date(left.startedAt).getTime() -
        new Date(right.startedAt).getTime(),
    );
}

export function healthKitSleepSessionEvent(
  session: DayframeSleepSession,
  mapping: HealthAutoLogMapping = {},
) {
  const durationSeconds = sessionDurationSeconds(session);
  return {
    localId: `healthkit-sleep:${session.externalSessionId}`,
    source: "health_sleep" as const,
    type: "health_sleep_import" as const,
    occurredAt: new Date(session.startedAt),
    categoryId: mapping.categoryId ?? undefined,
    description: mapping.description ?? "Sleep",
    rawPayload: {
      provider: "healthkit",
      externalSampleId: session.externalSessionId,
      sleepStage: "asleep_unspecified",
      startedAt: session.startedAt,
      stoppedAt: session.stoppedAt,
      durationSeconds,
      autoConfirm: shouldAutoConfirmHealthSleep({
        durationSeconds,
        startedAt: session.startedAt,
        stoppedAt: session.stoppedAt,
      }),
      sourceName: session.sourceName,
      samples: session.samples.map((sample) => ({
        externalSampleId: sample.externalSampleId,
        sleepStage: sample.stage,
        startedAt: sample.startedAt,
        stoppedAt: sample.stoppedAt,
        sourceName: sample.sourceName,
        sample: sample.rawPayload,
      })),
    },
  };
}

let healthKitModulePromise: Promise<HealthKitModule> | undefined;
function loadHealthKit(): Promise<HealthKitModule> {
  healthKitModulePromise ??= import("@kingstinct/react-native-healthkit").catch(
    (error) => {
      healthKitModulePromise = undefined;
      throw error;
    },
  );
  return healthKitModulePromise;
}

function ensureIos() {
  if (Platform.OS !== "ios") {
    throw new Error("Apple Health requires a native iOS build.");
  }
}

export function friendlyHealthKitError(
  error: unknown,
  action = "use Apple Health",
) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const lower = message.toLowerCase();

  if (
    lower.includes("authorization not determined") ||
    lower.includes("code=5") ||
    lower.includes("not determined")
  ) {
    return "Apple Health permission is not ready yet. Connect from Settings, confirm the iOS prompt, then sync again.";
  }

  if (lower.includes("not available") || lower.includes("native ios build")) {
    return "Apple Health needs a native iOS build on a real device.";
  }

  if (lower.includes("denied") || lower.includes("not granted")) {
    return "Apple Health access was not granted. Open iOS Settings and allow tocblocs to read the selected health data.";
  }

  return `Unable to ${action}.`;
}

async function readSeenSampleIds(key = HEALTHKIT_SEEN_KEY): Promise<string[]> {
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as string[];
  } catch {
    return [];
  }
}

function quantityValue(
  value:
    | HealthKitWorkoutSample["duration"]
    | HealthKitWorkoutSample["totalDistance"],
) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (
    value &&
    typeof value === "object" &&
    typeof value.quantity === "number" &&
    Number.isFinite(value.quantity)
  ) {
    return value.quantity;
  }
  return null;
}

function wholeSecondsOrNull(value: number | null) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function healthWorkoutPreferencesFromPartial(
  value: Partial<Record<HealthWorkoutType, unknown>>,
): HealthWorkoutImportPreferences {
  return Object.fromEntries(
    HEALTH_WORKOUT_TYPE_OPTIONS.map((option) => [
      option.key,
      typeof value[option.key] === "boolean"
        ? Boolean(value[option.key])
        : DEFAULT_HEALTH_WORKOUT_IMPORT_PREFERENCES[option.key],
    ]),
  ) as HealthWorkoutImportPreferences;
}

function healthImportPreferencesFromPartial(
  value: Partial<Record<HealthImportPreferenceKey, unknown>>,
): HealthImportPreferences {
  return Object.fromEntries(
    HEALTH_IMPORT_PREFERENCE_OPTIONS.map((option) => [
      option.key,
      typeof value[option.key] === "boolean"
        ? Boolean(value[option.key])
        : DEFAULT_HEALTH_IMPORT_PREFERENCES[option.key],
    ]),
  ) as HealthImportPreferences;
}

function sleepImportNotes(importedCount: number, ignoredCount: number) {
  if (importedCount > 0 && ignoredCount > 0) {
    return `Queued ${importedCount} Apple Health sleep ${importedCount === 1 ? "session" : "sessions"} as activity events. Ignored ${ignoredCount} disabled sleep ${ignoredCount === 1 ? "session" : "sessions"}.`;
  }
  if (importedCount > 0) {
    return `Queued ${importedCount} Apple Health sleep ${importedCount === 1 ? "session" : "sessions"} as activity events.`;
  }
  if (ignoredCount > 0) {
    return `Ignored ${ignoredCount} disabled Apple Health sleep ${ignoredCount === 1 ? "session" : "sessions"}.`;
  }
  return "No new Apple Health sleep samples found.";
}

function workoutImportNotes(importedCount: number, ignoredCount: number) {
  if (importedCount > 0 && ignoredCount > 0) {
    return `Queued ${importedCount} Apple Health ${importedCount === 1 ? "workout" : "workouts"} as activity events. Ignored ${ignoredCount} disabled ${ignoredCount === 1 ? "workout" : "workouts"}.`;
  }
  if (importedCount > 0) {
    return `Queued ${importedCount} Apple Health ${importedCount === 1 ? "workout" : "workouts"} as activity events.`;
  }
  if (ignoredCount > 0) {
    return `Ignored ${ignoredCount} disabled Apple Health ${ignoredCount === 1 ? "workout" : "workouts"}.`;
  }
  return "No new Apple Health workouts found.";
}

function skippedHealthReprocessResult(
  reason: string,
): HealthReviewReprocessResult {
  return {
    ok: true,
    checkedCount: 0,
    confirmedCount: 0,
    ignoredCount: 0,
    leftInReviewCount: 0,
    skippedCount: 0,
    failedCount: 0,
    updatedCategoryCount: 0,
    repairedSleepEntryCount: 0,
    remainingReviewCount: 0,
    errorSummary: reason ? [reason] : [],
  };
}

function failedHealthReprocessResult(
  error: unknown,
): HealthReviewReprocessResult {
  const message =
    error instanceof Error
      ? error.message
      : "Unable to reprocess Health review items.";
  return {
    ok: false,
    checkedCount: 0,
    confirmedCount: 0,
    ignoredCount: 0,
    leftInReviewCount: 0,
    skippedCount: 0,
    failedCount: 1,
    updatedCategoryCount: 0,
    repairedSleepEntryCount: 0,
    remainingReviewCount: 0,
    errorSummary: [message],
  };
}

function mergeHealthReprocessResults(
  current: HealthReviewReprocessResult | null,
  next: HealthReviewReprocessResult,
): HealthReviewReprocessResult {
  if (!current) {
    return {
      ...next,
      errorSummary: [...next.errorSummary],
      reasons: next.reasons ? [...next.reasons] : undefined,
    };
  }

  return {
    ok: current.ok && next.ok,
    checkedCount: current.checkedCount + next.checkedCount,
    confirmedCount: current.confirmedCount + next.confirmedCount,
    ignoredCount: current.ignoredCount + next.ignoredCount,
    leftInReviewCount: next.leftInReviewCount,
    skippedCount: current.skippedCount + next.skippedCount,
    failedCount: current.failedCount + next.failedCount,
    updatedCategoryCount:
      current.updatedCategoryCount + next.updatedCategoryCount,
    repairedSleepEntryCount:
      current.repairedSleepEntryCount + next.repairedSleepEntryCount,
    remainingReviewCount: next.remainingReviewCount,
    batchSize: next.batchSize ?? current.batchSize,
    partial: Boolean(next.partial),
    hasMore: Boolean(next.hasMore),
    errorSummary: [...current.errorSummary, ...next.errorSummary],
    reasons: [...(current.reasons ?? []), ...(next.reasons ?? [])],
  };
}

function isAsleepStage(stage: SleepStage) {
  return (
    stage === "asleep_unspecified" ||
    stage === "asleep_core" ||
    stage === "asleep_deep" ||
    stage === "asleep_rem"
  );
}

function sleepSampleSourceKey(sample: DayframeSleepSample) {
  return sample.sourceName?.trim().toLocaleLowerCase() || "unknown";
}

function validDate(value: string) {
  return !Number.isNaN(new Date(value).getTime());
}

function sessionDurationSeconds(
  session: Pick<DayframeSleepSession, "startedAt" | "stoppedAt">,
) {
  const started = new Date(session.startedAt).getTime();
  const stopped = new Date(session.stoppedAt).getTime();
  if (
    !Number.isFinite(started) ||
    !Number.isFinite(stopped) ||
    stopped <= started
  )
    return null;
  return Math.round((stopped - started) / 1000);
}

function stableHash(value: string) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
}

function safeHealthMetadata(metadata: Record<string, unknown> | undefined) {
  if (!metadata) return undefined;
  return Object.fromEntries(
    Object.entries(metadata).filter(([key, value]) => {
      const normalizedKey = key.toLowerCase();
      if (
        normalizedKey.includes("route") ||
        normalizedKey.includes("location") ||
        normalizedKey.includes("latitude") ||
        normalizedKey.includes("longitude")
      ) {
        return false;
      }
      return ["boolean", "number", "string"].includes(typeof value);
    }),
  );
}

function sanitizeDebugLookbackDays(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value))
    return HEALTH_DEBUG_LOOKBACK_DAYS;
  return Math.min(60, Math.max(1, Math.round(value)));
}

function sanitizeDebugLimit(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value))
    return HEALTH_DEBUG_SAMPLE_LIMIT;
  return Math.min(500, Math.max(1, Math.round(value)));
}

function countBy<T>(items: readonly T[], keyForItem: (item: T) => string) {
  return items.reduce<Record<string, number>>((counts, item) => {
    const key = keyForItem(item);
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
}
