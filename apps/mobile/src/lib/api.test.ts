import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileBootstrap, QueuedEvent } from "./api";
import { friendlyMobileErrorMessage } from "./friendlyError";
import {
  createOptimisticTimerStartReconciler,
  requireQueuedTimerStartRemoval,
  requireQueuedTimerStartUpdate
} from "./timerPresentation";
import { createDeletionCoordinator } from "./historyDeletion";

const locationLifecycle = vi.hoisted(() => ({bind:vi.fn(async()=>true),end:vi.fn(async()=>undefined)}));
const clearHistory = vi.hoisted(() => vi.fn(async () => ({ deletedCount: 0, superseded: false })));
const clearEvidenceCopies = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./locationReviewEvidenceCache",()=>({clearLocationReviewEvidence:clearEvidenceCopies}));
vi.mock("./location/runtime",()=>({bindLocationCaptureOwner:locationLifecycle.bind,endLocationCaptureOwnership:locationLifecycle.end,beginLocationLogout:()=>()=>undefined,isLocationLogoutCurrent:()=>false,
  deleteLocationHistoryFor:clearHistory}));
// Queue tests here exercise delivery outcomes with an eligible capture session. The real
// permission, revocation and retained-work behavior runs in locationSession.sqlite.test.ts.
const unfinishedClearing = vi.hoisted(() => vi.fn(async (): Promise<string | null> => "2026-12-30T12:00:00.000Z"));
vi.mock("./location/store", () => ({
  readUnfinishedHistoryClearing: unfinishedClearing,
  settleHistoryClearing: async () => undefined,
  openLegacyLocationTransfer: async (_owner: unknown, signal?: AbortSignal) => ({
    signal: signal ?? new AbortController().signal,
    isCurrent: () => !signal?.aborted,
    mayDispatch: async () => !signal?.aborted,
    release: () => undefined
  })
}));

const TIMER_STOP_OWNER = { userId: "user-a", workspaceId: "workspace-a" };
const ACCOUNT_B_OWNER = { userId: "user-b", workspaceId: "workspace-b" };
const TIMER_TARGET_A = "80000000-0000-4000-8000-000000000001";

function storeBoundSession(token: string, owner = TIMER_STOP_OWNER) {
  secureStore.set("dayframe.localSessionToken.v2", JSON.stringify({
    version: 1,
    token,
    userId: owner.userId,
    workspaceId: owner.workspaceId
  }));
}

const secureStore = vi.hoisted(() => new Map<string, string>());
const asyncStore = vi.hoisted(() => new Map<string, string>());
const appState = vi.hoisted(() => ({ currentState: "active" }));
const healthAcknowledgement = vi.hoisted(() => vi.fn());
const healthBackend = vi.hoisted(() => ({id:"staging-fixture"}));
vi.mock("./backendIdentity",()=>({get DAYFRAME_BACKEND_ID(){return healthBackend.id;}}));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: vi.fn() }));
vi.mock("expo-sqlite/kv-store", () => ({ SQLiteStorage: class {
  async getItemAsync(key: string) { return asyncStore.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { asyncStore.set(key, value); }
} }));
const enableDiagnosticDigest = vi.hoisted(() => ({ enabled: false }));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "sha256" },
  digestStringAsync: async (_algorithm: string, input: string) => {
    if (!enableDiagnosticDigest.enabled) throw new Error("diagnostics storage not under test");
    return createHash("sha256").update(input).digest("hex");
  }
}));
const healthDiscard = vi.hoisted(() => vi.fn(async (_items: unknown[]) => 0));
const healthDeliveryOpen = vi.hoisted(() => vi.fn(async (_owner: unknown, _id: string) => true));
vi.mock("./healthSyncStore",()=>({recordHealthAcknowledgement:healthAcknowledgement,discardQueuedHealthDeliveries:healthDiscard,isHealthDeliveryOpen:healthDeliveryOpen}));
const reviewNudge = vi.hoisted(() => ({ cancel: vi.fn(() => Promise.resolve()), note: vi.fn(() => Promise.resolve()) }));
vi.mock("./reviewNudge",()=>({cancelReviewNudgeForLogout:reviewNudge.cancel,noteReviewCount:reviewNudge.note}));
vi.mock("./reviewSyncStore", () => ({ clearActiveReviewAccountData: vi.fn(async () => {}) }));
const healthSignOut = vi.hoisted(() => ({ end: vi.fn((_markerId: string) => Promise.resolve()), mark: vi.fn(() => Promise.resolve("synthetic-marker")) }));
vi.mock("./healthSignOut",()=>({endHealthCaptureAfterLogout:healthSignOut.end,markSignedOutHealthExpiryPending:healthSignOut.mark}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: vi.fn((key: string) => Promise.resolve(secureStore.get(key) ?? null)),
  setItemAsync: vi.fn((key: string, value: string) => {
    secureStore.set(key, value);
    return Promise.resolve();
  }),
  deleteItemAsync: vi.fn((key: string) => {
    secureStore.delete(key);
    return Promise.resolve();
  })
}));

vi.mock("react-native", () => ({
  AppState: appState,
  NativeModules: {
    DayframeLiveActivityModule: {
      clearRuntimeContext: vi.fn(() => Promise.resolve(true)),
      clearRuntimeContextIfToken: vi.fn(() => Promise.resolve(true)),
      setRuntimeContext: vi.fn(() => Promise.resolve(true))
    }
  },
  Platform: { OS: "ios" }
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn((key: string) => Promise.resolve(asyncStore.get(key) ?? null)),
    setItem: vi.fn((key: string, value: string) => {
      asyncStore.set(key, value);
      return Promise.resolve();
    }),
    removeItem: vi.fn((key: string) => {
      asyncStore.delete(key);
      return Promise.resolve();
    })
  }
}));

vi.mock("./config", () => ({
  DAYFRAME_API_BASE: "https://dayframe.test"
}));

const {
  AuthRequiredError,
  buildQueueDiagnosticsSnapshot,
  clearFailedQueuedEvents,
  confirmReviewItem,
  createCategory,
  createManualTimeEntry,
  createPlace,
  createTag,
  deleteTimeEntry,
  deletePlace,
  deliverPendingTimerStop,
  dismissReviewItem,
  enqueueEvent,
  fetchBootstrap,
  fetchLocationReviewEvidence,
  fetchTimerState,
  fetchBootstrapIfChanged,
  getQueueDiagnostics,
  getSessionToken,
  ignoreLearnedPlace,
  isNetworkTimerError,
  login,
  logout,
  normaliseLocationReviewRequestError,
  readQueue,
  deleteRecentLocationEvidence,
  loginSocial,
  requestPasswordReset,
  readTimerEntryIdCorrelations,
  recordTimerEntryIdCorrelation,
  HealthReprocessCancelledError,
  reprocessHealthReviewItems,
  retryFailedQueuedEvents,
  removeQueuedEvent,
  removeTimerEntryIdCorrelation,
  resolveTimerEntryIdAfterQueueBarrier,
  resolveLocationReviewItem,
  saveEditedReviewItem,
  startTimer,
  stopTimer,
  signup,
  syncQueue,
  updateCategory,
  updatePlace,
  setPlaceRole,
  fetchArchivedPlaces,
  setPlaceArchived,
  updateQueuedTimerStart,
  updateTimeEntry,
  archiveCategory
} = await import("./api");
const {
  getOrCreatePendingStop,
  readPendingTimerStops
} = await import("./timerStopOutbox");
const {
  readAuthenticatedSessionSnapshot,
  readOwnedAuthenticatedSessionSnapshot,
  resetSessionTokenCacheForTesting,
  setSessionToken
} = await import("./secure-session");
const {
  __resetMobileAccountForTests,
  activateMobileAccount
} = await import("./mobileAccount");
const SecureStore = await import("expo-secure-store");
const {
  MobileRequestTimeoutError,
  StaleMobileSessionResponseError
} = await import("./mobile-network");
const { projectDurableLocalWork } = await import("./durableLocalProjection");
const {
  persistPendingTimerStop,
  synchronisePendingTimerStops
} = await import("./timerStopSync");
const {
  getTimerBackgroundExecutionSnapshot
} = await import("./timerBackgroundExecution");
const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;

