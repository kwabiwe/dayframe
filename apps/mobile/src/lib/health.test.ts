import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
const captureDb = new DatabaseSync(":memory:");
vi.mock("expo-crypto",()=>({CryptoDigestAlgorithm:{SHA256:"sha256"},digestStringAsync:async (_algorithm:string,value:string)=>createHash("sha256").update(value).digest("hex")}));
vi.mock("expo-sqlite",()=>({openDatabaseAsync:async()=>{
  const adapter={
    execAsync:async(sql:string)=>{captureDb.exec(sql);},
    getFirstAsync:async(sql:string,...args:never[])=>captureDb.prepare(sql).get(...args)??null,
    getAllAsync:async(sql:string,...args:never[])=>captureDb.prepare(sql).all(...args),
    runAsync:async(sql:string,...args:never[])=>captureDb.prepare(sql).run(...args),
    withExclusiveTransactionAsync:async(work:(transaction:unknown)=>Promise<void>)=>{
      captureDb.exec("begin immediate");try{await work(adapter);captureDb.exec("commit");}catch(error){captureDb.exec("rollback");throw error;}
    }
  };return adapter;
}}));
vi.mock("./backendIdentity",()=>({requireBackendIdentity:()=>"staging-fixture"}));
const healthSession = vi.hoisted(() => ({ generation: 1 }));
vi.mock("./secure-session",()=>({readOwnedAuthenticatedSessionSnapshot:async()=>({status:"authenticated",snapshot:{}}),isAuthenticatedSessionSnapshotCurrent:()=>true,
  currentSessionGeneration:()=>healthSession.generation,subscribeAuthenticatedSession:()=>()=>undefined,
  readAuthenticatedSessionSnapshot:async()=>({status:"authenticated",snapshot:{generation:healthSession.generation,owner:{userId:"health-user",workspaceId:"health-workspace"},token:"synthetic"}})}));
afterAll(()=>captureDb.close());
afterEach(()=>vi.useRealTimers());

const asyncStore = vi.hoisted(() => new Map<string, string>());
const MORE_HEALTH_WORK = {
  ok: true, checkedCount: 25, confirmedCount: 25, ignoredCount: 0, leftInReviewCount: 0, skippedCount: 0, failedCount: 0,
  updatedCategoryCount: 25, remainingReviewCount: 88, batchSize: 25, partial: true, hasMore: true, nextCursor: "next", errorSummary: []
};
const apiMocks = vi.hoisted(() => ({
  enqueueEvent: vi.fn(),
  reprocessHealthReviewItems: vi.fn()
}));
const healthBackgroundMocks = vi.hoisted(() => ({
  setEnabled: vi.fn(() => Promise.resolve(true))
}));
const healthkitMocks = vi.hoisted(() => ({
  clearBackgroundTypes: vi.fn(() => Promise.resolve(true)),
  isHealthDataAvailable: vi.fn(() => true),
  queryCategorySamplesWithAnchor: vi.fn(),
  queryWorkoutSamplesWithAnchor: vi.fn(),
  requestAuthorization: vi.fn(() => true)
}));

vi.mock("../../modules/dayframe-health-background", () => ({
  setEnabled: healthBackgroundMocks.setEnabled
}));

