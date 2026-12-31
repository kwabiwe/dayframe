// Protection assertions derived from the saved S1–S6 real-code reproduction.
// Synthetic accounts/locations only; mocks are not native device evidence.
// Exercises the real Expo task bodies (geofence.ts), native drain (runtime.ts) and SQLite store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { decideLocationRollout, segmentStartedAfterSemanticCutover } from "../../../../../apps/web/src/lib/location/location-rollout";

vi.mock("../syncDiagnosticHistory", () => ({
  captureSyncDiagnosticScope: () => undefined,
  recordSyncDiagnostic: () => undefined,
  MAX_SYNC_DIAGNOSTIC_RECORDS: 200
}));

const h = vi.hoisted(() => ({
  open: vi.fn(),
  fetch: vi.fn(),
  tasks: new Map<string, (body: { data: unknown; error: unknown }) => Promise<void>>(),
  asyncStore: new Map<string, string>(),
  secure: new Map<string, string>(),
  nativeSignals: [] as Array<Record<string, unknown>>,
  nativeCalls: [] as string[],
  drain: vi.fn(),
  clearAll: vi.fn(),
  signalIds: vi.fn(),
  stopExpo: vi.fn(),
  beforeInsert: null as (() => Promise<void>) | null,
  failRead: null as ((args: unknown[], sql: string) => boolean | Promise<void>) | null,
  motionStatus: "authorized",
  motionRecords: [] as Array<{ startMs: number; activity: "stationary" | "walking" | "automotive"; confidence: "high" }>,
  queryActivities: vi.fn()
}));
vi.mock("expo-sqlite", () => ({ openDatabaseAsync: h.open }));
vi.mock("../config", () => ({ DAYFRAME_API_BASE: "https://fixture.invalid" }));
vi.mock("../secure-session", () => ({
  SecureSessionUnavailableError: class extends Error {},
  invalidateMobileSessionIfCurrent: vi.fn(),
  isAuthenticatedSessionSnapshotCurrent: () => true,
  readOwnedAuthenticatedSessionSnapshot: async () => ({ status: "signed_out" })
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (k: string) => h.secure.get(k) ?? null),
  setItemAsync: vi.fn(async (k: string, v: string) => { h.secure.set(k, v); })
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (k: string) => h.asyncStore.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => { h.asyncStore.set(k, v); }),
    removeItem: vi.fn(async (k: string) => { h.asyncStore.delete(k); })
  }
}));
vi.mock("expo-task-manager", () => ({
  defineTask: (name: string, fn: (body: { data: unknown; error: unknown }) => Promise<void>) => { h.tasks.set(name, fn); }
}));
vi.mock("expo-location", () => ({
  GeofencingEventType: { Enter: 1, Exit: 2 },
  Accuracy: { High: 4, Balanced: 3 },
  getLastKnownPositionAsync: vi.fn(async () => null),
  getForegroundPermissionsAsync: vi.fn(async () => ({ status: "granted" })),
  getBackgroundPermissionsAsync: vi.fn(async () => ({ status: "granted" })),
  startLocationUpdatesAsync: vi.fn(async () => { h.nativeCalls.push("expo:startLocationUpdates"); }),
  hasStartedGeofencingAsync: vi.fn(async () => true),
  startGeofencingAsync: vi.fn(async (_n: string, regions: Array<{ identifier: string }>) => { h.nativeCalls.push(`expo:startGeofencing:${regions.map((r) => r.identifier).join(",")}`); }),
  stopGeofencingAsync: vi.fn(async () => { h.nativeCalls.push("expo:stopGeofencing"); }),
  hasStartedLocationUpdatesAsync: vi.fn(async () => true),
  stopLocationUpdatesAsync: h.stopExpo
}));
vi.mock("../api", () => ({ enqueueEvent: vi.fn(async () => undefined), removeQueuedLocationReadings: vi.fn(async () => undefined) }));
vi.mock("../locationReviewEvidenceCache", () => ({ clearLocationReviewEvidence: vi.fn(async () => undefined) }));
vi.mock("../locationGeocoding", () => ({ reverseGeocodeLocation: vi.fn(async () => null) }));
vi.mock("../../../modules/dayframe-location-visits", () => ({
  drainSignals: h.drain,
  clearSignals: vi.fn(async (ids: string[]) => {
    h.nativeCalls.push(`clearSignals:${ids.length}`);
    h.nativeSignals = h.nativeSignals.filter((s) => !ids.includes(s.id as string));
    return ids.length;
  }),
  signalIds: h.signalIds,
  clearAllSignals: h.clearAll,
  startMonitoring: vi.fn(async () => { h.nativeCalls.push("startMonitoring"); return {}; }),
  stopMonitoring: vi.fn(async () => { h.nativeCalls.push("stopMonitoring"); return {}; }),
  getStatus: vi.fn(async () => ({}))
}));

// Core Motion's history: each record lasts until the next; a query also returns the one in progress at its start.
vi.mock("../../../modules/dayframe-motion-activity", () => ({
  MAX_MOTION_RECORDS_PER_QUERY: 2_000,
  getAuthorizationStatus: () => h.motionStatus,
  queryActivities: h.queryActivities
}));

const A = { userId: "a0000000-0000-4000-8000-00000000000a", workspaceId: "a0000000-0000-4000-8000-0000000000aa" };
const B = { userId: "b0000000-0000-4000-8000-00000000000b", workspaceId: "b0000000-0000-4000-8000-0000000000bb" };
const A_PLACE = "a0000000-0000-4000-8000-00000000a1ce";
const key = (o: typeof A) => `${o.workspaceId}:${o.userId}`;
const bootstrap = (o: typeof A, places: unknown[] = []) => ({
  user: { id: o.userId, email: "x@example.test", name: "x" },
  workspace: { id: o.workspaceId, name: "w" },
  locationRolloutMode: "v2_shadow",
  places,
  learnedPlaces: []
}) as unknown as import("../api").MobileBootstrap;

let db: DatabaseSync;
let store: typeof import("./store");
let runtime: typeof import("./runtime");
let account: typeof import("../mobileAccount");
let geofence: typeof import("../geofence");
function adapter() {
  const value = {
    execAsync: async (sql: string) => { db.exec(sql); },
    getFirstAsync: async (sql: string, ...args: never[]) => {
      const hook = h.failRead?.(args, sql);
      if (hook instanceof Promise) await hook;
      else if (hook) throw new Error("read failed");
      return db.prepare(sql).get(...args) ?? null;
    },
    getAllAsync: async (sql: string, ...args: never[]) => db.prepare(sql).all(...args),
    runAsync: async (sql: string, ...args: never[]) => { if (sql.includes("insert or ignore into location_evidence_journal") && h.beforeInsert) await h.beforeInsert(); return db.prepare(sql).run(...args); },
    withExclusiveTransactionAsync: async (fn: (t: unknown) => Promise<void>) => {
      db.exec("BEGIN IMMEDIATE");
      try { await fn(value); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
    }
  };
  return value;
}
const rows = () => db.prepare(
  "select client_evidence_id id, account_key k, occurred_at t, json_extract(evidence_json,'$.deviceId') d, json_extract(evidence_json,'$.savedPlaceId') p from location_evidence_journal order by occurred_at, client_evidence_id"
).all() as Array<{ id: string; k: string; t: string; d: string; p: string | null }>;
const fix = (ms: number, lon = -0.1) => ({ coords: { latitude: 51.5, longitude: lon, accuracy: 5, altitude: 10, speed: 0, heading: 0 }, timestamp: ms });
const learningTask = () => h.tasks.get("DAYFRAME_LOCATION_LEARNING_TASK")!;
const geofenceTask = () => h.tasks.get("DAYFRAME_GEOFENCE_TASK")!;
const T0 = Date.parse("2026-09-30T08:00:00.000Z");

beforeEach(async () => {
  vi.resetModules(); h.tasks.clear(); h.asyncStore.clear(); h.secure.clear(); h.nativeSignals = []; h.nativeCalls.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T0);
  vi.stubGlobal("fetch", h.fetch); h.fetch.mockRejectedValue(new TypeError("Network request failed")); // offline
  db = new DatabaseSync(":memory:"); h.open.mockResolvedValue(adapter());
  h.beforeInsert = null; h.failRead = null;
  h.drain.mockImplementation(async (limit: number) => h.nativeSignals.slice(0, limit));
  h.motionStatus = "authorized"; h.motionRecords = [];
  h.queryActivities.mockReset();
  h.queryActivities.mockImplementation(async (fromMs: number, toMs: number) => {
    const sorted = [...h.motionRecords].sort((a, b) => a.startMs - b.startMs);
    return sorted.filter((record, index) => record.startMs <= toMs && (sorted[index + 1]?.startMs ?? Infinity) > fromMs)
      .map((record) => ({ startMs: record.startMs, stationary: record.activity === "stationary", walking: record.activity === "walking",
        running: false, cycling: false, automotive: record.activity === "automotive", unknown: false, confidence: record.confidence }));
  });
  h.signalIds.mockReset().mockImplementation(async () => h.nativeSignals.map((signal) => signal.id));
  h.clearAll.mockImplementation(async () => { h.nativeCalls.push("clearAllSignals"); const n = h.nativeSignals.length; h.nativeSignals = []; return n; });
  h.stopExpo.mockImplementation(async () => { h.nativeCalls.push("expo:stopLocationUpdates"); });
  geofence = await import("../geofence"); // real task bodies and headless lifecycle listeners
  account = await import("../mobileAccount");
  store = await import("./store");
  runtime = await import("./runtime");
});