describe("mobile API client", () => {
  beforeEach(async () => {
    vi.useRealTimers();
    resetSessionTokenCacheForTesting();
    secureStore.clear();
    asyncStore.clear();
    appState.currentState = "active";
    vi.restoreAllMocks();
    healthAcknowledgement.mockReset();
    healthBackend.id="staging-fixture";
    __resetMobileAccountForTests();
    await activateMobileAccount(TIMER_STOP_OWNER);
  });


  it("keeps the durable Stop and activity retry lifecycle available after both queues drain", async () => {
    enableDiagnosticDigest.enabled = true;
    try {
      storeBoundSession("synthetic-bearer");
      const { captureSyncDiagnosticScope, exportSyncDiagnosticHistory } = await import("./syncDiagnosticHistory");
      const owner = TIMER_STOP_OWNER;
      const stop = await getOrCreatePendingStop({ owner, target: { targetEntryId: TIMER_TARGET_A } });
      await enqueueEvent({
        source: "mobile_app", type: "timer_stop", localId: "synthetic-offline-stop",
        rawPayload: scopedStopPayload()
      });
      const fetchMock = vi.fn()
        .mockRejectedValueOnce(new TypeError("Network request failed"))
        .mockResolvedValueOnce(jsonResponse({ error: "private server detail" }, 503))
        .mockResolvedValueOnce(jsonResponse({ eventId: "synthetic-receipt" }, 201))
        .mockResolvedValueOnce(jsonResponse({ eventId: "synthetic-activity-receipt" }, 201));
      vi.stubGlobal("fetch", fetchMock);
      const first = await deliverPendingTimerStop(stop, owner);
      expect(first.status).toBe("retryable_failure");
      expect(await syncQueue()).toMatchObject({ remainingCount: 1, firstError: { failureKind: "server" } });
      await syncQueue();
      expect(fetchMock).toHaveBeenCalledTimes(2); // Not yet due.
      expect((await deliverPendingTimerStop(first.pendingStop, owner)).status).toBe("delivered");
      expect(await syncQueue({ forceRetry: true })).toMatchObject({ remainingCount: 0, syncedCount: 1 });
      expect(await readPendingTimerStops()).toEqual([]);
      await enqueueEvent({
        source: "health_sleep", type: "health_sleep_import",
        localId: "healthkit:sleep:private-sample", rawPayload: { sourceSampleIds: ["private-health-id"] }
      });
      const rejectedStop = await getOrCreatePendingStop({ owner, target: { targetEntryId: TIMER_TARGET_A } });
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: "private refusal detail" }, 422));
      expect((await deliverPendingTimerStop(rejectedStop, owner)).status).toBe("permanent_failure");

      const share = vi.fn(async (_content: { message: string }) => {});
      expect(await exportSyncDiagnosticHistory(captureSyncDiagnosticScope(owner), share, () => true)).toBe(true);
      const message = share.mock.calls[0][0].message;
      const records = JSON.parse(message).records as Array<{ lane: string; event: string; work: string; retryAt?: string; status?: number }>;
      for (const [lane, retry] of [["timer_stop", "retry_pending"], ["timer_activity", "retry_scheduled"]]) {
        const queueEvent = records.find((record) => record.lane === lane && record.event === "queued");
        const work = records.filter((record) => record.lane === lane && record.work === queueEvent?.work);
        expect(work.map((record) => record.event), message).toEqual(["queued", "attempted", retry, "attempted", "delivered"]);
        expect(new Set(work.map((record) => record.work)).size).toBe(1);
        expect(work[0].work).toMatch(/^[a-f0-9]{24}$/);
        expect(work.at(-1)?.status).toBe(201);
        if (lane === "timer_activity") expect(work[2]).toMatchObject({ retryAt: expect.any(String), status: 503 });
      }
      expect(records.find((record) => record.event === "rejected")).toMatchObject({ lane: "timer_stop", status: 422 });
      expect(new Set(records.map(({ lane }) => lane))).toEqual(new Set(["timer_stop", "timer_activity"]));
      for (const secret of ["synthetic-bearer", stop.clientEventId, rejectedStop.clientEventId, TIMER_TARGET_A, "synthetic-offline-stop",
        "synthetic-receipt", "private server detail", "private refusal detail", "private-health-id", owner.userId, owner.workspaceId]) {
        expect(message).not.toContain(secret);
      }
    } finally {
      enableDiagnosticDigest.enabled = false;
      vi.unstubAllGlobals();
    }
  });

  it.each(["timer_stop", "timer_activity"] as const)("retains a %s 401 across invalidation and same-account sign-in", async (lane) => {
    enableDiagnosticDigest.enabled = true;
    try {
      storeBoundSession("expired-synthetic-session");
      const owner = TIMER_STOP_OWNER;
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "private details" }, 401)));
      if (lane === "timer_stop") {
        const stop = await getOrCreatePendingStop({ owner, target: { targetEntryId: TIMER_TARGET_A } });
        await expect(deliverPendingTimerStop(stop, owner)).rejects.toBeInstanceOf(AuthRequiredError);
        expect(await readPendingTimerStops()).toHaveLength(1);
      } else {
        await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload() });
        await expect(syncQueue()).rejects.toBeInstanceOf(AuthRequiredError);
        expect(await readQueue()).toHaveLength(1);
      }
      expect(await getSessionToken()).toBeNull();
      await setSessionToken("replacement-synthetic-session", owner);
      await activateMobileAccount(owner);
      const { captureSyncDiagnosticScope, exportSyncDiagnosticHistory } = await import("./syncDiagnosticHistory");
      const share = vi.fn(async (_content: { message: string }) => {});
      expect(await exportSyncDiagnosticHistory(captureSyncDiagnosticScope(owner), share, () => true)).toBe(true);
      const message = share.mock.calls[0][0].message;
      const rows = JSON.parse(message).records;
      expect(rows.map((row: { event: string }) => row.event)).toEqual(["queued", "attempted", "authentication_required"]);
      expect(rows[2]).toMatchObject({ lane, status: 401, work: rows[0].work });
      expect(message).not.toContain("private details");
    } finally {
      enableDiagnosticDigest.enabled = false;
      vi.unstubAllGlobals();
    }
  });

  it("explains why a Stop for a refused optimistic Start disappeared", async () => {
    enableDiagnosticDigest.enabled = true;
    try {
      storeBoundSession("synthetic-bearer");
      const owner = TIMER_STOP_OWNER;
      await enqueueEvent({ owner, localId: "refused-start", source: "mobile_app", type: "timer_start" });
      await getOrCreatePendingStop({ owner, target: { optimisticEntryId: "refused-start" } });
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ code: "timer_start_before_running_block", error: "late" }, 422)));
      await syncQueue({ eventScope: "timer_mutations" });
      expect(await readPendingTimerStops()).toHaveLength(0);
      const { captureSyncDiagnosticScope, exportSyncDiagnosticHistory } = await import("./syncDiagnosticHistory");
      const share = vi.fn(async (_content: { message: string }) => {});
      expect(await exportSyncDiagnosticHistory(captureSyncDiagnosticScope(owner), share, () => true)).toBe(true);
      const stops = JSON.parse(share.mock.calls[0][0].message).records.filter((row: { lane: string }) => row.lane === "timer_stop");
      expect(stops).toEqual([
        expect.objectContaining({ event: "queued" }),
        expect.objectContaining({ event: "discarded", reason: "target_unavailable", work: stops[0].work })
      ]);
    } finally {
      enableDiagnosticDigest.enabled = false;
      vi.unstubAllGlobals();
    }
  });

  it("preserves captured Health identity across staging/production with cloned account UUIDs", async () => {
    storeBoundSession("session-token");
    const captured={...TIMER_STOP_OWNER,backendId:"staging-fixture"};
    for (const healthOwner of [{...captured,workspaceId:"other-workspace"},{...captured,userId:"other-user"}]) {
      await expect(enqueueEvent({source:"health_sleep",type:"health_sleep_import",localId:"healthkit:sleep:wrong-owner",owner:TIMER_STOP_OWNER,healthOwner})).rejects.toThrow();
    }
    expect(await readQueue()).toEqual([]);
    await enqueueEvent({source:"health_sleep",type:"health_sleep_import",localId:"healthkit:sleep:identity:one",owner:TIMER_STOP_OWNER,healthOwner:captured,rawPayload:{sourceSampleIds:["sample"]}});
    const original=asyncStore.get("dayframe.offlineQueue.v1")!;
    expect(JSON.parse(original)[0].healthOwner).toEqual(captured);
    const fetchMock=vi.fn(async()=>jsonResponse({eventId:"server-event",clientEventId:"healthkit:sleep:identity:one",processingDisposition:"confirmed"}));
    vi.stubGlobal("fetch",fetchMock);
    healthBackend.id="production-fixture";
    expect(await readQueue()).toEqual([]);
    await syncQueue({eventScope:"non_timer",forceRetry:true});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(asyncStore.get("dayframe.offlineQueue.v1")!)[0].healthOwner).toEqual(captured);
    await expect(enqueueEvent({source:"health_sleep",type:"health_sleep_import",localId:"healthkit:sleep:identity:two",owner:TIMER_STOP_OWNER,healthOwner:captured})).rejects.toThrow();
    healthBackend.id="staging-fixture";
    await syncQueue({eventScope:"non_timer",forceRetry:true});
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(healthAcknowledgement).toHaveBeenCalledWith(captured,"healthkit:sleep:identity:one",expect.objectContaining({eventId:"server-event"}));
    expect(await readQueue()).toEqual([]);
  });

  it("retains a Health acknowledgement until the captured backend is current again", async () => {
    storeBoundSession("session-token");
    const captured={...TIMER_STOP_OWNER,backendId:"staging-fixture"};
    await enqueueEvent({source:"health_sleep",type:"health_sleep_import",localId:"healthkit:sleep:late:one",healthOwner:captured});
    vi.stubGlobal("fetch",vi.fn(async()=>({status:200,ok:true,json:async()=>{
      healthBackend.id="production-fixture";
      return {eventId:"event",clientEventId:"healthkit:sleep:late:one"};
    }})));
    await syncQueue({eventScope:"non_timer"});
    expect(healthAcknowledgement).not.toHaveBeenCalled();
    healthBackend.id="staging-fixture";
    expect((await readQueue())[0].localId).toBe("healthkit:sleep:late:one");
  });

  it("does not deliver unproven Health queue data and repairs only an exact journal-owned handoff", async () => {
    storeBoundSession("session-token");
    const input={source:"health_sleep" as const,type:"health_sleep_import" as const,occurredAt:new Date("2026-07-01T00:00:00Z"),localId:"healthkit:sleep:legacy:one",rawPayload:{sourceSampleIds:["original"]}};
    asyncStore.set("dayframe.offlineQueue.v1",JSON.stringify([{...input,occurredAt:input.occurredAt.toISOString(),queuedAt:"2026-07-01T00:01:00Z",...TIMER_STOP_OWNER,failureCount:21}]));
    expect(await readQueue()).toEqual([]);
    const healthOwner={...TIMER_STOP_OWNER,backendId:"staging-fixture"};
    await expect(enqueueEvent({...input,healthOwner,rawPayload:{sourceSampleIds:["different"]}})).rejects.toThrow("does not match");
    await enqueueEvent({...input,owner:TIMER_STOP_OWNER,healthOwner});
    const queue=await readQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({localId:input.localId,failureCount:21,queuedAt:"2026-07-01T00:01:00Z",healthOwner});
  });

  it("keeps a sign-out the server never answered and ends that session later, whoever is signed in", async () => {
    storeBoundSession("session-token");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Network request failed"); }));
    await logout();
    expect(await getSessionToken()).toBeNull();
    await setSessionToken("replacement-session", ACCOUNT_B_OWNER);
    await activateMobileAccount(ACCOUNT_B_OWNER);
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({ error: "Unknown session" }, 401));
    vi.stubGlobal("fetch", fetchMock);
    const { deliverSessionRevocations } = await import("./sessionRevocation");
    await deliverSessionRevocations();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://dayframe.test/api/auth/logout");
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: "Bearer session-token" });
    // Its 401 is about the old session: the new one stays signed in, and nothing is sent again.
    expect(await getSessionToken()).toBe("replacement-session");
    await deliverSessionRevocations();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("ends explicit Location ownership with the captured owner before logout completes", async () => {
    storeBoundSession("session-token");
    locationLifecycle.end.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ok:true})));
    await logout();
    expect(locationLifecycle.end).toHaveBeenCalledWith("logout", TIMER_STOP_OWNER, expect.any(Function));
    expect(await getSessionToken()).toBeNull();
    expect(await readOwnedAuthenticatedSessionSnapshot(TIMER_STOP_OWNER)).toMatchObject({status:"signed_out"});
  });

  it("settles a refused Health event in its journal before Clear removes it from the queue (Codex r1 on #549)", async () => {
    storeBoundSession("session-token");
    const captured={...TIMER_STOP_OWNER,backendId:"staging-fixture"};
    await enqueueEvent({source:"health_sleep",type:"health_sleep_import",localId:"healthkit:sleep:refused:one",healthOwner:captured});
    vi.stubGlobal("fetch",vi.fn(async()=>jsonResponse({error:"Synthetic refusal"},422)));
    await syncQueue({eventScope:"non_timer",forceRetry:true});
    expect((await readQueue())[0]).toMatchObject({localId:"healthkit:sleep:refused:one",failureKind:"permanent"});
    healthDiscard.mockClear();
    healthDiscard.mockRejectedValueOnce(new Error("Synthetic SQLite failure"));
    await expect(clearFailedQueuedEvents()).rejects.toThrow("Synthetic");
    // The journal could not record it: the event stays queued, and Clear can be tried again.
    expect((await readQueue()).map(item=>item.localId)).toEqual(["healthkit:sleep:refused:one"]);
    await expect(clearFailedQueuedEvents()).resolves.toMatchObject({removedCount:1});
    expect(healthDiscard).toHaveBeenLastCalledWith([{owner:captured,clientEventId:"healthkit:sleep:refused:one"}]);
    expect(await readQueue()).toEqual([]);
  });

  it("records the Health journal expiry before logout completes; failing to record it fails logout (Codex r1 on #549)", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(async () => jsonResponse({ok:true}));
    vi.stubGlobal("fetch", fetchMock);
    healthSignOut.mark.mockClear();
    healthSignOut.mark.mockRejectedValueOnce(new Error("Synthetic storage failure"));
    await expect(logout()).rejects.toThrow("Synthetic storage failure");
    // Failed before the server session was revoked: still consistently signed in (Codex r2 on #549).
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getSessionToken()).toBe("session-token");
    healthSignOut.end.mockClear();
    await logout();
    expect(healthSignOut.mark).toHaveBeenCalledTimes(2);
    expect(await getSessionToken()).toBeNull();
    await vi.waitFor(() => expect(healthSignOut.end).toHaveBeenCalledWith("synthetic-marker"));
  });

  it("ends Apple Health capture for the account after logout completes, never for a fenced one (health-3, health-4)", async () => {
    storeBoundSession("session-token");
    healthSignOut.end.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ok:true})));
    await logout();
    await vi.waitFor(() => expect(healthSignOut.end).toHaveBeenCalledOnce());
    expect(await getSessionToken()).toBeNull();
    healthSignOut.end.mockClear();
    await setSessionToken("old-session",TIMER_STOP_OWNER);await activateMobileAccount(TIMER_STOP_OWNER);
    let release!: (response:Response)=>void;
    vi.stubGlobal("fetch",vi.fn(()=>new Promise<Response>(resolve=>{release=resolve;})));
    const pending=logout();
    const rejected=expect(pending).rejects.toBeInstanceOf(StaleMobileSessionResponseError);
    await vi.waitFor(()=>expect(release).toBeDefined());
    await setSessionToken("replacement-session",ACCOUNT_B_OWNER);await activateMobileAccount(ACCOUNT_B_OWNER);
    release(jsonResponse({ok:true}));await rejected;
    expect(healthSignOut.end).not.toHaveBeenCalled();
  });

  it.each([ACCOUNT_B_OWNER,TIMER_STOP_OWNER])("fences delayed explicit logout against a replacement login (%j)",async(nextOwner)=>{
    await setSessionToken("old-session",TIMER_STOP_OWNER);
    let release!: (response:Response)=>void;
    vi.stubGlobal("fetch",vi.fn(()=>new Promise<Response>(resolve=>{release=resolve;})));
    const pending=logout();
    const rejected=expect(pending).rejects.toBeInstanceOf(StaleMobileSessionResponseError);
    await vi.waitFor(()=>expect(release).toBeDefined());
    await setSessionToken("replacement-session",nextOwner);await activateMobileAccount(nextOwner);
    release(jsonResponse({ok:true}));await rejected;
    expect(await getSessionToken()).toBe("replacement-session");
    expect(await readOwnedAuthenticatedSessionSnapshot(nextOwner)).toMatchObject({status:"authenticated"});
  });

  it("stores the tocblocs app session token after login", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            token: "dayframe-token",
            user: { id: "user-1", email: "user@example.com", name: "User" },
            workspace: { id: "workspace-1", name: "Workspace" },
            expiresAt: "2026-08-01T00:00:00.000Z"
          })
        )
      )
    );

    const result = await login("user@example.com", "password");

    expect(locationLifecycle.bind).toHaveBeenCalledWith({userId:"user-1",workspaceId:"workspace-1"});
    expect("token" in result ? result.token : null).toBe("dayframe-token");
    await expect(getSessionToken()).resolves.toBe("dayframe-token");
  });

  it("bounds a stalled login request", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));

    const request = login("user@example.com", "password");
    const rejection = expect(request).rejects.toBeInstanceOf(MobileRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(15_000);

    await rejection;
    await expect(getSessionToken()).resolves.toBeNull();
  });

  it.each([
    ["Social sign-in", () => loginSocial("google")],
    ["Password reset", () => requestPasswordReset("user@example.com")]
  ])("%s gives up when the answer's body never arrives", async (_name, send) => {
    vi.useFakeTimers();
    const stalled = { ok: true, status: 200, headers: new Headers(), text: () => new Promise<string>(() => undefined) };
    vi.stubGlobal("fetch", vi.fn(async () => stalled as unknown as Response));
    const rejection = expect(send()).rejects.toBeInstanceOf(MobileRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(20_000);
    await rejection;
  });

  it("does not store a token for email-confirmation signup responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(
            {
              requiresEmailConfirmation: true,
              message: "Check your email to confirm your account.",
              user: { id: "user-1", email: "user@example.com", name: "User" },
              workspace: { id: "workspace-1", name: "Workspace" }
            },
            202
          )
        )
      )
    );

    const result = await signup("user@example.com", "password", "User");

    expect("requiresEmailConfirmation" in result && result.requiresEmailConfirmation).toBe(true);
    await expect(getSessionToken()).resolves.toBeNull();
  });

  it("reads location evidence only under the account it is for (Codex r3 on #522)", async () => {
    const { fetchLocationReviewEvidence } = await import("./api");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({}, 200)));
    vi.stubGlobal("fetch", fetchMock);
    await setSessionToken("account-a-token", TIMER_STOP_OWNER);
    await expect(fetchLocationReviewEvidence("40000000-0000-4000-8000-000000000001", {
      owner: { userId: "user-b", workspaceId: "workspace-a" }
    })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks for a reset email and says sign-in failures in plain words (UIA-317, UIA-320)", async () => {
    const { plainAuthError, requestPasswordReset } = await import("./api");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, message: "If an account uses that email, a reset link is on its way. Check your email." }, 200)));
    vi.stubGlobal("fetch", fetchMock);
    await expect(requestPasswordReset("someone@example.invalid")).resolves.toContain("Check your email");
    expect(fetchMock).toHaveBeenCalledWith("https://dayframe.test/api/auth/password-reset", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ email: "someone@example.invalid" })
    }));
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "Password reset is not available here." }, 404))));
    await expect(requestPasswordReset("someone@example.invalid")).rejects.toThrow("Password reset isn't available here.");
    expect(plainAuthError("Invalid login credentials", 400)).toBe("That email and password don't match.");
    expect(plainAuthError("Email not confirmed", 400)).toBe("Confirm your email first, then log in.");
    expect(plainAuthError(undefined, 502)).toBe("tocblocs couldn't sign you in. Try again in a moment.");
    expect(plainAuthError("Enter a valid email and password.", 400)).toBe("Enter a valid email and password.");
    expect(plainAuthError("Enter a valid email and a password of at least 8 characters.", 400))
      .toBe("Enter a valid email and a password of at least 8 characters.");
    expect(plainAuthError("Password should be at least 8 characters.", 422)).toBe("Use at least 8 characters for the password.");
  });

  it("clears the session token when bootstrap returns 401", async () => {
    storeBoundSession("expired-token");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "Login required" }, 401))));

    await expect(fetchBootstrap()).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(getSessionToken()).resolves.toBeNull();
  });

  it("bounds and cancels location evidence requests without leaking cookie credentials", async () => {
    vi.useFakeTimers();
    storeBoundSession("session-token");
    const stalledFetch = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", stalledFetch);

    const timedOut = fetchLocationReviewEvidence("review-1");
    const timeoutRejection = expect(timedOut).rejects.toMatchObject({
      name: "MobileRequestTimeoutError",
      message: "Location evidence is taking too long to load."
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await timeoutRejection;
    expect(stalledFetch).toHaveBeenCalledWith(
      "https://dayframe.test/api/review/review-1/location-evidence",
      expect.objectContaining({
        cache: "no-store",
        credentials: "omit",
        headers: { Authorization: "Bearer session-token" }
      })
    );

    const controller = new AbortController();
    const cancelled = fetchLocationReviewEvidence("review-2", {
      signal: controller.signal
    });
    controller.abort(new Error("Route exited."));
    await expect(cancelled).rejects.toThrow("Route exited.");
  });

  it("bounds direct-only location actions and keeps native network errors friendly", async () => {
    vi.useFakeTimers();
    storeBoundSession("session-token");
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));

    const request = resolveLocationReviewItem("review-1", {
      action: "record_poi_once",
      name: "Cafe"
    });
    const rejection = expect(request).rejects.toMatchObject({
      name: "MobileRequestTimeoutError",
      message: "This location Review action is taking too long. Your changes are still here."
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;

    expect(normaliseLocationReviewRequestError(
      new Error("ExpoModulesCore.UnexpectedException: Network request failed"),
      "action"
    )).toBe("This action needs a connection and could not be completed. Your changes are still here.");
  });

  it("invalidates the current bearer when location evidence returns 401", async () => {
    storeBoundSession("expired-token");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "Login required" }, 401))));

    await expect(fetchLocationReviewEvidence("review-1")).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(getSessionToken()).resolves.toBeNull();
  });

  it("ignores a delayed bootstrap rejection from the session replaced during the request", async () => {
    await setSessionToken("account-a-token", TIMER_STOP_OWNER);
    let finishResponse: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      finishResponse = resolve;
    }));
    vi.stubGlobal("fetch", fetchMock);

    const staleBootstrap = fetchBootstrap();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await setSessionToken("account-b-token", ACCOUNT_B_OWNER);
    finishResponse?.(jsonResponse({ error: "Login required" }, 401));

    await expect(staleBootstrap).rejects.toBeInstanceOf(StaleMobileSessionResponseError);
    await expect(getSessionToken()).resolves.toBe("account-b-token");
  });

  it("ignores a delayed successful bootstrap from the account replaced during the request", async () => {
    await setSessionToken("account-a-token", TIMER_STOP_OWNER);
    let finishResponse: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      finishResponse = resolve;
    }));
    vi.stubGlobal("fetch", fetchMock);

    const staleBootstrap = fetchBootstrap();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await setSessionToken("account-b-token", ACCOUNT_B_OWNER);
    finishResponse?.(jsonResponse({ reviewItems: [] }));

    await expect(staleBootstrap).rejects.toBeInstanceOf(StaleMobileSessionResponseError);
    await expect(getSessionToken()).resolves.toBe("account-b-token");
  });

  it("requests bootstrap data for a selected date", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({
      user: { id: TIMER_STOP_OWNER.userId }, workspace: { id: TIMER_STOP_OWNER.workspaceId },
      entries: [],
      places: [
        {
          id: "30000000-0000-4000-8000-000000000001",
          name: "Kids' school",
          latitude: 51.5,
          longitude: -0.12,
          radiusMeters: 100,
          priority: 5,
          defaultProjectId: null,
          defaultCategoryId: "20000000-0000-4000-8000-000000000001",
          defaultActivityDescription: "School drop-off/pickup"
        }
      ]
    })));
    vi.stubGlobal("fetch", fetchMock);

    const bootstrap = await fetchBootstrap({ date: "2026-07-06" });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/bootstrap?date=2026-07-06",
      expect.objectContaining({
        headers: {
          Authorization: "Bearer session-token",
          "x-dayframe-bootstrap-scope": "mobile",
          "x-dayframe-dashboard-scope": "1"
        }
      })
    );
    expect(bootstrap.places[0].defaultActivityDescription).toBe("School drop-off/pickup");
  });

  it("acknowledges an unchanged dashboard without binding or replacing the account", async () => {
    storeBoundSession("session-token");
    const revision = "same-snapshot";
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 204, headers: { "x-dayframe-dashboard-revision": revision }
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchBootstrapIfChanged({ date: "2026-07-06" }, revision)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/bootstrap?date=2026-07-06",
      expect.objectContaining({ headers: expect.objectContaining({
        Authorization: "Bearer session-token", "x-dayframe-dashboard-revision": revision
      }) })
    );
    await expect(getSessionToken()).resolves.toBe("session-token");
  });

  it("requests a no-store timer fingerprint with the bearer session", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({
      activeEntryId: "entry-1",
      updatedAt: "2026-07-30T15:00:00.000Z",
      serverNow: "2026-07-30T15:00:03.000Z"
    })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchTimerState()).resolves.toEqual({
      activeEntryId: "entry-1",
      updatedAt: "2026-07-30T15:00:00.000Z",
      serverNow: "2026-07-30T15:00:03.000Z"
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/timer-state",
      {
        headers: { Authorization: "Bearer session-token" },
        cache: "no-store",
        credentials: "omit"
      }
    );
  });

  it("clears the bearer session when the timer-state check returns 401", async () => {
    storeBoundSession("expired-token");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "Login required" }, 401))));

    await expect(fetchTimerState()).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(getSessionToken()).resolves.toBeNull();
  });

  it("fails closed when migrating an old unscoped queued Stop", async () => {
    asyncStore.set(
      "dayframe.offlineQueue.v1",
      JSON.stringify([
        {
          ...TIMER_STOP_OWNER,
          source: "mobile_app",
          type: "timer_stop",
          occurredAt: "2026-07-06T08:15:00.000Z",
          localId: "local-1",
          queuedAt: "2026-07-06T08:16:00.000Z",
          rawPayload: { order: 1 }
        }
      ])
    );

    const queue = await readQueue();

    expect(queue).toHaveLength(1);
    expect(queue[0]).toEqual(
      expect.objectContaining({
        failureCount: 1,
        failureKind: "permanent",
        lastError: "Legacy timer Stop has no canonical target and cannot be replayed safely.",
        source: "mobile_app",
        type: "timer_stop",
        localId: "local-1",
        queuedAt: "2026-07-06T08:16:00.000Z",
        rawPayload: { order: 1 }
      })
    );
    expect(queue[0].occurredAt.toISOString()).toBe("2026-07-06T08:15:00.000Z");
  });

  it("delivers one durable entry-scoped Stop with its original identity and timestamp", async () => {
    storeBoundSession("session-token");
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A },
      occurredAt: "2026-08-19T09:00:00.000Z"
    });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({
      eventId: "event-stop",
      outcome: "stopped"
    }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await expect(deliverPendingTimerStop(pending, TIMER_STOP_OWNER)).resolves.toMatchObject({
      status: "delivered"
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(url).toBe("https://dayframe.test/api/events");
    expect(init).toEqual(expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ Authorization: "Bearer session-token" })
    }));
    expect(body).toEqual({
      clientEventId: pending.clientEventId,
      occurredAt: "2026-08-19T09:00:00.000Z",
      rawPayload: {
        origin: "mobile_timer_stop",
        stopScope: "entry",
        targetEntryId: TIMER_TARGET_A
      },
      source: "mobile_app",
      type: "timer_stop"
    });
    await expect(readPendingTimerStops()).resolves.toEqual([]);
  });

  it("retains timer_busy and retries with the same Stop idempotency key", async () => {
    storeBoundSession("session-token");
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A },
      occurredAt: "2026-08-19T09:05:00.000Z"
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ code: "timer_busy", error: "Timer is busy" }, 503))
      .mockResolvedValueOnce(jsonResponse({ eventId: "event-stop", duplicate: true,
        timerCacheEntry: { ...timerRecoveryEntry(TIMER_TARGET_A), stoppedAt: pending.occurredAt }
      }, 200));
    vi.stubGlobal("fetch", fetchMock);

    await expect(deliverPendingTimerStop(pending, TIMER_STOP_OWNER)).resolves.toMatchObject({
      status: "retryable_failure",
      pendingStop: { failureCount: 1, failureKind: "retryable", lastStatusCode: 503 }
    });
    const retained = (await readPendingTimerStops())[0];
    await expect(deliverPendingTimerStop(retained, TIMER_STOP_OWNER)).resolves.toMatchObject({
      status: "delivered"
    });
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies.map((body) => body.clientEventId)).toEqual([
      pending.clientEventId,
      pending.clientEventId
    ]);
    expect(bodies.map((body) => body.occurredAt)).toEqual([
      pending.occurredAt,
      pending.occurredAt
    ]);
  });

  it("retains an in-flight Stop when finite background execution expires", async () => {
    storeBoundSession("session-token");
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    const controller = new AbortController();
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const delivery = synchronisePendingTimerStops({
      correlations: new Map(),
      owner: TIMER_STOP_OWNER,
      signal: controller.signal
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort(new Error("Background execution expired."));

    await expect(delivery).resolves.toMatchObject({
      deliveredCount: 0,
      remaining: [expect.objectContaining({
        clientEventId: pending.clientEventId,
        failureKind: "retryable"
      })],
      transportFailure: true
    });
  });

  it("keeps a permanent Stop rejection visible without converting it to offline success", async () => {
    storeBoundSession("session-token");
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(
      jsonResponse({ error: "Invalid target" }, 422)
    )));

    await expect(deliverPendingTimerStop(pending, TIMER_STOP_OWNER)).resolves.toMatchObject({
      status: "permanent_failure",
      pendingStop: { failureKind: "permanent", lastStatusCode: 422 }
    });
    await expect(readPendingTimerStops()).resolves.toEqual([
      expect.objectContaining({ clientEventId: pending.clientEventId, failureKind: "permanent" })
    ]);
  });

  it("reports the exact newly rejected Stop for safe optimistic rollback", async () => {
    storeBoundSession("session-token");
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(
      jsonResponse({ error: "Invalid target" }, 422)
    )));

    await expect(synchronisePendingTimerStops({
      correlations: new Map(),
      owner: TIMER_STOP_OWNER
    })).resolves.toMatchObject({
      deliveredCount: 0,
      needsAttentionCount: 1,
      permanentRejectedCount: 1,
      permanentRejectedClientEventIds: [pending.clientEventId],
      remaining: [expect.objectContaining({
        clientEventId: pending.clientEventId,
        failureKind: "permanent"
      })],
      transportFailure: false
    });
  });

  it("does not deliver another account's pending Stop", async () => {
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(deliverPendingTimerStop(pending, {
      userId: "user-b",
      workspaceId: "workspace-b"
    })).resolves.toMatchObject({ status: "account_mismatch" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not send an owned Stop after the active mobile account changes", async () => {
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    await activateMobileAccount({ userId: "user-b", workspaceId: "workspace-b" });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(deliverPendingTimerStop(pending, TIMER_STOP_OWNER))
      .resolves.toMatchObject({ status: "session_changed" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not dispatch an account A Stop when the deferred token read switches to account B", async () => {
    let finishTokenRead: ((token: string | null) => void) | undefined;
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() =>
      new Promise<string | null>((resolve) => {
        finishTokenRead = resolve;
      })
    );
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const delivery = deliverPendingTimerStop(pending, TIMER_STOP_OWNER);
    await vi.waitFor(() => expect(finishTokenRead).toBeTypeOf("function"));
    const replacementLogin = setSessionToken("account-b-token", ACCOUNT_B_OWNER);
    finishTokenRead?.("account-a-token");

    await expect(delivery).resolves.toMatchObject({ status: "session_changed" });
    await replacementLogin;
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(getSessionToken()).resolves.toBe("account-b-token");
    await expect(readPendingTimerStops()).resolves.toEqual([
      expect.objectContaining({ clientEventId: pending.clientEventId })
    ]);
  });

  it("bounds mobile Stop delivery at eight seconds and retains it for retry", async () => {
    vi.useFakeTimers();
    storeBoundSession("session-token");
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));

    const delivery = deliverPendingTimerStop(pending, TIMER_STOP_OWNER);
    await vi.advanceTimersByTimeAsync(7_999);
    expect((await readPendingTimerStops())[0]?.failureCount).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(delivery).resolves.toMatchObject({ status: "retryable_failure" });
    await expect(readPendingTimerStops()).resolves.toEqual([
      expect.objectContaining({
        clientEventId: pending.clientEventId,
        failureKind: "retryable",
        lastError: "Timer Stop is still pending. tocblocs will retry automatically."
      })
    ]);
  });

  it("releases a pending Stop when the server error body stalls after headers", async () => {
    vi.useFakeTimers();
    storeBoundSession("session-token");
    const pending = await getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream(), { status: 503 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    let outcome: Awaited<ReturnType<typeof deliverPendingTimerStop>> | undefined;
    void deliverPendingTimerStop(pending, TIMER_STOP_OWNER).then((result) => { outcome = result; });

    await vi.advanceTimersByTimeAsync(8_000);
    expect(outcome).toMatchObject({ status: "retryable_failure" });
    const [retained] = await readPendingTimerStops();
    expect(retained?.clientEventId).toBe(pending.clientEventId);
    expect(await deliverPendingTimerStop(retained, TIMER_STOP_OWNER)).toMatchObject({ status: "delivered" });
    expect(fetchMock.mock.calls[1][1].body).toBe(fetchMock.mock.calls[0][1].body);
    expect(await readPendingTimerStops()).toEqual([]);
  });

  it("removes waiting location readings with Clear history and keeps everything else", async () => {
    storeBoundSession("session-token");
    const event = (localId: string, source: string, type: string, rawPayload: Record<string, unknown>) =>
      storedQueuedEvent({ localId, source, type, rawPayload });
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([
      event("learned", "location_learning", "learned_place_visit", { latitude: 51.5, longitude: -0.1 }),
      event("trip", "location_learning", "commute_detected", { fromPlaceId: "a", toPlaceId: "b" }),
      event("start", "mobile_app", "timer_start", {}),
      { ...event("since", "location_learning", "learned_place_visit", { latitude: 2, longitude: 2 }), queuedAt: "2026-12-30T12:00:01.000Z" },
      { ...event("other", "location_learning", "learned_place_visit", { latitude: 1, longitude: 1 }), userId: "someone-else" }
    ]));
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, deletedEvidenceCount: 0 }, 200)));
    await deleteRecentLocationEvidence();
    expect((JSON.parse(asyncStore.get("dayframe.offlineQueue.v1")!) as { localId: string }[]).map((item) => item.localId))
      .toEqual(["trip", "start", "since", "other"]);
  });

  it("clears the copies kept for a question's map too, and says so when they can't be deleted", async () => {
    storeBoundSession("session-token");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, deletedEvidenceCount: 0 }, 200)));
    clearEvidenceCopies.mockClear();
    await deleteRecentLocationEvidence();
    expect(clearEvidenceCopies).toHaveBeenCalledExactlyOnceWith(TIMER_STOP_OWNER);
    clearEvidenceCopies.mockRejectedValueOnce(new Error("Synthetic Review failure"));
    await expect(deleteRecentLocationEvidence()).rejects.toThrow("Synthetic Review failure");
    // An answer older than a clearing already done here, and finished, touches nothing.
    clearEvidenceCopies.mockClear();
    clearHistory.mockResolvedValueOnce({ deletedCount: 0, superseded: true });
    unfinishedClearing.mockResolvedValueOnce(null);
    await deleteRecentLocationEvidence();
    expect(clearEvidenceCopies).not.toHaveBeenCalled();
  });

  it("sends one Clear history at a time", async () => {
    storeBoundSession("session-token");
    const answers: Array<() => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      answers.push(() => resolve(jsonResponse({ ok: true, deletedEvidenceCount: 0 }, 200) as Response));
    }));
    vi.stubGlobal("fetch", fetchMock);
    const first = deleteRecentLocationEvidence(), second = deleteRecentLocationEvidence();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answers[0]();
    await first;
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]();
    await second;
  });

  it("deletes the signed-out account's waiting readings when no account is active", async () => {
    storeBoundSession("session-token");
    const item = storedQueuedEvent({ localId: "learned", source: "location_learning", type: "learned_place_visit", rawPayload: { latitude: 51.5, longitude: -0.1 } });
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([item]));
    await (await import("./mobileAccount")).deactivateMobileAccount(TIMER_STOP_OWNER);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true })));
    await logout();
    expect(asyncStore.get("dayframe.offlineQueue.v1") ?? "").not.toContain("latitude");
  });

  it("deletes a kept-aside queue that names a position with the location history, and keeps one that doesn't", async () => {
    storeBoundSession("session-token");
    const key = "dayframe.offlineQueue.quarantine.v1";
    const copy = { container: "activity_queue", quarantinedAt: new Date().toISOString(), reason: "test", byteLength: 1, ownerKey: null, launch: "x" };
    asyncStore.set(key, JSON.stringify([{ ...copy, raw: '[{"latitude": 51.5' }, { ...copy, raw: '[{"type": "timer_start"' }]));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, deletedEvidenceCount: 0 }), { status: 200 })));
    await deleteRecentLocationEvidence();
    const kept = JSON.parse(asyncStore.get(key)!) as { raw?: string; removal?: string }[];
    expect(kept.map((record) => [record.raw, record.removal])).toEqual([[undefined, "location_cleared"], ['[{"type": "timer_start"', undefined]]);
  });

  it("never gives queued work without an account to whoever is signed in, and keeps it aside", async () => {
    const { userId: _user, workspaceId: _workspace, ...unowned } = storedQueuedEvent({ localId: "unowned" });
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([unowned, storedQueuedEvent({ localId: "owned" })]));

    expect((await readQueue()).map((item) => item.localId)).toEqual(["owned"]);
    await vi.waitFor(() => expect(JSON.parse(asyncStore.get("dayframe.offlineQueue.v1")!)).toHaveLength(1));
    expect([...asyncStore.values()].some((value) => value.includes("Queued records had no account."))).toBe(true);
  });

  it("migrates stale queue workspace fields without losing Health payload details", async () => {
    asyncStore.set(
      "dayframe.offlineQueue.v1",
      JSON.stringify([
        storedQueuedEvent({
          source: "health_sleep",
          type: "health_sleep_import",
          workspaceId: TIMER_STOP_OWNER.workspaceId,
          userId: TIMER_STOP_OWNER.userId,
          clientEventId: "stale-client-event-id",
          rawPayload: {
            provider: "healthkit",
            externalSampleId: "sleep-sample-1",
            workspaceId: "00000000-0000-4000-8000-000000000010"
          }
        })
      ])
    );

    const queue = await readQueue();

    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject(TIMER_STOP_OWNER);
    expect((queue[0] as Record<string, unknown>).clientEventId).toBeUndefined();
    expect(queue[0].rawPayload).toEqual({
      provider: "healthkit",
      externalSampleId: "sleep-sample-1",
      workspaceId: "00000000-0000-4000-8000-000000000010"
    });
  });


  it.each(["all", "non_timer"] as const)("preserves caller cancellation during %s Health delivery",async(eventScope)=>{
    storeBoundSession("session-token");
    asyncStore.set("dayframe.offlineQueue.v1",JSON.stringify([storedQueuedEvent({source:"health_sleep",type:"health_sleep_import"})]));
    const controller=new AbortController();let observed:AbortSignal|null|undefined;
    let started!:()=>void;const fetching=new Promise<void>(resolve=>{started=resolve;});
    vi.stubGlobal("fetch",vi.fn((_url:string,options:RequestInit)=>{
      observed=options.signal;started();return new Promise<Response>(()=>undefined);
    }));
    const pass=syncQueue({eventScope,signal:controller.signal});await fetching;controller.abort();
    expect(observed?.aborted).toBe(true);await pass;
    expect(await readQueue()).toHaveLength(1);
  });

  it("delivers a queued Watch Start only through the guarded command and treats an active timer as a refusal", async () => {
    storeBoundSession("session-token");
    const occurredAt = new Date("2026-10-22T10:00:00.000Z");
    await enqueueEvent({
      owner: TIMER_STOP_OWNER, localId: "watch-start", source: "mobile_app", type: "timer_start",
      occurredAt, rawPayload: { origin: "watch_timer_start" }
    });
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) =>
      jsonResponse({ code: "timer_switch_conflict", error: "The timer changed." }, 409));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue({ eventScope: "timer_mutations", forceRetry: true });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toMatch(/\/api\/time-entries$/);
    expect(new Headers(request.headers).get("X-Dayframe-Client-Command-Id")).toBe("watch-start");
    expect(JSON.parse(String(request.body))).toMatchObject({
      mode: "watch-start", source: "mobile_app", startedAt: occurredAt.toISOString(),
      startCommand: { ...TIMER_STOP_OWNER, activeEntryId: null }
    });
    expect(result.failed).toEqual([expect.objectContaining({ localId: "watch-start", failureKind: "permanent" })]);
  });

  // Stability audit 22 Oct 2026 (iphone-timer-sync-3): the rollback for a refused queued Start had no
  // caller, so its Stops waited forever and one of its Edits held the account's Edit/Delete outbox.
  it("settles what waits on a queued Start the server permanently refuses", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      owner: TIMER_STOP_OWNER, localId: "optimistic-refused", source: "mobile_app", type: "timer_start",
      occurredAt: new Date("2026-10-22T10:00:00.000Z"), rawPayload: { origin: "mobile_timer_start" }
    });
    await persistPendingTimerStop({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: "optimistic-refused" } });
    const { enqueueTimeEntryUpdate, listTimeEntrySyncIssues } = await import("./timeEntryOutbox");
    await enqueueTimeEntryUpdate({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: "optimistic-refused" }, patch: { description: "Typed after Start" } });
    const { subscribeRefusedTimerStarts } = await import("./api");
    const refused = vi.fn();
    const unsubscribe = subscribeRefusedTimerStarts(refused);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ code: "timer_start_before_running_block", error: "late" }, 422)));
    // The first settlement can't write the Edit/Delete outbox; the next pass settles it (Codex r1 on #532).
    let failOutboxOnce = true;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (key === "dayframe.timeEntryOutbox.v1" && failOutboxOnce) {
        failOutboxOnce = false;
        throw new Error("disk full");
      }
      asyncStore.set(key, value);
    });

    await syncQueue({ eventScope: "timer_mutations", forceRetry: true });
    expect(await listTimeEntrySyncIssues(TIMER_STOP_OWNER)).toEqual([]);
    await syncQueue({ eventScope: "timer_mutations", forceRetry: true });
    unsubscribe();

    expect(refused).toHaveBeenCalledOnce();
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ localId: "optimistic-refused", owner: TIMER_STOP_OWNER }));
    const { readPendingTimerStops } = await import("./timerStopOutbox");
    expect((await readPendingTimerStops()).filter((stop) => stop.optimisticEntryId === "optimistic-refused")).toEqual([]);
    expect((await listTimeEntrySyncIssues(TIMER_STOP_OWNER)).map((issue) => issue.lastError)).toEqual(["The block this change was for was never saved."]);
    vi.mocked(AsyncStorage.setItem).mockImplementation((key: string, value: string) => {
      asyncStore.set(key, value);
      return Promise.resolve();
    });
  });

  it("keeps queued Start, held Split and later Switch in durable causal order after relaunch", async () => {
    storeBoundSession("session-token");
    const outbox = await import("./timeEntryOutbox");
    const original = "optimistic-active-timer:original";
    const secondLocalId = "optimistic-active-timer:split:second";
    const secondId = "80000000-0000-4000-8000-000000000002";
    const later = "optimistic-active-timer:later";
    const splitAt = "2026-08-22T10:30:00.000Z";
    const firstUpdatedAt = "2026-08-22T11:00:00.000Z";
    const switchedAt = "2026-08-22T11:02:00.000Z";
    await enqueueEvent({ owner: TIMER_STOP_OWNER, localId: original, source: "mobile_app", type: "timer_start" });
    const split = await outbox.enqueueTimeEntrySplit({
      owner: TIMER_STOP_OWNER, target: { optimisticEntryId: original },
      splitAt, splitEntryLocalId: secondLocalId,
      deliverAfter: new Date(Date.now() + 30_000).toISOString()
    });
    await enqueueEvent({
      owner: TIMER_STOP_OWNER, localId: later, source: "mobile_app", type: "timer_start",
      replacesRunningSplitEntryId: secondLocalId
    });
    outbox.__resetTimeEntryOutboxForTests();
    expect((await readQueue()).map((event) => [event.localId, event.afterRunningSplitIds, event.runningSplitPredecessorId])).toEqual([
      [original, undefined, undefined], [later, [split.clientCommandId], split.clientCommandId]
    ]);
    const calls: string[] = [];
    let splitReplyLost = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string, request: RequestInit) => {
      if (url.endsWith(`/api/time-entries/${secondId}`)) {
        calls.push("canonical-second");
        return jsonResponse({ entry: { id: secondId, startedAt: splitAt, stoppedAt: switchedAt, updatedAt: switchedAt } });
      }
      const body = JSON.parse(String(request.body));
      if (url.endsWith("/api/time-entries")) {
        calls.push("split");
        expect(body).toMatchObject({ mode: "split-running", entryId: TIMER_TARGET_A });
        expect(new Headers(request.headers).get("X-Dayframe-Client-Command-Id")).toBe(split.clientCommandId);
        if (splitReplyLost) {
          splitReplyLost = false;
          throw new TypeError("Network request failed");
        }
        return jsonResponse({
          newEntryId: secondId, replayed: true,
          entries: [{ id: TIMER_TARGET_A, stoppedAt: splitAt, updatedAt: firstUpdatedAt },
            { id: secondId, stoppedAt: null, updatedAt: firstUpdatedAt }]
        });
      }
      expect(body).not.toHaveProperty("afterRunningSplitIds");
      expect(body).not.toHaveProperty("runningSplitPredecessorId");
      expect(body).not.toHaveProperty("replacesRunningSplitEntryId");
      calls.push(body.clientEventId);
      return jsonResponse({
        eventId: `receipt-${body.clientEventId}`,
        timeEntryId: body.clientEventId === original ? TIMER_TARGET_A : "80000000-0000-4000-8000-000000000003"
      });
    }));
    await expect(syncQueue({ eventScope: "timer_mutations", forceRetry: true }))
      .resolves.toMatchObject({ synced: [original], remainingCount: 1, stopped: true });
    expect(calls).toEqual([original]);
    await outbox.releaseTimeEntryCommands([split.clientCommandId]);
    await expect(syncQueue({ eventScope: "timer_mutations", forceRetry: true }))
      .resolves.toMatchObject({ synced: [], remainingCount: 1, stopped: true });
    expect(calls).toEqual([original, "split"]);
    outbox.__resetTimeEntryOutboxForTests();
    await expect(syncQueue({ eventScope: "timer_mutations", forceRetry: true }))
      .resolves.toMatchObject({ synced: [later], remainingCount: 0, stopped: false });
    expect(calls).toEqual([original, "split", "split", later, "canonical-second"]);
    const receipts = await outbox.readPendingTimeEntryCommands(TIMER_STOP_OWNER, { includeRunningSplitReceipts: true });
    expect(receipts[0]?.split?.receipt).toMatchObject({ secondEntryId: secondId, secondStoppedAt: switchedAt });
  });

  it("settles only the exact predecessor when Switch is queued after the split is acknowledged", async () => {
    storeBoundSession("session-token");
    const owner = TIMER_STOP_OWNER;
    const outbox = await import("./timeEntryOutbox");
    const secondId = "80000000-0000-4000-8000-000000000002";
    const otherFirst = "80000000-0000-4000-8000-000000000003";
    const otherSecond = "80000000-0000-4000-8000-000000000004";
    const nextTimer = "80000000-0000-4000-8000-000000000005";
    const splitAt = "2026-08-22T10:30:00.000Z";
    const splitUpdatedAt = "2026-08-22T11:00:00.000Z";
    const switchedAt = "2026-08-22T11:02:00.000Z";
    const firstSplit = await outbox.enqueueTimeEntrySplit({
      owner, target: { targetEntryId: TIMER_TARGET_A }, splitAt, splitEntryLocalId: "optimistic-active-timer:split:first"
    });
    const unrelatedSplit = await outbox.enqueueTimeEntrySplit({
      owner, target: { targetEntryId: otherFirst }, splitAt, splitEntryLocalId: "optimistic-active-timer:split:other"
    });
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, request: RequestInit) => {
      if (url.endsWith("/api/time-entries")) {
        const { entryId } = JSON.parse(String(request.body));
        const newEntryId = entryId === TIMER_TARGET_A ? secondId : otherSecond;
        return jsonResponse({
          id: entryId, newEntryId,
          entries: [{ id: entryId, stoppedAt: splitAt, updatedAt: splitUpdatedAt },
            { id: newEntryId, stoppedAt: null, updatedAt: splitUpdatedAt }]
        });
      }
      if (url.endsWith("/api/events")) return jsonResponse({ eventId: "switch-receipt", timeEntryId: nextTimer });
      fetched.push(url);
      return jsonResponse({ entry: { id: secondId, startedAt: splitAt, stoppedAt: switchedAt, updatedAt: switchedAt } });
    }));
    await expect(outbox.synchroniseTimeEntryCommands({ owner, correlations: new Map(), force: true }))
      .resolves.toMatchObject({ deliveredCount: 2, waitingCount: 0 });
    const later = "optimistic-active-timer:later";
    await enqueueEvent({
      owner, localId: later, source: "mobile_app", type: "timer_start", replacesRunningSplitEntryId: secondId
    });
    outbox.__resetTimeEntryOutboxForTests();
    const [queued] = await readQueue();
    expect(queued?.afterRunningSplitIds).toBeUndefined();
    expect(queued?.runningSplitPredecessorId).toBe(firstSplit.clientCommandId);
    await expect(syncQueue({ eventScope: "timer_mutations", forceRetry: true }))
      .resolves.toMatchObject({ synced: [later], remainingCount: 0 });
    expect(fetched).toEqual([`https://dayframe.test/api/time-entries/${secondId}`]);
    const receipts = await outbox.readPendingTimeEntryCommands(owner, { includeRunningSplitReceipts: true });
    expect(receipts.find((item) => item.clientCommandId === firstSplit.clientCommandId)?.split?.receipt)
      .toMatchObject({ secondEntryId: secondId, secondStoppedAt: switchedAt });
    const unrelatedReceipt = receipts.find((item) => item.clientCommandId === unrelatedSplit.clientCommandId)?.split?.receipt;
    expect(unrelatedReceipt?.secondEntryId).toBe(otherSecond);
    expect(unrelatedReceipt?.secondStoppedAt).toBeUndefined();
  });

  it.each(["unchanged", "changed", "missing"])(
    "keeps concurrent Stop settled when the Split response's first row is %s",
    async (firstRow) => {
      storeBoundSession("session-token");
      const owner = TIMER_STOP_OWNER;
      const outbox = await import("./timeEntryOutbox");
      const secondId = "80000000-0000-4000-8000-000000000002";
      const secondLocalId = "optimistic-active-timer:split:second";
      const splitAt = "2026-08-22T10:30:00.000Z";
      const firstEnd = firstRow === "changed" ? "2026-08-22T10:25:00.000Z" : splitAt;
      const splitUpdatedAt = "2026-08-22T11:00:00.000Z";
      const stoppedAt = "2026-08-22T11:05:00.000Z";
      await outbox.enqueueTimeEntrySplit({ owner, target: { targetEntryId: TIMER_TARGET_A }, splitAt, splitEntryLocalId: secondLocalId });
      const stop = await getOrCreatePendingStop({ owner, target: { optimisticEntryId: secondLocalId }, occurredAt: stoppedAt });
      const calls: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, request: RequestInit) => {
        if (url.endsWith("/api/time-entries")) {
          calls.push("split");
          return jsonResponse({
            id: TIMER_TARGET_A, newEntryId: secondId,
            entries: [
              ...(firstRow === "missing" ? [] : [{ id: TIMER_TARGET_A, stoppedAt: firstEnd, updatedAt: splitUpdatedAt }]),
              { id: secondId, stoppedAt: null, updatedAt: splitUpdatedAt }
            ]
          });
        }
        if (url.endsWith("/api/events")) {
          calls.push("stop");
          expect(JSON.parse(String(request.body))).toMatchObject({
            clientEventId: stop.clientEventId, occurredAt: stoppedAt, rawPayload: { targetEntryId: secondId }
          });
          return jsonResponse({ eventId: "stop-receipt" });
        }
        calls.push("canonical-second");
        expect(url).toBe(`https://dayframe.test/api/time-entries/${secondId}`);
        return jsonResponse({ entry: { id: secondId, startedAt: splitAt, stoppedAt, updatedAt: stoppedAt } });
      }));
      const correlationVisible = deferred<void>();
      const finishCorrelationWrite = deferred<void>();
      const storageWrite = vi.mocked(AsyncStorage.setItem);
      const originalWrite = storageWrite.getMockImplementation()!;
      storageWrite.mockImplementation(async (key, value) => {
        await originalWrite(key, value);
        if (key === "dayframe.timerEntryIdCorrelations.v1") {
          correlationVisible.resolve();
          await finishCorrelationWrite.promise;
        }
      });
      const splitPass = outbox.synchroniseTimeEntryCommands({ owner, correlations: new Map(), force: true });
      try {
        await Promise.race([
          correlationVisible.promise,
          splitPass.then(() => { throw new Error("Split finished before publishing its correlation"); })
        ]);
        expect(calls).toEqual(["split"]);
        await expect(synchronisePendingTimerStops({ owner, correlations: await readTimerEntryIdCorrelations(owner) }))
          .resolves.toMatchObject({ deliveredCount: 1, remaining: [] });
        expect(calls).toEqual(["split", "stop", "canonical-second"]);
        const during = await outbox.readPendingTimeEntryCommands(owner, { includeRunningSplitReceipts: true });
        expect(during[0]?.split?.receipt).toMatchObject({
          firstEntryId: TIMER_TARGET_A, secondEntryId: secondId, secondStoppedAt: stoppedAt, correlationPending: true
        });
      } finally {
        finishCorrelationWrite.resolve();
        await splitPass;
        storageWrite.mockImplementation(originalWrite);
      }
      expect(await readPendingTimerStops()).toEqual([]);
      outbox.__resetTimeEntryOutboxForTests();
      const timeEntryCommands = await outbox.readPendingTimeEntryCommands(owner, { includeRunningSplitReceipts: true });
      const receipt = timeEntryCommands[0]?.split?.receipt;
      expect(receipt?.correlationPending).toBeUndefined();
      expect(receipt?.secondStoppedAt).toBe(stoppedAt);
      const first = { ...timerRecoveryEntry(TIMER_TARGET_A), updatedAt: "2026-08-22T10:00:00.000Z" };
      const second = { ...first, id: secondId, startedAt: splitAt, updatedAt: splitUpdatedAt };
      const work = { owner, timeEntryCommands, activityEvents: [], timerStops: [], correlations: new Map<string, string>() };
      const fromFirst = projectDurableLocalWork(timerRecoveryBootstrap(first), work);
      expect(fromFirst.activeEntry).toBeNull();
      expect(fromFirst.entries.find((entry) => entry.id === TIMER_TARGET_A)?.stoppedAt)
        .toBe(firstRow === "missing" ? undefined : firstEnd);
      const fromSecond = projectDurableLocalWork(timerRecoveryBootstrap(second), work);
      expect(fromSecond.activeEntry).toBeNull();
      expect(fromSecond.entries.find((entry) => entry.id === secondId)?.stoppedAt).toBe(stoppedAt);
    }
  );

  it("keeps a queued Stop visible after relaunch before and after repairing the Split correlation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T11:00:00.000Z"));
    storeBoundSession("session-token");
    const owner = TIMER_STOP_OWNER;
    const outbox = await import("./timeEntryOutbox");
    const secondId = "80000000-0000-4000-8000-000000000002";
    const secondLocalId = "optimistic-active-timer:split:second";
    const splitAt = "2026-08-22T10:30:00.000Z";
    const splitUpdatedAt = "2026-08-22T11:00:00.000Z";
    const stoppedAt = "2026-08-22T11:05:00.000Z";
    await outbox.enqueueTimeEntrySplit({ owner, target: { targetEntryId: TIMER_TARGET_A }, splitAt, splitEntryLocalId: secondLocalId });
    await getOrCreatePendingStop({ owner, target: { optimisticEntryId: secondLocalId }, occurredAt: stoppedAt });
    const fetch = vi.fn(async () => jsonResponse({
      id: TIMER_TARGET_A, newEntryId: secondId,
      entries: [{ id: TIMER_TARGET_A, stoppedAt: splitAt, updatedAt: splitUpdatedAt },
        { id: secondId, stoppedAt: null, updatedAt: splitUpdatedAt }]
    }));
    vi.stubGlobal("fetch", fetch);
    const storageWrite = vi.mocked(AsyncStorage.setItem);
    const originalWrite = storageWrite.getMockImplementation()!;
    storageWrite.mockImplementation(async (key, value) => {
      if (key === "dayframe.timerEntryIdCorrelations.v1") throw new Error("Storage unavailable");
      await originalWrite(key, value);
    });
    try {
      await expect(outbox.synchroniseTimeEntryCommands({ owner, correlations: new Map(), force: true }))
        .resolves.toMatchObject({ deliveredCount: 0, waitingCount: 1, reason: "retryable_failure" });
    } finally {
      storageWrite.mockImplementation(originalWrite);
    }
    const first = { ...timerRecoveryEntry(TIMER_TARGET_A), updatedAt: "2026-08-22T10:00:00.000Z" };
    const second = { ...first, id: secondId, startedAt: splitAt, updatedAt: splitUpdatedAt };
    async function readAfterRelaunch() {
      outbox.__resetTimeEntryOutboxForTests();
      const timeEntryCommands = await outbox.readPendingTimeEntryCommands(owner, { includeRunningSplitReceipts: true });
      const timerStops = await readPendingTimerStops();
      const correlations = await readTimerEntryIdCorrelations(owner);
      const work = { owner, timeEntryCommands, activityEvents: [], timerStops, correlations };
      return { correlations, timeEntryCommands, timerStops, projections: [first, second].map((cached) =>
        projectDurableLocalWork(timerRecoveryBootstrap(cached), work)) };
    }
    const beforeRepair = await readAfterRelaunch();
    expect(beforeRepair.timeEntryCommands[0]?.split?.receipt?.correlationPending).toBe(true);
    expect(beforeRepair.correlations.size).toBe(0);
    expect(beforeRepair.timerStops[0]?.targetEntryId).toBeUndefined();
    await expect(synchronisePendingTimerStops({ owner, correlations: beforeRepair.correlations }))
      .resolves.toMatchObject({ deliveredCount: 0 });
    await expect(outbox.synchroniseTimeEntryCommands({ owner, correlations: new Map(), force: true }))
      .resolves.toMatchObject({ deliveredCount: 1, waitingCount: 0 });
    const afterRepair = await readAfterRelaunch();
    expect(afterRepair.correlations.get(secondLocalId)).toBe(secondId);
    expect(fetch).toHaveBeenCalledOnce();
    expect(afterRepair.projections).toEqual(beforeRepair.projections);
    for (const projected of beforeRepair.projections) {
      expect(projected.activeEntry).toBeNull();
      expect(projected.entries.find((entry) => entry.id === secondId)?.stoppedAt).toBe(stoppedAt);
    }
  });

  it("settles the exact Stop end before removing the Stop and does not resurrect the split on relaunch", async () => {
    storeBoundSession("session-token");
    const outbox = await import("./timeEntryOutbox");
    const owner = TIMER_STOP_OWNER;
    const secondId = "80000000-0000-4000-8000-000000000002";
    const splitAt = "2026-08-22T10:30:00.000Z";
    const firstUpdatedAt = "2026-08-22T11:00:00.000Z";
    const stoppedAt = "2026-08-22T11:05:00.000Z";
    const updatedAt = "2026-08-22T11:07:00.000Z";
    const secondLocalId = "optimistic-active-timer:split:second";
    await outbox.enqueueTimeEntrySplit({ owner, target: { targetEntryId: TIMER_TARGET_A }, splitAt, splitEntryLocalId: secondLocalId });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      newEntryId: secondId,
      entries: [{ id: TIMER_TARGET_A, stoppedAt: splitAt, updatedAt: firstUpdatedAt },
        { id: secondId, stoppedAt: null, updatedAt: firstUpdatedAt }]
    })));
    await outbox.synchroniseTimeEntryCommands({ owner, correlations: new Map(), force: true });
    const pending = await getOrCreatePendingStop({
      owner, target: { targetEntryId: secondId }, occurredAt: "2026-08-22T11:06:00.000Z"
    });
    const ids: string[] = [];
    let getFails = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string, request: RequestInit) => {
      if (url.endsWith("/api/events")) {
        const event = JSON.parse(String(request.body));
        ids.push(event.clientEventId);
        expect(event.rawPayload.targetEntryId).toBe(secondId);
        return jsonResponse({ eventId: "stop-receipt", duplicate: ids.length > 1 });
      }
      expect(url).toBe(`https://dayframe.test/api/time-entries/${secondId}`);
      if (getFails) {
        getFails = false;
        return jsonResponse({ error: "Please retry" }, 503);
      }
      return jsonResponse({ entry: { id: secondId, startedAt: splitAt, stoppedAt, updatedAt } });
    }));
    await expect(deliverPendingTimerStop(pending, owner)).resolves.toMatchObject({ status: "retryable_failure" });
    expect((await readPendingTimerStops())[0]?.clientEventId).toBe(pending.clientEventId);
    await expect(deliverPendingTimerStop(pending, owner)).resolves.toMatchObject({ status: "delivered" });
    expect(ids).toEqual([pending.clientEventId, pending.clientEventId]);
    expect(await readPendingTimerStops()).toEqual([]);
    outbox.__resetTimeEntryOutboxForTests();
    const timeEntryCommands = await outbox.readPendingTimeEntryCommands(owner, { includeRunningSplitReceipts: true });
    expect(timeEntryCommands[0]?.split?.receipt).toMatchObject({
      secondEntryId: secondId, secondStoppedAt: stoppedAt, secondUpdatedAt: updatedAt
    });
    const original = {
      id: TIMER_TARGET_A, startedAt: "2026-08-22T10:00:00.000Z",
      stoppedAt: null, updatedAt: "2026-08-22T10:00:00.000Z", categoryId: null
    } as MobileBootstrap["entries"][number];
    const second = { ...original, id: secondId, startedAt: splitAt, updatedAt: firstUpdatedAt };
    function project(activeEntry: typeof original, entries = [activeEntry]) {
      return projectDurableLocalWork(
        { activeEntry, entries, categories: [] } as unknown as MobileBootstrap,
        { owner, timeEntryCommands, activityEvents: [], timerStops: [], correlations: new Map() }
      );
    }
    for (const cached of [original, second]) {
      const after = project(cached);
      expect(after.activeEntry).toBeNull();
      expect(after.entries.find((entry) => entry.id === secondId)?.stoppedAt).toBe(stoppedAt);
    }
    const newer = { ...second, updatedAt: "2026-08-22T11:08:00.000Z" };
    expect(project(newer).activeEntry).toEqual(newer);
    const replacement = { ...newer, id: "another-timer" };
    expect(project(replacement, [replacement, second]).activeEntry).toEqual(replacement);
  });

  // Codex r2 on #532: a failed settlement write, then Clear in Sync help, left the refused Start's Edit
  // waiting forever (`dependency_wait`) and holding unrelated Edits behind it.
  it("settles a refused Start's Edit before Clear removes the Start, holding it while storage fails", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      owner: TIMER_STOP_OWNER, localId: "optimistic-cleared", source: "mobile_app", type: "timer_start",
      occurredAt: new Date("2026-10-22T10:00:00.000Z"), rawPayload: { origin: "mobile_timer_start" }
    });
    const outbox = await import("./timeEntryOutbox");
    await outbox.enqueueTimeEntryUpdate({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: "optimistic-cleared" }, patch: { description: "Typed after Start" } });
    await outbox.enqueueTimeEntryUpdate({ owner: TIMER_STOP_OWNER, target: { targetEntryId: "entry-saved" }, patch: { description: "Unrelated" } });
    const fetchMock = vi.fn(async (url: string) => String(url).includes("/api/events")
      ? jsonResponse({ code: "timer_start_before_running_block", error: "late" }, 422)
      : new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    let failOutboxWrites = 2;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (key === "dayframe.timeEntryOutbox.v1" && failOutboxWrites > 0) {
        failOutboxWrites -= 1;
        throw new Error("disk full");
      }
      asyncStore.set(key, value);
    });

    try {
      // The pass's settlement write fails, and so does the first Clear's: the Start is held, not dropped.
      await syncQueue({ eventScope: "timer_mutations", forceRetry: true });
      await expect(clearFailedQueuedEvents()).resolves.toMatchObject({ removedCount: 0, heldCount: 1 });
      expect((await readQueue()).map((item) => item.localId)).toEqual(["optimistic-cleared"]);

      // Storage recovers: Clear settles the Edit, then removes the Start.
      await expect(clearFailedQueuedEvents()).resolves.toMatchObject({ removedCount: 1, heldCount: 0 });
      expect(await readQueue()).toEqual([]);
      expect(await outbox.listTimeEntrySyncIssues(TIMER_STOP_OWNER)).toEqual([
        expect.objectContaining({ optimisticEntryId: "optimistic-cleared", refusedStart: true })
      ]);
      await expect(outbox.synchroniseTimeEntryCommands({ owner: TIMER_STOP_OWNER, correlations: new Map(), force: true }))
        .resolves.toMatchObject({ deliveredCount: 1 });
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain("https://dayframe.test/api/time-entries/entry-saved");
    } finally {
      vi.mocked(AsyncStorage.setItem).mockImplementation((key: string, value: string) => {
        asyncStore.set(key, value);
        return Promise.resolve();
      });
    }
  });

  // Codex r3 on #532: a group deletion whose first write was paused wrote its refused member's Delete
  // after settlement and Clear, so it waited for a Start that no longer existed (`dependency_wait`)
  // and held an unrelated Edit behind it. The refusal fence refuses it as it is written.
  it("refuses a Delete written for a refused Start after settlement and Clear, so it holds nothing", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      owner: TIMER_STOP_OWNER, localId: "optimistic-late", source: "mobile_app", type: "timer_start",
      occurredAt: new Date("2026-10-22T10:00:00.000Z"), rawPayload: { origin: "mobile_timer_start" }
    });
    await persistPendingTimerStop({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: "optimistic-late" } });
    const outbox = await import("./timeEntryOutbox");
    const fetchMock = vi.fn(async (url: string) => String(url).includes("/api/events")
      ? jsonResponse({ code: "timer_start_before_running_block", error: "late" }, 422)
      : new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    // The group deletion's first outbox write is paused (a slow disk) while the refusal arrives.
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    let firstWriteStarted!: () => void;
    const firstWriteBegan = new Promise<void>((resolve) => { firstWriteStarted = resolve; });
    let stopsSettled = false;
    let pauseNextOutboxWrite = true;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (key === "dayframe.timeEntryOutbox.v1" && pauseNextOutboxWrite) {
        pauseNextOutboxWrite = false;
        firstWriteStarted();
        await firstWriteGate;
      }
      if (key === "dayframe.timerStopOutbox.v1") stopsSettled = true;
      asyncStore.set(key, value);
    });

    try {
      // The Dashboard's persistPreparedDeletion: one Delete per member, written in turn.
      const deletion = (async () => {
        for (const target of [{ targetEntryId: "entry-saved" }, { optimisticEntryId: "optimistic-late" }] as const) {
          await outbox.enqueueTimeEntryDelete({ owner: TIMER_STOP_OWNER, target });
        }
      })();
      await firstWriteBegan;
      const pass = syncQueue({ eventScope: "timer_mutations", forceRetry: true });
      await vi.waitFor(() => expect(stopsSettled).toBe(true));
      // Clear in Sync help while the write is still paused: its settlement, like the pass's, runs
      // before the loop writes the refused member's Delete.
      const clear = clearFailedQueuedEvents();
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseFirstWrite();
      await deletion;
      await pass;
      await expect(clear).resolves.toMatchObject({ removedCount: 1, heldCount: 0 });
      expect(await readQueue()).toEqual([]);
      await outbox.enqueueTimeEntryUpdate({ owner: TIMER_STOP_OWNER, target: { targetEntryId: "entry-other" }, patch: { description: "Unrelated" } });

      expect(await outbox.listTimeEntrySyncIssues(TIMER_STOP_OWNER)).toEqual([
        expect.objectContaining({ operation: "delete", optimisticEntryId: "optimistic-late", refusedStart: true })
      ]);
      const result = await outbox.synchroniseTimeEntryCommands({ owner: TIMER_STOP_OWNER, correlations: new Map(), force: true });
      expect(result).toMatchObject({ deliveredCount: 2, waitingCount: 0, needsAttentionCount: 1 });
      expect(result.reason).toBeUndefined();
      const delivered = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/api/time-entries/"));
      expect(delivered).toEqual([
        "https://dayframe.test/api/time-entries/entry-saved",
        "https://dayframe.test/api/time-entries/entry-other"
      ]);
    } finally {
      releaseFirstWrite();
      vi.mocked(AsyncStorage.setItem).mockImplementation((key: string, value: string) => {
        asyncStore.set(key, value);
        return Promise.resolve();
      });
    }
  });

  // Codex r3 on #532: a Delete already waiting when the fence was written (from storage older than the
  // fence) is refused by the drain rather than waited for.
  it("refuses, rather than waits for, a command whose Start was fenced", async () => {
    const outbox = await import("./timeEntryOutbox");
    await outbox.enqueueTimeEntryUpdate({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: "optimistic-fenced" }, patch: { description: "Typed" } });
    const stored = asyncStore.get("dayframe.timeEntryOutbox.v1") as string;
    await outbox.refuseTimeEntryCommandsForOptimisticEntry(TIMER_STOP_OWNER, "optimistic-fenced", "The block this change was for was never saved.");
    // Put the command back as it was before settlement, as a device restored from an older write would.
    asyncStore.set("dayframe.timeEntryOutbox.v1", stored);
    storeBoundSession("session-token");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));

    await expect(outbox.synchroniseTimeEntryCommands({ owner: TIMER_STOP_OWNER, correlations: new Map(), force: true }))
      .resolves.toMatchObject({ deliveredCount: 0, waitingCount: 0, needsAttentionCount: 1 });
    expect(await outbox.listTimeEntrySyncIssues(TIMER_STOP_OWNER)).toEqual([
      expect.objectContaining({ optimisticEntryId: "optimistic-fenced", refusedStart: true })
    ]);
  });

  // Codex r3 on #532: 422, Retry 500, Retry 422 announced the same refusal twice.
  it("announces a refused Start once across a transient failure between Retries", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      owner: TIMER_STOP_OWNER, localId: "optimistic-flaky", source: "mobile_app", type: "timer_start",
      occurredAt: new Date("2026-10-22T10:00:00.000Z"), rawPayload: { origin: "mobile_timer_start" }
    });
    const statuses = [422, 500, 422];
    const fetchMock = vi.fn(async () => jsonResponse({ code: "timer_start_before_running_block", error: "late" }, statuses.shift() ?? 422));
    vi.stubGlobal("fetch", fetchMock);
    const { subscribeRefusedTimerStarts } = await import("./api");
    const refused = vi.fn();
    const unsubscribe = subscribeRefusedTimerStarts(refused);
    try {
      await syncQueue({ eventScope: "timer_mutations", forceRetry: true });
      await retryFailedQueuedEvents();
      await retryFailedQueuedEvents();
    } finally {
      unsubscribe();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(refused).toHaveBeenCalledOnce();
    expect((await readQueue())[0]).toMatchObject({ failureKind: "permanent", localId: "optimistic-flaky" });
  });

  // Codex r2 on #532: Sync help's Retry of a Start already refused announced it a second time.
  it("announces a refused Start once, not again when it is retried and refused again", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      owner: TIMER_STOP_OWNER, localId: "optimistic-retried", source: "mobile_app", type: "timer_start",
      occurredAt: new Date("2026-10-22T10:00:00.000Z"), rawPayload: { origin: "mobile_timer_start" }
    });
    const fetchMock = vi.fn(async () => jsonResponse({ code: "timer_start_before_running_block", error: "late" }, 422));
    vi.stubGlobal("fetch", fetchMock);
    const { subscribeRefusedTimerStarts } = await import("./api");
    const refused = vi.fn();
    const unsubscribe = subscribeRefusedTimerStarts(refused);
    try {
      await syncQueue({ eventScope: "timer_mutations", forceRetry: true });
      await retryFailedQueuedEvents();
    } finally {
      unsubscribe();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refused).toHaveBeenCalledOnce();
  });

  it("keeps a queued Shortcut Stop that names its own time replayable (#403)", async () => {
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([
      storedQueuedEvent({
        source: "shortcut",
        type: "timer_stop",
        localId: "nfc-stop",
        occurredAt: "2026-10-14T08:20:00.000Z",
        rawPayload: { origin: "ios_app_shortcut", stopScope: "running_at" }
      })
    ]));
    const queue = await readQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).not.toHaveProperty("failureKind", "permanent");
    expect(queue[0].lastError).toBeUndefined();
    expect(queue[0].rawPayload).toMatchObject({ origin: "ios_app_shortcut", stopScope: "running_at" });
  });

  it("retains a generic event until the response includes a canonical event ID", async () => {
    storeBoundSession("session-token");
    asyncStore.set("dayframe.offlineQueue.v1",JSON.stringify([storedQueuedEvent({source:"health_sleep",type:"health_sleep_import"})]));
    vi.stubGlobal("fetch",vi.fn(async()=>jsonResponse({ok:true},200)));
    await syncQueue();
    expect(await readQueue()).toHaveLength(1);
  });

  it("preserves a delivered Health event when its local acknowledgement write fails",async()=>{
    storeBoundSession("session-token");
    const event=storedQueuedEvent({localId:"healthkit:sleep:episode:revision",source:"health_sleep",type:"health_sleep_import"});
    asyncStore.set("dayframe.offlineQueue.v1",JSON.stringify([event]));
    vi.stubGlobal("fetch",vi.fn(async()=>jsonResponse({eventId:"server-event",clientEventId:event.localId,processingDisposition:"confirmed",timeEntryId:"entry"},201)));
    healthAcknowledgement.mockRejectedValueOnce(new Error("durable acknowledgement fixture"));
    await syncQueue();expect((await readQueue())[0].localId).toBe(event.localId);
    await syncQueue({forceRetry:true});expect(await readQueue()).toHaveLength(0);
    expect(healthAcknowledgement).toHaveBeenCalledTimes(2);
    expect(healthAcknowledgement.mock.calls[0]).toEqual(healthAcknowledgement.mock.calls[1]);
    expect(healthAcknowledgement).toHaveBeenCalledWith({...TIMER_STOP_OWNER,backendId:"staging-fixture"},event.localId,{
      eventId:"server-event",clientEventId:event.localId,processingDisposition:"confirmed",timeEntryId:"entry",reviewItemId:null
    });
  });

  it("records a compatible legacy Health acknowledgement without inventing processing or visibility",async()=>{
    storeBoundSession("session-token");
    const event=storedQueuedEvent({source:"health_sleep",type:"health_sleep_import"});
    asyncStore.set("dayframe.offlineQueue.v1",JSON.stringify([event]));
    vi.stubGlobal("fetch",vi.fn(async()=>jsonResponse({eventId:"legacy-event"},200)));
    await syncQueue();expect(await readQueue()).toHaveLength(0);
    expect(healthAcknowledgement.mock.calls[0][2]).toMatchObject({processingDisposition:"legacy_unknown",timeEntryId:null,reviewItemId:null});
  });


  it("syncs a queued Health event without posting stale client workspace fields", async () => {
    storeBoundSession("session-token");
    asyncStore.set(
      "dayframe.offlineQueue.v1",
      JSON.stringify([
        storedQueuedEvent({
          localId: "local-health-sleep-1",
          source: "health_sleep",
          type: "health_sleep_import",
          workspaceId: TIMER_STOP_OWNER.workspaceId,
          userId: TIMER_STOP_OWNER.userId,
          clientEventId: "stale-client-event-id",
          rawPayload: {
            provider: "healthkit",
            externalSampleId: "sleep-sample-1",
            sleepStage: "asleep_core",
            workspaceId: "00000000-0000-4000-8000-000000000010"
          }
        })
      ])
    );
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ eventId: "event-1" }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue();
    const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body)) as Record<string, unknown>;

    expect(result.synced).toEqual(["local-health-sleep-1"]);
    expect(result.remaining).toHaveLength(0);
    expect(body.clientEventId).toBe("local-health-sleep-1");
    expect(body.workspaceId).toBeUndefined();
    expect(body.userId).toBeUndefined();
    expect(body.localId).toBeUndefined();
    expect(body.queuedAt).toBeUndefined();
    expect(body.rawPayload).toEqual({
      provider: "healthkit",
      externalSampleId: "sleep-sample-1",
      sleepStage: "asleep_core",
      workspaceId: "00000000-0000-4000-8000-000000000010"
    });
    await expect(readQueue()).resolves.toHaveLength(0);
  });

  it("drains timer mutations separately from foreground-only activity work", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "timer-start-scoped",
      source: "mobile_app",
      type: "timer_start"
    });
    await enqueueEvent({
      localId: "health-scoped",
      source: "health_sleep",
      type: "health_sleep_import",
      rawPayload: { provider: "healthkit", externalSampleId: "sleep-scoped" }
    });
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientEventId?: string };
      return Promise.resolve(jsonResponse(
        body.clientEventId === "timer-start-scoped"
          ? { eventId: "event-timer", timeEntryId: "entry-timer" }
          : { eventId: "event-health" },
        201
      ));
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncQueue({ eventScope: "timer_mutations", forceRetry: true }))
      .resolves.toMatchObject({ synced: ["timer-start-scoped"], remaining: [] });
    await expect(readQueue()).resolves.toEqual([
      expect.objectContaining({ localId: "health-scoped" })
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(syncQueue({ eventScope: "non_timer", forceRetry: true }))
      .resolves.toMatchObject({ synced: ["health-scoped"], remaining: [] });
    await expect(readQueue()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("holds the native lease only while the timer half of a mixed queue transmits", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "timer-mixed",
      source: "mobile_app",
      type: "timer_start"
    });
    await enqueueEvent({
      localId: "health-mixed",
      source: "health_sleep",
      type: "health_sleep_import",
      rawPayload: { provider: "healthkit", externalSampleId: "sleep-mixed" }
    });
    const transmissions: Array<{ activeLeaseCount: number; localId: string }> = [];
    vi.stubGlobal("fetch", vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientEventId: string };
      transmissions.push({
        activeLeaseCount: getTimerBackgroundExecutionSnapshot().activeLeaseCount,
        localId: body.clientEventId
      });
      return Promise.resolve(jsonResponse(
        body.clientEventId === "timer-mixed"
          ? { eventId: "event-timer-mixed", timeEntryId: "entry-timer-mixed" }
          : { eventId: "event-health-mixed" },
        201
      ));
    }));

    await expect(syncQueue()).resolves.toMatchObject({
      synced: ["timer-mixed", "health-mixed"],
      remainingCount: 0,
      timerEntryIdCorrelations: [{
        localId: "timer-mixed",
        timeEntryId: "entry-timer-mixed"
      }]
    });
    expect(transmissions).toEqual([
      { activeLeaseCount: 1, localId: "timer-mixed" },
      { activeLeaseCount: 0, localId: "health-mixed" }
    ]);
  });

  it("defers the foreground-only half when timer completion backgrounds the app", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "timer-before-background",
      source: "mobile_app",
      type: "timer_start"
    });
    await enqueueEvent({
      localId: "health-after-background",
      source: "health_workout",
      type: "health_workout_import",
      rawPayload: { provider: "healthkit", externalSampleId: "workout-background" }
    });
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientEventId: string };
      if (body.clientEventId === "timer-before-background") {
        appState.currentState = "background";
        return Promise.resolve(jsonResponse({
          eventId: "event-before-background",
          timeEntryId: "entry-before-background"
        }, 201));
      }
      return Promise.resolve(jsonResponse({ eventId: "event-after-foreground" }, 201));
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncQueue()).resolves.toMatchObject({
      stopped: true,
      synced: ["timer-before-background"],
      remainingCount: 1
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(readQueue()).resolves.toEqual([
      expect.objectContaining({ localId: "health-after-background" })
    ]);

    appState.currentState = "active";
    await expect(syncQueue()).resolves.toMatchObject({
      synced: ["health-after-background"],
      remainingCount: 0
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends only Health events for a Health wake, also in the background, without a timer lease", async () => {
    storeBoundSession("session-token");
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([
      storedQueuedEvent({ localId: "timer-waiting" }),
      storedQueuedEvent({ localId: "visit-waiting", source: "geofence", type: "geofence_enter", rawPayload: {} }),
      storedQueuedEvent({ localId: "healthkit:workout:walk", source: "health_workout", type: "health_workout_import", rawPayload: { provider: "healthkit", externalSampleId: "walk" } })
    ]));
    appState.currentState = "background";
    const sent: Array<{ localId: string; activeLeaseCount: number }> = [];
    vi.stubGlobal("fetch", vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientEventId: string };
      sent.push({ localId: body.clientEventId, activeLeaseCount: getTimerBackgroundExecutionSnapshot().activeLeaseCount });
      return Promise.resolve(jsonResponse({ eventId: `event-${body.clientEventId}`, clientEventId: body.clientEventId }, 201));
    }));

    await syncQueue({ eventScope: "non_timer" });
    expect(sent).toEqual([]);
    await expect(syncQueue({ eventScope: "health" })).resolves.toMatchObject({ synced: ["healthkit:workout:walk"] });
    expect(sent).toEqual([{ localId: "healthkit:workout:walk", activeLeaseCount: 0 }]);
    expect((await readQueue()).map((item) => item.localId).sort()).toEqual(["timer-waiting", "visit-waiting"]);
  });

  it("begins the timer lease after durable storage resolves and before the next queue read", async () => {
    storeBoundSession("session-token");
    const durableWrite = deferred<void>();
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await durableWrite.promise;
      asyncStore.set(key, value);
    });
    const enqueue = enqueueEvent({
      localId: "timer-storage-boundary",
      source: "mobile_app",
      type: "timer_start",
      requestImmediateDelivery: true
    });
    await Promise.resolve();
    expect(getTimerBackgroundExecutionSnapshot().activeLeaseCount).toBe(0);

    durableWrite.resolve();
    await enqueue;
    expect(getTimerBackgroundExecutionSnapshot().activeLeaseCount).toBe(1);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({
      eventId: "event-storage-boundary",
      timeEntryId: "entry-storage-boundary"
    }, 201))));

    await expect(syncQueue()).resolves.toMatchObject({
      synced: ["timer-storage-boundary"],
      remainingCount: 0
    });
    expect(getTimerBackgroundExecutionSnapshot().activeLeaseCount).toBe(0);
  });

  it("retains an in-flight timer Start when background execution is cancelled", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "timer-start-expired",
      source: "mobile_app",
      type: "timer_start"
    });
    const controller = new AbortController();
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const sync = syncQueue({
      eventScope: "timer_mutations",
      forceRetry: true,
      signal: controller.signal
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort(new Error("Background execution expired."));

    await expect(sync).resolves.toMatchObject({
      stopped: true,
      firstError: undefined
    });
    await expect(readQueue()).resolves.toEqual([
      expect.objectContaining({
        localId: "timer-start-expired"
      })
    ]);
    expect((await readQueue())[0].failureKind).toBeUndefined();
  });

  it.each(["start", "stop", "edit", "delete"] as const)("does not lose an acknowledged %s when the refreshed bootstrap never arrives", async (action) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-22T11:00:00.000Z"));
    storeBoundSession("session-token");
    const owner = TIMER_STOP_OWNER;
    const { readDurableLocalWork } = await import("./durableLocalWork");
    const outbox = await import("./timeEntryOutbox");
    const eventAt = "2026-08-22T11:00:00.000Z";
    const completed = { ...timerRecoveryEntry(TIMER_TARGET_A), stoppedAt: "2026-08-22T10:30:00.000Z" };
    const cached = action === "start" ? timerRecoveryBootstrap() : action === "stop"
      ? timerRecoveryBootstrap(timerRecoveryEntry(TIMER_TARGET_A))
      : { ...timerRecoveryBootstrap(), entries: [completed] };

    const api = vi.fn(async () => jsonResponse({ ok: true, eventId: "receipt", timeEntryId: TIMER_TARGET_A }, 201));
    vi.stubGlobal("fetch", api);
    if (action === "start") {
      await enqueueEvent({ localId: "optimistic-active-timer:cached-launch", source: "mobile_app", type: "timer_start" });
      expect((await syncQueue({ eventScope: "timer_mutations" })).syncedCount).toBe(1);
    } else if (action === "stop") {
      const stop = await getOrCreatePendingStop({ owner, target: { targetEntryId: TIMER_TARGET_A }, occurredAt: eventAt });
      expect((await deliverPendingTimerStop(stop, owner)).status).toBe("delivered");
    } else {
      if (action === "edit") {
        await outbox.enqueueTimeEntryUpdate({ owner, target: { targetEntryId: TIMER_TARGET_A }, patch: { description: "Saved edit" } });
      } else {
        await outbox.enqueueTimeEntryDelete({ owner, target: { targetEntryId: TIMER_TARGET_A } });
      }
      expect((await outbox.synchroniseTimeEntryCommands({ owner, correlations: new Map(), force: true })).deliveredCount).toBe(1);
    }

    outbox.__resetTimeEntryOutboxForTests();
    const relaunched = projectDurableLocalWork(cached, await readDurableLocalWork(owner));
    if (action === "start") expect(relaunched.activeEntry?.id).toBe(TIMER_TARGET_A);
    if (action === "stop") {
      expect(relaunched.activeEntry).toBeNull();
      expect(relaunched.entries[0]?.stoppedAt).toBe(eventAt);
    }
    if (action === "edit") expect(relaunched.entries[0]?.description).toBe("Saved edit");
    if (action === "delete") expect(relaunched.entries).toEqual([]);

    // Once a read starts after the acknowledgement, a later server decision wins in every case.
    const laterEntry = { ...completed, description: "Edited on web" };
    const authoritative = { ...timerRecoveryBootstrap(), entries: action === "start" ? [] : [laterEntry] };
    api.mockResolvedValueOnce(jsonResponse(authoritative));
    const fresh = await fetchBootstrap();
    expect(projectDurableLocalWork(fresh, await readDurableLocalWork(owner))).toEqual(fresh);

    const other = { ...cached, user: { ...cached.user, id: ACCOUNT_B_OWNER.userId },
      workspace: { ...cached.workspace, id: ACCOUNT_B_OWNER.workspaceId } };
    expect(projectDurableLocalWork(other, await readDurableLocalWork(owner))).toEqual(other);
  });

  it("projects a completed receipt into a Bootstrap request that was already in flight", async () => {
    vi.useFakeTimers();
    storeBoundSession("session-token");
    const { readDurableLocalWork } = await import("./durableLocalWork");
    const cached = timerRecoveryBootstrap(timerRecoveryEntry(TIMER_TARGET_A));
    const pendingRead = deferred<Response>();
    const stop = await getOrCreatePendingStop({ owner: TIMER_STOP_OWNER, target: { targetEntryId: TIMER_TARGET_A } });
    const canonical = { ...cached.activeEntry!, stoppedAt: stop.occurredAt, updatedAt: stop.occurredAt };
    const fetch = vi.fn()
      .mockReturnValueOnce(pendingRead.promise)
      .mockResolvedValueOnce(jsonResponse({ ok: true, stopOutcome: "stopped", timerCacheEntry: canonical }));
    vi.stubGlobal("fetch", fetch);
    const waiting = fetchBootstrap();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect((await deliverPendingTimerStop(stop, TIMER_STOP_OWNER)).status).toBe("delivered");
    pendingRead.resolve(jsonResponse(cached));

    const stale = await waiting;
    const shown = projectDurableLocalWork(stale, await readDurableLocalWork(TIMER_STOP_OWNER));
    expect(shown.activeEntry).toBeNull();
    expect(shown.entries).toEqual([canonical]);
  });

  it("settles a duplicate Start whose block was deleted and delivers the next queued Start", async () => {
    storeBoundSession("session-token");
    const owner = TIMER_STOP_OWNER;
    const localId = "optimistic-active-timer:removed-start";
    const followingId = "optimistic-active-timer:next-start";
    const outbox = await import("./timeEntryOutbox");
    const { readDurableLocalWork } = await import("./durableLocalWork");
    const { acknowledgeTimerCacheEffect } = await import("./timerCacheAcknowledgements");
    await enqueueEvent({ localId, source: "mobile_app", type: "timer_start", occurredAt: new Date("2026-08-22T09:00:00.000Z") });
    await enqueueEvent({ localId: followingId, source: "mobile_app", type: "timer_start", occurredAt: new Date("2026-08-22T11:00:00.000Z") });
    await getOrCreatePendingStop({ owner, target: { optimisticEntryId: localId } });
    await outbox.enqueueTimeEntryUpdate({ owner, target: { optimisticEntryId: localId }, patch: { description: "Unsaved title" } });
    const original = timerRecoveryEntry(TIMER_TARGET_A);
    await acknowledgeTimerCacheEffect(owner, localId, { kind: "entry", entry: original });
    await recordTimerEntryIdCorrelation(localId, TIMER_TARGET_A, owner);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ eventId: "original-receipt", clientEventId: localId, duplicate: true, startOutcome: "superseded" }))
      .mockResolvedValueOnce(jsonResponse({ eventId: "following-receipt", clientEventId: followingId, timeEntryId: "entry-next" }, 201));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue({ eventScope: "timer_mutations", forceRetry: true });

    expect(result.synced).toEqual([localId, followingId]);
    expect(result.remaining).toEqual([]);
    expect(result.timerEntryIdCorrelations).toEqual([{ localId: followingId, timeEntryId: "entry-next" }]);
    expect((await readTimerEntryIdCorrelations(owner)).get(localId)).toBeUndefined();
    expect(await readPendingTimerStops()).toEqual([]);
    expect(await outbox.listTimeEntrySyncIssues(owner)).toEqual([
      expect.objectContaining({ optimisticEntryId: localId, failureKind: "permanent", lastError: "This block changed elsewhere and is no longer available." })
    ]);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).clientEventId)).toEqual([localId, followingId]);
    const relaunched = projectDurableLocalWork(timerRecoveryBootstrap(original), await readDurableLocalWork(owner));
    expect(relaunched.activeEntry?.id).toBe("entry-next");
    expect(relaunched.entries.map((entry) => entry.id)).toEqual(["entry-next"]);
  });

  it("retains a queued Start when its acknowledgement has neither a block nor a superseded outcome", async () => {
    storeBoundSession("session-token");
    const localId = "optimistic-active-timer:missing-receipt";
    await enqueueEvent({ localId, source: "mobile_app", type: "timer_start" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ eventId: "event", clientEventId: localId })));

    const result = await syncQueue({ eventScope: "timer_mutations", forceRetry: true });

    expect(result.synced).toEqual([]);
    expect(result.remaining).toEqual([expect.objectContaining({ localId, failureKind: "server" })]);
  });

  it("converges an offline timer Start from local projection to one canonical server entry", async () => {
    storeBoundSession("session-token");
    const localId = "optimistic-active-timer:offline-1";
    const canonicalId = "entry-canonical-1";
    await enqueueEvent({
      localId,
      source: "mobile_app",
      type: "timer_start",
      description: "Offline work"
    });

    const offlineProjection = projectDurableLocalWork(timerRecoveryBootstrap(), {
      owner: TIMER_STOP_OWNER,
      activityEvents: await readQueue(),
      correlations: new Map(),
      timeEntryCommands: [],
      timerStops: []
    });
    expect(offlineProjection.activeEntry).toMatchObject({
      id: localId,
      description: "Offline work"
    });

    let canonicalServerEntry: MobileBootstrap["activeEntry"] = null;
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientEventId?: string };
      expect(body.clientEventId).toBe(localId);
      canonicalServerEntry = timerRecoveryEntry(canonicalId);
      return Promise.resolve(jsonResponse({
        eventId: "event-start-1",
        timeEntryId: canonicalId
      }, 201));
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.synced).toEqual([localId]);
    expect(result.timerEntryIdCorrelations).toEqual([{
      localId,
      timeEntryId: canonicalId
    }]);
    const correlations = await readTimerEntryIdCorrelations();
    expect(correlations).toEqual(new Map([[localId, canonicalId]]));
    await expect(readQueue()).resolves.toEqual([]);

    const converged = projectDurableLocalWork(
      timerRecoveryBootstrap(canonicalServerEntry),
      {
        owner: TIMER_STOP_OWNER,
        activityEvents: await readQueue(),
        correlations,
        timeEntryCommands: [],
        timerStops: []
      }
    );
    expect(converged.activeEntry?.id).toBe(canonicalId);
    expect(converged.entries).toEqual([
      expect.objectContaining({ id: canonicalId, description: "Offline work" })
    ]);
    expect(converged.entries.some((entry) => entry.id === localId)).toBe(false);

    await expect(removeTimerEntryIdCorrelation(localId))
      .resolves.toBe(true);
    await expect(readTimerEntryIdCorrelations()).resolves.toEqual(new Map());
  });

  it("keeps a timer start queued when a successful response omits canonical correlation", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "optimistic-active-timer:missing-correlation",
      source: "mobile_app",
      type: "timer_start"
    });
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({
      eventId: "event-start-without-entry"
    }, 200))));

    const result = await syncQueue();

    expect(result.synced).toEqual([]);
    expect(result.timerEntryIdCorrelations).toEqual([]);
    expect(result.remaining.map((event) => event.localId)).toEqual([
      "optimistic-active-timer:missing-correlation"
    ]);
  });

  it.each(["suggestion", "stop", "delete"] as const)(
    "retargets an accepted %s after an in-flight offline start syncs to its canonical ID",
    async (action) => {
      const optimisticId = `optimistic-active-timer:in-flight-${action}`;
      const canonicalId = `entry-canonical-${action}`;
      storeBoundSession("session-token");
      await enqueueEvent({
        localId: optimisticId,
        source: "mobile_app",
        type: "timer_start",
        description: "Original offline title"
      });

      const startResponse = deferred<Response>();
      let serverActiveEntry: { id: string; description: string | null } | null = null;
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/events") && method === "POST") {
          return startResponse.promise;
        }
        if (url.includes(`/api/time-entries/${canonicalId}`) && method === "PATCH") {
          const patch = JSON.parse(String(init?.body)) as { description?: string | null };
          serverActiveEntry = serverActiveEntry
            ? { ...serverActiveEntry, description: patch.description ?? null }
            : null;
          return jsonResponse({ ok: true });
        }
        if (url.endsWith("/api/time-entries") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { mode?: string };
          if (body.mode === "stop") serverActiveEntry = null;
          return jsonResponse({ eventId: "event-stop", timeEntryId: canonicalId });
        }
        if (url.includes(`/api/time-entries/${canonicalId}`) && method === "DELETE") {
          serverActiveEntry = null;
          return jsonResponse({ ok: true });
        }
        if (url.includes("/api/bootstrap")) {
          return jsonResponse({
            user: { id: TIMER_STOP_OWNER.userId }, workspace: { id: TIMER_STOP_OWNER.workspaceId },
            activeEntry: serverActiveEntry,
            entries: serverActiveEntry ? [serverActiveEntry] : []
          });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      // This intentionally bypasses Dashboard's local persistence queue, just
      // like Settings retry does. The API barrier must still retarget the
      // dependent action after syncQueue records O -> C.
      const syncCompletion = syncQueue();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      let dependentPersistenceApplied = false;
      const dependentCompletion = (async () => {
        const persistedId = await resolveTimerEntryIdAfterQueueBarrier(optimisticId);
        dependentPersistenceApplied = true;
        if (action === "suggestion") {
          if (persistedId) {
            await updateTimeEntry(persistedId, { description: "Accepted suggestion" });
          } else {
            await requireQueuedTimerStartUpdate(() => updateQueuedTimerStart(
              optimisticId,
              { description: "Accepted suggestion" }
            ));
          }
          return;
        }
        if (action === "stop") {
          if (persistedId) {
            await stopTimer();
          } else {
            await requireQueuedTimerStartUpdate(() => updateQueuedTimerStart(optimisticId, {}));
            throw new Error("Expected the timer start correlation before Stop");
          }
          return;
        }
        if (persistedId) {
          await deleteTimeEntry(persistedId);
          await removeTimerEntryIdCorrelation(optimisticId);
        } else {
          await requireQueuedTimerStartRemoval(() => removeQueuedEvent(optimisticId));
        }
      })();

      await Promise.resolve();
      expect(dependentPersistenceApplied).toBe(false);
      await expect(readQueue()).resolves.toEqual([
        expect.objectContaining({ localId: optimisticId, type: "timer_start" })
      ]);

      serverActiveEntry = { id: canonicalId, description: "Original offline title" };
      startResponse.resolve(jsonResponse({
        eventId: `event-${action}`,
        timeEntryId: canonicalId
      }, 201));
      await Promise.all([syncCompletion, dependentCompletion]);

      expect(dependentPersistenceApplied).toBe(true);
      await expect(readQueue()).resolves.toEqual([]);
      if (action === "suggestion") {
        expect(fetchMock).toHaveBeenCalledWith(
          `https://dayframe.test/api/time-entries/${canonicalId}`,
          expect.objectContaining({
            body: JSON.stringify({ description: "Accepted suggestion" }),
            method: "PATCH"
          })
        );
      } else if (action === "stop") {
        expect(fetchMock).toHaveBeenCalledWith(
          "https://dayframe.test/api/time-entries",
          expect.objectContaining({
            body: expect.stringContaining('"mode":"stop"'),
            method: "POST"
          })
        );
      } else {
        expect(fetchMock).toHaveBeenCalledWith(
          `https://dayframe.test/api/time-entries/${canonicalId}`,
          expect.objectContaining({ method: "DELETE" })
        );
        await expect(readTimerEntryIdCorrelations()).resolves.toEqual(new Map());
      }

      const firstRefresh = await fetchBootstrap();
      const secondRefresh = await fetchBootstrap();
      if (action === "suggestion") {
        expect(firstRefresh.activeEntry).toEqual({
          id: canonicalId,
          description: "Accepted suggestion"
        });
        expect(secondRefresh.activeEntry).toEqual(firstRefresh.activeEntry);
      } else {
        expect(firstRefresh.activeEntry).toBeNull();
        expect(secondRefresh.activeEntry).toBeNull();
      }
    }
  );

  it("hydrates an externally synced canonical alias before active-deletion collision classification", async () => {
    const optimisticId = "optimistic-active-timer:settings-sync-deletion";
    const canonicalId = "entry-settings-sync-deletion";
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: optimisticId,
      source: "mobile_app",
      type: "timer_start"
    });
    const startResponse = deferred<Response>();
    const fetchMock = vi.fn(() => startResponse.promise);
    vi.stubGlobal("fetch", fetchMock);

    let now = 1_000;
    let restoredId: string | null = null;
    const commits = vi.fn();
    const reconciler = createOptimisticTimerStartReconciler();
    reconciler.begin(optimisticId);
    reconciler.settle(optimisticId, "queued");
    const coordinator = createDeletionCoordinator<
      { id: string },
      { activeEntry: { id: string } | null }
    >({
      clearTimer: () => undefined,
      now: () => now,
      onCommit: commits,
      onPendingChange: () => undefined,
      onRestore: () => {
        restoredId = canonicalId;
      },
      setTimer: () => 1
    });
    const prepared = coordinator.prepare(
      [{ id: optimisticId }],
      { activeEntry: { id: optimisticId } }
    );
    if (!prepared) throw new Error("Expected prepared deletion");
    coordinator.activate(prepared.token);

    // Settings owns this direct sync; Dashboard has not entered its local
    // mutation queue and must discover the durable alias at poll time.
    const settingsSync = syncQueue();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    let pollResolved = false;
    const pollTombstones = (async () => {
      const durableId = await resolveTimerEntryIdAfterQueueBarrier(optimisticId);
      if (durableId) {
        coordinator.registerPendingId(prepared.token, durableId);
        reconciler.settle(optimisticId, "persisted");
      }
      const pendingIds = coordinator.pendingEntryIds();
      if (!reconciler.deferExternalActiveEntry({
        deletedActiveEntryId: optimisticId,
        externalActiveEntryId: canonicalId,
        pendingEntryIds: pendingIds
      })) {
        coordinator.reconcileExternalActiveEntry({
          deletedActiveEntryId: optimisticId,
          externalActiveEntryId: canonicalId
        });
      }
      pollResolved = true;
      return coordinator.pendingEntryIds();
    })();

    await Promise.resolve();
    expect(pollResolved).toBe(false);
    startResponse.resolve(jsonResponse({
      eventId: "event-settings-sync-deletion",
      timeEntryId: canonicalId
    }, 201));
    await settingsSync;
    const tombstones = await pollTombstones;

    expect(tombstones).toEqual(new Set([optimisticId, canonicalId]));
    expect(tombstones.has(canonicalId)).toBe(true);
    expect(commits).not.toHaveBeenCalled();
    now = 5_999;
    expect(coordinator.undo(prepared.token)).toBe(true);
    expect(restoredId).toBe(canonicalId);
  });

  it("persists a dedicated Stop while the general queue is in flight", async () => {
    const optimisticId = "optimistic-active-timer:queue-lock";
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: optimisticId,
      source: "mobile_app",
      type: "timer_start"
    });
    const startResponse = deferred<Response>();
    const fetchMock = vi.fn(() => startResponse.promise);
    vi.stubGlobal("fetch", fetchMock);

    const syncCompletion = syncQueue();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const stopEnqueue = getOrCreatePendingStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A }
    });
    let stopEnqueued = false;
    void stopEnqueue.then(() => {
      stopEnqueued = true;
    });

    await stopEnqueue;
    expect(stopEnqueued).toBe(true);
    startResponse.resolve(jsonResponse({
      eventId: "event-queue-lock",
      timeEntryId: "entry-queue-lock"
    }, 201));
    await Promise.all([syncCompletion, stopEnqueue]);

    await expect(readQueue()).resolves.toEqual([]);
    await expect(readPendingTimerStops()).resolves.toEqual([
      expect.objectContaining({ targetEntryId: TIMER_TARGET_A })
    ]);
  });

  it("begins Stop background execution only after its outbox write is durable", async () => {
    storeBoundSession("session-token");
    const durableWrite = deferred<void>();
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await durableWrite.promise;
      asyncStore.set(key, value);
    });
    const persist = persistPendingTimerStop({
      owner: TIMER_STOP_OWNER,
      target: { targetEntryId: TIMER_TARGET_A },
      requestImmediateDelivery: true
    });
    await Promise.resolve();
    expect(getTimerBackgroundExecutionSnapshot().activeLeaseCount).toBe(0);

    durableWrite.resolve();
    const { backgroundReservation } = await persist;
    await backgroundReservation;
    expect(getTimerBackgroundExecutionSnapshot().activeLeaseCount).toBe(1);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({
      eventId: "event-stop-storage-boundary",
      timeEntryId: TIMER_TARGET_A
    }, 201))));

    await expect(synchronisePendingTimerStops({
      owner: TIMER_STOP_OWNER,
      correlations: new Map()
    })).resolves.toMatchObject({ deliveredCount: 1, remaining: [] });
    expect(getTimerBackgroundExecutionSnapshot().activeLeaseCount).toBe(0);
  });

  it("queues behind an in-flight drain and retries a Start that became durable meanwhile", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "optimistic-active-timer:first",
      source: "mobile_app",
      type: "timer_start"
    });
    const firstResponse = deferred<Response>();
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockResolvedValue(jsonResponse({
        eventId: "event-second",
        timeEntryId: "entry-second"
      }, 201));
    vi.stubGlobal("fetch", fetchMock);

    const firstDrain = syncQueue();
    const sharedDrain = syncQueue();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

    await expect(enqueueEvent({
      localId: "optimistic-active-timer:second",
      source: "mobile_app",
      type: "timer_start"
    })).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ localId: "optimistic-active-timer:second" })
    ]));
    await expect(readQueue()).resolves.toHaveLength(2);

    firstResponse.resolve(jsonResponse({
      eventId: "event-first",
      timeEntryId: "entry-first"
    }, 201));
    const results = await Promise.all([firstDrain, sharedDrain]);
    expect(results).toEqual([
      expect.objectContaining({
        synced: ["optimistic-active-timer:first"],
        remainingCount: 1
      }),
      expect.objectContaining({
        synced: ["optimistic-active-timer:second"],
        remainingCount: 0
      })
    ]);
    await expect(readQueue()).resolves.toEqual([]);

    await expect(syncQueue()).resolves.toMatchObject({
      synced: [],
      remainingCount: 0
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("finishes an already transmitting Health drain before retrying a newly queued Start", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "health-already-transmitting",
      source: "health_sleep",
      type: "health_sleep_import",
      rawPayload: { provider: "healthkit", externalSampleId: "sleep-in-flight" }
    });
    const healthResponse = deferred<Response>();
    const transmissions: Array<{ activeLeaseCount: number; localId: string }> = [];
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientEventId: string };
      transmissions.push({
        activeLeaseCount: getTimerBackgroundExecutionSnapshot().activeLeaseCount,
        localId: body.clientEventId
      });
      return body.clientEventId === "health-already-transmitting"
        ? healthResponse.promise
        : Promise.resolve(jsonResponse({
            eventId: "event-timer-after-health",
            timeEntryId: "entry-timer-after-health"
          }, 201));
    });
    vi.stubGlobal("fetch", fetchMock);

    const generalDrain = syncQueue({ eventScope: "non_timer", forceRetry: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await enqueueEvent({
      localId: "timer-arrived-during-health",
      source: "mobile_app",
      type: "timer_start",
      requestImmediateDelivery: true
    });
    const timerDrain = syncQueue();

    healthResponse.resolve(jsonResponse({ eventId: "event-health-in-flight" }, 201));
    await expect(generalDrain).resolves.toMatchObject({
      synced: ["health-already-transmitting"]
    });
    await expect(timerDrain).resolves.toMatchObject({
      synced: ["timer-arrived-during-health"],
      remainingCount: 0,
      timerEntryIdCorrelations: [{
        localId: "timer-arrived-during-health",
        timeEntryId: "entry-timer-after-health"
      }]
    });
    expect(transmissions).toEqual([
      { activeLeaseCount: 0, localId: "health-already-transmitting" },
      { activeLeaseCount: 1, localId: "timer-arrived-during-health" }
    ]);
  });

  it("keeps delivering later location events while one Health event keeps failing (iphone-timer-sync-4)", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "health-poison",
      source: "health_sleep",
      type: "health_sleep_import",
      rawPayload: { provider: "healthkit", externalSampleId: "sleep-poison" }
    });
    await enqueueEvent({
      localId: "location-after-health",
      source: "location_learning",
      type: "unknown_stay",
      rawPayload: { durationMinutes: 40 }
    });
    const posted: string[] = [];
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const { clientEventId } = JSON.parse(String(init?.body)) as { clientEventId: string };
      posted.push(clientEventId);
      return Promise.resolve(clientEventId === "health-poison"
        ? jsonResponse({ error: "Unable to sync this event." }, 500)
        : jsonResponse({ eventId: `event-${clientEventId}` }, 201));
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = await syncQueue({ eventScope: "non_timer" });
    expect(posted).toEqual(["health-poison", "location-after-health"]);
    expect(first.synced).toEqual(["location-after-health"]);
    expect(first.remaining).toEqual([
      expect.objectContaining({ localId: "health-poison", failureKind: "server", lastStatusCode: 500 })
    ]);

    // Before the Health item's backoff is due, a later location event is still sent and the
    // failing item is not retried early.
    await enqueueEvent({
      localId: "location-while-health-backs-off",
      source: "location_learning",
      type: "unknown_stay",
      rawPayload: { durationMinutes: 15 }
    });
    const second = await syncQueue({ eventScope: "non_timer" });
    expect(posted).toEqual(["health-poison", "location-after-health", "location-while-health-backs-off"]);
    expect(second.synced).toEqual(["location-while-health-backs-off"]);
    const queue = await readQueue();
    expect(queue.map((item) => item.localId)).toEqual(["health-poison"]);
    // The Health event is handed over unchanged: same ID and payload.
    expect(queue[0].rawPayload).toEqual({ provider: "healthkit", externalSampleId: "sleep-poison" });
  });

  it("delivers a timer event and its correlation while a slow Health upload is in flight (iphone-timer-sync-5)", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "health-slow-upload",
      source: "health_sleep",
      type: "health_sleep_import",
      rawPayload: { provider: "healthkit", externalSampleId: "sleep-slow" }
    });
    const healthResponse = deferred<Response>();
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { clientEventId: string; type: string };
      if (body.clientEventId === "health-slow-upload") return healthResponse.promise;
      return Promise.resolve(jsonResponse({
        eventId: `event-${body.clientEventId}`,
        ...(body.type === "timer_start" ? { timeEntryId: TIMER_TARGET_A } : {})
      }, 201));
    });
    vi.stubGlobal("fetch", fetchMock);

    const healthDrain = syncQueue({ eventScope: "non_timer" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await enqueueEvent({
      localId: "optimistic-active-timer:during-health",
      source: "mobile_app",
      type: "timer_start",
      requestImmediateDelivery: true
    });
    const notYet = Symbol("still waiting");
    const within = <T,>(promise: Promise<T>) => Promise.race([
      promise,
      new Promise<typeof notYet>((resolve) => setTimeout(() => resolve(notYet), 500))
    ]);

    // The Dashboard's default sync: its timer half finishes while Health is still uploading.
    const allDrain = syncQueue();
    await expect(within(resolveTimerEntryIdAfterQueueBarrier("optimistic-active-timer:during-health")))
      .resolves.toBe(TIMER_TARGET_A);

    // A Shortcut Stop queued now is delivered at once too, ahead of the Health upload.
    await enqueueEvent({
      localId: "shortcut-stop-during-health",
      source: "shortcut",
      type: "timer_stop",
      rawPayload: { stopScope: "running_at" }
    });
    await expect(within(syncQueue({ eventScope: "timer_mutations" }))).resolves.toMatchObject({
      synced: ["shortcut-stop-during-health"]
    });

    healthResponse.resolve(jsonResponse({ eventId: "event-health-slow" }, 201));
    await expect(healthDrain).resolves.toMatchObject({ synced: ["health-slow-upload"] });
    await expect(allDrain).resolves.toMatchObject({
      synced: ["optimistic-active-timer:during-health"],
      remainingCount: 0
    });
    await expect(readQueue()).resolves.toEqual([]);
  });

  it("parks a non-timer event that keeps getting server errors as a Sync help issue (iphone-timer-sync-4)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T08:00:00.000Z"));
    storeBoundSession("session-token");
    await enqueueEvent({
      localId: "location-poison",
      source: "location_learning",
      type: "unknown_stay",
      rawPayload: { durationMinutes: 30 }
    });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ error: "Unable to sync this event." }, 500)));
    vi.stubGlobal("fetch", fetchMock);

    // Offline attempts never count towards the cap.
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Network request failed"))));
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await syncQueue({ eventScope: "non_timer", forceRetry: true });
    }
    vi.setSystemTime(new Date("2026-07-06T12:00:00.000Z"));
    expect((await readQueue())[0].failureKind).toBe("network");
    vi.stubGlobal("fetch", fetchMock);

    // A burst of forced retries during a short outage does not park it either.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await syncQueue({ eventScope: "non_timer", forceRetry: true });
    }
    expect((await readQueue())[0].failureKind).toBe("server");

    let passes = 0;
    while ((await readQueue())[0].failureKind !== "permanent" && passes < 40) {
      vi.setSystemTime(new Date(Date.now() + 61 * 60_000));
      await syncQueue({ eventScope: "non_timer" });
      passes += 1;
    }
    const [parked] = await readQueue();
    expect(parked).toEqual(expect.objectContaining({
      localId: "location-poison",
      failureKind: "permanent",
      lastStatusCode: 500,
      rawPayload: { durationMinutes: 30 }
    }));
    const diagnostics = getQueueDiagnostics(await readQueue());
    expect(diagnostics).toMatchObject({ permanentFailedCount: 1, clearableFailedCount: 1, retryableFailedCount: 0 });

    // Parked: automatic passes stop resending it, but Sync help's Try again still can.
    const callsWhenParked = fetchMock.mock.calls.length;
    vi.setSystemTime(new Date(Date.now() + 3 * 60 * 60_000));
    await syncQueue({ eventScope: "non_timer" });
    expect(fetchMock.mock.calls.length).toBe(callsWhenParked);
    fetchMock.mockImplementationOnce(() => Promise.resolve(jsonResponse({ eventId: "event-location-poison" }, 201)));
    await expect(retryFailedQueuedEvents()).resolves.toMatchObject({ synced: ["location-poison"] });
    await expect(readQueue()).resolves.toEqual([]);
  });

  it("retries a parked event slowly, one per pass, and clears its issue when a retry succeeds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T08:00:00.000Z"));
    storeBoundSession("session-token");
    const parkedFields = {
      source: "location_learning",
      type: "unknown_stay",
      failedAt: "2026-07-06T08:00:00.000Z",
      failureKind: "permanent",
      failureCount: 9,
      serverFailureCount: 9,
      firstServerFailureAt: "2026-07-05T06:00:00.000Z",
      lastError: "Unable to sync this event. tocblocs stopped retrying it after repeated server errors.",
      lastStatusCode: 500,
      lastAttemptedAt: "2026-07-06T08:00:00.000Z"
    };
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([
      storedQueuedEvent({ ...parkedFields, localId: "parked-1", rawPayload: { durationMinutes: 20 } }),
      storedQueuedEvent({ ...parkedFields, localId: "parked-2", rawPayload: { durationMinutes: 25 } }),
      // Refused as invalid: never retried automatically.
      storedQueuedEvent({ ...parkedFields, localId: "refused-invalid", lastStatusCode: 422, rawPayload: { durationMinutes: 5 } })
    ]));
    const posted: string[] = [];
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const { clientEventId } = JSON.parse(String(init?.body)) as { clientEventId: string };
      posted.push(clientEventId);
      return Promise.resolve(jsonResponse({ eventId: `event-${clientEventId}` }, 201));
    });
    vi.stubGlobal("fetch", fetchMock);

    // Within 6 h of the last attempt nothing is resent.
    vi.setSystemTime(new Date("2026-07-06T13:00:00.000Z"));
    await syncQueue({ eventScope: "non_timer" });
    expect(posted).toEqual([]);
    expect(getQueueDiagnostics(await readQueue()).permanentFailedCount).toBe(3);

    // Once due, one parked event per pass; a success clears its issue.
    vi.setSystemTime(new Date("2026-07-06T14:30:00.000Z"));
    await syncQueue({ eventScope: "non_timer" });
    expect(posted).toEqual(["parked-1"]);
    expect((await readQueue()).map((item) => item.localId)).toEqual(["parked-2", "refused-invalid"]);
    await syncQueue({ eventScope: "non_timer" });
    expect(posted).toEqual(["parked-1", "parked-2"]);
    const left = await readQueue();
    expect(left.map((item) => item.localId)).toEqual(["refused-invalid"]);
    expect(getQueueDiagnostics(left).permanentFailedCount).toBe(1);
    await syncQueue({ eventScope: "non_timer" });
    expect(posted).toEqual(["parked-1", "parked-2"]);
  });

  it("keeps a parked event's issue when its slow retry fails again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T20:00:00.000Z"));
    storeBoundSession("session-token");
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([storedQueuedEvent({
      localId: "parked-again",
      source: "location_learning",
      type: "unknown_stay",
      rawPayload: { durationMinutes: 20 },
      failedAt: "2026-07-06T08:00:00.000Z",
      failureKind: "permanent",
      failureCount: 9,
      serverFailureCount: 9,
      firstServerFailureAt: "2026-07-05T06:00:00.000Z",
      lastStatusCode: 500,
      lastAttemptedAt: "2026-07-06T08:00:00.000Z"
    })]));
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ error: "Unable to sync this event." }, 500)));
    vi.stubGlobal("fetch", fetchMock);

    await syncQueue({ eventScope: "non_timer" });
    await syncQueue({ eventScope: "non_timer" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [parked] = await readQueue();
    expect(parked).toMatchObject({ failureKind: "permanent", serverFailureCount: 10, lastAttemptedAt: "2026-07-06T20:00:00.000Z" });
  });

  it.each([
    ["an offline failure", "transport", () => Promise.reject(new TypeError("Network request failed"))],
    ["an invalid acknowledgement", "invalid_acknowledgement", () => Promise.resolve(jsonResponse({ ok: true }, 201))],
    ["a timeout", "timeout", () => new Promise<Response>(() => undefined)]
  ] as const)("keeps a parked event parked when its slow retry ends in %s (Codex r1 on #547)", async (_name, reason, failure) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T20:00:00.000Z"));
    storeBoundSession("session-token");
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([storedQueuedEvent({
      localId: "parked-slow-retry",
      source: "location_learning",
      type: "unknown_stay",
      rawPayload: { durationMinutes: 20 },
      failedAt: "2026-07-06T08:00:00.000Z",
      failureKind: "permanent",
      failureCount: 9,
      serverFailureCount: 9,
      firstServerFailureAt: "2026-07-05T06:00:00.000Z",
      lastStatusCode: 500,
      lastAttemptedAt: "2026-07-06T08:00:00.000Z"
    })]));
    const fetchMock = vi.fn(failure);
    vi.stubGlobal("fetch", fetchMock);

    enableDiagnosticDigest.enabled = true;
    try {
      const pass = syncQueue({ eventScope: "non_timer" });
      await vi.advanceTimersByTimeAsync(16_000);
      await pass;
      const { captureSyncDiagnosticScope, exportSyncDiagnosticHistory } = await import("./syncDiagnosticHistory");
      const share = vi.fn(async (_content: { message: string }) => {});
      await exportSyncDiagnosticHistory(captureSyncDiagnosticScope(TIMER_STOP_OWNER), share, () => true);
      const rows = JSON.parse(share.mock.calls[0][0].message).records;
      expect(rows.at(-1)).toMatchObject({ lane: "legacy_location", event: "retry_pending", reason });
      expect(rows.at(-1)).not.toHaveProperty("status");
    } finally { enableDiagnosticDigest.enabled = false; }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [parked] = await readQueue();
    expect(parked).toMatchObject({ failureKind: "permanent", lastStatusCode: 500, serverFailureCount: 9 });
    expect(getQueueDiagnostics([parked])).toMatchObject({ permanentFailedCount: 1, clearableFailedCount: 1, retryableFailedCount: 0 });

    // Still on the six-hour cadence, not ordinary backoff.
    vi.setSystemTime(new Date(Date.now() + 61 * 60_000));
    await syncQueue({ eventScope: "non_timer" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ eventId: "event-parked" }, 201)));
    vi.setSystemTime(new Date(Date.now() + 5 * 60 * 60_000));
    await syncQueue({ eventScope: "non_timer" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(readQueue()).resolves.toEqual([]);
  });

  it("offers Try again and Clear for a parked Health event beside a refused one", async () => {
    storeBoundSession("session-token");
    asyncStore.set("dayframe.offlineQueue.v1", JSON.stringify([
      storedQueuedEvent({
        localId: "healthkit:parked",
        source: "health_sleep",
        type: "health_sleep_import",
        rawPayload: { provider: "healthkit", externalSampleId: "sleep-parked" },
        failedAt: "2026-07-06T08:00:00.000Z",
        failureKind: "permanent",
        failureCount: 9,
        serverFailureCount: 9,
        firstServerFailureAt: "2026-07-05T06:00:00.000Z",
        lastStatusCode: 500,
        lastAttemptedAt: "2026-07-06T08:00:00.000Z"
      }),
      storedQueuedEvent({
        localId: "health-refused-invalid",
        source: "health_sleep",
        type: "health_sleep_import",
        rawPayload: { provider: "healthkit", externalSampleId: "sleep-invalid" },
        failedAt: "2026-07-06T08:00:00.000Z",
        failureKind: "permanent",
        failureCount: 1,
        lastStatusCode: 422
      })
    ]));
    expect(getQueueDiagnostics(await readQueue())).toMatchObject({ permanentFailedCount: 2, parkedFailedCount: 1, clearableFailedCount: 2 });
    await expect(clearFailedQueuedEvents()).resolves.toMatchObject({ removedCount: 2 });
    await expect(readQueue()).resolves.toEqual([]);
  });

  it("keeps timer events strictly ordered and never parks them on server errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T08:00:00.000Z"));
    storeBoundSession("session-token");
    await enqueueEvent({ localId: "stop-1", source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 1 }) });
    await enqueueEvent({ localId: "stop-2", source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 2 }) });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ error: "Server error" }, 500)));
    vi.stubGlobal("fetch", fetchMock);

    for (let pass = 0; pass < 20; pass += 1) {
      vi.setSystemTime(new Date(Date.now() + 61 * 60_000));
      await syncQueue({ eventScope: "timer_mutations" });
    }
    expect(fetchMock).toHaveBeenCalledTimes(20);
    const queue = await readQueue();
    expect(queue.map((item) => [item.localId, item.failureKind])).toEqual([["stop-1", "server"], ["stop-2", undefined]]);
  });

  it("preserves queue order when the first event fails to sync", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 1 }) });
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 2 }) });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ error: "Server error" }, 500)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.synced).toEqual([]);
    expect(result.remaining).toHaveLength(2);
    expect(result.remaining[0].rawPayload).toEqual(scopedStopPayload({ order: 1 }));
    expect(result.remaining[1].rawPayload).toEqual(scopedStopPayload({ order: 2 }));
    expect(result.failedCount).toBe(1);
    expect(result.firstError?.message).toBe("Server error");
  });

  it("dedupes queued events that reuse a deterministic local id", async () => {
    await enqueueEvent({ localId: "location-visit-1", source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload() });
    await enqueueEvent({ localId: "location-visit-1", source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload() });

    const queue = await readQueue();

    expect(queue).toHaveLength(1);
    expect(queue[0].localId).toBe("location-visit-1");
  });

  it("keeps edited tag associations on an offline queued timer start", async () => {
    await enqueueEvent({
      localId: "offline-tagged-timer",
      source: "mobile_app",
      type: "timer_start",
      description: "Plan #planning",
      rawPayload: { origin: "mobile_home" }
    });

    await updateQueuedTimerStart("offline-tagged-timer", {
      description: "Plan #planning #deep-work",
      tagNames: ["Planning", "Deep work"]
    });

    const queue = await readQueue();
    expect(queue[0].description).toBe("Plan #planning #deep-work");
    expect(queue[0].rawPayload).toEqual({
      origin: "mobile_home",
      tagNames: ["Planning", "Deep work"]
    });
  });

  it("queues Shortcut starts only with values supplied by the Shortcut", async () => {
    await enqueueEvent({
      source: "shortcut",
      type: "shortcut_action",
      categoryId: "20000000-0000-4000-8000-000000000004",
      description: "School pickup"
    });

    const queue = await readQueue();
    expect(queue[0]).toEqual(
      expect.objectContaining({
        source: "shortcut",
        type: "shortcut_action",
        categoryId: "20000000-0000-4000-8000-000000000004",
        description: "School pickup"
      })
    );
  });

  it("removes synced events and preserves later unsynced events", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 1 }) });
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 2 }) });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ eventId: "event-1", duplicate: true, timerCacheEntry: null }, 200))
      .mockResolvedValueOnce(jsonResponse({ error: "Server error" }, 500));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue();

    expect(result.synced).toHaveLength(1);
    expect(result.remaining).toHaveLength(1);
    expect(result.remaining[0].rawPayload).toEqual(scopedStopPayload({ order: 2 }));
  });

  it("records validation failures and continues syncing later valid events", async () => {
    storeBoundSession("session-token");
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 1 }) });
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ order: 2 }) });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: JSON.stringify([
              { path: ["type"], message: "Invalid enum value. Expected timer_stop." }
            ])
          },
          400
        )
      )
      .mockResolvedValueOnce(jsonResponse({ eventId: "event-2" }, 201));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.syncedCount).toBe(1);
    expect(result.remaining).toHaveLength(1);
    expect(result.remaining[0]).toEqual(
      expect.objectContaining({
        failureCount: 1,
        failureKind: "permanent",
        lastError: "type: Invalid enum value. Expected timer_stop.",
        lastStatusCode: 400,
        rawPayload: scopedStopPayload({ order: 1 })
      })
    );
    expect(result.failedCount).toBe(1);
    expect(getQueueDiagnostics(result.remaining).clearableFailedCount).toBe(1);
  });

  it("keeps network failures queued for retry with failure metadata", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T08:20:00.000Z"));
    storeBoundSession("session-token");
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload({ offline: true }) });
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Network request failed"))));

    const result = await syncQueue();
    const persisted = await readQueue();

    expect(result.syncedCount).toBe(0);
    expect(result.remainingCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.remaining[0]).toEqual(
      expect.objectContaining({
        failureCount: 1,
        failureKind: "network",
        lastError: "Network request failed",
        lastAttemptedAt: "2026-07-06T08:20:00.000Z",
        nextRetryAt: "2026-07-06T08:20:30.000Z"
      })
    );
    expect(persisted).toHaveLength(1);
    expect(persisted[0].rawPayload).toEqual(scopedStopPayload({ offline: true }));
  });

  it("respects retry backoff before automatic queue sync tries a failed item again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T08:20:00.000Z"));
    storeBoundSession("session-token");
    asyncStore.set(
      "dayframe.offlineQueue.v1",
      JSON.stringify([
        storedQueuedEvent({
          localId: "network-local",
          failedAt: "2026-07-06T08:20:00.000Z",
          failureKind: "network",
          failureCount: 1,
          lastError: "Network request failed",
          lastAttemptedAt: "2026-07-06T08:20:00.000Z",
          nextRetryAt: "2026-07-06T08:20:30.000Z"
        })
      ])
    );
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ eventId: "event-1" }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await syncQueue();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.syncedCount).toBe(0);
    expect(result.remainingCount).toBe(1);
    expect(result.stopped).toBe(true);
    expect(result.firstError).toEqual(
      expect.objectContaining({
        localId: "network-local",
        failureKind: "network",
        message: "Next retry 2026-07-06T08:20:30.000Z."
      })
    );
  });

  it("manual failed retry bypasses retry backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T08:20:10.000Z"));
    storeBoundSession("session-token");
    asyncStore.set(
      "dayframe.offlineQueue.v1",
      JSON.stringify([
        storedQueuedEvent({
          localId: "network-local",
          failedAt: "2026-07-06T08:20:00.000Z",
          failureKind: "network",
          failureCount: 1,
          lastError: "Network request failed",
          lastAttemptedAt: "2026-07-06T08:20:00.000Z",
          nextRetryAt: "2026-07-06T08:20:30.000Z"
        })
      ])
    );
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ eventId: "event-1" }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await retryFailedQueuedEvents();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.synced).toEqual(["network-local"]);
    expect(result.remaining).toHaveLength(0);
  });

  it("clears the session token when queued event sync returns 401", async () => {
    storeBoundSession("expired-token");
    await expect(readAuthenticatedSessionSnapshot()).resolves.toMatchObject({
      status: "authenticated",
      snapshot: { owner: TIMER_STOP_OWNER, token: "expired-token" }
    });
    await expect(readOwnedAuthenticatedSessionSnapshot(TIMER_STOP_OWNER)).resolves.toMatchObject({
      status: "authenticated"
    });
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload() });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ error: "Login required" }, 401)));
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncQueue()).rejects.toBeInstanceOf(AuthRequiredError);
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(getSessionToken()).resolves.toBeNull();
    await expect(readQueue()).resolves.toHaveLength(1);
  });

  it("never sends account A durable work with account B's restored bearer", async () => {
    await setSessionToken("account-b-token", ACCOUNT_B_OWNER);
    await enqueueEvent({
      source: "mobile_app",
      type: "timer_stop",
      rawPayload: scopedStopPayload()
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(syncQueue()).resolves.toMatchObject({
      stopped: true,
      syncedCount: 0,
      remainingCount: 1
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(readQueue(TIMER_STOP_OWNER)).resolves.toHaveLength(1);
  });

  it("blocks direct timer actions while the restored bearer owner disagrees", async () => {
    await setSessionToken("account-b-token", ACCOUNT_B_OWNER);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(startTimer(null, "Wrong account"))
      .rejects.toBeInstanceOf(StaleMobileSessionResponseError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retains a replacement login when queued sync receives a delayed old-session 401", async () => {
    await setSessionToken("account-a-token", TIMER_STOP_OWNER);
    await enqueueEvent({ source: "mobile_app", type: "timer_stop", rawPayload: scopedStopPayload() });
    let finishResponse: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => {
      finishResponse = resolve;
    }));
    vi.stubGlobal("fetch", fetchMock);

    const staleSync = syncQueue();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await setSessionToken("account-b-token", ACCOUNT_B_OWNER);
    finishResponse?.(jsonResponse({ error: "Login required" }, 401));

    const result = await staleSync;
    expect(result).toMatchObject({ stopped: true, syncedCount: 0, remainingCount: 1 });
    await expect(getSessionToken()).resolves.toBe("account-b-token");
    await expect(readQueue()).resolves.toHaveLength(1);
  });

  it("retries failed queued events without retrying healthy queued events", async () => {
    asyncStore.set(
      "dayframe.offlineQueue.v1",
      JSON.stringify([
        storedQueuedEvent({
          localId: "failed-local",
          rawPayload: { failed: true },
          failedAt: "2026-07-06T08:20:00.000Z",
          failureKind: "permanent",
          failureCount: 1,
          lastError: "type: Invalid event type",
          lastStatusCode: 400,
          lastAttemptedAt: "2026-07-06T08:20:00.000Z"
        }),
        storedQueuedEvent({
          localId: "healthy-local",
          rawPayload: { healthy: true }
        })
      ])
    );
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ eventId: "event-1" }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await retryFailedQueuedEvents();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.synced).toEqual(["failed-local"]);
    expect(result.remaining).toHaveLength(1);
    expect(result.remaining[0].localId).toBe("healthy-local");
  });

  it("clears failed invalid queued events without removing valid queued items", async () => {
    asyncStore.set(
      "dayframe.offlineQueue.v1",
      JSON.stringify([
        storedQueuedEvent({
          localId: "invalid-local",
          rawPayload: { invalid: true },
          failedAt: "2026-07-06T08:20:00.000Z",
          failureKind: "permanent",
          failureCount: 1,
          lastError: "type: Invalid event type",
          lastStatusCode: 400,
          lastAttemptedAt: "2026-07-06T08:20:00.000Z"
        }),
        storedQueuedEvent({
          localId: "network-local",
          rawPayload: { offline: true },
          failedAt: "2026-07-06T08:21:00.000Z",
          failureKind: "network",
          failureCount: 1,
          lastError: "Network request failed",
          lastAttemptedAt: "2026-07-06T08:21:00.000Z"
        }),
        storedQueuedEvent({
          localId: "healthy-local",
          rawPayload: { healthy: true }
        })
      ])
    );

    const result = await clearFailedQueuedEvents();
    const remainingIds = result.remaining.map((item) => item.localId);

    expect(result.removed.map((item) => item.localId)).toEqual(["invalid-local"]);
    expect(remainingIds).toEqual(["network-local", "healthy-local"]);
    await expect(readQueue()).resolves.toHaveLength(2);
  });

  it("builds an exportable queue diagnostics snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T08:22:00.000Z"));
    const queue = [
      storedQueuedEvent({
        localId: "network-local",
        failedAt: "2026-07-06T08:20:00.000Z",
        failureKind: "network",
        failureCount: 1,
        lastError: "Network request failed",
        lastAttemptedAt: "2026-07-06T08:20:00.000Z",
        nextRetryAt: "2026-07-06T08:20:30.000Z",
        rawPayload: { origin: "shortcut" }
      }),
      storedQueuedEvent({
        localId: "invalid-local",
        failedAt: "2026-07-06T08:21:00.000Z",
        failureKind: "permanent",
        failureCount: 1,
        lastError: "type: Invalid event type",
        lastStatusCode: 400,
        lastAttemptedAt: "2026-07-06T08:21:00.000Z"
      })
    ].map((item, index) => readMigratedQueuedEventForTest(item, index));

    const snapshot = buildQueueDiagnosticsSnapshot(queue, {
      synced: [],
      timerEntryIdCorrelations: [],
      remaining: queue,
      failed: queue,
      syncedCount: 0,
      remainingCount: 2,
      failedCount: 2,
      stopped: true
    });

    expect(snapshot.exportedAt).toBe("2026-07-06T08:22:00.000Z");
    expect(snapshot.diagnostics).toEqual(
      expect.objectContaining({
        queuedCount: 2,
        failedCount: 2,
        retryableFailedCount: 1,
        permanentFailedCount: 1,
        clearableFailedCount: 1,
        nextRetryAt: "2026-07-06T08:20:30.000Z",
        lastAttemptedAt: "2026-07-06T08:21:00.000Z"
      })
    );
    expect(snapshot.queue[0]).toEqual(
      expect.objectContaining({
        occurredAt: "2026-07-06T08:15:00.000Z"
      })
    );
    expect(snapshot.queue[0].rawPayload).toEqual(
      expect.objectContaining({ origin: "shortcut" })
    );
    expect(snapshot.lastSyncResult).toEqual(
      expect.objectContaining({
        remainingCount: 2,
        failedCount: 2,
        stopped: true
      })
    );
  });

  it("starts timers with an optional category and no project", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({
      eventId: "event-1",
      timeEntryId: "entry-1"
    }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await expect(startTimer(
      "20000000-0000-4000-8000-000000000001",
      "Write notes"
    )).resolves.toMatchObject({ timeEntryId: "entry-1" });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          mode: "start",
          source: "mobile_app",
          categoryId: "20000000-0000-4000-8000-000000000001",
          description: "Write notes"
        })
      })
    );
  });

  it("starts uncategorized timers when no category is selected", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await startTimer(null, "Capture loose task");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          mode: "start",
          source: "mobile_app",
          description: "Capture loose task"
        })
      })
    );
  });

  it("starts a bare uncategorized timer without a description", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await startTimer(null, "   ");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          mode: "start",
          source: "mobile_app"
        })
      })
    );
  });

  it("starts timers at a user-selected start time", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await startTimer(null, "Backfilled task", "2026-07-12T12:15:00.000Z");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          mode: "start",
          source: "mobile_app",
          description: "Backfilled task",
          startedAt: "2026-07-12T12:15:00.000Z"
        })
      })
    );
  });

  it("omits blank timer descriptions from mobile starts", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await startTimer("20000000-0000-4000-8000-000000000001", "   ");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          mode: "start",
          source: "mobile_app",
          categoryId: "20000000-0000-4000-8000-000000000001"
        })
      })
    );
  });

  it("reports an activity name taken elsewhere as its own error", async () => {
    storeBoundSession("session-token");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "An activity called Pottery already exists." }, 409))));
    await expect(createCategory("Pottery")).rejects.toMatchObject({
      message: "An activity called Pottery already exists.",
      name: "ActivityNameTakenError",
    });
  });

  it("creates pinned categories through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await createCategory("DIY", { isPinned: true });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/categories",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          name: "DIY",
          isPinned: true
        })
      })
    );
  });

  it("creates tags immediately through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({
      ok: true,
      tag: {
        id: "50000000-0000-4000-8000-000000000001",
        name: "Planning",
        normalizedName: "planning"
      }
    }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createTag("Planning");

    expect(result.tag.normalizedName).toBe("planning");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/tags",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "Planning" })
      })
    );
  });

  it("updates category name, color and pin state through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, category: { id: "20000000-0000-4000-8000-000000000001", name: "Deep work", color: "sky", isPinned: true } }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await updateCategory("20000000-0000-4000-8000-000000000001", {
      name: "Deep work",
      color: "sky",
      isPinned: true
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/categories",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          id: "20000000-0000-4000-8000-000000000001",
          name: "Deep work",
          color: "sky",
          isPinned: true
        })
      })
    );
  });

  it("unpins categories through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, category: { id: "20000000-0000-4000-8000-000000000001", name: "Deep work", color: "sky", isPinned: false } }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await updateCategory("20000000-0000-4000-8000-000000000001", { isPinned: false });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/categories",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          id: "20000000-0000-4000-8000-000000000001",
          isPinned: false
        })
      })
    );
  });

  it("deletes categories through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await archiveCategory("20000000-0000-4000-8000-000000000001");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/categories?id=20000000-0000-4000-8000-000000000001",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("creates places through the hosted places API in one request, without auto-start", async () => {
    storeBoundSession("session-token");
    const savedPlace = {
      id: "30000000-0000-4000-8000-000000000001",
      name: "Gym",
      latitude: 51.5,
      longitude: -0.12,
      radiusMeters: 100,
      priority: 5,
      defaultProjectId: null,
      defaultCategoryId: "20000000-0000-4000-8000-000000000001",
      defaultCategoryName: "Fitness",
      defaultActivityDescription: "School drop-off/pickup"
    };
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, place: savedPlace }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createPlace({
      name: "Gym",
      latitude: 51.5,
      longitude: -0.12,
      radiusMeters: 100,
      priority: 5,
      defaultCategoryId: "20000000-0000-4000-8000-000000000001",
      defaultActivityDescription: " School drop-off/pickup "
    });

    expect(result.place).toEqual(savedPlace);
    // The accepted place comes back with the POST: no follow-up read that could fail after the save.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/places",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer session-token"
        },
        body: JSON.stringify({
          name: "Gym",
          latitude: 51.5,
          longitude: -0.12,
          radiusMeters: 100,
          priority: 5,
          defaultCategoryId: "20000000-0000-4000-8000-000000000001",
          defaultActivityDescription: "School drop-off/pickup",
          autoStart: false,
          loggingEnabled: true,
          autoLog: false
        })
      })
    );
  });

  it("promotes learned places through the hosted places API", async () => {
    storeBoundSession("session-token");
    const savedPlace = {
      id: "30000000-0000-4000-8000-000000000001",
      name: "Office",
      latitude: 51.5,
      longitude: -0.12,
      radiusMeters: 160,
      priority: 5,
      defaultProjectId: null,
      defaultCategoryId: null,
      defaultActivityDescription: null
    };
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, place: savedPlace }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createPlace({
      learnedPlaceId: "40000000-0000-4000-8000-000000000001",
      name: "Office",
      latitude: 51.5,
      longitude: -0.12,
      radiusMeters: 160,
      priority: 5
    });

    expect(result.place).toEqual(savedPlace);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/places",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          name: "Office",
          latitude: 51.5,
          longitude: -0.12,
          radiusMeters: 160,
          priority: 5,
          defaultCategoryId: null,
          defaultActivityDescription: null,
          autoStart: false,
          loggingEnabled: true,
          autoLog: false,
          learnedPlaceId: "40000000-0000-4000-8000-000000000001"
        })
      })
    );
  });

  it("adds a place straight into the Home slot through the hosted places API", async () => {
    storeBoundSession("session-token");
    const savedPlace = { id: "30000000-0000-4000-8000-000000000002", name: "1 Test Street", role: "home", radiusMeters: 100, priority: 5 };
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, place: savedPlace }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createPlace(
      { name: "1 Test Street", latitude: 51.5, longitude: -0.12, radiusMeters: 100, priority: 5 },
      { role: "home", previousPlaceName: "Previous home" }
    );

    expect(result.place).toEqual(savedPlace);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("https://dayframe.test/api/places", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual(expect.objectContaining({
      name: "1 Test Street", role: "home", previousPlaceName: "Previous home", autoStart: false
    }));
  });

  it("moves a place role through the hosted role API and surfaces conflicts", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, role: "home", placeId: "place-2", previousPlaceId: "place-1" }, 200))
      .mockResolvedValueOnce(jsonResponse({ error: "Another change to this place role happened at the same time. Try again.", code: "place_role_conflict" }, 409));
    vi.stubGlobal("fetch", fetchMock);

    await expect(setPlaceRole({ role: "home", placeId: "place-2", previousPlaceName: "Previous home" }))
      .resolves.toEqual(expect.objectContaining({ placeId: "place-2", previousPlaceId: "place-1" }));
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/places/role",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ role: "home", placeId: "place-2", previousPlaceName: "Previous home" })
      })
    );
    await expect(setPlaceRole({ role: "home", placeId: "place-2", previousPlaceName: null })).rejects.toThrow(/Try again/);
  });

  it("asks the role API to archive the old holder only for Replace the old place (PRD D19 A10)", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, role: "home", placeId: "place-2", previousPlaceId: "place-1", previousArchived: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);
    const sent = () => JSON.parse(String((fetchMock.mock.lastCall as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>;

    await expect(setPlaceRole({ role: "home", placeId: "place-2", previousPlaceName: null, archivePrevious: true }))
      .resolves.toEqual(expect.objectContaining({ previousArchived: true }));
    expect(sent()).toEqual({ role: "home", placeId: "place-2", previousPlaceName: null, archivePrevious: true });
    await setPlaceRole({ role: "home", placeId: "place-2", previousPlaceName: null, archivePrevious: false });
    expect(sent()).toEqual({ role: "home", placeId: "place-2", previousPlaceName: null });
  });

  it("adds a place into the Home slot with Replace the old place and reads previousArchived back", async () => {
    storeBoundSession("session-token");
    const savedPlace = { id: "30000000-0000-4000-8000-000000000003", name: "Example Flat", role: "home", radiusMeters: 100, priority: 5, previousArchived: true };
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, place: savedPlace }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createPlace(
      { name: "Example Flat", latitude: 10, longitude: 20, radiusMeters: 100, priority: 5 },
      { role: "home", previousPlaceName: null, archivePrevious: true }
    );

    expect(result.place.previousArchived).toBe(true);
    expect(JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual(expect.objectContaining({
      role: "home", previousPlaceName: null, archivePrevious: true
    }));
    await createPlace({ name: "Example Flat", latitude: 10, longitude: 20 }, { role: "home", previousPlaceName: null });
    expect(JSON.parse((fetchMock.mock.lastCall as unknown as [string, RequestInit])[1].body as string)).not.toHaveProperty("archivePrevious");
  });

  it("lists archived places and archives or restores one through the archive API (PRD D19 A10)", async () => {
    storeBoundSession("session-token");
    const archived = { id: "30000000-0000-4000-8000-000000000009", name: "Example Gym", archivedAt: "2026-10-20T09:00:00.000Z" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ places: [archived] }, 200))
      .mockResolvedValueOnce(jsonResponse({ ok: true, place: archived }, 200))
      .mockResolvedValueOnce(jsonResponse({ ok: true, place: { ...archived, archivedAt: null } }, 200));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchArchivedPlaces()).resolves.toEqual([archived]);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://dayframe.test/api/places/archive",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer session-token" }) })
    );
    await expect(setPlaceArchived(archived.id, true)).resolves.toEqual(archived);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://dayframe.test/api/places/archive",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ id: archived.id, archived: true }) })
    );
    await expect(setPlaceArchived(archived.id, false)).resolves.toEqual({ ...archived, archivedAt: null });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://dayframe.test/api/places/archive",
      expect.objectContaining({ body: JSON.stringify({ id: archived.id, archived: false }) })
    );
  });

  it("says why an archive was refused in the server's words, and signs out on 401", async () => {
    storeBoundSession("session-token");
    const busy = "This place is busy right now, so it wasn't changed. Try again in a moment.";
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: busy, code: "place_archive_busy" }, 409))
      .mockResolvedValueOnce(jsonResponse({ error: "Place not found." }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401)));

    await expect(setPlaceArchived("30000000-0000-4000-8000-000000000009", true)).rejects.toThrow(busy);
    await expect(setPlaceArchived("30000000-0000-4000-8000-000000000009", false)).rejects.toThrow("Place not found.");
    await expect(setPlaceArchived("30000000-0000-4000-8000-000000000009", true)).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(fetchArchivedPlaces()).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("ignores learned places through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, id: "learned-1", status: "ignored" }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await ignoreLearnedPlace("40000000-0000-4000-8000-000000000001");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/learned-places",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          id: "40000000-0000-4000-8000-000000000001",
          status: "ignored"
        })
      })
    );
  });

  it("sends Log automatically on create only with logging on (Codex r1 on #434)", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, place: { id: "place-1" } }, 201)));
    vi.stubGlobal("fetch", fetchMock);
    const sent = () => JSON.parse(String((fetchMock.mock.lastCall as unknown as [string, RequestInit])[1].body)) as { autoLog?: boolean };
    await createPlace({ name: "Gym", latitude: 51.5, longitude: -0.12, loggingEnabled: true, autoLog: true });
    expect(sent().autoLog).toBe(true);
    await createPlace({ name: "Gym", latitude: 51.5, longitude: -0.12, loggingEnabled: false, autoLog: true });
    expect(sent().autoLog).toBe(false);
    await updatePlace("30000000-0000-4000-8000-000000000001", { name: "Gym", loggingEnabled: true, autoLog: true });
    expect(sent().autoLog).toBe(true);
  });

  it("updates places through the hosted API without project fields", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, place: { id: "place-1" } }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await updatePlace("30000000-0000-4000-8000-000000000001", {
      name: "Office",
      radiusMeters: 150,
      defaultCategoryId: null,
      defaultActivityDescription: "Office work"
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/places",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          id: "30000000-0000-4000-8000-000000000001",
          name: "Office",
          radiusMeters: 150,
          defaultCategoryId: null,
          defaultActivityDescription: "Office work",
          autoStart: false
        })
      })
    );
  });

  it("rejects place saves when the API does not return the saved place", async () => {
    storeBoundSession("session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)))
    );

    await expect(createPlace({ name: "Gym", latitude: 51.5, longitude: -0.12, radiusMeters: 100 })).rejects.toThrow(
      "Unable to save place"
    );
  });

  it("does not surface raw HTML when a place route returns a hosted 404 page", async () => {
    storeBoundSession("session-token");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(htmlResponse("<!DOCTYPE html><title>404: This page could not be found</title>"))
      )
    );

    await expect(createPlace({ name: "Gym", latitude: 51.5, longitude: -0.12, radiusMeters: 100 })).rejects.toThrow(
      "Unable to save place. The server route was not found."
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "Dayframe API returned a non-JSON response.",
      expect.objectContaining({
        status: 200,
        contentType: "text/html; charset=utf-8",
        bodyPreview: expect.stringContaining("404: This page could not be found")
      })
    );
  });

  it("deletes places through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await deletePlace("30000000-0000-4000-8000-000000000001");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/places?id=30000000-0000-4000-8000-000000000001",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("shows the server's sentence when a place delete is refused", async () => {
    storeBoundSession("session-token");
    const sentence = "This place couldn't be deleted because some of its location history couldn't be cleared. Nothing was changed.";
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: sentence, code: "place_delete_blocked" }, 409))));

    const failure = await deletePlace("30000000-0000-4000-8000-000000000001").catch((error: unknown) => error);

    // place-editor.tsx shows friendlyMobileErrorMessage(error, "Couldn't delete this place. Try again.").
    expect(friendlyMobileErrorMessage(failure, "Couldn't delete this place. Try again.")).toBe(sentence);
  });

  it("deletes running time entries through the hosted API without queueing", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true, id: "entry-1", deleted: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await deleteTimeEntry("entry-1");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries/entry-1",
      expect.objectContaining({
        method: "DELETE",
        headers: { Authorization: "Bearer session-token" }
      })
    );
    expect(asyncStore.get("dayframe.offlineQueue.v1")).toBeUndefined();
  });

  it("updates running time entries through the hosted API without queueing", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await updateTimeEntry("entry-1", {
      categoryId: "20000000-0000-4000-8000-000000000001",
      description: "Write review notes",
      startedAt: "2026-07-06T08:15:00.000Z",
      tagNames: ["Planning"]
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries/entry-1",
      expect.objectContaining({
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer session-token"
        },
        body: JSON.stringify({
          categoryId: "20000000-0000-4000-8000-000000000001",
          description: "Write review notes",
          startedAt: "2026-07-06T08:15:00.000Z",
          tagNames: ["Planning"]
        })
      })
    );
    expect(asyncStore.get("dayframe.offlineQueue.v1")).toBeUndefined();
  });

  it("creates manual time entries for edited suggestions", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await createManualTimeEntry({
      categoryId: "20000000-0000-4000-8000-000000000001",
      description: "Edited workout",
      startedAt: "2026-07-07T09:00:00.000Z",
      stoppedAt: "2026-07-07T10:00:00.000Z"
    }, "manual:draft-1");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries",
      expect.objectContaining({
        method: "POST",
        headers: {
          "X-Dayframe-Client-Command-Id": "manual:draft-1",
          "Content-Type": "application/json",
          Authorization: "Bearer session-token"
        },
        body: JSON.stringify({
          mode: "manual",
          categoryId: "20000000-0000-4000-8000-000000000001",
          description: "Edited workout",
          startedAt: "2026-07-07T09:00:00.000Z",
          stoppedAt: "2026-07-07T10:00:00.000Z"
        })
      })
    );
  });

  it("sends explicit blank manual-entry fields and an empty tag set", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 201)));
    vi.stubGlobal("fetch", fetchMock);

    await createManualTimeEntry({
      categoryId: null,
      description: "   ",
      startedAt: "2026-08-04T09:00:00.000Z",
      stoppedAt: "2026-08-04T09:30:00.000Z",
      tagNames: []
    }, "manual:draft-2");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/time-entries",
      expect.objectContaining({
        body: JSON.stringify({
          mode: "manual",
          categoryId: null,
          description: null,
          tagNames: [],
          startedAt: "2026-08-04T09:00:00.000Z",
          stoppedAt: "2026-08-04T09:30:00.000Z"
        })
      })
    );
  });

  it("confirms and dismisses review items through the hosted API", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await confirmReviewItem("review-1");
    await dismissReviewItem("review-2");

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://dayframe.test/api/review/review-1",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer session-token"
        },
        body: JSON.stringify({ action: "accept" })
      })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://dayframe.test/api/review/review-2",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ action: "ignore_once" })
      })
    );
  });

  it("surfaces structured review confirm errors from the hosted API", async () => {
    storeBoundSession("session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(jsonResponse({
          ok: false,
          code: "overlap",
          message: "This activity overlaps an existing entry.",
          blockingEntry: {
            description: "BAU",
            source: "manual_app",
            reviewStatus: "confirmed",
            startedAt: "2026-07-04T08:00:00.000Z",
            stoppedAt: null
          }
        }, 409))
      )
    );

    await expect(confirmReviewItem("review-overlap")).rejects.toThrow(
      "This activity overlaps an existing entry. Blocked by BAU (confirmed)."
    );
  });

  it("treats already-resolved review items as idempotent success", async () => {
    storeBoundSession("session-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(jsonResponse({
          ok: false,
          code: "already_resolved",
          message: "This review item has already been resolved."
        }, 409))
      )
    );

    await expect(confirmReviewItem("review-accepted")).resolves.toMatchObject({
      ok: true,
      alreadyResolved: true
    });
  });

  it("reprocesses existing Health review items with current preferences", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({
        ok: true,
        checkedCount: 3,
        confirmedCount: 2,
        ignoredCount: 0,
        leftInReviewCount: 1,
        skippedCount: 0,
        failedCount: 0,
        updatedCategoryCount: 3,
        remainingReviewCount: 1,
        errorSummary: [],
        reasons: [
          {
            reviewItemId: "review-overlap",
            code: "overlap",
            message: "Left in Review: automatic logging paused because this overlaps stale open timer \"BAU\" with no stop time. You can still confirm it."
          }
        ]
      }, 200))
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await reprocessHealthReviewItems({
      sleep: true,
      walking: true,
      running: true,
      cycling: true,
      strength_training: false,
      swimming: false,
      other: false
    });

    expect(result.confirmedCount).toBe(2);
    expect(result.reasons?.[0]?.code).toBe("overlap");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/review/reprocess-health",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer session-token"
        },
        body: JSON.stringify({
          preferences: {
            sleep: true,
            walking: true,
            running: true,
            cycling: true,
            strength_training: false,
            swimming: false,
            other: false
          }
        })
      })
    );
  });

  it("stops a Health reprocess batch its callers no longer want after the session read, and cancels it in flight (Codex r5 on #615)", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const preferences = { sleep: true, walking: true, running: true, cycling: true, strength_training: false, swimming: false, other: false };
    // Aborted while the session is read: never sent.
    const during = new AbortController();
    const first = reprocessHealthReviewItems(preferences, { signal: during.signal });
    during.abort();
    await expect(first).rejects.toBeInstanceOf(HealthReprocessCancelledError);
    // The callers' predicate turned false by the time the session is read: never sent.
    await expect(reprocessHealthReviewItems(preferences, { beforeSend: () => false })).rejects.toBeInstanceOf(HealthReprocessCancelledError);
    expect(fetchMock).not.toHaveBeenCalled();
    // Sent, then aborted in flight: the request's own signal is the caller's.
    const inFlight = new AbortController();
    const third = reprocessHealthReviewItems(preferences, { signal: inFlight.signal, beforeSend: () => true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    inFlight.abort();
    await expect(third).rejects.toMatchObject({ name: "AbortError" });
  });

  it("can force a Health review reprocess batch from mobile", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({
        ok: true,
        checkedCount: 0,
        confirmedCount: 0,
        ignoredCount: 0,
        leftInReviewCount: 0,
        skippedCount: 0,
        failedCount: 0,
        updatedCategoryCount: 0,
        remainingReviewCount: 0,
        errorSummary: []
      }, 200))
    );
    vi.stubGlobal("fetch", fetchMock);

    await reprocessHealthReviewItems({
      sleep: true,
      walking: true,
      running: true,
      cycling: true,
      strength_training: false,
      swimming: false,
      other: false
    }, { limit: 12, force: true });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/review/reprocess-health",
      expect.objectContaining({
        body: expect.stringContaining('"force":true')
      })
    );
  });

  it("passes Health auto-log mappings when reprocessing review items", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({
        ok: true,
        checkedCount: 0,
        confirmedCount: 0,
        ignoredCount: 0,
        leftInReviewCount: 0,
        skippedCount: 0,
        failedCount: 0,
        updatedCategoryCount: 0,
        remainingReviewCount: 0,
        errorSummary: []
      }, 200))
    );
    vi.stubGlobal("fetch", fetchMock);

    await reprocessHealthReviewItems({
      sleep: true,
      walking: true,
      running: true,
      cycling: true,
      strength_training: false,
      swimming: false,
      other: false
    }, {
      mappings: {
        walking: {
          categoryId: "category-fitness",
          description: "Morning walk"
        }
      }
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/review/reprocess-health",
      expect.objectContaining({
        body: expect.stringContaining('"mappings":{"walking":{"categoryId":"category-fitness","description":"Morning walk"}}')
      })
    );
  });

  it("saves edited review items with one atomic review transaction", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await saveEditedReviewItem("review-1", {
      categoryId: null,
      description: "Adjusted suggestion",
      startedAt: "2026-07-07T09:15:00.000Z",
      stoppedAt: "2026-07-07T10:10:00.000Z"
    }, {
      atomicLocation: true,
      clientMutationId: "d87c35ce-2a63-4e44-a8fc-4370f2a5cda4"
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/review/review-1",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          clientMutationId: "d87c35ce-2a63-4e44-a8fc-4370f2a5cda4",
          mutation: {
            action: "edit_and_confirm",
            edit: {
              categoryId: null,
              description: "Adjusted suggestion",
              startedAt: "2026-07-07T09:15:00.000Z",
              stoppedAt: "2026-07-07T10:10:00.000Z"
            }
          }
        })
      })
    );
  });

  it("uses the same atomic review operation outside Location V2", async () => {
    storeBoundSession("session-token");
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ ok: true }, 200)));
    vi.stubGlobal("fetch", fetchMock);

    await saveEditedReviewItem("legacy-review", {
      categoryId: null,
      description: "Legacy suggestion",
      startedAt: "2026-07-07T09:15:00.000Z",
      stoppedAt: "2026-07-07T10:10:00.000Z"
    }, {
      clientMutationId: "e87c35ce-2a63-4e44-a8fc-4370f2a5cda4"
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://dayframe.test/api/review/legacy-review",
      expect.objectContaining({
        body: expect.stringContaining('"action":"edit_and_confirm"')
      })
    );
  });

  it("clears the session token when deleting a time entry returns 401", async () => {
    storeBoundSession("expired-token");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "Login required." }, 401))));

    await expect(deleteTimeEntry("entry-1")).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(getSessionToken()).resolves.toBeNull();
  });

  it("clears the session token when updating a time entry returns 401", async () => {
    storeBoundSession("expired-token");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "Login required." }, 401))));

    await expect(updateTimeEntry("entry-1", { startedAt: "2026-07-06T08:15:00.000Z" })).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(getSessionToken()).resolves.toBeNull();
  });

  it("recognizes network failures as timer-queue fallback candidates", () => {
    expect(isNetworkTimerError(new TypeError("Network request failed"))).toBe(true);
    expect(isNetworkTimerError(new Error("The block action failed: 500"))).toBe(false);
  });
});