vi.mock("react-native", () => ({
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

vi.mock("./mobileAccount", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mobileAccount")>();
  return {
    ...actual,
    readActiveMobileAccount: async () => ({ userId: "health-user", workspaceId: "health-workspace" }),
    getActiveMobileAccountSnapshot: () => ({ userId: "health-user", workspaceId: "health-workspace" }),
  };
});
vi.mock("./mobile-network", () => ({StaleMobileSessionResponseError: class extends Error {}}));

vi.mock("./api", () => ({
  // The handoff batches its page; each event still reaches the per-event mock in order.
  enqueueEvents: async (events: unknown[]) => {
    for (let index = 0; index < events.length; index++) {
      try {
        await apiMocks.enqueueEvent(events[index]);
      } catch (error) {
        return { acceptedCount: index, error };
      }
    }
    return { acceptedCount: events.length };
  },
  reprocessHealthReviewItems: apiMocks.reprocessHealthReviewItems,
  AuthRequiredError: class AuthRequiredError extends Error {},
  HealthReprocessCancelledError: class HealthReprocessCancelledError extends Error {}
}));

vi.mock("@kingstinct/react-native-healthkit", () => ({
  clearBackgroundTypes: healthkitMocks.clearBackgroundTypes,
  isHealthDataAvailable: healthkitMocks.isHealthDataAvailable,
  queryCategorySamplesWithAnchor: healthkitMocks.queryCategorySamplesWithAnchor,
  queryWorkoutSamplesWithAnchor: healthkitMocks.queryWorkoutSamplesWithAnchor,
  requestAuthorization: healthkitMocks.requestAuthorization
}));

const {
  getHealthAutoLogMappings,
  getHealthImportPreferences,
  getHealthWorkoutImportPreferences,
  groupSleepSamplesIntoSessions,
  healthKitSleepSessionEvent,
  healthKitWorkoutEvent,
  importHealthKitSleep,
  importHealthKitWorkouts,
  configureHealthKitAutomaticSync,
  mapHealthKitSleepSample,
  mapHealthKitWorkoutSample,
  exportHealthDebugSnapshot,
  isHealthKitAutomaticSyncEnabled,
  reprocessExistingHealthReviewItems,
  requestHealthKitPermissions,
  setHealthAutoLogMapping,
  setHealthImportPreference
} = await import("./health");

describe("HealthKit mapping", () => {
  beforeEach(async () => {
    await import("@kingstinct/react-native-healthkit");
    vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date("2026-07-08T12:00:00.000Z"));
    for(const row of captureDb.prepare("select name from sqlite_master where type='table' and name like 'health_%'").all()) captureDb.exec(`delete from ${row.name}`);
    asyncStore.clear();
    apiMocks.enqueueEvent.mockReset();
    apiMocks.reprocessHealthReviewItems.mockReset();
    healthBackgroundMocks.setEnabled.mockReset();
    healthBackgroundMocks.setEnabled.mockResolvedValue(true);
    healthkitMocks.isHealthDataAvailable.mockReset();
    healthkitMocks.isHealthDataAvailable.mockReturnValue(true);
    healthkitMocks.queryCategorySamplesWithAnchor.mockReset();
    healthkitMocks.queryWorkoutSamplesWithAnchor.mockReset();
    healthkitMocks.requestAuthorization.mockReset();
    healthkitMocks.requestAuthorization.mockReturnValue(true);
  });

  it("maps sleep samples into tocblocs sleep segments", () => {
    const mapped = mapHealthKitSleepSample({
      uuid: "sleep-1",
      value: 3,
      startDate: "2026-07-03T22:00:00.000Z",
      endDate: "2026-07-04T06:00:00.000Z",
      sourceRevision: { source: { name: "Health" } }
    });

    expect(mapped).toMatchObject({
      externalSampleId: "sleep-1",
      stage: "asleep_core",
      startedAt: "2026-07-03T22:00:00.000Z",
      stoppedAt: "2026-07-04T06:00:00.000Z",
      sourceName: "Health"
    });
  });

  it("groups sleep phases into one user-facing sleep session", () => {
    const samples = [
      sleepSample("in-bed", "in_bed", "2026-07-06T22:30:00.000Z", "2026-07-06T23:55:00.000Z"),
      sleepSample("core", "asleep_core", "2026-07-06T23:55:00.000Z", "2026-07-07T02:15:00.000Z"),
      sleepSample("deep", "asleep_deep", "2026-07-07T02:15:00.000Z", "2026-07-07T03:10:00.000Z"),
      sleepSample("rem", "asleep_rem", "2026-07-07T03:10:00.000Z", "2026-07-07T06:27:00.000Z"),
      sleepSample("awake", "awake", "2026-07-07T06:27:00.000Z", "2026-07-07T06:40:00.000Z")
    ];

    const sessions = groupSleepSamplesIntoSessions(samples);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      startedAt: "2026-07-06T23:55:00.000Z",
      stoppedAt: "2026-07-07T06:27:00.000Z",
      samples: [
        expect.objectContaining({ externalSampleId: "core" }),
        expect.objectContaining({ externalSampleId: "deep" }),
        expect.objectContaining({ externalSampleId: "rem" })
      ]
    });
    expect(healthKitSleepSessionEvent(sessions[0])).toMatchObject({
      localId: expect.stringMatching(/^healthkit-sleep:sleep-session-/),
      description: "Sleep",
      rawPayload: {
        startedAt: "2026-07-06T23:55:00.000Z",
        stoppedAt: "2026-07-07T06:27:00.000Z",
        durationSeconds: 23520,
        autoConfirm: true,
        samples: expect.arrayContaining([
          expect.objectContaining({ sleepStage: "asleep_core" }),
          expect.objectContaining({ sleepStage: "asleep_deep" }),
          expect.objectContaining({ sleepStage: "asleep_rem" })
        ])
      }
    });
  });

  it("keeps different Health sources as separate sessions", () => {
    const watch = sleepSample(
      "watch-core",
      "asleep_core",
      "2026-07-31T22:53:00.000Z",
      "2026-08-01T05:51:00.000Z"
    );
    const phone = {
      ...sleepSample(
        "phone-core",
        "asleep_core",
        "2026-07-31T22:57:00.000Z",
        "2026-08-01T05:30:00.000Z"
      ),
      sourceName: "iPhone"
    };

    expect(groupSleepSamplesIntoSessions([watch, phone])).toHaveLength(2);
  });

  it("preserves split sleep beyond the canonical waking-gap boundary", () => {
    const first = sleepSample(
      "first",
      "asleep_core",
      "2026-07-31T21:00:00.000Z",
      "2026-08-01T00:00:00.000Z"
    );
    const atBoundary = sleepSample(
      "at-boundary",
      "asleep_rem",
      "2026-08-01T01:30:00.000Z",
      "2026-08-01T02:00:00.000Z"
    );
    const beyondBoundary = sleepSample(
      "beyond-boundary",
      "asleep_rem",
      "2026-08-01T01:30:00.001Z",
      "2026-08-01T02:00:00.000Z"
    );

    expect(groupSleepSamplesIntoSessions([first, atBoundary])).toHaveLength(1);
    expect(groupSleepSamplesIntoSessions([first, beyondBoundary])).toHaveLength(2);
  });

  it("imports sleep phases as one queued sleep session", async () => {
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({
      newAnchor: "sleep-anchor-1", deletedSamples: [],
      samples: [
        { uuid: "core", value: 3, startDate: "2026-07-06T23:55:00.000Z", endDate: "2026-07-07T02:15:00.000Z" },
        { uuid: "deep", value: 4, startDate: "2026-07-07T02:15:00.000Z", endDate: "2026-07-07T03:10:00.000Z" },
        { uuid: "rem", value: 5, startDate: "2026-07-07T03:10:00.000Z", endDate: "2026-07-07T06:27:00.000Z" }
      ]
    });

    const result = await importHealthKitSleep();

    expect(result.importedCount).toBe(1);
    expect(apiMocks.enqueueEvent).toHaveBeenCalledTimes(1);
    expect(apiMocks.enqueueEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Sleep",
        rawPayload: expect.objectContaining({
          startedAt: "2026-07-06T23:55:00.000Z",
          stoppedAt: "2026-07-07T06:27:00.000Z",
          autoConfirm: true,
          samples: expect.arrayContaining([
            expect.objectContaining({ externalSampleId: "core" }),
            expect.objectContaining({ externalSampleId: "deep" }),
            expect.objectContaining({ externalSampleId: "rem" })
          ])
        })
      })
    );
  });

  it("starts a capture again with the current choices when a type is turned off while Apple Health is read", async () => {
    const samples = [{ uuid: "core", value: 3, startDate: "2026-07-06T23:55:00.000Z", endDate: "2026-07-07T06:15:00.000Z" }];
    healthkitMocks.queryCategorySamplesWithAnchor.mockImplementation(async () => {
      if (healthkitMocks.queryCategorySamplesWithAnchor.mock.calls.length === 1) await setHealthImportPreference("sleep", false);
      return { newAnchor: "seen", samples, deletedSamples: [] };
    });
    await importHealthKitSleep();
    expect(apiMocks.enqueueEvent).not.toHaveBeenCalled();
  });

  it("applies a Health block's new activity to a capture already reading", async () => {
    const owner = { userId: "health-user", workspaceId: "health-workspace" };
    healthkitMocks.queryCategorySamplesWithAnchor.mockImplementation(async () => {
      if (healthkitMocks.queryCategorySamplesWithAnchor.mock.calls.length === 1) await setHealthAutoLogMapping("sleep", { description: "Night" }, owner);
      return { newAnchor: "seen", deletedSamples: [],
        samples: [{ uuid: "core", value: 3, startDate: "2026-07-06T23:55:00.000Z", endDate: "2026-07-07T06:15:00.000Z" }] };
    });
    await importHealthKitSleep();
    expect(apiMocks.enqueueEvent.mock.calls.map(([event]) => event.description)).toEqual(["Night"]);
  });

  it("keeps the early phase when a later delta revises the same Sleep episode",async()=>{
    const core={uuid:"core",value:3,startDate:"2026-07-06T23:55:00.000Z",endDate:"2026-07-07T02:15:00.000Z"};
    const rem={uuid:"rem",value:5,startDate:"2026-07-07T02:15:00.000Z",endDate:"2026-07-07T06:27:00.000Z"};
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({newAnchor:"first",samples:[core],deletedSamples:[]})
      .mockResolvedValueOnce({newAnchor:"second",samples:[rem],deletedSamples:[]});
    await importHealthKitSleep();const first=apiMocks.enqueueEvent.mock.calls[0][0];
    await importHealthKitSleep();const second=apiMocks.enqueueEvent.mock.calls[1][0];
    expect(second.rawPayload.samples.map((sample:{externalSampleId:string})=>sample.externalSampleId)).toEqual(["core","rem"]);
    expect(second.localId).not.toBe(first.localId);
    expect(first.rawPayload.samples).toHaveLength(1);
    expect(healthkitMocks.queryCategorySamplesWithAnchor.mock.calls[1][1].anchor).toBe("first");
    expect(asyncStore.has("dayframe.healthkit.sleepAnchor.v1")).toBe(false);
  });


  it("journals an older anchored change before advancing the checkpoint", async () => {
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({newAnchor:"old-change",deletedSamples:[],samples:[
      {uuid:"older-phase",value:3,startDate:"2026-06-01T00:00:00.000Z",endDate:"2026-06-01T07:00:00.000Z"}
    ]});
    const result = await importHealthKitSleep();
    expect(result.capturedCount).toBe(1);
    expect(apiMocks.enqueueEvent).toHaveBeenCalledOnce();
    expect(apiMocks.enqueueEvent.mock.calls[0][0].rawPayload.samples[0].externalSampleId).toBe("older-phase");
    expect(captureDb.prepare("select anchor from health_checkpoints").get()?.anchor).toBe("old-change");
    expect(captureDb.prepare("select sample_json from health_samples where sample_id='older-phase'").get()?.sample_json).toBeTruthy();
  });

  it("continues a full native page from its saved anchor before reporting complete capture",async()=>{
    const first=Array.from({length:250},(_,index)=>({uuid:`phase-${index}`,value:3,startDate:"2026-07-06T23:55:00.000Z",endDate:"2026-07-07T02:15:00.000Z"}));
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({newAnchor:"page-1",samples:first,deletedSamples:[]})
      .mockResolvedValueOnce({newAnchor:"page-2",samples:[],deletedSamples:[]});
    const result=await importHealthKitSleep();
    expect(result).toMatchObject({capturedCount:250,partial:false,status:"queued"});
    expect(healthkitMocks.queryCategorySamplesWithAnchor.mock.calls[1][1]).toMatchObject({anchor:"page-1",limit:250});
    expect(apiMocks.enqueueEvent).toHaveBeenCalledTimes(1);
  });

  it("persists a successful workout while the independent sleep query fails",async()=>{
    healthkitMocks.queryCategorySamplesWithAnchor.mockRejectedValueOnce(new Error("native query fixture"));
    healthkitMocks.queryWorkoutSamplesWithAnchor.mockResolvedValueOnce({newAnchor:"workout",deletedSamples:[],workouts:[{
      uuid:"walk",workoutActivityType:52,startDate:"2026-07-07T08:00:00.000Z",endDate:"2026-07-07T09:00:00.000Z",duration:3600
    }]});
    const results=await Promise.allSettled([importHealthKitSleep(),importHealthKitWorkouts()]);
    expect(captureDb.prepare("select kind,usable,generated,ignored,outcome from health_query_runs order by kind").all()).toMatchObject([{kind:"sleep",outcome:"query_failed"},{kind:"workout",usable:1,generated:1}]);
    expect(results[0].status).toBe("rejected");expect(results[1]).toMatchObject({status:"fulfilled",value:{status:"queued"}});
    expect(apiMocks.enqueueEvent).toHaveBeenCalledTimes(1);
    expect(captureDb.prepare("select kind,outcome from health_query_runs order by kind").all()).toMatchObject([{kind:"sleep",outcome:"query_failed"},{kind:"workout",outcome:"query_completed"}]);
  });

  it("foreground capture remains enabled after background registration fails",async()=>{
    healthBackgroundMocks.setEnabled.mockRejectedValueOnce(new Error("registration fixture"));
    await requestHealthKitPermissions();await expect(isHealthKitAutomaticSyncEnabled()).resolves.toBe(true);
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({newAnchor:"empty",samples:[],deletedSamples:[]});
    await importHealthKitSleep();expect(healthkitMocks.queryCategorySamplesWithAnchor).toHaveBeenCalledOnce();
    expect(apiMocks.enqueueEvent).not.toHaveBeenCalled();
  });

  it("reads at most the requested number of query pages and leaves the rest for later",async()=>{
    let page=0;
    healthkitMocks.queryCategorySamplesWithAnchor.mockImplementation(async()=>({
      newAnchor:`page-${++page}`,samples:[],
      deletedSamples:Array.from({length:250},(_,index)=>({uuid:`gone-${page}-${index}`}))
    }));
    const result=await importHealthKitSleep({maxPages:2});
    expect(healthkitMocks.queryCategorySamplesWithAnchor).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({partial:true});
  });

  it("keeps journal maintenance out of background wakes and runs it at most daily in the foreground",async()=>{
    const key=JSON.stringify(["staging-fixture","health-workspace","health-user"]);
    const aged=(id:string)=>{const at=new Date(Date.now()-30*86_400_000).toISOString();
      captureDb.prepare("insert into health_samples(owner_key,kind,sample_id,source_key,started_at,stopped_at,sample_json,updated_at) values(?,?,?,?,?,?,?,?)").run(key,"sleep",id,"fixture",at,at,"{}",at);};
    const raw=(id:string)=>captureDb.prepare("select sample_json from health_samples where sample_id=?").get(id)?.sample_json;
    healthkitMocks.queryCategorySamplesWithAnchor.mockImplementation(async()=>({newAnchor:"empty",samples:[],deletedSamples:[]}));
    await importHealthKitSleep();
    aged("synthetic-a");
    await importHealthKitSleep({background:true,fresh:true,maxPages:1});
    expect(raw("synthetic-a")).toBe("{}");
    await importHealthKitSleep();
    expect(raw("synthetic-a")).toBe("{}");
    vi.setSystemTime(new Date(Date.now()+86_400_000));
    await importHealthKitSleep({background:true,fresh:true,maxPages:1});
    expect(raw("synthetic-a")).toBe("{}");
    await importHealthKitSleep();
    expect(raw("synthetic-a")).toBeNull();
    expect(healthkitMocks.queryCategorySamplesWithAnchor).toHaveBeenCalledTimes(5);
  });

  it("expires a signed-out account's journal at a launch's first foreground capture, never in a background wake (health-3)",async()=>{
    const {__resetHealthSignOutForTests}=await import("./healthSignOut");
    __resetHealthSignOutForTests();
    // Opens the journal (and its schema) here, so the test does not depend on an earlier one.
    await (await import("./healthSyncStore")).getHealthCheckpoint({backendId:"staging-fixture",workspaceId:"health-workspace",userId:"health-user"},"sleep");
    const departed=JSON.stringify(["staging-fixture","health-workspace","departed-user"]);
    const active=JSON.stringify(["staging-fixture","health-workspace","health-user"]);
    const insert=(key:string,id:string)=>{const at=new Date().toISOString();
      captureDb.prepare("insert into health_samples(owner_key,kind,sample_id,source_key,started_at,stopped_at,sample_json,updated_at) values(?,?,?,?,?,?,?,?)").run(key,"sleep",id,"fixture",at,at,"{}",at);};
    const samples=(key:string)=>Number(captureDb.prepare("select count(*) n from health_samples where owner_key=?").get(key)!.n);
    healthkitMocks.queryCategorySamplesWithAnchor.mockImplementation(async()=>({newAnchor:"empty",samples:[],deletedSamples:[]}));
    insert(departed,"synthetic-departed");insert(active,"synthetic-active");
    await importHealthKitSleep({background:true,fresh:true,maxPages:1});
    expect(samples(departed)).toBe(1);
    await importHealthKitSleep();
    expect(samples(departed)).toBe(0);
    expect(samples(active)).toBe(1);
    // Once per launch: later foreground captures spend nothing on it.
    insert(departed,"synthetic-departed-again");
    await importHealthKitSleep();
    expect(samples(departed)).toBe(1);
  });

  it("runs due maintenance for a foreground capture that joins a background wake's capture",async()=>{
    const key=JSON.stringify(["staging-fixture","health-workspace","health-user"]);
    const at=new Date(Date.now()-30*86_400_000).toISOString();
    captureDb.prepare("insert into health_samples(owner_key,kind,sample_id,source_key,started_at,stopped_at,sample_json,updated_at) values(?,?,?,?,?,?,?,?)").run(key,"sleep","synthetic-joined","fixture",at,at,"{}",at);
    let release:(value:unknown)=>void=()=>undefined;
    healthkitMocks.queryCategorySamplesWithAnchor.mockImplementation(()=>new Promise((resolve)=>{release=resolve;}));
    const background=importHealthKitSleep({background:true,fresh:true,maxPages:1});
    await vi.waitFor(()=>expect(healthkitMocks.queryCategorySamplesWithAnchor).toHaveBeenCalledOnce());
    const foreground=importHealthKitSleep();
    release({newAnchor:"joined",samples:[],deletedSamples:[]});
    await Promise.all([background,foreground]);
    expect(healthkitMocks.queryCategorySamplesWithAnchor).toHaveBeenCalledOnce();
    expect(captureDb.prepare("select sample_json from health_samples where sample_id='synthetic-joined'").get()?.sample_json).toBeNull();
  });

  it("exports a bounded Health debug snapshot without advancing anchors or leaking routes", async () => {
    asyncStore.set("dayframe.healthkit.sleepAnchor.v1", "sleep-anchor-before");
    asyncStore.set("dayframe.healthkit.workoutAnchor.v1", "workout-anchor-before");
    asyncStore.set("dayframe.healthkit.sleepSeen.v1", JSON.stringify(["old-sleep"]));
    asyncStore.set("dayframe.healthkit.workoutSeen.v1", JSON.stringify(["old-workout"]));
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({
      newAnchor: "sleep-anchor-after",
      deletedSamples: [],
      samples: [
        {
          uuid: "debug-core",
          value: 3,
          startDate: "2026-07-06T23:55:00.000Z",
          endDate: "2026-07-07T02:15:00.000Z",
          metadata: { latitude: 51.5, source: "debug" }
        },
        {
          uuid: "debug-rem",
          value: 5,
          startDate: "2026-07-07T02:15:00.000Z",
          endDate: "2026-07-07T06:27:00.000Z"
        }
      ]
    });
    healthkitMocks.queryWorkoutSamplesWithAnchor.mockResolvedValueOnce({
      newAnchor: "workout-anchor-after",
      deletedSamples: [{ uuid: "deleted-workout" }],
      workouts: [
        {
          uuid: "debug-walk",
          workoutActivityType: 52,
          startDate: "2026-07-07T07:00:00.000Z",
          endDate: "2026-07-07T07:16:00.000Z",
          duration: 960,
          metadata: { route: [{ latitude: 51.5, longitude: -0.1 }], HKIndoorWorkout: false }
        }
      ]
    });

    const snapshot = await exportHealthDebugSnapshot({ lookbackDays: 7, limit: 50 });

    expect(healthkitMocks.queryCategorySamplesWithAnchor).toHaveBeenCalledWith(
      "HKCategoryTypeIdentifierSleepAnalysis",
      expect.objectContaining({
        filter: { date: expect.objectContaining({ startDate: expect.any(Date), endDate: expect.any(Date) }) },
        limit: 50
      })
    );
    expect(healthkitMocks.queryWorkoutSamplesWithAnchor).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: { date: expect.objectContaining({ startDate: expect.any(Date), endDate: expect.any(Date) }) },
        limit: 50
      })
    );
    expect(snapshot.storedState).toMatchObject({
      sleepAnchorPresent: true,
      workoutAnchorPresent: true,
      sleepSeenCount: 1,
      workoutSeenCount: 1
    });
    expect(snapshot.healthKit.sleep).toMatchObject({
      sampleCount: 2,
      stageCounts: { asleep_core: 1, asleep_rem: 1 },
      sessions: [
        expect.objectContaining({
          sampleCount: 2,
          autoConfirm: true
        })
      ]
    });
    expect(snapshot.healthKit.workouts).toMatchObject({
      sampleCount: 1,
      deletedSampleCount: 1,
      typeCounts: { walking: 1 }
    });
    expect(snapshot.generatedEvents.workouts[0].rawPayload).toMatchObject({
      workoutType: "walking",
      autoConfirm: true
    });
    expect(JSON.stringify(snapshot)).not.toContain("latitude");
    expect(JSON.stringify(snapshot)).not.toContain("longitude");
    expect(asyncStore.get("dayframe.healthkit.sleepAnchor.v1")).toBe("sleep-anchor-before");
    expect(asyncStore.get("dayframe.healthkit.workoutAnchor.v1")).toBe("workout-anchor-before");
  });

  it("excludes disabled workout types from generated debug events", async () => {
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({
      newAnchor: "sleep-anchor-debug",
      deletedSamples: [],
      samples: []
    });
    healthkitMocks.queryWorkoutSamplesWithAnchor.mockResolvedValueOnce({
      newAnchor: "workout-anchor-debug",
      deletedSamples: [],
      workouts: [
        {
          uuid: "debug-strength",
          workoutActivityType: 50,
          startDate: "2026-07-07T11:00:00.000Z",
          endDate: "2026-07-07T12:00:00.000Z",
          duration: 3600
        },
        {
          uuid: "debug-walk",
          workoutActivityType: 52,
          startDate: "2026-07-07T07:00:00.000Z",
          endDate: "2026-07-07T07:16:00.000Z",
          duration: 960
        }
      ]
    });

    const snapshot = await exportHealthDebugSnapshot();

    expect(snapshot.healthKit.workouts).toMatchObject({
      sampleCount: 2,
      typeCounts: { strength_training: 1, walking: 1 }
    });
    expect(snapshot.generatedEvents.workouts.map((event) => event.rawPayload.workoutType)).toEqual([
      "walking"
    ]);
  });

  it("filters disabled sleep sessions before queueing Health events", async () => {
    await setHealthImportPreference("sleep", false);
    healthkitMocks.queryCategorySamplesWithAnchor.mockResolvedValueOnce({
      newAnchor: "sleep-anchor-disabled",
      samples: [
        { uuid: "core", value: 3, startDate: "2026-07-06T23:55:00.000Z", endDate: "2026-07-07T06:27:00.000Z" }
      ]
    });

    const result = await importHealthKitSleep();

    expect(result.importedCount).toBe(0);
    expect(result.status).toBe("disabled");
    expect(healthkitMocks.queryCategorySamplesWithAnchor).not.toHaveBeenCalled();
    expect(apiMocks.enqueueEvent).not.toHaveBeenCalled();
  });

  it("marks short sleep sessions for review instead of auto-confirm", () => {
    const event = healthKitSleepSessionEvent({
      externalSessionId: "short-sleep",
      startedAt: "2026-07-07T04:00:00.000Z",
      stoppedAt: "2026-07-07T04:30:00.000Z",
      samples: [
        sleepSample("short-core", "asleep_core", "2026-07-07T04:00:00.000Z", "2026-07-07T04:30:00.000Z")
      ]
    });

    expect(event.rawPayload.durationSeconds).toBe(1800);
    expect(event.rawPayload.autoConfirm).toBe(false);
  });

  it("maps workout samples into summarized tocblocs workouts", () => {
    const mapped = mapHealthKitWorkoutSample({
      uuid: "workout-1",
      workoutActivityType: 52,
      startDate: "2026-07-03T08:30:00.000Z",
      endDate: "2026-07-03T09:10:00.000Z",
      duration: { quantity: 2400, unit: "s" },
      totalDistance: { quantity: 3200, unit: "m" },
      totalEnergyBurned: { quantity: 180, unit: "kcal" },
      sourceRevision: { source: { name: "Apple Watch" } },
      metadata: { HKIndoorWorkout: false }
    });

    expect(mapped).toMatchObject({
      externalSampleId: "workout-1",
      workoutType: "walking",
      workoutLabel: "Walk",
      startedAt: "2026-07-03T08:30:00.000Z",
      stoppedAt: "2026-07-03T09:10:00.000Z",
      durationSeconds: 2400,
      distanceMeters: 3200,
      energyKcal: 180,
      sourceName: "Apple Watch"
    });
  });

  it("maps strength workouts to friendly labels", () => {
    const mapped = mapHealthKitWorkoutSample({
      uuid: "strength-1",
      workoutActivityType: 50,
      startDate: "2026-07-03T08:30:00.000Z",
      endDate: "2026-07-03T09:10:00.000Z"
    });

    expect(mapped.workoutType).toBe("strength_training");
    expect(mapped.workoutLabel).toBe("Strength training");
    expect(healthKitWorkoutEvent(mapped).description).toBe("Strength training");
  });

  it("normalizes fractional workout durations to whole seconds", () => {
    const mapped = mapHealthKitWorkoutSample({
      uuid: "workout-decimal-duration",
      workoutActivityType: 52,
      startDate: "2026-07-03T08:30:00.000Z",
      endDate: "2026-07-03T09:34:18.123Z",
      duration: { quantity: 3858.122684240341, unit: "s" }
    });

    expect(mapped.durationSeconds).toBe(3858);
    expect(healthKitWorkoutEvent(mapped).rawPayload.durationSeconds).toBe(3858);
  });

  it("builds event-first workout payloads without route locations", () => {
    const event = healthKitWorkoutEvent(
      mapHealthKitWorkoutSample({
        uuid: "workout-2",
        workoutActivityType: "highIntensityIntervalTraining",
        startDate: "2026-07-03T10:00:00.000Z",
        endDate: "2026-07-03T10:30:00.000Z",
        duration: 1800,
        metadata: { route: [{ latitude: 51.5, longitude: -0.1 }] }
      })
    );

    expect(event.source).toBe("health_workout");
    expect(event.type).toBe("health_workout_import");
    expect(event.description).toBe("Workout");
    expect(event.rawPayload).toMatchObject({
      provider: "healthkit",
      externalSampleId: "workout-2",
      workoutType: "other",
      durationSeconds: 1800,
      autoConfirm: false
    });
    expect(JSON.stringify(event.rawPayload)).not.toContain("latitude");
    expect(JSON.stringify(event.rawPayload)).not.toContain("longitude");
  });

  it("stores Health import preferences with sleep enabled and strength disabled by default", async () => {
    await expect(getHealthImportPreferences()).resolves.toMatchObject({
      cycling: true,
      running: true,
      sleep: true,
      strength_training: false,
      swimming: false,
      walking: true,
      other: false
    });

    const saved = await setHealthImportPreference("strength_training", true);

    expect(saved.strength_training).toBe(true);
    await expect(getHealthWorkoutImportPreferences()).resolves.toMatchObject({
      strength_training: true,
      swimming: false
    });
  });

  it("stores Health auto-log mappings for category and description defaults", async () => {
    await expect(getHealthAutoLogMappings()).resolves.toEqual({});

    const saved = await setHealthAutoLogMapping("walking", {
      categoryId: "category-fitness",
      description: "Morning walk"
    });

    expect(saved.walking).toEqual({
      categoryId: "category-fitness",
      description: "Morning walk"
    });
    await expect(getHealthAutoLogMappings()).resolves.toEqual(saved);
  });

  it("applies custom Health mappings to generated sleep and workout events", () => {
    const sleepEvent = healthKitSleepSessionEvent(
      {
        externalSessionId: "mapped-sleep",
        startedAt: "2026-07-07T00:00:00.000Z",
        stoppedAt: "2026-07-07T07:00:00.000Z",
        samples: [
          sleepSample("mapped-core", "asleep_core", "2026-07-07T00:00:00.000Z", "2026-07-07T07:00:00.000Z")
        ]
      },
      {
        categoryId: "category-rest",
        description: "Overnight sleep"
      }
    );
    const workoutEvent = healthKitWorkoutEvent(
      mapHealthKitWorkoutSample({
        uuid: "mapped-walk",
        workoutActivityType: 52,
        startDate: "2026-07-07T08:00:00.000Z",
        endDate: "2026-07-07T08:30:00.000Z"
      }),
      {
        categoryId: "category-fitness",
        description: "Morning walk"
      }
    );

    expect(sleepEvent).toMatchObject({
      categoryId: "category-rest",
      description: "Overnight sleep"
    });
    expect(workoutEvent).toMatchObject({
      categoryId: "category-fitness",
      description: "Morning walk"
    });
  });

  it("enables automatic sleep and workout sync after Health permission is granted", async () => {
    const permission = await requestHealthKitPermissions();

    expect(permission.status).toBe("available");
    // Dayframe's module owns observers and background delivery; the library's manager is retired.
    expect(healthBackgroundMocks.setEnabled).toHaveBeenCalledWith(true);
    expect(healthkitMocks.clearBackgroundTypes).toHaveBeenCalledTimes(1);
    await configureHealthKitAutomaticSync();
    expect(healthkitMocks.clearBackgroundTypes).toHaveBeenCalledTimes(1);
    await expect(isHealthKitAutomaticSyncEnabled()).resolves.toBe(true);
  });

  it("does not mark automatic sync enabled when HealthKit background delivery is unavailable", async () => {
    healthBackgroundMocks.setEnabled.mockResolvedValue(false);

    await expect(configureHealthKitAutomaticSync()).resolves.toBe(false);
    await expect(isHealthKitAutomaticSyncEnabled()).resolves.toBe(false);
  });

  it("reprocesses existing Health review items with saved preferences", async () => {
    apiMocks.reprocessHealthReviewItems.mockResolvedValueOnce({
      ok: true,
      checkedCount: 1,
      confirmedCount: 1,
      ignoredCount: 0,
      leftInReviewCount: 0,
      skippedCount: 0,
      failedCount: 0,
      updatedCategoryCount: 1,
      remainingReviewCount: 0,
      errorSummary: []
    });

    await setHealthImportPreference("walking", true);
    await reprocessExistingHealthReviewItems({ force: true });

    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledWith(
      expect.objectContaining({
        sleep: true,
        walking: true,
        strength_training: false,
        swimming: false
      }),
      { limit: 25, force: true, mappings: {}, cursor: null, deadlineAt: expect.any(Number), signal: expect.any(AbortSignal), beforeSend: expect.any(Function), session: expect.any(Object) }
    );
  });

  it("reprocesses existing Health review items with saved mappings", async () => {
    apiMocks.reprocessHealthReviewItems.mockResolvedValueOnce({
      ok: true,
      checkedCount: 1,
      confirmedCount: 1,
      ignoredCount: 0,
      leftInReviewCount: 0,
      skippedCount: 0,
      failedCount: 0,
      updatedCategoryCount: 1,
      remainingReviewCount: 0,
      errorSummary: []
    });

    await setHealthAutoLogMapping("walking", {
      categoryId: "category-fitness",
      description: "Morning walk"
    });
    await reprocessExistingHealthReviewItems({ force: true });

    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledWith(
      expect.objectContaining({ walking: true }),
      {
        cursor: null, deadlineAt: expect.any(Number), signal: expect.any(AbortSignal), beforeSend: expect.any(Function), session: expect.any(Object),
        limit: 25,
        force: true,
        mappings: {
          walking: {
            categoryId: "category-fitness",
            description: "Morning walk"
          }
        }
      }
    );
  });

  it("keeps both of two Health switches changed at once", async () => {
    await Promise.all([setHealthImportPreference("walking", false), setHealthImportPreference("swimming", true)]);
    expect(await getHealthImportPreferences()).toMatchObject({ walking: false, swimming: true });
  });

  it("never sends a switch as on once it was turned off during a pass, and finishes with the new choice", async () => {
    apiMocks.reprocessHealthReviewItems.mockReset();
    await setHealthImportPreference("walking", true);
    let release!: () => void;
    apiMocks.reprocessHealthReviewItems.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return MORE_HEALTH_WORK;
    }).mockResolvedValue({ ...MORE_HEALTH_WORK, hasMore: false, partial: false, nextCursor: null });
    const first = reprocessExistingHealthReviewItems({ force: true });
    await vi.waitFor(() => expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1));
    await setHealthImportPreference("walking", false);
    const second = reprocessExistingHealthReviewItems({ force: true });
    release();
    await Promise.all([first, second]);
    expect(apiMocks.reprocessHealthReviewItems.mock.calls.map((call) => (call as unknown as [{ walking: boolean }])[0].walking)).toEqual([true, false]);
  });

  it("gives no account the mappings saved before they belonged to one", async () => {
    asyncStore.set("dayframe.healthkit.autoLogMappings.v1", JSON.stringify({ walking: { description: "Someone else's walk" } }));
    expect(await getHealthAutoLogMappings()).toEqual({});
    expect([...asyncStore.values()].join()).not.toContain("Someone else's walk");
  });

  it("stops a pass when the account changes, and never holds the next account back", async () => {
    apiMocks.reprocessHealthReviewItems.mockReset();
    let release!: () => void;
    apiMocks.reprocessHealthReviewItems.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return MORE_HEALTH_WORK;
    });
    const first = reprocessExistingHealthReviewItems({ force: true });
    await vi.waitFor(() => expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1));
    healthSession.generation += 1;
    apiMocks.reprocessHealthReviewItems.mockResolvedValueOnce({ ...MORE_HEALTH_WORK, hasMore: false, partial: false, nextCursor: null });
    const second = reprocessExistingHealthReviewItems();
    expect(second).not.toBe(first);
    await second;
    release();
    await first;
    // The first account's second batch was never sent; the second account's own pass ran at once.
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(2);
    expect(apiMocks.reprocessHealthReviewItems.mock.calls.map((call) => (call as unknown as [unknown, { session: { generation: number } }])[1].session.generation))
      .toEqual([healthSession.generation - 1, healthSession.generation]);
  });

  it("drains partial Health review reprocess batches during one refresh", async () => {
    apiMocks.reprocessHealthReviewItems
      .mockResolvedValueOnce({
        ok: true,
        checkedCount: 25,
        confirmedCount: 25,
        ignoredCount: 0,
        leftInReviewCount: 0,
        skippedCount: 0,
        failedCount: 0,
        updatedCategoryCount: 25,
        remainingReviewCount: 88,
        batchSize: 25,
        partial: true,
        hasMore: true,
        errorSummary: []
      })
      .mockResolvedValueOnce({
        ok: true,
        checkedCount: 8,
        confirmedCount: 8,
        ignoredCount: 0,
        leftInReviewCount: 0,
        skippedCount: 0,
        failedCount: 0,
        updatedCategoryCount: 8,
        remainingReviewCount: 0,
        batchSize: 25,
        partial: false,
        hasMore: false,
        errorSummary: []
      });

    const result = await reprocessExistingHealthReviewItems({ force: true });

    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(2);
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ walking: true }),
      { limit: 25, force: true, mappings: {}, cursor: null, deadlineAt: expect.any(Number), signal: expect.any(AbortSignal), beforeSend: expect.any(Function), session: expect.any(Object) }
    );
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ walking: true }),
      { limit: 25, force: true, mappings: {}, cursor: null, deadlineAt: expect.any(Number), signal: expect.any(AbortSignal), beforeSend: expect.any(Function), session: expect.any(Object) }
    );
    expect(result).toMatchObject({
      checkedCount: 33,
      confirmedCount: 33,
      updatedCategoryCount: 33,
      remainingReviewCount: 0,
      partial: false,
      hasMore: false
    });
  });

  it("stops before a batch request once the session that asked is no longer current (UIA-085)", async () => {
    apiMocks.reprocessHealthReviewItems.mockResolvedValueOnce({
      ok: true,
      checkedCount: 25,
      confirmedCount: 25,
      ignoredCount: 0,
      leftInReviewCount: 0,
      skippedCount: 0,
      failedCount: 0,
      updatedCategoryCount: 25,
      remainingReviewCount: 88,
      batchSize: 25,
      partial: true,
      hasMore: true,
      errorSummary: []
    });
    const current = [true, false];
    const result = await reprocessExistingHealthReviewItems({
      force: true,
      beforeRequest: async () => current.shift() ?? false
    });
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ partial: true, hasMore: true });
  });

  it("sends no second batch once Calendar › List leaves the front after the first (Codex r2 on #615)", async () => {
    const { reprocessHealthOnCalendarFront, resetCalendarHealthReprocessForTests } = await import("./calendarHealthReprocess");
    resetCalendarHealthReprocessForTests();
    let inFront = true;
    const controller = new AbortController();
    apiMocks.reprocessHealthReviewItems.mockImplementationOnce(async () => {
      // The app leaves the front while the first batch is on the wire.
      inFront = false;
      controller.abort();
      return {
        ok: true, checkedCount: 25, confirmedCount: 25, ignoredCount: 0, leftInReviewCount: 0, skippedCount: 0, failedCount: 0,
        updatedCategoryCount: 25, remainingReviewCount: 88, batchSize: 25, partial: true, hasMore: true, nextCursor: "next", errorSummary: []
      };
    });
    const outcome = await reprocessHealthOnCalendarFront({
      ownerKey: "calendar-front", isCurrentOwner: () => true, isInFront: () => inFront, signal: controller.signal
    });
    expect(outcome).toBe("interrupted");
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1);
    expect(apiMocks.reprocessHealthReviewItems.mock.calls[0][1]).toMatchObject({ signal: controller.signal });

    // And by the foreground check before each batch alone, before any abort reaches it.
    resetCalendarHealthReprocessForTests();
    apiMocks.reprocessHealthReviewItems.mockClear();
    let front = true;
    apiMocks.reprocessHealthReviewItems.mockImplementationOnce(async () => {
      front = false;
      return {
        ok: true, checkedCount: 25, confirmedCount: 25, ignoredCount: 0, leftInReviewCount: 0, skippedCount: 0, failedCount: 0,
        updatedCategoryCount: 25, remainingReviewCount: 88, batchSize: 25, partial: true, hasMore: true, nextCursor: "next", errorSummary: []
      };
    });
    await expect(reprocessHealthOnCalendarFront({ ownerKey: "calendar-front", isCurrentOwner: () => true, isInFront: () => front }))
      .resolves.toBe("interrupted");
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1);
  });

  it("stops an automatic pass Calendar › List joined once the List leaves the front: no second batch (Codex r3 on #615)", async () => {
    const { reprocessHealthOnCalendarFront, resetCalendarHealthReprocessForTests } = await import("./calendarHealthReprocess");
    resetCalendarHealthReprocessForTests();
    let releaseFirst!: (value: unknown) => void;
    apiMocks.reprocessHealthReviewItems.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    apiMocks.reprocessHealthReviewItems.mockResolvedValue({
      ok: true, checkedCount: 0, confirmedCount: 0, ignoredCount: 0, leftInReviewCount: 0, skippedCount: 0, failedCount: 0,
      updatedCategoryCount: 0, remainingReviewCount: 0, batchSize: 25, partial: false, hasMore: false, errorSummary: []
    });
    // An automatic pass (no guards of its own) is sending its first batch.
    const automatic = reprocessExistingHealthReviewItems({ force: true });
    await vi.waitFor(() => expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1));
    // Calendar › List comes to the front and joins it, then the app leaves the front.
    let inFront = true;
    const controller = new AbortController();
    const calendar = reprocessHealthOnCalendarFront({ ownerKey: "joined", isCurrentOwner: () => true, isInFront: () => inFront, signal: controller.signal });
    inFront = false;
    controller.abort();
    releaseFirst({
      ok: true, checkedCount: 25, confirmedCount: 25, ignoredCount: 0, leftInReviewCount: 0, skippedCount: 0, failedCount: 0,
      updatedCategoryCount: 25, remainingReviewCount: 88, batchSize: 25, partial: true, hasMore: true, nextCursor: "next", errorSummary: []
    });
    await expect(calendar).resolves.toBe("interrupted");
    await expect(automatic).resolves.toMatchObject({ partial: true, hasMore: true });
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1);
    apiMocks.reprocessHealthReviewItems.mockReset();
  });

  it("checks a caller that joins while another guard is awaited before the next batch (Codex r4 on #615)", async () => {
    const { reprocessHealthOnCalendarFront, resetCalendarHealthReprocessForTests } = await import("./calendarHealthReprocess");
    resetCalendarHealthReprocessForTests();
    apiMocks.reprocessHealthReviewItems.mockReset();
    apiMocks.reprocessHealthReviewItems.mockResolvedValue(MORE_HEALTH_WORK);
    // The starter's own guard: the second batch's preflight waits on it.
    let releaseGuard!: (value: boolean) => void;
    let calls = 0;
    const starter = reprocessExistingHealthReviewItems({
      force: true,
      beforeRequest: () => { calls += 1; return calls === 2 ? new Promise<boolean>((resolve) => { releaseGuard = resolve; }) : Promise.resolve(true); }
    });
    await vi.waitFor(() => expect(calls).toBe(2));
    // Calendar › List joins during that preflight, then the app leaves the front (no abort reaches it).
    let inFront = true;
    const calendar = reprocessHealthOnCalendarFront({ ownerKey: "joins-in-preflight", isCurrentOwner: () => true, isInFront: () => inFront });
    inFront = false;
    releaseGuard(true);
    await expect(calendar).resolves.toBe("interrupted");
    await expect(starter).resolves.toMatchObject({ partial: true, hasMore: true });
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1);
    apiMocks.reprocessHealthReviewItems.mockReset();
  });

  it("sends nothing when an abort fires while another caller's guard is awaited (Codex r4 on #615)", async () => {
    const { reprocessHealthOnCalendarFront, resetCalendarHealthReprocessForTests } = await import("./calendarHealthReprocess");
    resetCalendarHealthReprocessForTests();
    apiMocks.reprocessHealthReviewItems.mockReset();
    let releaseFirst!: (value: unknown) => void;
    apiMocks.reprocessHealthReviewItems.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    apiMocks.reprocessHealthReviewItems.mockResolvedValue(MORE_HEALTH_WORK);
    const automatic = reprocessExistingHealthReviewItems({ force: true });
    await vi.waitFor(() => expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1));
    // Calendar joins (in front), then a slow caller joins after it.
    const controller = new AbortController();
    const calendar = reprocessHealthOnCalendarFront({ ownerKey: "abort-in-guard", isCurrentOwner: () => true, isInFront: () => true, signal: controller.signal });
    let releaseSlow!: (value: boolean) => void;
    let slowAsked = false;
    void reprocessExistingHealthReviewItems({ force: true, beforeRequest: () => { slowAsked = true; return new Promise<boolean>((resolve) => { releaseSlow = resolve; }); } });
    releaseFirst(MORE_HEALTH_WORK);
    await vi.waitFor(() => expect(slowAsked).toBe(true));
    // While the slow caller's guard is awaited, Calendar's abort fires.
    controller.abort();
    releaseSlow(true);
    await expect(calendar).resolves.toBe("interrupted");
    await automatic;
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1);
    apiMocks.reprocessHealthReviewItems.mockReset();
  });

  describe("at the transport (Codex r5 on #615)", () => {
    // The API's own body, in short: a session read, then the caller's checks, then the request.
    const transport = (gates: Array<Promise<void>>, sent: { count: number }) => async (_preferences: unknown, options: { signal?: AbortSignal; beforeSend?: () => boolean }) => {
      await (gates.shift() ?? Promise.resolve());
      const { HealthReprocessCancelledError } = await import("./api");
      if (options.signal?.aborted || (options.beforeSend && !options.beforeSend())) throw new HealthReprocessCancelledError();
      sent.count += 1;
      return MORE_HEALTH_WORK;
    };

    it("cancels a batch whose session read a joined caller's abort interrupts", async () => {
      const { reprocessHealthOnCalendarFront, resetCalendarHealthReprocessForTests } = await import("./calendarHealthReprocess");
      resetCalendarHealthReprocessForTests();
      apiMocks.reprocessHealthReviewItems.mockReset();
      let openSecondRead!: () => void;
      const sent = { count: 0 };
      apiMocks.reprocessHealthReviewItems.mockImplementation(transport([Promise.resolve(), new Promise<void>((resolve) => { openSecondRead = resolve; })], sent));
      const automatic = reprocessExistingHealthReviewItems({ force: true });
      // Calendar joins; the second batch reaches its session read.
      const controller = new AbortController();
      const calendar = reprocessHealthOnCalendarFront({ ownerKey: "abort-in-session-read", isCurrentOwner: () => true, isInFront: () => true, signal: controller.signal });
      await vi.waitFor(() => expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(2));
      const passSignal = (apiMocks.reprocessHealthReviewItems.mock.calls[1][1] as { signal: AbortSignal }).signal;
      expect(passSignal.aborted).toBe(false);
      // Calendar's abort during that read reaches the request's own signal, and the batch is never sent.
      controller.abort();
      expect(passSignal.aborted).toBe(true);
      openSecondRead();
      await expect(calendar).resolves.toBe("interrupted");
      await expect(automatic).resolves.toMatchObject({ partial: true, hasMore: true });
      expect(sent.count).toBe(1);
      apiMocks.reprocessHealthReviewItems.mockReset();
    });

    it("stops when the foreground predicate goes stale during a later guard's await, or during the session read", async () => {
      const { reprocessHealthOnCalendarFront, resetCalendarHealthReprocessForTests } = await import("./calendarHealthReprocess");
      // During a later caller's awaited guard.
      resetCalendarHealthReprocessForTests();
      apiMocks.reprocessHealthReviewItems.mockReset();
      let sent = { count: 0 };
      apiMocks.reprocessHealthReviewItems.mockImplementation(transport([], sent));
      let inFront = true;
      let releaseSlow!: (value: boolean) => void;
      let slowCalls = 0;
      const automatic = reprocessExistingHealthReviewItems({ force: true });
      const calendar = reprocessHealthOnCalendarFront({ ownerKey: "stale-in-guard", isCurrentOwner: () => true, isInFront: () => inFront });
      void reprocessExistingHealthReviewItems({ force: true, beforeRequest: () => {
        slowCalls += 1;
        return slowCalls === 1 ? Promise.resolve(true) : new Promise<boolean>((resolve) => { releaseSlow = resolve; });
      } });
      await vi.waitFor(() => expect(slowCalls).toBe(2));
      inFront = false;
      releaseSlow(true);
      await expect(calendar).resolves.toBe("interrupted");
      await automatic;
      expect(sent.count).toBe(1);

      // During the transport's session read (no guard is awaited then).
      resetCalendarHealthReprocessForTests();
      apiMocks.reprocessHealthReviewItems.mockReset();
      sent = { count: 0 };
      let openRead!: () => void;
      apiMocks.reprocessHealthReviewItems.mockImplementation(transport([Promise.resolve(), new Promise<void>((resolve) => { openRead = resolve; })], sent));
      inFront = true;
      const second = reprocessExistingHealthReviewItems({ force: true });
      const joined = reprocessHealthOnCalendarFront({ ownerKey: "stale-in-session-read", isCurrentOwner: () => true, isInFront: () => inFront });
      await vi.waitFor(() => expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(2));
      inFront = false;
      openRead();
      await expect(joined).resolves.toBe("interrupted");
      await second;
      expect(sent.count).toBe(1);
      apiMocks.reprocessHealthReviewItems.mockReset();
    });
  });

  it("keeps background Health review reprocess failures non-fatal", async () => {
    apiMocks.reprocessHealthReviewItems.mockRejectedValueOnce(new Error("Unable to reprocess Health review items: 500"));

    const result = await reprocessExistingHealthReviewItems({ force: true });

    expect(result).toMatchObject({
      ok: false,
      failedCount: 1,
      errorSummary: ["Unable to reprocess Health review items: 500"]
    });
    await expect(reprocessExistingHealthReviewItems()).resolves.toMatchObject({
      ok: true,
      checkedCount: 0,
      errorSummary: ["Backoff active."]
    });
    expect(apiMocks.reprocessHealthReviewItems).toHaveBeenCalledTimes(1);
  });

  it("filters disabled workout types before queueing Health events", async () => {
    healthkitMocks.queryWorkoutSamplesWithAnchor.mockResolvedValueOnce({
      newAnchor: "workout-anchor-1", deletedSamples: [],
      workouts: [
        {
          uuid: "walk-1",
          workoutActivityType: 52,
          startDate: "2026-07-03T08:30:00.000Z",
          endDate: "2026-07-03T09:00:00.000Z",
          duration: 1800
        },
        {
          uuid: "strength-1",
          workoutActivityType: 50,
          startDate: "2026-07-03T10:00:00.000Z",
          endDate: "2026-07-03T10:45:00.000Z",
          duration: 2700
        }
      ]
    });

    const result = await importHealthKitWorkouts();

    expect(result.importedCount).toBe(1);
    expect(result.status).toBe("queued");
    expect(apiMocks.enqueueEvent).toHaveBeenCalledTimes(1);
    expect(apiMocks.enqueueEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        localId: expect.stringMatching(/^healthkit:workout:/),
        description: "Walk",
        rawPayload: expect.objectContaining({
          autoConfirm: true,
          workoutType: "walking"
        })
      })
    );
  });

  it("marks short workouts for review instead of auto-confirm", () => {
    const event = healthKitWorkoutEvent(
      mapHealthKitWorkoutSample({
        uuid: "short-walk",
        workoutActivityType: 52,
        startDate: "2026-07-03T08:30:00.000Z",
        endDate: "2026-07-03T08:32:00.000Z",
        duration: 120
      })
    );

    expect(event.rawPayload.autoConfirm).toBe(false);
  });

  it("auto-confirms five-minute walks", () => {
    const event = healthKitWorkoutEvent(
      mapHealthKitWorkoutSample({
        uuid: "five-minute-walk",
        workoutActivityType: 52,
        startDate: "2026-07-03T08:30:00.000Z",
        endDate: "2026-07-03T08:35:00.000Z",
        duration: 300
      })
    );

    expect(event.rawPayload).toMatchObject({
      autoConfirm: true,
      workoutType: "walking"
    });
  });
});

function sleepSample(
  externalSampleId: string,
  stage: "in_bed" | "asleep_core" | "asleep_deep" | "asleep_rem" | "awake",
  startedAt: string,
  stoppedAt: string
) {
  return {
    externalSampleId,
    stage,
    startedAt,
    stoppedAt,
    sourceName: "Apple Watch",
    rawPayload: { uuid: externalSampleId }
  };
}