afterEach(async () => { await settle(); await new Promise(r => setTimeout(r, 0)); db.close(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const place = { id: A_PLACE, name: "Synthetic A place", latitude: 51.5, longitude: -0.1, radiusMeters: 100 };
async function signIn(owner = A, places: typeof place[] = [], enabled = true) {
  await account.activateMobileAccount(owner);
  await runtime.bindLocationCaptureOwner(owner);
  await runtime.configureLocationIntelligence(bootstrap(owner, places));
  if (enabled) await geofence.setLocationLearningEnabled(true, places);
}
async function settle() { await runtime.withLocationCaptureLifecycle(async () => undefined); }
async function signOut(reason: "logout" | "signed_out" = "signed_out") {
  if (reason === "logout") await runtime.endLocationCaptureOwnership(reason, await account.readActiveMobileAccount() ?? undefined);
  else (await import("../mobileSessionTransition")).publishMobileSignedOut();
  await settle();
  if (reason === "logout") await account.deactivateMobileAccount();
  await settle();
}
const pendingIds = async (owner: typeof A) => {
  const batch = await store.prepareLocationUploadBatch(owner);
  return batch ? JSON.parse(batch.body_json).evidence.map((e: {clientEvidenceId: string}) => e.clientEvidenceId) : [];
};
function visit(id: string, arrival: number, departure: number) {
  return { id, kind: "visit", occurredAt: new Date(arrival).toISOString(), endedAt: new Date(departure).toISOString(),
    latitude: 51.5, longitude: -0.1, horizontalAccuracyMeters: 40, metadata: { visitDepartureOpen: "false" } };
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

describe("Location capture after a device time-zone change", () => {
  it("uses the new zone without rewriting queued evidence or losing an in-flight reading", async () => {
    const original = Intl.DateTimeFormat.prototype.resolvedOptions;
    let timeZone = "Europe/London";
    const options = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...original.call(this), timeZone };
    });
    try {
      await signIn();
      const before = await store.captureLocationOwnership();
      await learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
      const queued = rows()[0];

      vi.setSystemTime(T0 + 60_000);
      timeZone = "America/New_York";
      await runtime.syncLocationIntelligenceOnForeground();
      const after = await store.captureLocationOwnership();
      expect(after.context?.timeZone).toBe(timeZone);
      expect(after.binding?.id).toBe(before.binding?.id);
      expect(await store.persistLocationEvidence([
        store.evidenceFromExpoLocation(fix(T0 + 2_000), before.context!)
      ], before)).toMatchObject({ insertedCount: 1, rejectedCount: 0 });
      await learningTask()({ data: { locations: [fix(T0 + 61_000)] }, error: null });

      const originalBatch = (await store.prepareLocationUploadBatch(A))!;
      expect(JSON.parse(originalBatch.body_json)).toMatchObject({
        timeZone: "Europe/London",
        evidence: [
          { clientEvidenceId: queued.id, occurredAt: queued.t, timeZone: "Europe/London" },
          { occurredAt: new Date(T0 + 2_000).toISOString(), timeZone: "Europe/London" }
        ]
      });
      const newBatch = (await store.prepareLocationUploadBatch(A, { excludeBatchIds: [originalBatch.client_batch_id] }))!;
      expect(JSON.parse(newBatch.body_json)).toMatchObject({
        timeZone,
        evidence: [{ occurredAt: new Date(T0 + 61_000).toISOString(), timeZone }]
      });
      expect((await store.prepareLocationUploadBatch(A, { excludeBatchIds: [newBatch.client_batch_id] }))?.body_json)
        .toBe(originalBatch.body_json);
    } finally {
      options.mockRestore();
    }
  });
});

describe("Location capture ownership — real SQLite and lifecycle", () => {
  it("S1 explicit logout stops all sources and never adopts signed-out Expo/native observations", async () => {
    await signIn();
    await learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
    await signOut("logout");
    expect(rows()).toEqual([]);
    expect(h.nativeCalls).toEqual(expect.arrayContaining(["expo:stopLocationUpdates", "expo:stopGeofencing", "stopMonitoring", "clearAllSignals"]));
    await learningTask()({ data: { locations: [fix(T0 + 60_000)] }, error: null });
    h.nativeSignals.push(visit("signed-out-visit", T0 + 60_000, T0 + 120_000));
    await runtime.drainNativeLocationSignalsInBatches();
    expect(h.nativeSignals).toEqual([]);
    vi.setSystemTime(T0 + 180_000);
    await signIn(B);
    expect(rows()).toEqual([]);
    expect(await pendingIds(B)).toEqual([]);
  });

  it("S2 headless authoritative sign-out retains only accepted A evidence and B cannot read/upload it", async () => {
    await signIn();
    await learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
    const accepted = rows()[0].id;
    await signOut();
    expect(await account.readActiveMobileAccount()).toBeNull();
    await learningTask()({ data: { locations: [fix(T0 + 60_000)] }, error: null });
    vi.setSystemTime(T0 + 180_000);
    await account.activateMobileAccount(B); // no Dashboard/bootstrap
    await settle();
    await learningTask()({ data: { locations: [fix(T0 + 120_000)] }, error: null });
    expect(rows()).toEqual([expect.objectContaining({ id: accepted, k: key(A) })]);
    expect(await pendingIds(A)).toEqual([]);
    expect(await pendingIds(B)).toEqual([]);
    expect((await store.getLocationStoreDiagnostics()).pendingEvidenceCount).toBe(0);
    await signOut();
    vi.setSystemTime(T0 + 240_000);
    await signIn(A);
    expect(await pendingIds(A)).toEqual([accepted]); // admission cutoff is not retroactive
  });

  it("S3 rejects pre-binding, completed and straddling Visits and admits only eligible members of mixed batches", async () => {
    await signIn();
    vi.setSystemTime(T0 + 180_000);
    await signIn(B);
    await learningTask()({ data: { locations: [fix(T0 - 600_000), fix(T0 - 300_000), fix(T0 + 181_000)] }, error: null });
    h.nativeSignals.push(visit("a-visit", T0 - 900_000, T0 - 60_000), visit("straddle", T0 + 120_000, T0 + 240_000));
    await runtime.drainNativeLocationSignalsInBatches();
    expect(rows()).toEqual([expect.objectContaining({ k: key(B), t: new Date(T0 + 181_000).toISOString() })]);
    expect(h.nativeSignals).toEqual([]);
    expect((await store.getLocationStoreDiagnostics()).captureRejectedEvidenceCounts.before_binding).toBe(4);
  });

  it("S4 rejects A's stale geofence registration and foreign catalogue IDs after B binds", async () => {
    await signIn(A, [place]);
    const aBinding = (await store.readLocationCaptureBinding())!;
    await signIn(B);
    await geofenceTask()({ data: { eventType: 1, region: { identifier: `${aBinding.id}:${A_PLACE}`, latitude: 51.5, longitude: -0.1, radius: 100 } }, error: null });
    expect(rows()).toEqual([]);
    expect((await store.getLocationStoreDiagnostics()).captureRejectedEvidenceCounts.foreign_place).toBe(1);
    expect(h.nativeCalls).toContain("expo:stopGeofencing");
  });

  it("S5 offline/locked-Keychain capture and cold headless restart preserve the same binding", async () => {
    await signIn();
    const before = await store.readLocationCaptureBinding();
    const secure = await import("expo-secure-store");
    vi.mocked(secure.getItemAsync).mockRejectedValueOnce(new Error("Keychain unavailable"));
    await learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
    expect(rows()).toHaveLength(1);
    vi.mocked(secure.getItemAsync).mockReset().mockImplementation(async k => h.secure.get(k) ?? null);
    vi.resetModules(); h.tasks.clear();
    geofence = await import("../geofence");
    account = await import("../mobileAccount");
    store = await import("./store"); runtime = await import("./runtime");
    await learningTask()({ data: { locations: [fix(T0 + 30_000, -0.11)] }, error: null });
    expect(rows().map(r => r.k)).toEqual([key(A), key(A)]);
    expect(await store.readLocationCaptureBinding()).toEqual(before);
    expect(db.prepare("select count(*) n from location_evidence_journal where upload_state in ('pending','batched')").get()!.n).toBe(2);
  });

  it("S6 B inherits neither consent nor place caches; A restores only A's consent", async () => {
    await signIn(A, [place]);
    expect((await geofence.getLocationVisitDiagnostics()).monitoredPlaceNames).toEqual([place.name]);
    await signOut("logout");
    expect((await geofence.getLocationVisitDiagnostics()).monitoredPlaceNames ?? []).toEqual([]);
    await signIn(B, [], false);
    h.nativeCalls.length = 0;
    await geofence.refreshGeofencesForPlaces([]);
    expect(await geofence.getLocationLearningEnabled()).toBe(false);
    expect(h.nativeCalls).not.toContain("expo:startLocationUpdates");
    expect((await geofence.getLocationVisitDiagnostics()).monitoredPlaceNames ?? []).toEqual([]);
    await signOut(); await signIn(A, [], false);
    expect(await geofence.getLocationLearningEnabled()).toBe(true);
  });

  it("A -> B -> A rejects an A-lifetime snapshot even though owner IDs match again", async () => {
    await signIn();
    const capture = await store.captureLocationOwnership();
    const evidence = store.evidenceFromExpoLocation(fix(T0 + 1_000), capture.context!);
    await account.activateMobileAccount(B);
    await account.activateMobileAccount(A);
    await settle();
    const binding = await store.readLocationCaptureBinding();
    h.nativeCalls.length = 0;
    expect(await runtime.bindLocationCaptureOwner(A, capture.revision)).toBe(false);
    expect(await store.readLocationCaptureBinding()).toEqual(binding);
    expect(h.nativeCalls).toEqual([]);
    expect((await store.readLocationCaptureBinding())!.id).not.toBe(capture.binding!.id);
    expect(await store.persistLocationEvidence([evidence], capture)).toMatchObject({ insertedCount: 0, rejectedCount: 1 });
    expect(rows()).toEqual([]);
  });

  it("rolls back callback inserts if the account changes inside the SQLite transaction", async () => {
    await signIn();
    const blocked = deferred(), entered = deferred();
    h.beforeInsert = async () => { entered.resolve(); await blocked.promise; };
    const callback = learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
    await entered.promise;
    await account.activateMobileAccount(B);
    blocked.resolve(); await callback; h.beforeInsert = null;
    await settle();
    expect(rows()).toEqual([]);
    expect((await store.getLocationStoreDiagnostics()).captureRejectedEvidenceCounts.stale_epoch).toBe(1);
  });

  it("fences a native drain and its clear while replacement monitoring waits", async () => {
    await signIn();
    const blocked = deferred(), entered = deferred();
    h.drain.mockImplementationOnce(async () => { entered.resolve(); await blocked.promise; return [visit("late-a", T0, T0 + 30_000)]; });
    const drain = runtime.drainNativeLocationSignalsInBatches();
    await entered.promise;
    await account.activateMobileAccount(B);
    const bindB = runtime.bindLocationCaptureOwner(B);
    blocked.resolve(); await drain; await bindB;
    expect(rows()).toEqual([]);
    expect(h.nativeCalls).toContain("clearSignals:1");
    expect((await store.readLocationCaptureBinding())!.accountKey).toBe(key(B));
  });

  it("serialises awaited A teardown before B start, and stale explicit A cleanup cannot affect B", async () => {
    await signIn();
    const blocked = deferred(), entered = deferred();
    h.stopExpo.mockImplementationOnce(async () => { entered.resolve(); await blocked.promise; });
    const endA = runtime.endLocationCaptureOwnership("signed_out", A);
    await entered.promise;
    await account.activateMobileAccount(B);
    const b = runtime.bindLocationCaptureOwner(B);
    blocked.resolve(); await endA; await b;
    await runtime.configureLocationIntelligence(bootstrap(B));
    await geofence.setLocationLearningEnabled(true);
    const binding = await store.readLocationCaptureBinding();
    await runtime.endLocationCaptureOwnership("logout", A);
    expect(await store.readLocationCaptureBinding()).toEqual(binding);
    expect(await geofence.getLocationLearningEnabled()).toBe(true);
  });

  it("same-owner activation, bootstrap and refresh keep the admission cutoff", async () => {
    await signIn(A, [place]);
    const before = await store.readLocationCaptureBinding();
    vi.setSystemTime(T0 + 180_000);
    await account.activateMobileAccount(A); await runtime.bindLocationCaptureOwner(A);
    await runtime.configureLocationIntelligence(bootstrap(A, [place]));
    await learningTask()({ data: { locations: [fix(T0 + 60_000)] }, error: null });
    expect(await store.readLocationCaptureBinding()).toEqual(before);
    expect(rows()).toHaveLength(1);
  });

  it("opt-out invalidates callbacks and region registrations; re-enable starts a new lifetime", async () => {
    await signIn(A, [place]);
    const capture = await store.captureLocationOwnership();
    await geofence.setLocationLearningEnabled(false);
    await learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
    vi.setSystemTime(T0 + 180_000);
    await runtime.configureLocationIntelligence(bootstrap(A, [place]));
    await geofence.setLocationLearningEnabled(true, [place]);
    await geofenceTask()({ data: { eventType: 1, region: { identifier: `${capture.binding!.id}:${A_PLACE}`, latitude: 51.5, longitude: -0.1, radius: 100 } }, error: null });
    expect(rows()).toEqual([]);
    expect((await store.getLocationStoreDiagnostics()).captureRejectedEvidenceCounts.stale_epoch).toBe(1);
  });

  it("ends admission despite OS stop failures and records only a safe count", async () => {
    await signIn();
    h.stopExpo.mockRejectedValueOnce(new Error("synthetic stop failure"));
    await runtime.endLocationCaptureOwnership("signed_out", A);
    expect(await store.readLocationCaptureBinding()).toBeNull();
    expect((await store.getLocationStoreDiagnostics()).captureCleanupFailureCount).toBe(1);
  });

  it("validates sample timestamps without replacing them with callback time", async () => {
    await signIn();
    await learningTask()({ data: { locations: [fix(NaN), fix(T0 - 1_000), fix(T0 + 1_000)] }, error: null });
    expect(rows().map(r => r.t)).toEqual([new Date(T0 + 1_000).toISOString()]);
    expect((await store.getLocationStoreDiagnostics()).captureRejectedEvidenceCounts).toMatchObject({ invalid_timestamp: 1, before_binding: 1 });
  });

  it("migrates legacy consent only with a demonstrable matching owner and drops ambiguity", async () => {
    await signIn(A, [], false);
    h.asyncStore.set("dayframe.location.learning.enabled.v1", "true");
    await geofence.migrateLegacyLocationOptIn(A);
    expect(await geofence.getLocationLearningEnabled()).toBe(true);
    expect(h.asyncStore.has("dayframe.location.learning.enabled.v1")).toBe(false);
    await signOut();
    h.asyncStore.set("dayframe.location.learning.enabled.v1", "true");
    await account.activateMobileAccount(B); await settle();
    expect(await geofence.getLocationLearningEnabled()).toBe(false);
    expect(h.asyncStore.has("dayframe.location.learning.enabled.v1")).toBe(false);
  });

  it("purges legacy unbound rows on upgrade/restart idempotently without relabelling", async () => {
    await signIn();
    const capture = await store.captureLocationOwnership();
    const evidence = store.evidenceFromExpoLocation(fix(T0 + 1_000), capture.context!);
    db.prepare("insert into location_evidence_journal values(?,?,?,?,?,'pending',null,?)").run("legacy", "unbound", evidence.occurredAt, "2099-01-01T00:00:00Z", JSON.stringify(evidence), evidence.occurredAt);
    vi.resetModules(); store = await import("./store");
    expect((await store.getLocationStoreDiagnostics()).legacyUnboundDeletedCount).toBe(1);
    expect(rows()).toEqual([]);
    vi.resetModules(); store = await import("./store");
    expect((await store.getLocationStoreDiagnostics()).legacyUnboundDeletedCount).toBe(1);
  });
  it("a delayed signed-out self-heal cannot invalidate a newer B activation", async () => {
    await signIn(); await signOut();
    const signedOut = await store.captureLocationOwnership();
    await account.activateMobileAccount(B);
    const revision = store.locationCaptureRevision();
    await runtime.stopUnownedLocationCapture(signedOut); await settle();
    expect(store.locationCaptureRevision()).toBe(revision);
    expect((await store.readLocationCaptureBinding())!.accountKey).toBe(key(B));
  });

  it("opt-out/re-enable restores the owner's catalogue without waiting for bootstrap", async () => {
    await signIn(A, [place]);
    const before = await store.readLocationCaptureBinding();
    await geofence.setLocationLearningEnabled(false, [place], A);
    vi.setSystemTime(T0 + 180_000);
    await geofence.setLocationLearningEnabled(true, [place], A);
    const after = (await store.readLocationCaptureBinding())!;
    expect(after.id).not.toBe(before!.id);
    await geofenceTask()({ data: { eventType: 1, region: { identifier: `${after.id}:${A_PLACE}`, latitude: 51.5, longitude: -0.1, radius: 100 } }, error: null });
    expect(rows()).toEqual([expect.objectContaining({k:key(A),p:A_PLACE})]);
  });

  it("stale A catalogue refresh or consent requests cannot clear or overwrite B places", async () => {
    await signIn(A, [place]);
    const bPlace = {...place,id:"b0000000-0000-4000-8000-00000000b1ce",name:"Synthetic B place"};
    await signIn(B, [bPlace]);
    const before = await store.readLocationCaptureBinding();
    h.nativeCalls.length = 0;
    await geofence.refreshGeofencesForPlaces([place], A);
    await geofence.setLocationLearningEnabled(false, [place], A);
    expect(await store.readLocationCaptureBinding()).toEqual(before);
    expect(await geofence.getLocationLearningEnabled()).toBe(true);
    expect((await geofence.getLocationVisitDiagnostics()).monitoredPlaceNames).toEqual([bPlace.name]);
    expect(h.nativeCalls).not.toContain("expo:stopGeofencing");
  });

  it("legacy owner upgrade retains owned rows, creates a current cutoff, and never reassigns unbound rows", async () => {
    await signIn();
    await learningTask()({data:{locations:[fix(T0+1_000)]},error:null});
    const accepted=rows()[0].id;
    db.prepare("delete from location_store_metadata where key='capture_binding_v1'").run();
    for (const k of [...h.asyncStore.keys()]) if (k.startsWith("dayframe.location.learning.enabled.v1:account:")) h.asyncStore.delete(k);
    h.asyncStore.set("dayframe.location.learning.enabled.v1","true");
    vi.setSystemTime(T0+180_000);
    vi.resetModules(); h.tasks.clear();
    geofence=await import("../geofence"); account=await import("../mobileAccount");
    store=await import("./store"); runtime=await import("./runtime");
    await runtime.bindLocationCaptureOwner((await account.readActiveMobileAccount())!);
    expect(await geofence.getLocationLearningEnabled()).toBe(true);
    expect((await store.readLocationCaptureBinding())!.boundAt).toBe(new Date(T0+180_000).toISOString());
    await learningTask()({data:{locations:[fix(T0+120_000),fix(T0+181_000)]},error:null});
    expect(rows().map(r=>r.id)).toContain(accepted);
    expect(rows()).toHaveLength(2);
    expect(await pendingIds(A)).toContain(accepted);
  });

  it("a delayed A diagnostics read cannot commit its error or places into B's cache", async () => {
    await signIn(A, [place]);
    const asyncStorage = (await import("@react-native-async-storage/async-storage")).default;
    const read = vi.mocked(asyncStorage.getItem);
    const previousRead = read.getMockImplementation()!;
    const entered = deferred(), blocked = deferred();
    let pause = true;
    read.mockImplementation(async storageKey => {
      if (pause && storageKey.startsWith("dayframe.location.diagnostics.v1:account:")) {
        pause = false;
        entered.resolve();
        await blocked.promise;
      }
      return h.asyncStore.get(storageKey) ?? null;
    });
    const callback = learningTask()({ data: { locations: [] }, error: new Error("synthetic A error") });
    await entered.promise;
    const bPlace = { ...place, id: "b0000000-0000-4000-8000-00000000b1ce", name: "Synthetic B place" };
    await signIn(B, [bPlace]);
    const before = await geofence.getLocationVisitDiagnostics();
    blocked.resolve();
    await callback;
    expect(await geofence.getLocationVisitDiagnostics()).toEqual(before);
    expect(before.monitoredPlaceNames).toEqual([bPlace.name]);
    read.mockImplementation(previousRead);
  });

  it("pins deprecated V1 event callbacks and caches while a place-enter awaits", async () => {
    await signIn(A,[place]);
    await runtime.configureLocationIntelligence({...bootstrap(A,[place]),locationRolloutMode:"v1"} as never);
    const binding=(await store.readLocationCaptureBinding())!;
    const expo=await import("expo-location"); const blocked=deferred(), entered=deferred();
    vi.mocked(expo.getLastKnownPositionAsync).mockImplementationOnce(async()=>{entered.resolve();await blocked.promise;return null;});
    const callback=geofenceTask()({data:{eventType:1,region:{identifier:`${binding.id}:${A_PLACE}`,latitude:51.5,longitude:-0.1,radius:100}},error:null});
    await entered.promise;await account.activateMobileAccount(B);
    blocked.resolve();await callback;await settle();
    expect(rows()).toEqual([]);
    expect((await geofence.getLocationVisitDiagnostics()).monitoredPlaceNames??[]).toEqual([]);
    expect((await import("../api")).enqueueEvent).not.toHaveBeenCalled();
  });

  it("discards malformed native source times before clearing their IDs, without synthesising Visits", async () => {
    await signIn();
    h.nativeSignals.push({...visit("invalid-visit",T0,T0+10_000),occurredAt:"invalid"},visit("valid-visit",T0+1_000,T0+10_000));
    await runtime.drainNativeLocationSignalsInBatches();
    expect(rows()).toEqual([expect.objectContaining({id:"valid-visit",k:key(A)})]);
    expect(h.nativeSignals).toEqual([]);
    expect((await store.getLocationStoreDiagnostics()).captureRejectedEvidenceCounts.invalid_evidence).toBe(1);
  });

  it("retains A's accepted work on invalidation and applies existing raw journal retention", async () => {
    await signIn();await learningTask()({data:{locations:[fix(T0+1_000)]},error:null});
    await store.prepareLocationUploadBatch(A);await signOut();
    expect(rows()).toHaveLength(1);
    vi.setSystemTime(T0+8*86_400_000);
    await store.applyLocationRetention();
    expect(rows()).toEqual([]);
  });

  it("suspends admission immediately while teardown waits behind an old native drain", async () => {
    await signIn();
    const entered=deferred(),blocked=deferred();
    h.drain.mockImplementationOnce(async()=>{entered.resolve();await blocked.promise;return [];});
    const drain=runtime.drainNativeLocationSignalsInBatches();await entered.promise;
    const end=runtime.endLocationCaptureOwnership("opt_out",A);
    const callback=learningTask()({data:{locations:[fix(T0+1_000)]},error:null});
    blocked.resolve();await drain;await end;await callback;
    expect(rows()).toEqual([]);
    expect(await geofence.getLocationLearningEnabled()).toBe(false);
  });

  it("hydrates a matching legacy owner and consent on first headless callback without Keychain", async () => {
    await signIn(A,[place]);
    await learningTask()({data:{locations:[fix(T0+1_000)]},error:null});
    const accepted=rows()[0].id;
    db.prepare("delete from location_store_metadata where key='capture_binding_v1'").run();
    for(const k of [...h.asyncStore.keys()]) if(k.startsWith("dayframe.location.learning.enabled.v1:account:")) h.asyncStore.delete(k);
    h.asyncStore.set("dayframe.location.learning.enabled.v1","true");
    vi.setSystemTime(T0+180_000);vi.resetModules();h.tasks.clear();
    geofence=await import("../geofence");account=await import("../mobileAccount");store=await import("./store");runtime=await import("./runtime");
    const secure=await import("expo-secure-store");vi.mocked(secure.getItemAsync).mockClear().mockRejectedValue(new Error("Keychain unavailable"));
    h.nativeCalls.length=0;
    await learningTask()({data:{locations:[fix(T0+120_000),fix(T0+181_000)]},error:null});
    expect(secure.getItemAsync).not.toHaveBeenCalled();
    expect(await geofence.getLocationLearningEnabled()).toBe(true);
    expect((await store.readLocationCaptureBinding())!.boundAt).toBe(new Date(T0+180_000).toISOString());
    expect(rows()).toHaveLength(2);expect(rows().map(r=>r.id)).toContain(accepted);
    expect(h.nativeCalls).toContain("expo:startLocationUpdates");expect(h.nativeCalls).toContain("startMonitoring");
    vi.mocked(secure.getItemAsync).mockReset().mockImplementation(async k=>h.secure.get(k)??null);
  });

});

describe("PR 213 consent and semantic cutover regressions", () => {
  it("configure-then-refresh cannot restart capture when Settings opts out during the actual native drain (P1b)", async () => {
    await signIn(A, [place]);
    const entered = deferred(), blocked = deferred();
    h.drain.mockImplementationOnce(async () => { entered.resolve(); await blocked.promise; return []; });
    const dashboard = (async () => {
      await runtime.configureLocationIntelligence(bootstrap(A, [place]));
      return geofence.refreshGeofencesForPlaces([place], A);
    })();
    await entered.promise;
    const revision = store.locationCaptureRevision();
    const optOut = geofence.setLocationLearningEnabled(false, [place], A);
    for (let i = 0; i < 200 && store.locationCaptureRevision() === revision; i++) await Promise.resolve();
    expect(store.locationCaptureRevision()).toBeGreaterThan(revision);
    h.nativeCalls.length = 0;
    blocked.resolve();
    await dashboard; await optOut; await settle();
    const binding = (await store.readLocationCaptureBinding())!;
    expect(binding.enabled).toBe(false);
    expect(await geofence.getLocationLearningEnabled()).toBe(false);
    expect(h.nativeCalls.filter(c => c.startsWith("expo:start") || c === "startMonitoring")).toEqual([]);
    await geofenceTask()({ data: { eventType: 1, region: { identifier: `${binding.id}:${A_PLACE}` } }, error: null });
    await learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
    h.nativeSignals.push(visit("opted-out", T0 + 1_000, T0 + 30_000));
    await runtime.drainNativeLocationSignalsInBatches();
    await runtime.configureLocationIntelligence(bootstrap(A, [place]));
    expect((await store.readLocationCaptureBinding())!.enabled).toBe(false);
    expect(rows()).toEqual([]);
    vi.setSystemTime(T0 + 60_000);
    await geofence.setLocationLearningEnabled(true, [place], A);
    await learningTask()({ data: { locations: [fix(T0 + 61_000)] }, error: null });
    expect(rows()).toHaveLength(1);
  });

  it("an already queued enabled catalogue snapshot cannot recreate a disabled binding (P1)", async () => {
    await signIn(A, [place]);
    const blocked = deferred(), entered = deferred();
    const lane = runtime.withLocationCaptureLifecycle(async () => { entered.resolve(); await blocked.promise; });
    await entered.promise;
    const optOut = geofence.setLocationLearningEnabled(false, [place], A);
    for (let i = 0; i < 100; i++) await Promise.resolve();
    const refresh = geofence.refreshGeofencesForPlaces([place], A);
    h.nativeCalls.length = 0;
    blocked.resolve(); await lane; await optOut; await refresh;
    expect((await store.readLocationCaptureBinding())!.enabled).toBe(false);
    expect(h.nativeCalls.filter(c => c.startsWith("expo:start") || c === "startMonitoring")).toEqual([]);
  });

  it("local scoped consent is required at task/start and SQLite commit boundaries even with an enabled snapshot", async () => {
    await signIn(A, [place]);
    const capture = await store.captureLocationOwnership();
    const evidence = store.evidenceFromExpoLocation(fix(T0 + 1_000), capture.context!);
    await geofence.writeLocationLearningPreference(A, false);
    h.nativeCalls.length = 0;
    await geofenceTask()({ data: { eventType: 1, region: { identifier: `${capture.binding!.id}:${A_PLACE}` } }, error: null });
    await geofence.startGeofences([place], A);
    await geofence.startLocationLearning([place]);
    await runtime.withLocationCaptureLifecycle(() => runtime.startNativeLocationIntelligence());
    expect(await store.persistLocationEvidence([evidence], capture)).toMatchObject({ insertedCount: 0, rejectedCount: 1 });
    expect(rows()).toEqual([]);
    expect(h.nativeCalls.filter(c => c.startsWith("expo:start") || c === "startMonitoring")).toEqual([]);
    await geofence.writeLocationLearningPreference(A, true);
    h.beforeInsert = () => geofence.writeLocationLearningPreference(A, false);
    expect(await store.persistLocationEvidence([evidence], capture)).toMatchObject({ insertedCount: 0, rejectedCount: 1 });
    h.beforeInsert = null;
    expect(rows()).toEqual([]); // consent loss inside the real transaction rolls it back
  });

  it("opt-out leaves accepted work observable/uploadable without a bootstrap (P20)", async () => {
    await signIn();
    await learningTask()({ data: { locations: [fix(T0 + 1_000)] }, error: null });
    const accepted = rows()[0].id;
    await geofence.setLocationLearningEnabled(false);
    expect((await store.getLocationStoreDiagnostics()).pendingEvidenceCount).toBe(1);
    expect(await pendingIds(A)).toEqual([accepted]);
    expect((await store.readLocationCaptureBinding())!.enabled).toBe(false);
  });

  it("activation before cold account hydration preserves the persisted same-owner binding and native journal (N1)", async () => {
    await signIn(A, [place]);
    const before = await store.readLocationCaptureBinding();
    h.nativeSignals.push(visit("retained-native", T0 + 1_000, T0 + 30_000));
    vi.setSystemTime(T0 + 60_000); vi.resetModules(); h.tasks.clear();
    geofence = await import("../geofence"); account = await import("../mobileAccount");
    store = await import("./store"); runtime = await import("./runtime");
    h.nativeCalls.length = 0;
    await account.activateMobileAccount(A); // deliberately before readActiveMobileAccount
    await settle();
    expect(await store.readLocationCaptureBinding()).toEqual(before);
    expect(h.nativeSignals).toHaveLength(1);
    expect(h.nativeCalls).not.toContain("clearAllSignals");
    await runtime.drainNativeLocationSignalsInBatches();
    expect(rows()).toHaveLength(1);
  });

  it("a cancelled old A logout cannot leave the newer same-owner capture suspended (P6)", async () => {
    await signIn();
    const before = await store.captureLocationOwnership();
    const blocked = deferred(), entered = deferred();
    const lane = runtime.withLocationCaptureLifecycle(async () => { entered.resolve(); await blocked.promise; });
    await entered.promise;
    let current = true;
    const end = runtime.endLocationCaptureOwnership("logout", A, () => current);
    current = false;
    blocked.resolve(); await lane; await end;
    vi.setSystemTime(T0 + 60_000);
    await account.activateMobileAccount(A);
    expect(await runtime.bindLocationCaptureOwner(A)).toBe(true);
    const after = await store.captureLocationOwnership();
    expect(after.binding!.id).not.toBe(before.binding!.id);
    expect(store.isLocationCaptureSnapshotCurrent(after)).toBe(true);
    expect(await store.persistLocationEvidence([store.evidenceFromExpoLocation(fix(T0 + 1_000), before.context!)], before)).toMatchObject({ insertedCount: 0 });
    await learningTask()({ data: { locations: [fix(T0 + 61_000)] }, error: null });
    expect(rows()).toHaveLength(1);
  });

  async function semanticBacklog() {
    const otherPlace = { ...place, id: "a0000000-0000-4000-8000-00000000a2ce", name: "Synthetic second place", longitude: -0.12 };
    await signIn(A, [place, otherPlace]);
    vi.setSystemTime(T0 + 600_000);
    h.nativeSignals.push(visit("shadow-visit", T0 + 1_000, T0 + 540_000));
    await runtime.drainNativeLocationSignalsInBatches();
    vi.setSystemTime(T0 + 1_200_000);
    await runtime.configureLocationIntelligence({ ...bootstrap(A, [place, otherPlace]), locationRolloutMode: "v2_review" });
    const ack = new Date(T0 + 1_200_000).toISOString();
    vi.setSystemTime(T0 + 1_800_000);
    h.nativeSignals.push({ ...visit("review-visit", T0 + 1_260_000, T0 + 1_740_000), longitude: otherPlace.longitude });
    await runtime.drainNativeLocationSignalsInBatches();
    await store.processPendingLocationEvidence(new Date(T0 + 2_350_000).toISOString());
    const segments = await store.readLocationSegments();
    const shadow = segments.find(s => s.evidenceIds.includes("shadow-visit"))!;
    const eligible = segments.find(s => s.evidenceIds.includes("review-visit"))!;
    expect(shadow).toBeDefined(); expect(eligible).toBeDefined();
    expect(eligible.status).toBe("finalised");
    expect(eligible.startedAt).toBe(new Date(T0 + 1_260_000).toISOString());
    return { ack, shadow, eligible };
  }
  it.each(["invalidation", "opt-out", "legacy upgrade"] as const)("generated upload values preserve semantic eligibility across %s, without reopening capture (P4/P4b/P23)", async transition => {
    const { ack, shadow, eligible } = await semanticBacklog();
    const before = await store.captureLocationOwnership();
    vi.setSystemTime(T0 + 2_400_000);
    if (transition === "invalidation") {
      await signOut();
      await account.activateMobileAccount(A);
      await runtime.bindLocationCaptureOwner(A);
    } else if (transition === "opt-out") {
      await geofence.setLocationLearningEnabled(false, [place], A);
      await geofence.setLocationLearningEnabled(true, [place], A);
    } else {
      db.exec("delete from location_store_metadata where key='capture_binding_v1' or key like 'semantic_eligibility:%'");
      vi.resetModules(); h.tasks.clear();
      geofence = await import("../geofence"); account = await import("../mobileAccount");
      store = await import("./store"); runtime = await import("./runtime");
      await runtime.bindLocationCaptureOwner((await account.readActiveMobileAccount())!);
    }
    await runtime.configureLocationIntelligence({ ...bootstrap(A, [place]), locationRolloutMode: "v2_review" });
    const after = await store.captureLocationOwnership();
    expect(after.binding!.id).not.toBe(before.binding!.id);
    expect(Date.parse(after.binding!.boundAt)).toBe(T0 + 2_400_000);
    await learningTask()({ data: { locations: [fix(T0 + 2_000_000)] }, error: null });
    expect(rows().some(r => r.t === new Date(T0 + 2_000_000).toISOString())).toBe(false);
    const batch = await store.prepareLocationUploadBatch(A);
    const body = JSON.parse(batch!.body_json);
    expect(body.semanticModeAcknowledgedAt).toBe(ack);
    expect(body.evidence.map((e: { clientEvidenceId: string }) => e.clientEvidenceId)).toContain("review-visit");
    const decision = decideLocationRollout("v2_review", body.rolloutMode, body.semanticModeAcknowledgedAt);
    expect(decision.emitV2ReviewItems).toBe(true);
    expect(segmentStartedAfterSemanticCutover(eligible.startedAt, decision.semanticCutoverAt!)).toBe(true);
    expect(segmentStartedAfterSemanticCutover(shadow.startedAt, decision.semanticCutoverAt!)).toBe(false);
    expect(decideLocationRollout("v2_shadow", body.rolloutMode, body.semanticModeAcknowledgedAt).emitV2ReviewItems).toBe(false);
  });

  async function generatedBody(owner: typeof A, occurredAt: number) {
    await learningTask()({ data: { locations: [fix(occurredAt)] }, error: null });
    const batch = await store.prepareLocationUploadBatch(owner);
    return JSON.parse(batch!.body_json);
  }

  it("semantic acknowledgements isolate A/B and explicit logout resets A's cutover", async () => {
    const { ack, eligible } = await semanticBacklog();
    vi.setSystemTime(T0 + 2_400_000);
    await account.activateMobileAccount(B); await runtime.bindLocationCaptureOwner(B);
    await runtime.configureLocationIntelligence({ ...bootstrap(B), locationRolloutMode: "v2_review" });
    await geofence.setLocationLearningEnabled(true);
    const b = await generatedBody(B, T0 + 2_401_000);
    expect(b.semanticModeAcknowledgedAt).toBe(new Date(T0 + 2_400_000).toISOString());
    expect(b.semanticModeAcknowledgedAt).not.toBe(ack);
    await signOut("logout");
    vi.setSystemTime(T0 + 3_000_000);
    await account.activateMobileAccount(A); await runtime.bindLocationCaptureOwner(A);
    await runtime.configureLocationIntelligence({ ...bootstrap(A, [place]), locationRolloutMode: "v2_review" });
    expect((await generatedBody(A, T0 + 3_001_000)).semanticModeAcknowledgedAt).toBe(ack);
    await signOut("logout");
    vi.setSystemTime(T0 + 3_600_000);
    await account.activateMobileAccount(A); await runtime.bindLocationCaptureOwner(A);
    await runtime.configureLocationIntelligence({ ...bootstrap(A, [place]), locationRolloutMode: "v2_review" });
    const fresh = await generatedBody(A, T0 + 3_601_000);
    expect(fresh.semanticModeAcknowledgedAt).toBe(new Date(T0 + 3_600_000).toISOString());
    expect(fresh.evidence.map((e: { clientEvidenceId: string }) => e.clientEvidenceId)).not.toContain("review-visit");
    const decision = decideLocationRollout("v2_review", fresh.rolloutMode, fresh.semanticModeAcknowledgedAt);
    expect(segmentStartedAfterSemanticCutover(eligible.startedAt, decision.semanticCutoverAt!)).toBe(false);
  });

  it("real bootstrap mode transitions preserve semantic-to-semantic acknowledgement and reset after shadow", async () => {
    const { ack, eligible } = await semanticBacklog();
    vi.setSystemTime(T0 + 2_400_000);
    await runtime.configureLocationIntelligence({ ...bootstrap(A, [place]), locationRolloutMode: "v2_enabled" });
    const enabled = await generatedBody(A, T0 + 2_401_000);
    expect(enabled.rolloutMode).toBe("v2_enabled");
    expect(enabled.semanticModeAcknowledgedAt).toBe(ack);
    expect(decideLocationRollout("v2_review", enabled.rolloutMode, enabled.semanticModeAcknowledgedAt).emitV2ReviewItems).toBe(false);
    expect(decideLocationRollout("v2_enabled", enabled.rolloutMode, enabled.semanticModeAcknowledgedAt).emitV2ReviewItems).toBe(true);
    vi.setSystemTime(T0 + 3_000_000);
    await runtime.configureLocationIntelligence(bootstrap(A, [place]));
    const shadowCapture = await store.captureLocationOwnership();
    await store.persistLocationEvidence([store.evidenceFromExpoLocation(fix(T0 + 3_001_000), shadowCapture.context!)], shadowCapture);
    const shadowBatch = await store.prepareLocationUploadBatch(A, { excludeBatchIds: [enabled.clientBatchId] });
    const shadow = JSON.parse(shadowBatch!.body_json);
    expect(shadow.rolloutMode).toBe("v2_shadow"); expect(shadow.semanticModeAcknowledgedAt).toBeUndefined();
    expect(decideLocationRollout("v2_review", shadow.rolloutMode, shadow.semanticModeAcknowledgedAt).emitV2ReviewItems).toBe(false);
    vi.setSystemTime(T0 + 3_600_000);
    await runtime.configureLocationIntelligence({ ...bootstrap(A, [place]), locationRolloutMode: "v2_review" });
    const capture = await store.captureLocationOwnership();
    await store.persistLocationEvidence([store.evidenceFromExpoLocation(fix(T0 + 3_601_000), capture.context!)], capture);
    const batch = await store.prepareLocationUploadBatch(A, { excludeBatchIds: [enabled.clientBatchId, shadow.clientBatchId] });
    const review = JSON.parse(batch!.body_json);
    expect(review.semanticModeAcknowledgedAt).toBe(new Date(T0 + 3_600_000).toISOString());
    const decision = decideLocationRollout("v2_review", review.rolloutMode, review.semanticModeAcknowledgedAt);
    expect(segmentStartedAfterSemanticCutover(eligible.startedAt, decision.semanticCutoverAt!)).toBe(false);
  });

  it.each(["foreign backend", "different legacy owner"])("does not restore an acknowledgement with %s attribution", async ambiguity => {
    const { ack } = await semanticBacklog();
    db.exec("delete from location_store_metadata where key like 'semantic_eligibility:%'");
    if (ambiguity === "foreign backend") {
      const binding = (await store.readLocationCaptureBinding())!;
      db.prepare("update location_store_metadata set value=? where key='capture_binding_v1'").run(JSON.stringify({ ...binding, backend: "https://foreign.invalid" }));
    } else {
      db.exec("delete from location_store_metadata where key='capture_binding_v1'");
      db.prepare("update location_store_metadata set value=? where key='active_account'").run(key(B));
    }
    vi.setSystemTime(T0 + 2_400_000); vi.resetModules(); h.tasks.clear();
    geofence = await import("../geofence"); account = await import("../mobileAccount");
    store = await import("./store"); runtime = await import("./runtime");
    await runtime.bindLocationCaptureOwner((await account.readActiveMobileAccount())!);
    const body = await generatedBody(A, T0 + 2_401_000);
    expect(body.rolloutMode).toBe("v2_shadow"); expect(body.semanticModeAcknowledgedAt).toBeUndefined();
    expect(decideLocationRollout("v2_review", body.rolloutMode, body.semanticModeAcknowledgedAt).emitV2ReviewItems).toBe(false);
    await runtime.configureLocationIntelligence({ ...bootstrap(A, [place]), locationRolloutMode: "v2_review" });
    const value = db.prepare("select value from location_store_metadata where key='semantic_mode_acknowledged_at'").get()!.value;
    expect(value).not.toBe(ack);
    expect(value).toBe(new Date(T0 + 2_400_000).toISOString());
  });
});

describe("native signal delivery on background wakes", () => {
  it("a location-learning wake drains pending native Visits into the same owned journal", async () => {
    await signIn();
    vi.setSystemTime(T0 + 60_000);
    h.nativeSignals.push(visit("wake-visit", T0 + 10_000, T0 + 50_000));
    await learningTask()({ data: { locations: [fix(T0 + 55_000)] }, error: null });
    expect(rows().map(r => [r.id, r.k])).toEqual(expect.arrayContaining([["wake-visit", key(A)]]));
    expect(rows()).toHaveLength(2);
    expect(h.nativeSignals).toEqual([]);
  });

  it("a geofence wake drains pending native Visits after persisting the transition", async () => {
    await signIn(A, [place]);
    const binding = (await store.readLocationCaptureBinding())!;
    vi.setSystemTime(T0 + 60_000);
    h.nativeSignals.push(visit("geofence-wake-visit", T0 + 10_000, T0 + 50_000));
    await geofenceTask()({ data: { eventType: 1, region: { identifier: `${binding.id}:${A_PLACE}`, latitude: 51.5, longitude: -0.1, radius: 100 } }, error: null });
    expect(rows().map(r => r.id)).toContain("geofence-wake-visit");
    expect(rows()).toHaveLength(2);
    expect(h.nativeSignals).toEqual([]);
  });

  it("a failed native drain keeps the Expo batch and leaves the native journal for the next drain", async () => {
    await signIn();
    vi.setSystemTime(T0 + 60_000);
    h.nativeSignals.push(visit("retry-visit", T0 + 10_000, T0 + 50_000));
    h.drain.mockRejectedValueOnce(new Error("synthetic native drain failure"));
    await learningTask()({ data: { locations: [fix(T0 + 55_000)] }, error: null });
    expect(rows().map(r => r.id)).not.toContain("retry-visit");
    expect(rows()).toHaveLength(1);
    expect(h.nativeSignals).toHaveLength(1);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(rows().map(r => r.id)).toContain("retry-visit");
  });

  it("a stale wake after sign-out never drains signed-out native signals into the journal", async () => {
    await signIn();
    await signOut("logout");
    h.drain.mockClear();
    h.nativeSignals.push(visit("signed-out-wake", T0 + 10_000, T0 + 50_000));
    await learningTask()({ data: { locations: [fix(T0 + 55_000)] }, error: null });
    expect(rows()).toEqual([]);
    expect(h.drain).not.toHaveBeenCalled();
  });
});

describe("Motion & Fitness capture", () => {
  const motionRows = () => db.prepare(
    "select client_evidence_id id, account_key k, occurred_at t, json_extract(evidence_json,'$.metadata.motionActivity') a, json_extract(evidence_json,'$.latitude') lat from location_evidence_journal where json_extract(evidence_json,'$.kind') = 'motion_activity' order by occurred_at, client_evidence_id"
  ).all() as Array<{ id: string; k: string; t: string; a: string; lat: number | null }>;
  const iso = (ms: number) => new Date(ms).toISOString();

  it("a wake records activity since the binding once, as coordinate-free evidence of the owner", async () => {
    h.motionRecords = [
      { startMs: T0 - 3_600_000, activity: "stationary", confidence: "high" },
      { startMs: T0 + 60_000, activity: "walking", confidence: "high" },
      { startMs: T0 + 120_000, activity: "automotive", confidence: "high" },
      { startMs: T0 + 600_000, activity: "stationary", confidence: "high" }
    ];
    await signIn();
    vi.setSystemTime(T0 + 900_000);
    await learningTask()({ data: { locations: [fix(T0 + 890_000)] }, error: null });
    // Activity in progress at the binding began before it and is never recorded.
    expect(motionRows().map((row) => [row.t, row.a, row.k, row.lat])).toEqual([
      [iso(T0 + 60_000), "walking", key(A), null],
      [iso(T0 + 120_000), "automotive", key(A), null],
      [iso(T0 + 600_000), "stationary", key(A), null]
    ]);
    vi.setSystemTime(T0 + 1_000_000);
    await runtime.drainNativeLocationSignalsInBatches();
    // Nothing new, and coverage moved under two minutes: no continuation yet.
    expect(motionRows()).toHaveLength(3);
    // It re-reads fifteen minutes before the latest record seen (never before the binding).
    expect(h.queryActivities).toHaveBeenLastCalledWith(T0, T0 + 1_000_000, 2_000);
    expect(await pendingIds(A)).toEqual(expect.arrayContaining(motionRows().map((row) => row.id)));
  });

  it("Delete recent evidence never reads the deleted activity back from iOS", async () => {
    h.motionRecords = [
      { startMs: T0 + 60_000, activity: "walking", confidence: "high" },
      { startMs: T0 + 300_000, activity: "stationary", confidence: "high" }
    ];
    await signIn();
    vi.setSystemTime(T0 + 600_000);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(motionRows().length).toBeGreaterThan(0);
    await store.deleteRetainedLocationEvidence(A);
    expect(motionRows()).toEqual([]);
    vi.setSystemTime(T0 + 700_000);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(motionRows()).toEqual([]);
    h.motionRecords.push({ startMs: T0 + 800_000, activity: "walking", confidence: "high" });
    vi.setSystemTime(T0 + 850_000);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(motionRows().map((row) => row.t)).toEqual([iso(T0 + 800_000)]);
  });

  it("Clear history empties the native journal and refuses readings from before it", async () => {
    await signIn();
    vi.setSystemTime(T0 + 600_000);
    await learningTask()({ data: { locations: [fix(T0 + 590_000)] }, error: null });
    await runtime.deleteLocationHistoryFor(A);
    expect(await pendingIds(A)).toEqual([]);
    vi.setSystemTime(T0 + 610_000);
    await learningTask()({ data: { locations: [fix(T0 + 580_000)] }, error: null });
    expect(await pendingIds(A)).toEqual([]);
    await learningTask()({ data: { locations: [fix(T0 + 605_000)] }, error: null });
    expect(await pendingIds(A)).toHaveLength(1);
  });

  it("a Clear history answer that arrives after a newer one, or twice, deletes nothing captured since", async () => {
    await signIn();
    const first = new Date(T0 + 500_000).toISOString(), second = new Date(T0 + 600_000).toISOString();
    vi.setSystemTime(T0 + 600_000);
    expect(await runtime.deleteLocationHistoryFor(A, second)).toMatchObject({ superseded: false });
    vi.setSystemTime(T0 + 610_000);
    await learningTask()({ data: { locations: [fix(T0 + 605_000)] }, error: null });
    const kept = await pendingIds(A);
    expect(kept).toHaveLength(1);
    expect(await runtime.deleteLocationHistoryFor(A, first)).toEqual({ deletedCount: 0, superseded: true });
    expect(await runtime.deleteLocationHistoryFor(A, second)).toEqual({ deletedCount: 0, superseded: false });
    expect(await pendingIds(A)).toEqual(kept);
  });

  it("an older Clear history leaves what the native journal recorded after it", async () => {
    await signIn();
    const visit = (id: string, ms: number) => ({ id, kind: "visit", occurredAt: iso(ms), latitude: 51.5, longitude: -0.1,
      horizontalAccuracyMeters: 10, metadata: { nativeCallbackAt: iso(ms) } });
    vi.setSystemTime(T0 + 600_000);
    h.nativeSignals = Array.from({ length: 150 }, (_, index) => visit(`old-${index}`, T0 + 1_000 + index));
    // The clock was corrected backwards: what was already recorded carries later times than what comes next.
    h.nativeSignals.push(visit("ahead", T0 + 660_000));
    h.signalIds.mockImplementationOnce(async () => {
      const held = h.nativeSignals.map((signal) => signal.id);
      h.nativeSignals.push(visit("later", T0 + 599_000));
      return held;
    });
    await runtime.deleteLocationHistoryFor(A, iso(T0 + 600_000));
    expect(h.nativeSignals.map((signal) => signal.id)).toEqual(["later"]);
  });

  it("a Clear history never reports success while the native journal can't be read", async () => {
    await signIn();
    h.signalIds.mockRejectedValue(new Error("unreadable"));
    await expect(runtime.deleteLocationHistoryFor(A, iso(T0))).rejects.toThrow("could not be removed");
  });

  it("a Clear history answer that arrives after its sign-in ended deletes nothing", async () => {
    await signIn();
    vi.setSystemTime(T0 + 600_000);
    await learningTask()({ data: { locations: [fix(T0 + 590_000)] }, error: null });
    h.nativeCalls.length = 0;
    const kept = await pendingIds(A);
    expect(await runtime.deleteLocationHistoryFor(A, iso(T0 + 595_000), () => false)).toEqual({ deletedCount: 0, superseded: true });
    expect(await pendingIds(A)).toEqual(kept);
    expect(h.nativeCalls.filter((call) => call.startsWith("clear"))).toEqual([]);
  });

  it("a new sign-in knows of a clearing made elsewhere before its first reading", async () => {
    const marker = iso(T0 - 60_000);
    await account.activateMobileAccount(A);
    await runtime.bindLocationCaptureOwner(A);
    await runtime.configureLocationIntelligence({ ...bootstrap(A), locationHistoryMarker: marker });
    await geofence.setLocationLearningEnabled(true, []);
    vi.setSystemTime(T0 + 60_000);
    await learningTask()({ data: { locations: [fix(T0 + 50_000)] }, error: null });
    const batch = (await store.prepareLocationUploadBatch(A))!;
    expect(JSON.parse(batch.body_json)).toMatchObject({ historyMarker: marker, evidence: [expect.anything()] });
    // The same marker again clears nothing captured since.
    await runtime.configureLocationIntelligence({ ...bootstrap(A), locationHistoryMarker: marker });
    expect(rows()).toHaveLength(1);
  });

  it("capture that was already allowed is refused once a sign-out begins", async () => {
    await signIn();
    const capture = await store.captureLocationOwnership();
    expect(store.isLocationCaptureSnapshotCurrent(capture)).toBe(true);
    const marking = (await import("../sessionEndedMarker")).markSessionEnded();
    expect(store.isLocationCaptureSnapshotCurrent(capture)).toBe(false);
    await marking;
  });

  it("a background launch after a sign-out that never finished its teardown captures nothing until signed in again", async () => {
    await signIn();
    const marker = await import("../sessionEndedMarker");
    await marker.markSessionEnded();
    marker.resetSessionEndedForTesting(); // the next process, with this account's binding still enabled
    vi.setSystemTime(T0 + 60_000);
    await learningTask()({ data: { locations: [fix(T0 + 50_000)] }, error: null });
    h.nativeSignals = [visit("late", T0 + 10_000, T0 + 20_000)];
    await runtime.drainNativeLocationSignals();
    expect(rows()).toEqual([]);
    expect(h.nativeSignals).toEqual([]);
    expect(store.isLocationCaptureSnapshotCurrent(await store.captureLocationOwnership())).toBe(false);

    await marker.clearSessionEnded();
    await signIn(A, [], false); // Location was never turned off, so it resumes with the account
    vi.setSystemTime(T0 + 90_000);
    await learningTask()({ data: { locations: [fix(T0 + 80_000)] }, error: null });
    expect(rows()).toHaveLength(1);
  });

  it("a sign-out note that can't be read is not a sign-out", async () => {
    await signIn();
    const marker = await import("../sessionEndedMarker");
    marker.resetSessionEndedForTesting();
    const storage = (await import("@react-native-async-storage/async-storage")).default;
    const read = vi.mocked(storage.getItem).getMockImplementation()!;
    vi.mocked(storage.getItem).mockImplementation(async (key: string) => {
      if (key === "dayframe.sessionEnded.v1") throw new Error("Synthetic storage failure");
      return read(key);
    });
    expect(store.isLocationCaptureSnapshotCurrent(await store.captureLocationOwnership())).toBe(true);
    vi.mocked(storage.getItem).mockImplementation(read);
  });

  it("Clear history that finishes after an account change leaves the new account's readings", async () => {
    await signIn();
    await signOut("logout");
    await signIn(B);
    vi.setSystemTime(T0 + 600_000);
    await learningTask()({ data: { locations: [fix(T0 + 590_000)] }, error: null });
    const kept = await pendingIds(B);
    expect(kept).toHaveLength(1);
    await runtime.deleteLocationHistoryFor(A);
    expect(await pendingIds(B)).toEqual(kept);
  });

  it("a query in flight across Delete recent evidence admits nothing and keeps the newer floor", async () => {
    h.motionRecords = [
      { startMs: T0 + 60_000, activity: "walking", confidence: "high" },
      { startMs: T0 + 300_000, activity: "stationary", confidence: "high" }
    ];
    await signIn();
    vi.setSystemTime(T0 + 600_000);
    const query = h.queryActivities.getMockImplementation()!;
    h.queryActivities.mockImplementationOnce(async (...args: [number, number]) => {
      const records = await query(...args);
      await store.deleteRetainedLocationEvidence(A); // commits while the history read is in flight
      return records;
    });
    await runtime.drainNativeLocationSignalsInBatches();
    expect(motionRows()).toEqual([]);
    const stored = db.prepare("select value from location_store_metadata where key like 'motion_capture:%'").get() as { value: string };
    expect(JSON.parse(stored.value).floorMs).toBe(T0 + 600_000);
    vi.setSystemTime(T0 + 700_000);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(motionRows()).toEqual([]);
  });

  it("explicit logout removes the cursor and the next owner starts from its own binding", async () => {
    h.motionRecords = [{ startMs: T0 + 60_000, activity: "walking", confidence: "high" }];
    await signIn();
    vi.setSystemTime(T0 + 120_000);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(motionRows()).toHaveLength(1);
    await signOut("logout");
    expect(db.prepare("select key from location_store_metadata where key like 'motion_capture:%'").all()).toEqual([]);
    expect(motionRows()).toEqual([]);
    vi.setSystemTime(T0 + 300_000);
    h.motionRecords.push({ startMs: T0 + 400_000, activity: "automotive", confidence: "high" });
    await signIn(B);
    vi.setSystemTime(T0 + 450_000);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(motionRows().map((row) => [row.t, row.k])).toEqual([[iso(T0 + 400_000), key(B)]]);
  });

  it("queries nothing without Motion & Fitness permission and nothing for a signed-out wake", async () => {
    h.motionStatus = "denied";
    h.motionRecords = [{ startMs: T0 + 60_000, activity: "walking", confidence: "high" }];
    await signIn();
    vi.setSystemTime(T0 + 120_000);
    await runtime.drainNativeLocationSignalsInBatches();
    expect(h.queryActivities).not.toHaveBeenCalled();
    h.motionStatus = "authorized";
    await signOut("logout");
    await learningTask()({ data: { locations: [fix(T0 + 130_000)] }, error: null });
    expect(h.queryActivities).not.toHaveBeenCalled();
    expect(motionRows()).toEqual([]);
  });
});

describe("nearest-place geofences on task wakes (location v3 PR 16b)", () => {
  // Synthetic places on a made-up grid around (10, 20); 0.001° of latitude is about 111 m.
  const grid = Array.from({ length: 25 }, (_, index) => ({
    id: `c0000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    name: `Synthetic grid place ${index + 1}`,
    latitude: 10 + (index + 1) * 0.001,
    longitude: 20,
    radiusMeters: 100
  }));
  const at = (latitude: number, ms: number) =>
    ({ coords: { latitude, longitude: 20, accuracy: 5, altitude: 10, speed: 0, heading: 0 }, timestamp: ms });
  const registrations = () => h.nativeCalls.filter((call) => call.startsWith("expo:startGeofencing:"));
  const lastRegistration = () => registrations().at(-1)?.slice("expo:startGeofencing:".length).split(",") ?? [];
  const refreshRegion = (bindingId: string) =>
    ({ identifier: `${bindingId}:nearest-refresh`, latitude: 10.003, longitude: 20, radius: 500 });
  const lastKnown = async () => vi.mocked((await import("expo-location")).getLastKnownPositionAsync);
  async function signInNearThirdPlace() {
    await signIn(A, grid);
    // Bootstrap knew no position: today's priority order, no refresh circle yet.
    expect(lastRegistration()).toHaveLength(20);
    vi.setSystemTime(T0 + 60_000);
    await learningTask()({ data: { locations: [at(10.003, T0 + 60_000)] }, error: null });
    const binding = (await store.readLocationCaptureBinding())!;
    expect(lastRegistration()).toContain(`${binding.id}:nearest-refresh`);
    expect(lastRegistration()).not.toContain(`${binding.id}:${grid[24].id}`);
    return binding;
  }

  afterEach(async () => { (await lastKnown()).mockReset().mockImplementation(async () => null); });

  it("with twenty or fewer places, readings and Visits never re-register", async () => {
    await signIn(A, grid.slice(0, 20));
    const count = registrations().length;
    vi.setSystemTime(T0 + 60_000);
    h.nativeSignals.push({ id: "slc-small", kind: "significant_change", occurredAt: new Date(T0 + 50_000).toISOString(),
      latitude: 10.025, longitude: 20, horizontalAccuracyMeters: 300, metadata: {} });
    await learningTask()({ data: { locations: [at(10.025, T0 + 60_000)] }, error: null });
    expect(registrations()).toHaveLength(count);
    expect(lastRegistration().some((identifier) => identifier.endsWith(":nearest-refresh"))).toBe(false);
  });

  it("a reading outside the refresh circle re-picks; one inside it, or an unchanged set, does not", async () => {
    const binding = await signInNearThirdPlace();
    const count = registrations().length;
    await learningTask()({ data: { locations: [at(10.0032, T0 + 70_000)] }, error: null });
    expect(registrations()).toHaveLength(count);
    vi.setSystemTime(T0 + 120_000);
    await learningTask()({ data: { locations: [at(10.025, T0 + 120_000)] }, error: null });
    expect(registrations()).toHaveLength(count + 1);
    expect(lastRegistration()).toContain(`${binding.id}:${grid[24].id}`);
    expect(lastRegistration()).toHaveLength(20);
  });

  it("the refresh circle's enter and exit are never place evidence, and its exit re-picks from the last known position", async () => {
    const binding = await signInNearThirdPlace();
    const before = rows();
    const count = registrations().length;
    await geofenceTask()({ data: { eventType: 1, region: refreshRegion(binding.id) }, error: null });
    // No recent position: the exit keeps the watched set as it is.
    await geofenceTask()({ data: { eventType: 2, region: refreshRegion(binding.id) }, error: null });
    expect(registrations()).toHaveLength(count);
    (await lastKnown()).mockImplementation(async () => at(10.025, Date.now()) as never);
    await geofenceTask()({ data: { eventType: 2, region: refreshRegion(binding.id) }, error: null });
    expect(registrations()).toHaveLength(count + 1);
    expect(lastRegistration()).toContain(`${binding.id}:${grid[24].id}`);
    expect(rows()).toEqual(before);
    expect((await store.getLocationStoreDiagnostics()).captureRejectedEvidenceCounts.foreign_place ?? 0).toBe(0);
    expect((await import("../api")).enqueueEvent).not.toHaveBeenCalled();
  });

  it("a drained Visit or significant change re-picks the nearest places", async () => {
    const binding = await signInNearThirdPlace();
    vi.setSystemTime(T0 + 120_000);
    h.nativeSignals.push({ id: "slc-far", kind: "significant_change", occurredAt: new Date(T0 + 110_000).toISOString(),
      latitude: 10.025, longitude: 20, horizontalAccuracyMeters: 300, metadata: {} });
    await learningTask()({ data: { locations: [] }, error: null });
    expect(lastRegistration()).toContain(`${binding.id}:${grid[24].id}`);
    const count = registrations().length;
    // An open Visit where the phone already is picks the same set: nothing re-registers.
    vi.setSystemTime(T0 + 180_000);
    h.nativeSignals.push({ id: "visit-same", kind: "visit", occurredAt: new Date(T0 + 170_000).toISOString(), endedAt: null,
      latitude: 10.025, longitude: 20, horizontalAccuracyMeters: 40, metadata: { visitDepartureOpen: "true" } });
    await learningTask()({ data: { locations: [] }, error: null });
    expect(registrations()).toHaveLength(count);
  });

  it("an account switch while a re-pick waits registers nothing for the old account", async () => {
    const binding = await signInNearThirdPlace();
    const entered = deferred(), blocked = deferred();
    (await lastKnown()).mockImplementationOnce(async () => { entered.resolve(); await blocked.promise; return at(10.025, Date.now()) as never; });
    const callback = geofenceTask()({ data: { eventType: 2, region: refreshRegion(binding.id) }, error: null });
    await entered.promise;
    const count = registrations().length;
    const revision = store.locationCaptureRevision();
    const switched = account.activateMobileAccount(B);
    await vi.waitFor(() => expect(store.locationCaptureRevision()).toBeGreaterThan(revision));
    blocked.resolve();
    await callback; await switched; await settle();
    expect(registrations().slice(count).some((call) => call.includes(binding.id))).toBe(false);
  });

  it("turning Location off while a re-pick waits registers nothing", async () => {
    const binding = await signInNearThirdPlace();
    const entered = deferred(), blocked = deferred();
    (await lastKnown()).mockImplementationOnce(async () => { entered.resolve(); await blocked.promise; return at(10.025, Date.now()) as never; });
    const callback = geofenceTask()({ data: { eventType: 2, region: refreshRegion(binding.id) }, error: null });
    await entered.promise;
    const count = registrations().length;
    const revision = store.locationCaptureRevision();
    const off = geofence.setLocationLearningEnabled(false, grid, A);
    await vi.waitFor(() => expect(store.locationCaptureRevision()).toBeGreaterThan(revision));
    blocked.resolve();
    await callback; await off; await settle();
    expect(registrations()).toHaveLength(count);
    expect(h.nativeCalls.slice(-8)).toContain("expo:stopGeofencing");
  });

  it("Codex r1 #1: readings the capture boundary rejected never move the watched places", async () => {
    await signIn(A, grid);
    const count = registrations().length;
    // An Expo reading from before this capture lifetime, still recent by age.
    vi.setSystemTime(T0 + 30_000);
    await learningTask()({ data: { locations: [at(10.025, T0 - 30_000)] }, error: null });
    expect(registrations()).toHaveLength(count);
    // A native Visit that began before the binding (rejected as before_binding) though iOS reported
    // it afterwards.
    await signInNearThirdPlace();
    const after = registrations().length;
    vi.setSystemTime(T0 + 120_000);
    h.nativeSignals.push({ id: "visit-pre-binding", kind: "visit", occurredAt: new Date(T0 - 600_000).toISOString(), endedAt: null,
      latitude: 10.025, longitude: 20, horizontalAccuracyMeters: 40,
      metadata: { visitDepartureOpen: "true", nativeCallbackAt: new Date(T0 + 100_000).toISOString() } });
    await learningTask()({ data: { locations: [] }, error: null });
    expect(h.nativeSignals).toEqual([]);
    expect(registrations()).toHaveLength(after);
  });

  it("Codex r1 #2: a wake captured before a Places edit re-picks from the edited catalogue", async () => {
    await signInNearThirdPlace();
    const gate = deferred();
    const hold = runtime.withLocationCaptureLifecycle(() => gate.promise);
    const evidenceRows = rows().length;
    vi.setSystemTime(T0 + 120_000);
    const wake = learningTask()({ data: { locations: [at(10.025, T0 + 120_000)] }, error: null });
    // The wake has captured its owner (and 25 places) and stored its reading.
    await vi.waitFor(() => expect(rows()).toHaveLength(evidenceRows + 1));
    const edit = geofence.refreshGeofencesForPlaces(grid.slice(0, 20), A);
    gate.resolve();
    await hold; await edit; await wake; await settle();
    expect(lastRegistration()).toHaveLength(20);
    expect(lastRegistration().some((identifier) => identifier.endsWith(":nearest-refresh"))).toBe(false);
    expect(lastRegistration().some((identifier) => identifier.endsWith(grid[24].id))).toBe(false);
  });

  it("Codex r1 #3: a wake with an older reading cannot move the set back after a newer one", async () => {
    const binding = await signInNearThirdPlace();
    vi.setSystemTime(T0 + 200_000);
    await learningTask()({ data: { locations: [at(10.025, T0 + 200_000)] }, error: null });
    expect(lastRegistration()).toContain(`${binding.id}:${grid[24].id}`);
    const count = registrations().length;
    // Delivered later, but read earlier than the reading the selection already used.
    await learningTask()({ data: { locations: [at(10.001, T0 + 150_000)] }, error: null });
    expect(registrations()).toHaveLength(count);
    expect(lastRegistration()).toContain(`${binding.id}:${grid[24].id}`);
  });

  it("Codex r1 #4: a foreground sync or bootstrap drain re-picks from a drained significant change", async () => {
    const binding = await signInNearThirdPlace();
    vi.setSystemTime(T0 + 120_000);
    h.nativeSignals.push({ id: "slc-foreground", kind: "significant_change", occurredAt: new Date(T0 + 110_000).toISOString(),
      latitude: 10.025, longitude: 20, horizontalAccuracyMeters: 300, metadata: {} });
    await runtime.syncLocationIntelligenceOnForeground().catch(() => undefined);
    expect(h.nativeSignals).toEqual([]);
    expect(lastRegistration()).toContain(`${binding.id}:${grid[24].id}`);
    vi.setSystemTime(T0 + 240_000);
    h.nativeSignals.push({ id: "slc-bootstrap", kind: "significant_change", occurredAt: new Date(T0 + 230_000).toISOString(),
      latitude: 10.001, longitude: 20, horizontalAccuracyMeters: 300, metadata: {} });
    await runtime.configureLocationIntelligence(bootstrap(A, grid));
    expect(h.nativeSignals).toEqual([]);
    expect(lastRegistration()).toContain(`${binding.id}:${grid[0].id}`);
  });

  it("logout removes the refresh circle with the other regions, and a late exit for it re-registers nothing", async () => {
    const binding = await signInNearThirdPlace();
    await signOut("logout");
    expect(h.nativeCalls).toContain("expo:stopGeofencing");
    expect([...h.asyncStore.keys()].some((storageKey) => storageKey.startsWith("dayframe.location.geofenceRegistration.v1"))).toBe(false);
    const count = registrations().length;
    (await lastKnown()).mockImplementation(async () => at(10.025, Date.now()) as never);
    await geofenceTask()({ data: { eventType: 2, region: refreshRegion(binding.id) }, error: null });
    await settle();
    expect(registrations()).toHaveLength(count);
  });
});

describe("Accuracy bursts — headless wakes that fail early (Codex r15 on #619)", () => {
  const normal = expect.objectContaining({ deferredUpdatesInterval: expect.any(Number) });
  async function relaunchedDuringBurst() {
    await signIn(A, [place]);
    vi.setSystemTime(T0 + 60_000);
    expect(await geofence.maybeStartAccuracyBurst("departure", await store.captureLocationOwnership())).toBe(true);
    geofence.__resetAccuracyBurstForTests(); // the process is gone; Expo may have kept the burst's options
    const start = vi.mocked((await import("expo-location")).startLocationUpdatesAsync);
    start.mockClear();
    return start;
  }

  it("a location wake that reports an error puts normal capture back first", async () => {
    const start = await relaunchedDuringBurst();
    await learningTask()({ data: undefined, error: new Error("location unavailable") });
    expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
  });

  it("a geofence wake whose evidence can't be stored puts normal capture back first", async () => {
    const start = await relaunchedDuringBurst();
    const capture = await store.captureLocationOwnership();
    h.beforeInsert = async () => { throw new Error("disk full"); };
    await geofenceTask()({ data: { eventType: 2, region: { identifier: `${capture.binding!.id}:${A_PLACE}`, latitude: 51.5, longitude: -0.1, radius: 100 } }, error: null });
    expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
  });

  it.each([["location", learningTask], ["geofence", geofenceTask]] as const)("a %s wake whose consent read fails still guards inherited options (Codex r16 on #619)", async (_name, task) => {
    const start = await relaunchedDuringBurst();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
      const read = storage.getItem.getMockImplementation()!;
      storage.getItem.mockImplementation(async (k: string) => {
        if (k.startsWith("dayframe.location.learning.enabled")) throw new Error("locked");
        return read(k);
      });
      const capture = await store.captureLocationOwnership();
      const data = task === learningTask ? { locations: [fix(Date.now())] }
        : { eventType: 2, region: { identifier: `${capture.binding!.id}:${A_PLACE}`, latitude: 51.5, longitude: -0.1, radius: 100 } };
      await expect(task()({ data, error: null })).rejects.toThrow("locked");
      storage.getItem.mockImplementation(read);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
    } finally {
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it.each([["location", learningTask], ["geofence", geofenceTask]] as const)("a %s wake whose owner can't be read still puts inherited options back (Codex r17 on #619)", async (_name, task) => {
    const start = await relaunchedDuringBurst();
    const capture = await store.captureLocationOwnership();
    const data = task === learningTask ? { locations: [fix(Date.now())] }
      : { eventType: 2, region: { identifier: `${capture.binding!.id}:${A_PLACE}`, latitude: 51.5, longitude: -0.1, radius: 100 } };
    h.failRead = (args) => args.includes("capture_binding_v1");
    await expect(task()({ data, error: null })).rejects.toThrow("read failed");
    h.failRead = null;
    expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
  });

  it("a capture refresh whose consent read fails still puts inherited options back (Codex r17 on #619)", async () => {
    const start = await relaunchedDuringBurst();
    const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
    const read = storage.getItem.getMockImplementation()!;
    storage.getItem.mockImplementation(async (k: string) => {
      if (k.startsWith("dayframe.location.learning.enabled")) throw new Error("locked");
      return read(k);
    });
    try {
      await expect(geofence.refreshGeofencesForPlaces([place])).rejects.toThrow("locked");
    } finally {
      storage.getItem.mockImplementation(read);
    }
    expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
  });

  async function relaunchedAfterOptOut() {
    await relaunchedDuringBurst();
    await geofence.setLocationLearningEnabled(false, [place]);
    geofence.__resetAccuracyBurstForTests(); // relaunched again: what was stopped is unknown to this process
    h.stopExpo.mockClear();
  }

  it("a rejected wake whose discard diagnostics can't be written still stops capture (Codex r18 on #619)", async () => {
    await relaunchedAfterOptOut();
    h.failRead = (_args, sql) => sql.includes("capture_rejections");
    await learningTask()({ data: { locations: [fix(Date.now())] }, error: null });
    h.failRead = null;
    expect(h.stopExpo).toHaveBeenCalled();
  });

  it("a rejected wake whose cleanup can't read the binding leaves a guard that stops updates (Codex r18 on #619)", async () => {
    await relaunchedAfterOptOut();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      let reads = 0;
      h.failRead = (args) => args.includes("capture_binding_v1") && ++reads > 1;
      await expect(learningTask()({ data: { locations: [fix(Date.now())] }, error: null })).rejects.toThrow("read failed");
      h.failRead = null;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.stopExpo).toHaveBeenCalled();
    } finally {
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("a wake made stale during admission, whose cleanup does nothing, still has inherited options lowered (Codex r19, r24 on #619)", async () => {
    const start = await relaunchedDuringBurst();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      h.stopExpo.mockClear();
      const wake = learningTask()({ data: { locations: [fix(Date.now())] }, error: null });
      store.invalidateLocationCaptureOwnership(); // signed out while the wake was being admitted
      await wake;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled(); // lowered, never stopped (Codex r24 on #619)
    } finally {
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("an admission slower than its guard still leaves a consenting owner's capture running (Codex r20 on #619)", async () => {
    await signIn(A, [place]);
    geofence.__resetAccuracyBurstForTests(); // relaunched with normal capture running
    const start = vi.mocked((await import("expo-location")).startLocationUpdatesAsync);
    start.mockClear(); h.stopExpo.mockClear();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
    const read = storage.getItem.getMockImplementation()!;
    try {
      let delayed = false;
      storage.getItem.mockImplementation(async (k: string) => {
        if (k.startsWith("dayframe.location.learning.enabled") && !delayed) {
          delayed = true;
          await new Promise((resolve) => setTimeout(resolve, 31_000));
        }
        return read(k);
      });
      const wake = learningTask()({ data: { locations: [fix(Date.now())] }, error: null });
      await vi.advanceTimersByTimeAsync(32_000);
      await wake;
      expect(start).toHaveBeenLastCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled(); // lowered, never stopped (Codex r24 on #619)
    } finally {
      storage.getItem.mockImplementation(read);
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("a foreground refresh held in admission still has inherited options lowered (Codex r21, r24 on #619)", async () => {
    const start = await relaunchedDuringBurst();
    h.stopExpo.mockClear();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
    const read = storage.getItem.getMockImplementation()!;
    const held = deferred();
    try {
      storage.getItem.mockImplementation(async (k: string) => {
        if (k.startsWith("dayframe.location.learning.enabled")) await held.promise;
        return read(k);
      });
      const refreshing = geofence.refreshGeofencesForPlaces([place]).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled(); // lowered, never stopped (Codex r24 on #619)
      held.resolve();
      await refreshing;
    } finally {
      storage.getItem.mockImplementation(read);
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("a bootstrap held in admission has inherited options lowered, and its owner keeps normal capture (Codex r22, r24 on #619)", async () => {
    const start = await relaunchedDuringBurst();
    h.stopExpo.mockClear();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
    const read = storage.getItem.getMockImplementation()!;
    const held = deferred();
    try {
      let first = true;
      storage.getItem.mockImplementation(async (k: string) => {
        if (k.startsWith("dayframe.location.learning.enabled") && first) {
          first = false;
          await held.promise;
        }
        return read(k);
      });
      const configuring = runtime.configureLocationIntelligence(bootstrap(A, [place]));
      await vi.advanceTimersByTimeAsync(31_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled(); // lowered, never stopped (Codex r24 on #619)
      held.resolve();
      await configuring;
      expect(start).toHaveBeenLastCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
    } finally {
      storage.getItem.mockImplementation(read);
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("geofence registration after a relaunch puts normal capture in place and never lets the guard stop it (Codex r22 on #619)", async () => {
    await signIn(A, [place]);
    geofence.__resetAccuracyBurstForTests(); // relaunched with capture running, options unknown
    const start = vi.mocked((await import("expo-location")).startLocationUpdatesAsync);
    start.mockClear(); h.stopExpo.mockClear();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      await geofence.startGeofences([place], A);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled();
    } finally {
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("a failed geofence registration after a relaunch still leaves a consenting owner's capture running (Codex r23 on #619)", async () => {
    await signIn(A, [place]);
    geofence.__resetAccuracyBurstForTests();
    const start = vi.mocked((await import("expo-location")).startLocationUpdatesAsync);
    start.mockClear(); h.stopExpo.mockClear();
    const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
    const read = storage.getItem.getMockImplementation()!;
    let failed = false;
    storage.getItem.mockImplementation(async (k: string) => {
      if (k.startsWith("dayframe.location.learning.enabled") && !failed) {
        failed = true;
        throw new Error("registration failed");
      }
      return read(k);
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      await expect(geofence.startGeofences([place], A)).rejects.toThrow("registration failed");
      await vi.advanceTimersByTimeAsync(31_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled();
    } finally {
      storage.getItem.mockImplementation(read);
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("an admission that fails after its guard fired never strands a consenting owner's capture stopped (Codex r24 on #619)", async () => {
    await signIn(A, [place]);
    geofence.__resetAccuracyBurstForTests();
    const start = vi.mocked((await import("expo-location")).startLocationUpdatesAsync);
    start.mockClear(); h.stopExpo.mockClear();
    const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
    const read = storage.getItem.getMockImplementation()!;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      let first = true;
      storage.getItem.mockImplementation(async (k: string) => {
        if (k.startsWith("dayframe.location.learning.enabled") && first) {
          first = false;
          await new Promise((resolve) => setTimeout(resolve, 31_000));
          throw new Error("consent unreadable");
        }
        return read(k);
      });
      const registering = expect(geofence.startGeofences([place], A)).rejects.toThrow("consent unreadable");
      await vi.advanceTimersByTimeAsync(32_000);
      await registering;
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled();
    } finally {
      storage.getItem.mockImplementation(read);
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("a lowering that fails once after a failed admission keeps trying, never stopping a consenting owner's capture (Codex r25 on #619)", async () => {
    await signIn(A, [place]);
    geofence.__resetAccuracyBurstForTests();
    const start = vi.mocked((await import("expo-location")).startLocationUpdatesAsync);
    start.mockClear(); h.stopExpo.mockClear();
    start.mockRejectedValueOnce(new Error("busy"));
    const storage = vi.mocked((await import("@react-native-async-storage/async-storage")).default);
    const read = storage.getItem.getMockImplementation()!;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      let failures = 2;
      storage.getItem.mockImplementation(async (k: string) => {
        if (k.startsWith("dayframe.location.learning.enabled") && failures > 0) {
          failures -= 1;
          throw new Error("consent unreadable");
        }
        return read(k);
      });
      await expect(geofence.startGeofences([place], A)).rejects.toThrow("consent unreadable");
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      expect(h.stopExpo).not.toHaveBeenCalled();
      expect(start).toHaveBeenLastCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
    } finally {
      storage.getItem.mockImplementation(read);
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("a foreground sync held in its journal drain has inherited options lowered (Codex r26 on #619)", async () => {
    const start = await relaunchedDuringBurst();
    h.stopExpo.mockClear();
    const held = deferred();
    h.nativeSignals = [visit("visit-held", Date.now() - 20 * 60_000, Date.now() - 60_000)];
    h.beforeInsert = () => held.promise;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      const syncing = runtime.syncLocationIntelligenceOnForeground().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      expect(h.stopExpo).not.toHaveBeenCalled();
      held.resolve();
      h.beforeInsert = null;
      await syncing;
    } finally {
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("an account binding held in its first read still has inherited options lowered (Codex r27 on #619)", async () => {
    const start = await relaunchedDuringBurst();
    const held = deferred();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      h.failRead = (args) => args.includes("capture_binding_v1") ? held.promise : false;
      const binding = runtime.bindLocationCaptureOwner(A).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      h.failRead = null;
      held.resolve();
      await binding;
    } finally {
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });

  it("capture a guard had to stop is started again for a current, consenting owner (Codex r27 on #619)", async () => {
    await signIn(A, [place]);
    geofence.__resetAccuracyBurstForTests();
    const start = vi.mocked((await import("expo-location")).startLocationUpdatesAsync);
    start.mockClear(); h.stopExpo.mockClear();
    start.mockRejectedValue(new Error("busy"));
    const held = deferred();
    h.nativeSignals = [visit("visit-held", Date.now() - 20 * 60_000, Date.now() - 60_000)];
    h.beforeInsert = () => held.promise;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    try {
      const syncing = runtime.syncLocationIntelligenceOnForeground().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.stopExpo).toHaveBeenCalledTimes(1); // inherited options it couldn't lower are stopped at once
      start.mockReset();
      start.mockImplementation(async () => { h.nativeCalls.push("expo:startLocationUpdates"); });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(start).toHaveBeenCalledWith("DAYFRAME_LOCATION_LEARNING_TASK", normal);
      held.resolve();
      h.beforeInsert = null;
      await syncing;
    } finally {
      geofence.__resetAccuracyBurstForTests();
      vi.useFakeTimers({ toFake: ["Date"] });
    }
  });
});