function timerRecoveryBootstrap(
  activeEntry: MobileBootstrap["activeEntry"] = null
): MobileBootstrap {
  return {
    user: { id: TIMER_STOP_OWNER.userId, email: "a@example.com", name: "A" },
    workspace: { id: TIMER_STOP_OWNER.workspaceId, name: "A" },
    activeEntry,
    projects: [],
    categories: [],
    entries: activeEntry ? [activeEntry] : [],
    places: [],
    reviewItems: []
  };
}

function timerRecoveryEntry(id: string): NonNullable<MobileBootstrap["activeEntry"]> {
  return {
    id,
    projectId: null,
    projectName: null,
    projectColor: null,
    clientName: null,
    categoryId: null,
    categoryName: null,
    categoryColor: null,
    placeName: null,
    source: "mobile_app",
    confidence: "high",
    reviewStatus: "confirmed",
    description: "Offline work",
    startedAt: "2026-08-22T10:00:00.000Z",
    stoppedAt: null,
    durationSeconds: 0,
    tagNames: []
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function htmlResponse(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" }
  });
}

function storedQueuedEvent(overrides: Record<string, unknown> = {}) {
  const item = {
    ...TIMER_STOP_OWNER,
    source: "mobile_app",
    type: "timer_stop",
    occurredAt: "2026-07-06T08:15:00.000Z",
    localId: "local-1",
    queuedAt: "2026-07-06T08:16:00.000Z",
    rawPayload: scopedStopPayload(),
    ...overrides
  };
  if ((item.source === "health_sleep" || item.source === "health_workout") && !Object.hasOwn(overrides,"healthOwner")) {
    (item as Record<string,unknown>).healthOwner={...TIMER_STOP_OWNER,backendId:"staging-fixture"};
  }
  if (item.type === "timer_stop") {
    item.rawPayload = scopedStopPayload(
      item.rawPayload && typeof item.rawPayload === "object" && !Array.isArray(item.rawPayload)
        ? item.rawPayload as Record<string, unknown>
        : {}
    );
  }
  return item;
}

function scopedStopPayload(extra: Record<string, unknown> = {}) {
  return {
    stopScope: "entry",
    targetEntryId: TIMER_TARGET_A,
    ...extra
  };
}

function readMigratedQueuedEventForTest(item: ReturnType<typeof storedQueuedEvent>, _index: number): QueuedEvent {
  return {
    ...item,
    source: item.source as QueuedEvent["source"],
    type: item.type as QueuedEvent["type"],
    occurredAt: new Date(item.occurredAt),
    userId: "user-test",
    workspaceId: "workspace-test"
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

describe("evening Review reminder lifecycle", () => {
  it("cancels the reminder when a rejected session is announced only through the signed-out event", async () => {
    const { publishMobileSignedOut } = await import("./mobileSessionTransition");
    reviewNudge.cancel.mockClear();
    publishMobileSignedOut();
    await vi.waitFor(() => expect(reviewNudge.cancel).toHaveBeenCalled());
  });

  it("never takes its count from bootstrap: the Dashboard notes the Calendar's 7-day \"?\" (owner item 13, 28 Oct 2026)", async () => {
    storeBoundSession("session-token");
    reviewNudge.note.mockClear();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({
      user: { id: TIMER_STOP_OWNER.userId }, workspace: { id: TIMER_STOP_OWNER.workspaceId },
      entries: [], places: [], stats: { reviewCount: 9, reviewCardCount: 7 }
    }))));
    await fetchBootstrap();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reviewNudge.note).not.toHaveBeenCalled();
  });
});

describe("server messages in block wording (UIA-100)", () => {
  it("says block where an older server says time entry or timer", async () => {
    const { blockWordingForServerMessage } = await import("./api");
    expect(blockWordingForServerMessage("Time entry not found.")).toBe("Block not found.");
    expect(blockWordingForServerMessage("One or more time entries were not found.")).toBe("One or more blocks were not found.");
    expect(blockWordingForServerMessage("There is no running timer to stop.")).toBe("There is no running block to stop.");
    expect(blockWordingForServerMessage("Category not found.")).toBe("Category not found.");
    expect(blockWordingForServerMessage("Entries can be no longer than 24 hours.")).toBe("Blocks can be no longer than 24 hours.");
    expect(blockWordingForServerMessage("This entry overlaps 2 entries.")).toBe("This block overlaps 2 blocks.");
    // A Review note the server writes (Codex r6).
    expect(blockWordingForServerMessage("This Health source revision needs review because its prior decisions or entry links are ambiguous."))
      .toBe("This Health source revision needs review because its prior decisions or block links are ambiguous.");
  });

  it("an edit the server rejects with an entry message reaches the alert as block wording (Codex r5)", async () => {
    storeBoundSession("session-token");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse({ error: "Entries can be no longer than 24 hours." }, 400))));
    await expect(updateTimeEntry("entry-1", { description: "Long" })).rejects.toThrow("Blocks can be no longer than 24 hours.");
  });
});

describe("bounded activity queue and correlation storage (stability audit 22 Oct 2026, timer-7/8/12)", () => {
  const QUEUE_KEY = "dayframe.offlineQueue.v1";
  const CORRELATIONS_KEY = "dayframe.timerEntryIdCorrelations.v1";
  const QUARANTINE_KEY = "dayframe.offlineQueue.quarantine.v1";
  const DAY_MS = 24 * 60 * 60 * 1000;

  beforeEach(async () => {
    vi.useRealTimers();
    resetSessionTokenCacheForTesting();
    secureStore.clear();
    asyncStore.clear();
    appState.currentState = "active";
    vi.restoreAllMocks();
    healthBackend.id = "staging-fixture";
    __resetMobileAccountForTests();
    await activateMobileAccount(TIMER_STOP_OWNER);
    storeBoundSession("session-token");
    // The account reset above drops listeners, including the one the api module adds at load.
    (await import("./api")).watchStorageQuarantineAccountChanges();
  });

  function queueWrites() {
    return vi.mocked(AsyncStorage.setItem).mock.calls.filter(([key]) => key === QUEUE_KEY).length;
  }

  it("keeps correlations that durable work or an open presentation names, and drops only stale ones after 30 days", async () => {
    const api = await import("./api");
    const { enqueueTimeEntryUpdate } = await import("./timeEntryOutbox");
    const ids = ["queued", "edit", "stop", "screen", "stale", "other-stale"].map((name) => `optimistic-active-timer:${name}`);
    for (const [index, localId] of ids.entries()) {
      await api.recordTimerEntryIdCorrelation(localId, `80000000-0000-4000-8000-00000000010${index}`, TIMER_STOP_OWNER);
    }
    // An account's records never decide another account's.
    await api.recordTimerEntryIdCorrelation("optimistic-active-timer:other", "80000000-0000-4000-8000-000000000199", ACCOUNT_B_OWNER);
    await api.enqueueEvent({ localId: "shortcut-1", source: "shortcut", type: "shortcut_action", rawPayload: { entryId: ids[0] } });
    await enqueueTimeEntryUpdate({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: ids[1] }, patch: { description: "Synthetic" } });
    await getOrCreatePendingStop({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: ids[2] } });

    // Young mappings stay, referenced or not, and durable work is not even read.
    const getItem = vi.mocked(AsyncStorage.getItem);
    getItem.mockClear();
    await expect(api.pruneTimerEntryIdCorrelations({ owner: TIMER_STOP_OWNER, now: new Date(Date.now() + 29 * DAY_MS) }))
      .resolves.toEqual([]);
    expect(getItem.mock.calls.some(([key]) => key === "dayframe.timerStopOutbox.v1")).toBe(false);

    await expect(api.pruneTimerEntryIdCorrelations({
      owner: TIMER_STOP_OWNER,
      retainLocalIds: [ids[3]],
      now: new Date(Date.now() + 31 * DAY_MS)
    })).resolves.toEqual([ids[4], ids[5]]);
    expect([...(await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).keys()]).toEqual(ids.slice(0, 4));
    expect((await api.readTimerEntryIdCorrelations(ACCOUNT_B_OWNER)).size).toBe(1);

    // However old, a mapping durable work names survives every later prune (it is all in storage, so a
    // restart changes nothing).
    await expect(api.pruneTimerEntryIdCorrelations({ owner: TIMER_STOP_OWNER, now: new Date(Date.now() + 400 * DAY_MS) }))
      .resolves.toEqual([ids[3]]);
    expect([...(await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).keys()]).toEqual(ids.slice(0, 3));
  });

  it("stamps a legacy correlation on first sight, so its 30 days start then", async () => {
    const api = await import("./api");
    asyncStore.set(CORRELATIONS_KEY, JSON.stringify([
      { ...TIMER_STOP_OWNER, localId: "optimistic-active-timer:legacy", timeEntryId: TIMER_TARGET_A },
      { ...TIMER_STOP_OWNER, localId: "optimistic-active-timer:legacy-shown", timeEntryId: "entry-shown" }
    ]));
    await expect(api.pruneTimerEntryIdCorrelations({ owner: TIMER_STOP_OWNER })).resolves.toEqual([]);
    expect((JSON.parse(asyncStore.get(CORRELATIONS_KEY)!) as Array<{ recordedAt?: string }>)
      .every((record) => typeof record.recordedAt === "string")).toBe(true);
    const retainLocalIds = ["optimistic-active-timer:legacy-shown"];
    await expect(api.pruneTimerEntryIdCorrelations({
      owner: TIMER_STOP_OWNER, retainLocalIds, now: new Date(Date.now() + 29 * DAY_MS)
    })).resolves.toEqual([]);
    await expect(api.pruneTimerEntryIdCorrelations({
      owner: TIMER_STOP_OWNER, retainLocalIds, now: new Date(Date.now() + 31 * DAY_MS)
    })).resolves.toEqual(["optimistic-active-timer:legacy"]);
  });

  it("keeps the mapping of a Stop admitted while the prune scans, and never touches young or referenced ones whatever the timing", async () => {
    const api = await import("./api");
    const old = new Date(Date.now() + 31 * DAY_MS);
    await api.recordTimerEntryIdCorrelation("optimistic-active-timer:stop-during-scan", "entry-0", TIMER_STOP_OWNER);
    // The Stop is written after the first scan read the Stop outbox; the final check finds it.
    const gate = deferred<void>();
    const originalGet = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    let edits = 0;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key: string) => {
      if (key === "dayframe.timeEntryOutbox.v1" && ++edits === 1) await gate.promise;
      return originalGet(key);
    });
    vi.mocked(AsyncStorage.getItem).mockClear();
    const prune = api.pruneTimerEntryIdCorrelations({ owner: TIMER_STOP_OWNER, now: old });
    await vi.waitFor(() => expect(vi.mocked(AsyncStorage.getItem).mock.calls
      .some(([key]) => key === "dayframe.timerStopOutbox.v1")).toBe(true));
    await getOrCreatePendingStop({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: "optimistic-active-timer:stop-during-scan" } });
    gate.resolve();
    await expect(prune).resolves.toEqual([]);
    vi.mocked(AsyncStorage.getItem).mockImplementation(originalGet);
    expect((await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).get("optimistic-active-timer:stop-during-scan")).toBe("entry-0");

    // A young mapping stays even with nothing naming it and a Stop arriving during the write.
    await api.recordTimerEntryIdCorrelation("optimistic-active-timer:young", "entry-1", TIMER_STOP_OWNER);
    const write = deferred<void>();
    const originalSet = vi.mocked(AsyncStorage.setItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key: string, value: string) => {
      await write.promise;
      return originalSet(key, value);
    });
    const second = api.pruneTimerEntryIdCorrelations({ owner: TIMER_STOP_OWNER, now: new Date(Date.now() + 29 * DAY_MS) });
    const stop = getOrCreatePendingStop({ owner: TIMER_STOP_OWNER, target: { optimisticEntryId: "optimistic-active-timer:young" } });
    write.resolve();
    await Promise.all([second, stop]);
    expect((await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).get("optimistic-active-timer:young")).toBe("entry-1");

    // A failed correlation write loses nothing: the prune throws and every mapping is still there.
    await api.recordTimerEntryIdCorrelation("optimistic-active-timer:stale", "entry-2", TIMER_STOP_OWNER);
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async () => { throw new Error("Storage full"); });
    await expect(api.pruneTimerEntryIdCorrelations({ owner: TIMER_STOP_OWNER, now: old })).rejects.toThrow("Storage full");
    expect([...(await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).keys()]).toEqual([
      "optimistic-active-timer:stop-during-scan",
      "optimistic-active-timer:young",
      "optimistic-active-timer:stale"
    ]);
  });

  it("parses the correlation container once per change, not on every hot-path read", async () => {
    const api = await import("./api");
    for (let index = 0; index < 50; index++) {
      await api.recordTimerEntryIdCorrelation(`optimistic-active-timer:${index}`, `entry-${index}`, TIMER_STOP_OWNER);
    }
    const raw = asyncStore.get(CORRELATIONS_KEY)!;
    const parse = vi.spyOn(JSON, "parse");
    for (let read = 0; read < 20; read++) await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER);
    expect(parse.mock.calls.filter(([text]) => text === raw)).toHaveLength(0);
    // Another writer's text is still honoured.
    asyncStore.set(CORRELATIONS_KEY, JSON.stringify([{ ...TIMER_STOP_OWNER, localId: "elsewhere", timeEntryId: "entry-x" }]));
    expect(await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).toEqual(new Map([["elsewhere", "entry-x"]]));
  });

  it("queues a 500-event Health handoff with one queue write (budget at a realistic volume)", async () => {
    const api = await import("./api");
    const healthOwner = { ...TIMER_STOP_OWNER, backendId: "staging-fixture" };
    // An existing backlog, as after a few days offline.
    await api.enqueueEvent({ localId: "backlog-start", source: "mobile_app", type: "timer_start" });
    const events = Array.from({ length: 500 }, (_, index) => ({
      localId: `healthkit:sleep:budget:${index}`,
      source: "health_sleep" as const,
      type: "health_sleep_import" as const,
      occurredAt: new Date(Date.UTC(2026, 6, 1) + index * 60_000),
      owner: TIMER_STOP_OWNER,
      healthOwner,
      rawPayload: { sourceSampleIds: [`synthetic-${index}`], stage: "asleep_core" }
    }));
    const listener = vi.fn();
    const unsubscribe = api.subscribeActivityQueue(listener);
    const writesBefore = queueWrites();
    const parse = vi.spyOn(JSON, "parse");

    await expect(api.enqueueEvents(events)).resolves.toEqual({ acceptedCount: 500 });

    expect(queueWrites() - writesBefore).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(1);
    const queue = await api.readQueue();
    expect(queue).toHaveLength(501);
    expect(queue.slice(1).map((item) => item.localId)).toEqual(events.map((event) => event.localId));

    // A replay of the same page (a crash before the journal marked it) is deduplicated, with no write.
    await expect(api.enqueueEvents(events)).resolves.toEqual({ acceptedCount: 500 });
    expect(queueWrites() - writesBefore).toBe(1);
    unsubscribe();
  });

  it("keeps the events before the first one that cannot be queued, in one write", async () => {
    const api = await import("./api");
    const writesBefore = queueWrites();
    const result = await api.enqueueEvents([
      { localId: "first", source: "shortcut", type: "shortcut_action" },
      { localId: "second", source: "shortcut", type: "shortcut_action" },
      { localId: "wrong-owner", source: "shortcut", type: "shortcut_action", owner: ACCOUNT_B_OWNER },
      { localId: "after", source: "shortcut", type: "shortcut_action" }
    ]);
    expect(result.acceptedCount).toBe(2);
    expect(result.error).toBeInstanceOf(Error);
    expect(queueWrites() - writesBefore).toBe(1);
    expect((await api.readQueue()).map((item) => item.localId)).toEqual(["first", "second"]);
  });

  it("quarantines a corrupt queue instead of losing it, and reports it without its contents", async () => {
    const api = await import("./api");
    const corrupt = '[{"localId":"optimistic-active-timer:lost","type":"timer_start","descr';
    asyncStore.set(QUEUE_KEY, corrupt);

    // A plain read neither shows nor changes it; the next locked write moves it aside first.
    await expect(api.readQueue()).resolves.toEqual([]);
    await api.enqueueEvent({ localId: "after-corruption", source: "shortcut", type: "shortcut_action" });

    const quarantine = JSON.parse(asyncStore.get(QUARANTINE_KEY)!) as Array<Record<string, unknown>>;
    expect(quarantine).toEqual([expect.objectContaining({ container: "activity_queue", raw: corrupt })]);
    expect((await api.readQueue()).map((item) => item.localId)).toEqual(["after-corruption"]);

    const diagnostics = await api.getStorageQuarantineDiagnostics();
    expect(diagnostics).toEqual({
      count: 1,
      records: [{
        container: "activity_queue",
        quarantinedAt: expect.any(String),
        reason: "The queue JSON could not be parsed.",
        byteLength: corrupt.length,
        contentsKept: true,
        removedAt: null,
        removal: null
      }]
    });
    expect(JSON.stringify(diagnostics)).not.toContain("optimistic-active-timer:lost");
  });

  it("refuses to overwrite a corrupt queue when its copy cannot be kept", async () => {
    const api = await import("./api");
    const corrupt = "{not json";
    asyncStore.set(QUEUE_KEY, corrupt);
    // The quarantine copy is the first write the recovery makes.
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce((key: string) => Promise.reject(
      new Error(key === QUARANTINE_KEY ? "Storage full" : `unexpected write to ${key}`)
    ));
    await expect(api.enqueueEvent({ localId: "blocked", source: "shortcut", type: "shortcut_action" }))
      .rejects.toThrow("Storage full");
    expect(asyncStore.get(QUEUE_KEY)).toBe(corrupt);
  });

  it("keeps at most two quarantined blobs per container", async () => {
    const api = await import("./api");
    for (const index of [1, 2, 3]) {
      asyncStore.set(QUEUE_KEY, `corrupt-${index}`);
      await api.enqueueEvent({ localId: `after-${index}`, source: "shortcut", type: "shortcut_action" });
      asyncStore.delete(QUEUE_KEY);
    }
    asyncStore.set(CORRELATIONS_KEY, "corrupt-correlations");
    await expect(api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).resolves.toEqual(new Map());
    const quarantine = JSON.parse(asyncStore.get(QUARANTINE_KEY)!) as Array<{ container: string; raw: string }>;
    expect(quarantine.map((record) => [record.container, record.raw])).toEqual([
      ["activity_queue", "corrupt-2"],
      ["activity_queue", "corrupt-3"],
      ["timer_entry_id_correlations", "corrupt-correlations"]
    ]);
    // Readers leave it in place; the next correlation written replaces it, the copy already kept.
    expect(asyncStore.get(CORRELATIONS_KEY)).toBe("corrupt-correlations");
    await api.recordTimerEntryIdCorrelation("optimistic-active-timer:new", TIMER_TARGET_A, TIMER_STOP_OWNER);
    expect(await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).toEqual(
      new Map([["optimistic-active-timer:new", TIMER_TARGET_A]])
    );
    expect(JSON.parse(asyncStore.get(QUARANTINE_KEY)!)).toHaveLength(3);
  });

  it("keeps both copies when the queue and the correlation store recover at once", async () => {
    const api = await import("./api");
    asyncStore.set(QUEUE_KEY, "corrupt-queue");
    asyncStore.set(CORRELATIONS_KEY, "corrupt-correlations");
    await Promise.all([
      api.enqueueEvent({ localId: "after", source: "shortcut", type: "shortcut_action" }),
      api.recordTimerEntryIdCorrelation("optimistic-active-timer:new", TIMER_TARGET_A, TIMER_STOP_OWNER)
    ]);
    const quarantine = JSON.parse(asyncStore.get(QUARANTINE_KEY)!) as Array<{ container: string; raw: string }>;
    expect(quarantine.map((record) => [record.container, record.raw]).sort()).toEqual([
      ["activity_queue", "corrupt-queue"],
      ["timer_entry_id_correlations", "corrupt-correlations"]
    ]);
  });

  it.each([["a JSON string", JSON.stringify("not a container")], ["null", "null"], ["a number", "42"]])(
    "quarantines a correlation container holding %s before a write replaces it",
    async (_label, raw) => {
      const api = await import("./api");
      asyncStore.set(CORRELATIONS_KEY, raw);
      await api.recordTimerEntryIdCorrelation("optimistic-active-timer:new", TIMER_TARGET_A, TIMER_STOP_OWNER);
      expect(JSON.parse(asyncStore.get(QUARANTINE_KEY)!)).toEqual([expect.objectContaining({
        container: "timer_entry_id_correlations", raw, reason: "The correlation container had an unsupported shape."
      })]);
      expect(await api.readTimerEntryIdCorrelations(TIMER_STOP_OWNER)).toEqual(new Map([["optimistic-active-timer:new", TIMER_TARGET_A]]));
    }
  );

  it("deletes quarantined contents before logout completes, so a quick same-account sign-in cannot keep them", async () => {
    const api = await import("./api");
    asyncStore.set(QUEUE_KEY, "corrupt-a");
    await api.enqueueEvent({ localId: "after-a", source: "shortcut", type: "shortcut_action" });
    expect(asyncStore.get(QUARANTINE_KEY)).toContain("corrupt-a");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true })));
    await api.logout();
    // Gone when logout resolves: nothing is left for a shutdown to strand.
    expect(asyncStore.get(QUARANTINE_KEY)).not.toContain("corrupt-a");
    await setSessionToken("same-account-again", TIMER_STOP_OWNER);
    await activateMobileAccount(TIMER_STOP_OWNER);
    const diagnostics = await api.getStorageQuarantineDiagnostics();
    expect(diagnostics.records).toEqual([
      expect.objectContaining({ container: "activity_queue", byteLength: 9, contentsKept: false, removal: "logout", removedAt: expect.any(String) })
    ]);
  });

  it.each(["location history", "logout"])("deletes a kept-aside store that can't be read with %s", async (by) => {
    const api = await import("./api");
    asyncStore.set(QUARANTINE_KEY, '[{"container":"activity_queue","raw":"{\\"latitude\\":51.5');
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, deletedEvidenceCount: 0 })));
    await (by === "logout" ? api.logout() : api.deleteRecentLocationEvidence());
    expect(asyncStore.get(QUARANTINE_KEY) ?? "").not.toContain("latitude");
  });

  it("fails logout before revoking the session when the contents cannot be deleted", async () => {
    const api = await import("./api");
    asyncStore.set(QUEUE_KEY, "corrupt-a");
    await api.enqueueEvent({ localId: "after-a", source: "shortcut", type: "shortcut_action" });
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const originalSet = vi.mocked(AsyncStorage.setItem).getMockImplementation()!;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key: string, value: string) => {
      if (key === QUARANTINE_KEY) throw new Error("Synthetic storage failure");
      return originalSet(key, value);
    });
    try {
      await expect(api.logout()).rejects.toThrow("Synthetic storage failure");
    } finally {
      vi.mocked(AsyncStorage.setItem).mockImplementation(originalSet);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await getSessionToken()).toBe("session-token");
    expect(asyncStore.get(QUARANTINE_KEY)).toContain("corrupt-a");
  });

  it("deletes another account's contents before a new account's session is installed", async () => {
    const api = await import("./api");
    asyncStore.set(QUEUE_KEY, "corrupt-a");
    await api.enqueueEvent({ localId: "after-a", source: "shortcut", type: "shortcut_action" });
    const setItem = vi.mocked(AsyncStorage.setItem);
    setItem.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      token: "token-b",
      user: { id: ACCOUNT_B_OWNER.userId, email: "b@example.test", name: "B" },
      workspace: { id: ACCOUNT_B_OWNER.workspaceId, name: "B" },
      expiresAt: "2026-12-01T00:00:00.000Z"
    })));
    await api.login("b@example.test", "password");
    expect(asyncStore.get(QUARANTINE_KEY)).not.toContain("corrupt-a");
    const quarantineWrite = setItem.mock.calls.findIndex(([key]) => key === QUARANTINE_KEY);
    expect(quarantineWrite).toBeGreaterThanOrEqual(0);
    expect(SecureStore.setItemAsync).toHaveBeenCalled();
    expect(setItem.mock.invocationCallOrder[quarantineWrite]).toBeLessThan(
      vi.mocked(SecureStore.setItemAsync).mock.invocationCallOrder.at(-1)!
    );
  });

  it("sweeps at launch, signed out or not: copies of another account or an earlier signed-out launch lose their contents", async () => {
    const api = await import("./api");
    const at = new Date().toISOString();
    const copy = (raw: string, ownerKey: string | null, launch: string) =>
      ({ container: "activity_queue", quarantinedAt: at, reason: "The queue JSON could not be parsed.", byteLength: raw.length, ownerKey, launch, raw });
    // Left by a logout or account change that stopped before its delete was written.
    asyncStore.set(QUARANTINE_KEY, JSON.stringify([
      copy("left-by-a", "workspace-a:user-a", "earlier-launch"),
      copy("signed-out-earlier", null, "earlier-launch")
    ]));
    // A signed-out launch (the account record may still be there); `app/_layout.tsx` runs this sweep.
    secureStore.clear();
    resetSessionTokenCacheForTesting();
    const restarted = api;
    await restarted.sweepStorageQuarantine();
    expect(asyncStore.get(QUARANTINE_KEY)).not.toContain("left-by-a");
    expect(asyncStore.get(QUARANTINE_KEY)).not.toContain("signed-out-earlier");
    expect((await restarted.getStorageQuarantineDiagnostics()).records.map((record) => record.contentsKept)).toEqual([false, false]);
    // A copy made signed out in this launch stays for this launch.
    asyncStore.set(QUEUE_KEY, "signed-out-now");
    await restarted.enqueueEvent({ localId: "after-now", source: "shortcut", type: "shortcut_action" });
    await restarted.sweepStorageQuarantine();
    expect(asyncStore.get(QUARANTINE_KEY)).toContain("signed-out-now");
    // The launch call site, at module evaluation of the root layout (the behaviour is the sweep above).
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(new URL("../../app/_layout.tsx", import.meta.url), "utf8"))
      .toMatch(/^void sweepStorageQuarantine\(\)\.catch\(\(\) => undefined\);$/m);
  });

  it("deletes quarantined contents after 7 days, keeping a note for support", async () => {
    const api = await import("./api");
    asyncStore.set(QUEUE_KEY, "corrupt-old");
    await api.enqueueEvent({ localId: "after-old", source: "shortcut", type: "shortcut_action" });
    expect((await api.getStorageQuarantineDiagnostics()).records[0].contentsKept).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 8 * DAY_MS);
    const diagnostics = await api.getStorageQuarantineDiagnostics();
    vi.useRealTimers();
    expect(diagnostics.records).toEqual([expect.objectContaining({ contentsKept: false, removal: "expired", byteLength: 11 })]);
    expect(asyncStore.get(QUARANTINE_KEY)).not.toContain("corrupt-old");
  });
});
