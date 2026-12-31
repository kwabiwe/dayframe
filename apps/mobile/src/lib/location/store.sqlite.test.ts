import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import { createHash } from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {LOCATION_ENGINE_V2_CONFIG} from "@dayframe/shared";
const mocks=vi.hoisted(()=>({ diagnosticStorage: new Map<string,string>(), open:vi.fn(),fetch:vi.fn(),current:vi.fn(()=>true),owner:{userId:"91000000-0000-4000-8000-000000000001",workspaceId:"91000000-0000-4000-8000-000000000002"}}));
vi.mock("expo-sqlite/kv-store", () => ({ SQLiteStorage: class {
  async getItemAsync(key: string) { return mocks.diagnosticStorage.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { mocks.diagnosticStorage.set(key, value); }
} }));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "sha256" },
  digestStringAsync: async (_: string, value: string) => createHash("sha256").update(value).digest("hex")
}));
vi.mock("expo-sqlite",()=>({openDatabaseAsync:mocks.open}));
vi.mock("expo-location", () => ({
  getForegroundPermissionsAsync: async () => ({ status: "granted" }),
  getBackgroundPermissionsAsync: async () => ({ status: "granted" })
}));
vi.mock("./captureConsent",()=>({readLocationCaptureConsent:async()=>true}));
vi.mock("../sessionEndedMarker",()=>({hasSessionEnded:async()=>false,isSessionEnding:()=>false}));
const removeQueued=vi.hoisted(()=>vi.fn(async()=>undefined));
const clearEvidenceCopies=vi.hoisted(()=>vi.fn(async()=>undefined));
vi.mock("../api",()=>({removeQueuedLocationReadings:removeQueued}));
vi.mock("../locationReviewEvidenceCache",()=>({clearLocationReviewEvidence:clearEvidenceCopies}));
vi.mock("../config",()=>({DAYFRAME_API_BASE:"https://fixture.invalid"}));
vi.mock("../secure-session",()=>({currentSessionGeneration:()=>0,peekAuthenticatedSessionOwner:()=>mocks.owner,SecureSessionUnavailableError:class extends Error{},invalidateMobileSessionIfCurrent:vi.fn(),isAuthenticatedSessionSnapshotCurrent:mocks.current,readOwnedAuthenticatedSessionSnapshot:async()=>({status:"authenticated",snapshot:{token:"synthetic"}})}));
vi.mock("../mobileAccount",()=>({currentMobileAccountEpoch:()=>0,readActiveMobileAccount:async()=>mocks.owner,getActiveMobileAccountSnapshot:()=>mocks.owner,mobileAccountKey:(owner:{userId:string;workspaceId:string})=>`${owner.workspaceId}:${owner.userId}`,mobileAccountOwnersEqual:(a:any,b:any)=>a?.userId===b?.userId&&a?.workspaceId===b?.workspaceId}));

const owner={userId:"91000000-0000-4000-8000-000000000001",workspaceId:"91000000-0000-4000-8000-000000000002"};
let db:DatabaseSync,store:typeof import("./store");
function adapter(){const value={execAsync:async(sql:string)=>{db.exec(sql);},getFirstAsync:async(sql:string,...args:never[])=>db.prepare(sql).get(...args)??null,getAllAsync:async(sql:string,...args:never[])=>db.prepare(sql).all(...args),runAsync:async(sql:string,...args:never[])=>db.prepare(sql).run(...args),withExclusiveTransactionAsync:async(fn:(t:unknown)=>Promise<void>)=>{db.exec("BEGIN IMMEDIATE");try{await fn(value);db.exec("COMMIT");}catch(error){db.exec("ROLLBACK");throw error;}}};return value;}
const replay=()=>({ok:true,clientAcknowledgedMode:false,replayVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,rolloutMode:"v2_shadow",finalisedSegmentCount:0,semanticSegmentCount:0,warnings:[]});
beforeEach(async()=>{
 vi.resetModules();vi.clearAllMocks();mocks.diagnosticStorage.clear();vi.stubGlobal("fetch",mocks.fetch);mocks.current.mockReturnValue(true);db=new DatabaseSync(":memory:");mocks.open.mockResolvedValue(adapter());
 mocks.owner={...owner};vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));store=await import("./store");await store.configureLocationAccount({...owner,deviceId:"ios-synthetic",timeZone:"Europe/London",savedPlaces:[],acceptedLearnedPlaces:[]},"v2_shadow",true);vi.useRealTimers();
 mocks.fetch.mockImplementation(async(url:string,init:RequestInit)=>{const batch=JSON.parse(init.body as string);return {ok:true,status:200,json:async()=>url.endsWith("/replay")?replay():{ok:true,acknowledgedEvidenceIds:batch.evidence.map((e:{clientEvidenceId:string})=>e.clientEvidenceId),replayVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,rolloutMode:"v2_shadow",warnings:[]}};});
});
afterEach(()=>{db.close();vi.useRealTimers();vi.unstubAllGlobals();});
async function persistEvidence(items: Parameters<typeof store.persistLocationEvidence>[0]) { return store.persistLocationEvidence(items, await store.captureLocationOwnership()); }
async function seed(n=1, prefix="evidence", batchOwner=owner){await persistEvidence(Array.from({length:n},(_,i)=>({clientEvidenceId:`${prefix}-${i}`,deviceId:"ios-synthetic",algorithmVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,kind:"significant_change" as const,occurredAt:new Date(Date.now()-60_000+i*1000).toISOString(),receivedAt:new Date().toISOString(),timeZone:"Europe/London",latitude:51.5,longitude:-0.1,horizontalAccuracyMeters:10,metadata:{}})));await store.prepareLocationUploadBatch(batchOwner);}
describe("Location real SQLite drain results",()=>{
 it("sends the marker of a Clear history done here at once, and keeps it over an older answer still arriving", async () => {
  const cleared = "2026-12-30T12:00:00.000Z", older = "2026-12-30T11:00:00.000Z";
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => new Response(JSON.stringify(url.endsWith("/replay") ? replay() : {
   ok: true, historyMarker: older, acknowledgedEvidenceIds: JSON.parse(init.body as string).evidence.map((e: { clientEvidenceId: string }) => e.clientEvidenceId),
   replayVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion, rolloutMode: "v2_shadow", warnings: []
  }), { status: 200 }));
  const sent = () => mocks.fetch.mock.calls.filter(([url]) => url.endsWith("/evidence")).map(([, init]) => JSON.parse(init.body).historyMarker);
  await store.deleteRetainedLocationEvidence(owner, cleared);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5 * 60_000);
  await seed(1, "after");
  await store.syncLocationEvidence();
  await seed(1, "later");
  await store.syncLocationEvidence();
  expect(sent()).toEqual([cleared, cleared]);
 });
 it("keeps the original batch and readings when the server rejects a future semantic cutover", async () => {
  await seed(2);
  const original = db.prepare("select client_batch_id, body_json from location_upload_outbox").get()!;
  mocks.fetch.mockResolvedValueOnce(new Response(
    JSON.stringify({ code: "invalid_semantic_mode_acknowledgement" }),
    { status: 409 }
  ));

  await store.syncLocationEvidence();

  expect(db.prepare("select client_batch_id, body_json, attempt_count from location_upload_outbox").get())
    .toEqual({ ...original, attempt_count: 1 });
  expect(db.prepare("select count(*) as count from location_evidence_journal where upload_state = 'rejected'").get())
    .toEqual({ count: 0 });

  await store.syncLocationEvidence({ forceUploadRetry: true });

  const uploads = mocks.fetch.mock.calls.filter(([url]) => url.endsWith("/evidence"));
  expect(uploads.map(([, init]) => init.body)).toEqual([original.body_json, original.body_json]);
  expect(db.prepare("select count(*) as count from location_evidence_journal where upload_state = 'acknowledged'").get())
    .toEqual({ count: 2 });
 });

 it("records one durable batch through backoff and acknowledgement without evidence in the export", async () => {
  await seed();
  mocks.fetch.mockImplementationOnce(async () => new Response(JSON.stringify({ error: "raw-server-error" }), { status: 503 }));
  expect(await store.syncLocationEvidence()).toMatchObject({ outcome: "server_busy" });
  const retained = db.prepare("select client_batch_id, next_attempt_at from location_upload_outbox").get()!;
  await store.syncLocationEvidence();
  expect(mocks.fetch.mock.calls.filter(([url]) => url.endsWith("/evidence"))).toHaveLength(1);
  await store.syncLocationEvidence({ forceUploadRetry: true });
  expect(db.prepare("select state from location_upload_outbox").get()!.state).toBe("acknowledged");

  const history = await import("../syncDiagnosticHistory");
  const share = vi.fn(async (_content: { message: string }) => {});
  expect(await history.exportSyncDiagnosticHistory(history.captureSyncDiagnosticScope(owner), share, () => true)).toBe(true);
  const message = share.mock.calls[0][0].message;
  const rows = JSON.parse(message).records;
  expect(rows.map((row: { event: string }) => row.event)).toEqual(["queued", "attempted", "retry_scheduled", "attempted", "delivered"]);
  expect(rows[2]).toMatchObject({ status: 503, retryAt: retained.next_attempt_at });
  expect(rows[4]).toMatchObject({ status: 200, attempt: 2, work: rows[0].work });
  for (const secret of ["latitude", "longitude", "significant_change", "raw-server-error", "evidence-0",
    "ios-synthetic", String(retained.client_batch_id), owner.userId, owner.workspaceId]) {
    expect(message).not.toContain(secret);
  }
 });
 it("does not claim to schedule a retry for an upload cleared while in flight", async () => {
  await seed();
  let finish!: (response: Response) => void;
  const started = new Promise<void>((resolve) => {
   mocks.fetch.mockImplementationOnce(() => {
    resolve();
    return new Promise<Response>((settle) => { finish = settle; });
   });
  });
  const pass = store.syncLocationEvidence();
  await started;
  expect(await store.deleteRetainedLocationEvidence(owner)).toMatchObject({ deletedCount: 1 });
  finish(new Response("{}", { status: 503 }));
  await pass;
  expect(db.prepare("select count(*) as count from location_upload_outbox").get()!.count).toBe(0);

  const history = await import("../syncDiagnosticHistory");
  const share = vi.fn(async (_content: { message: string }) => {});
  expect(await history.exportSyncDiagnosticHistory(history.captureSyncDiagnosticScope(owner), share, () => true)).toBe(true);
  const rows = JSON.parse(share.mock.calls[0][0].message).records;
  expect(rows.map((row: { event: string }) => row.event)).toEqual(["queued", "attempted", "interrupted"]);
  expect(rows[2]).toMatchObject({ status: 503, work: rows[0].work });
 });

 it("classifies a Location deadline without claiming an HTTP failure", async () => {
  vi.useFakeTimers();
  await seed();
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  mocks.fetch.mockImplementationOnce(() => { start(); return new Promise<Response>(() => {}); });
  const pass = store.syncLocationEvidence({ deadlineAt: Date.now() + 1000 });
  await started;
  await vi.advanceTimersByTimeAsync(1000);
  await pass;

  const history = await import("../syncDiagnosticHistory");
  const share = vi.fn(async (_content: { message: string }) => {});
  await history.exportSyncDiagnosticHistory(history.captureSyncDiagnosticScope(owner), share, () => true);
  const rows = JSON.parse(share.mock.calls[0][0].message).records;
  expect(rows.at(-1)).toMatchObject({ event: "retry_scheduled", reason: "timeout", retryAt: expect.any(String) });
  expect(rows.at(-1)).not.toHaveProperty("status");
 });

 it.each(["upload", "replay"])("real %s responses retain compatible cutover and acknowledge actual mode transitions",async endpoint=>{
  vi.useFakeTimers({toFake:["Date"]});const start=Date.parse("2026-09-30T08:00:00Z");vi.setSystemTime(start);
  let mode:"v2_review"|"v2_enabled"|"v2_shadow"="v2_review",sequence=0;
  mocks.fetch.mockImplementation(async(url:string,init:RequestInit)=>{
   if(url.endsWith("/replay"))return endpoint==="upload"?new Response("{}",{status:503}):new Response(JSON.stringify({...replay(),rolloutMode:mode}));
   const body=JSON.parse(String(init.body));return new Response(JSON.stringify({ok:true,acknowledgedEvidenceIds:body.evidence.map((e:{clientEvidenceId:string})=>e.clientEvidenceId),rolloutMode:mode,warnings:[]}));
  });
  const pass=async()=>{
   if(endpoint==="upload")await persistEvidence([{clientEvidenceId:`mode-${sequence++}`,deviceId:"ios-synthetic",algorithmVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
    kind:"significant_change",occurredAt:new Date(Date.now()).toISOString(),receivedAt:new Date().toISOString(),timeZone:"Europe/London",latitude:51.5,longitude:-0.1,horizontalAccuracyMeters:10,metadata:{}}]);
   await store.syncLocationEvidence({forceReplay:true,forceUploadRetry:true});
   expect(await store.getLocationRolloutMode()).toBe(mode);
   return db.prepare("select value from location_store_metadata where key='semantic_mode_acknowledged_at'").get()!.value;
  };
  const first=await pass();expect(first).toBe(new Date(start).toISOString());
  vi.setSystemTime(start+60_000);mode="v2_enabled";expect(await pass()).toBe(first);
  vi.setSystemTime(start+120_000);mode="v2_shadow";expect(await pass()).toBe("");
  vi.setSystemTime(start+180_000);mode="v2_review";const fresh=await pass();expect(fresh).toBe(new Date(start+180_000).toISOString());
  await store.endLocationOwnership(await store.readLocationCaptureBinding());
  await store.configureLocationAccount({...owner,deviceId:"ios-synthetic",timeZone:"Europe/London",savedPlaces:[],acceptedLearnedPlaces:[]},undefined,true);
  expect(await store.getLocationRolloutMode()).toBe("v2_review");
  expect(db.prepare("select value from location_store_metadata where key='semantic_mode_acknowledged_at'").get()!.value).toBe(fresh);
 });
 it.each(["pending", "acknowledged"])("journal expiry keeps retained context, and a %s upload body only while it is queued work (P3/P3b, location-5)",async state=>{
  await seed();
  // Storing evidence no longer replays the local journal (13 Oct); replay once so engine state exists.
  await store.processPendingLocationEvidence();
  if(state==="acknowledged")await store.syncLocationEvidence();
  const body=db.prepare("select body_json from location_upload_outbox limit 1").get()!.body_json;
  expect(String(body)).toContain('"latitude":51.5');
  if(state==="acknowledged")expect(db.prepare("select state from location_upload_outbox limit 1").get()!.state).toBe("acknowledged");
  vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(Date.now()+40*86_400_000);
  await store.applyLocationRetention();
  expect(db.prepare("select count(*) n from location_evidence_journal").get()!.n).toBe(0);
  // A pending body is the durable upload queue; an acknowledged one only kept its coordinates (location-5).
  if(state==="pending")expect(db.prepare("select body_json from location_upload_outbox limit 1").get()!.body_json).toBe(body);
  else expect(db.prepare("select count(*) n from location_upload_outbox").get()!.n).toBe(0);
  expect(db.prepare("select count(*) n from location_account_context").get()!.n).toBe(1);
  expect(db.prepare("select count(*) n from location_engine_state").get()!.n).toBe(1);
 });
 it("expires settled upload bodies a day after they settled, never pending ones, a bounded number per pass (location-5)",async()=>{
  const key=`${owner.workspaceId}:${owner.userId}`;
  const insert=db.prepare("insert into location_upload_outbox (client_batch_id, account_key, body_json, state, created_at, updated_at) values (?, ?, ?, ?, ?, ?)");
  const now=Date.now(),at=(ms:number)=>new Date(now-ms).toISOString();
  const body=JSON.stringify({evidence:[{latitude:51.5,longitude:-0.1}]});
  for(const state of ["acknowledged","partial","rejected","pending"]){
   insert.run(`recent-${state}`,key,body,state,at(3_600_000),at(3_600_000));
   insert.run(`old-${state}`,key,body,state,at(2*86_400_000),at(2*86_400_000));
  }
  await store.applyLocationRetention();
  const ids=()=>db.prepare("select client_batch_id id from location_upload_outbox order by client_batch_id").all().map(row=>row.id);
  expect(ids()).toEqual(["old-pending","recent-acknowledged","recent-partial","recent-pending","recent-rejected"]);
  // An older build's backlog drains over several passes instead of one large write.
  for(let i=0;i<store.SETTLED_UPLOAD_EXPIRY_BATCH+20;i+=1)insert.run(`backlog-${String(i).padStart(3,"0")}`,key,body,"acknowledged",at(30*86_400_000),at(30*86_400_000));
  await store.applyLocationRetention();
  expect(ids().filter(id=>String(id).startsWith("backlog-"))).toHaveLength(20);
  await store.applyLocationRetention();
  expect(ids()).toEqual(["old-pending","recent-acknowledged","recent-partial","recent-pending","recent-rejected"]);
  vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(now+2*86_400_000);
  await store.applyLocationRetention();
  expect(ids()).toEqual(["old-pending","recent-pending"]);
 });
 it("reads the support export's location numbers only for the requested owner (Codex r6 on #355)",async()=>{
  await seed(2);
  expect((await store.getLocationStoreDiagnostics(owner)).pendingEvidenceCount).toBe(2);
  const other={userId:"91000000-0000-4000-8000-000000000003",workspaceId:owner.workspaceId};
  // The store holds this owner: another account's export reads none of its evidence.
  expect(await store.getLocationStoreDiagnostics(other)).toMatchObject({accountConfigured:false,pendingEvidenceCount:0,outboxCount:0,segmentCount:0,lastAcceptedEvidenceAt:null});
  // The app moves to the other account before the location store follows: still nothing of the first account's.
  mocks.owner={...other};
  expect(await store.getLocationStoreDiagnostics(other)).toMatchObject({accountConfigured:false,pendingEvidenceCount:0});
  expect(await store.getLocationStoreDiagnostics(owner)).toMatchObject({accountConfigured:false,pendingEvidenceCount:0});
 });
 it("does not attribute legacy unscoped replay errors to the active owner",async()=>{
  db.exec("insert into location_store_metadata(key,value,updated_at) values('last_server_replay_error','old account failure','2026-08-01'),('last_upload_error','older failure','2026-08-01')");
  expect(await store.getLocationStoreDiagnostics()).toMatchObject({lastServerReplayError:null,lastUploadError:null});
  await seed();await store.syncLocationEvidence({forceReplay:true});
  expect(await store.getLocationStoreDiagnostics()).toMatchObject({lastServerReplayStatus:"success",pendingEvidenceCount:0});
 });
 it("drops what it holds once the server says the history was cleared elsewhere, then sends the new marker", async () => {
  const marker = "2026-12-30T12:00:00.000Z";
  await seed(1);
  await seed(1, "waiting");
  mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
   const batch = JSON.parse(init.body as string);
   return new Response(JSON.stringify(url.endsWith("/replay") ? replay() : { ok: true, historyMarker: marker, rolloutMode: "v2_shadow",
    acknowledgedEvidenceIds: batch.evidence.map((item: { clientEvidenceId: string }) => item.clientEvidenceId) }));
  });
  await store.syncLocationEvidence();
  const uploads = () => mocks.fetch.mock.calls.filter(([url]) => url.endsWith("/evidence")).map(([, init]) => JSON.parse(init.body));
  expect(uploads()).toHaveLength(1);
  expect(uploads()[0].historyMarker).toBeUndefined();
  const left = () => db.prepare("select client_evidence_id as id from location_evidence_journal").all().map((row) => row.id);
  expect(left()).toEqual([]);
  // Its other copies here go too: learned visits already waiting to be sent, and the maps behind a "?".
  expect(removeQueued).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(owner), expect.any(String));
  expect(clearEvidenceCopies).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(owner));
  expect(await store.readUnfinishedHistoryClearing(owner)).toBeNull();
  // A reading from before the phone heard is refused when it arrives late.
  await seed(1, "late");
  expect(left()).toEqual([]);

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 3_600_000);
  await seed(1, "after");
  await store.syncLocationEvidence();
  expect(uploads()).toHaveLength(2);
  expect(uploads()[1].historyMarker).toBe(marker);
  expect(left()).toEqual(["after-0"]);
 });
 it("tries again at the next sync when a clearing's other copies could not be removed", async () => {
  await store.deleteRetainedLocationEvidence(owner, "2026-12-30T12:00:00.000Z");
  clearEvidenceCopies.mockRejectedValueOnce(new Error("Synthetic Review failure"));
  await store.syncLocationEvidence();
  const clearedAt = await store.readUnfinishedHistoryClearing(owner);
  expect(clearedAt).not.toBeNull();
  await store.syncLocationEvidence();
  expect(clearEvidenceCopies).toHaveBeenCalledTimes(2);
  expect(removeQueued).toHaveBeenLastCalledWith(expect.objectContaining(owner), clearedAt);
  expect(await store.readUnfinishedHistoryClearing(owner)).toBeNull();
  await store.syncLocationEvidence();
  expect(clearEvidenceCopies).toHaveBeenCalledTimes(2);
 });
 it("manual upload override tries retained backoff once while ordinary sync waits",async()=>{
  await seed();db.exec("update location_upload_outbox set next_attempt_at='2099-01-01T00:00:00Z'");
  await store.syncLocationEvidence();expect(mocks.fetch.mock.calls.filter(([url])=>url.endsWith("/evidence"))).toHaveLength(0);
  await store.syncLocationEvidence({forceUploadRetry:true} as never);
  expect(mocks.fetch.mock.calls.filter(([url])=>url.endsWith("/evidence"))).toHaveLength(1);
 });
 it("does not report completion just because replay succeeded while uploads wait",async()=>{
  await seed();db.exec("update location_upload_outbox set next_attempt_at='2099-01-01T00:00:00Z'");
  const result=await store.syncLocationEvidence({forceReplay:true});
  expect(result.synced).toBe(false);
  expect(result).toMatchObject({outcome:"backoff",remainingPendingEvidence:1});
 });
 it("settles only acknowledged evidence and never retries the same remainder in its forced pass",async()=>{
  await seed(2);
  mocks.fetch.mockImplementation(async(url:string,init:RequestInit)=>{const b=JSON.parse(init.body as string);return {ok:true,status:200,json:async()=>url.endsWith("/replay")?replay():{ok:true,acknowledgedEvidenceIds:[b.evidence[0].clientEvidenceId],replayVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,rolloutMode:"v2_shadow",warnings:["semantic_replay_deferred"]}};});
  const result=await store.syncLocationEvidence({forceReplay:true,forceUploadRetry:true} as never);
  expect(mocks.fetch.mock.calls.filter(([url])=>url.endsWith("/evidence"))).toHaveLength(1);
  expect(result).toMatchObject({synced:false,remainingPendingEvidence:1});
  expect(db.prepare("select count(*) as n from location_evidence_journal where upload_state='acknowledged'").get()!.n).toBe(1);
 });
});

describe("Location reliability diagnostics on real SQLite",()=>{
 const failure=()=>new Response(JSON.stringify({code:"location_processing_busy",reason:"operation_timeout",phase:"effect",locationStage:"lineage",sqlState:"57014",retryAfterMs:5000,rawPayload:{latitude:51,token:"secret"}}),{status:503,headers:{"X-Dayframe-Request-Id":"01234567-89ab-4cde-8123-456789abcdef","X-Dayframe-Duration-Ms":"7000"}});
 it("keeps replay failure visible with an empty upload queue; upload success only clears upload",async()=>{
  await seed();mocks.fetch.mockResolvedValue(failure());await store.syncLocationEvidence({forceReplay:true});
  let diagnostics=await store.getLocationStoreDiagnostics();
  expect(diagnostics.uploadAttempt).toMatchObject({outcome:"failed",details:{httpStatus:503,locationStage:"lineage",durationMs:7000}});
  mocks.fetch.mockImplementation(async(url:string,init:RequestInit)=>url.endsWith("/replay")?failure():new Response(JSON.stringify({ok:true,acknowledgedEvidenceIds:JSON.parse(init.body as string).evidence.map((e:{clientEvidenceId:string})=>e.clientEvidenceId)})));
  await store.syncLocationEvidence({forceUploadRetry:true,forceReplay:true});
  diagnostics=await store.getLocationStoreDiagnostics();
  expect(diagnostics).toMatchObject({pendingEvidenceCount:0,uploadAttempt:{outcome:"success"},replayAttempt:{outcome:"failed",details:{endpoint:"replay",httpStatus:503,requestId:"01234567-89ab-4cde-8123-456789abcdef"}}});
  expect(JSON.stringify(diagnostics)).not.toContain("secret");
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify(replay())));
  await store.syncLocationEvidence({forceReplay:true});
  expect(await store.getLocationStoreDiagnostics()).toMatchObject({uploadAttempt:{outcome:"success"},replayAttempt:{outcome:"success"},lastServerReplayError:null});
 });
 it("does not persist auth, cancellation or stale responses as endpoint failures",async()=>{
  await seed();mocks.fetch.mockResolvedValue(new Response("{}",{status:401}));
  await store.syncLocationEvidence({forceReplay:true});
  expect((await store.getLocationStoreDiagnostics()).uploadAttempt).toBeNull();
  mocks.fetch.mockImplementation(async()=>{mocks.current.mockReturnValue(false);return failure();});
  await store.syncLocationEvidence({forceUploadRetry:true});mocks.current.mockReturnValue(true);
  expect((await store.getLocationStoreDiagnostics()).uploadAttempt).toBeNull();
  const abort=new AbortController();mocks.fetch.mockImplementation(async()=>{abort.abort();return failure();});
  await store.syncLocationEvidence({forceUploadRetry:true,signal:abort.signal});
  expect((await store.getLocationStoreDiagnostics()).uploadAttempt).toBeNull();
 });
 it("ignores another backend's or legacy diagnostics and clears records at logout",async()=>{
  await seed();mocks.fetch.mockResolvedValue(failure());await store.syncLocationEvidence();
  const key=`sync_diagnostics:${owner.workspaceId}:${owner.userId}`;
  const value=JSON.parse(db.prepare("select value from location_store_metadata where key=?").get(key)!.value as string);
  value.diagnosticBinding.backend="https://another.invalid";
  db.prepare("update location_store_metadata set value=? where key=?").run(JSON.stringify(value),key);
  expect((await store.getLocationStoreDiagnostics()).uploadAttempt).toBeNull();
  await store.clearActiveLocationAccountData();
  expect(db.prepare("select value from location_store_metadata where key=?").get(key)).toBeUndefined();
 });
 it("diagnostic persistence failure does not redeliver acknowledged evidence or poison the queue",async()=>{
  await seed();db.exec(`create trigger fail_diagnostics before insert on location_store_metadata when NEW.key like 'sync_diagnostics:%' begin select raise(FAIL,'synthetic diagnostic failure'); end`);
  const first=await store.syncLocationEvidence({forceReplay:true});
  expect(first.remainingPendingEvidence).toBe(0);
  db.exec("drop trigger fail_diagnostics");await store.syncLocationEvidence({forceReplay:true});
  expect(mocks.fetch.mock.calls.filter(([url])=>url.endsWith("/evidence"))).toHaveLength(1);
  expect((await store.getLocationStoreDiagnostics()).replayAttempt?.outcome).toBe("success");
 });
 it.each(["null", "[]", "\"legacy text\"", "{bad"])("ignores malformed diagnostic metadata (%s)",async(raw)=>{
  const key=`sync_diagnostics:${owner.workspaceId}:${owner.userId}`;
  db.prepare("insert into location_store_metadata(key,value,updated_at) values(?,?,?)").run(key,raw,new Date().toISOString());
  expect((await store.getLocationStoreDiagnostics()).uploadAttempt).toBeNull();
  await store.syncLocationEvidence({forceReplay:true});
  expect((await store.getLocationStoreDiagnostics()).replayAttempt?.outcome).toBe("success");
 });
 it("retains last success across an endpoint failure and clears it on owner replacement",async()=>{
  await store.syncLocationEvidence({forceReplay:true});
  const success=(await store.getLocationStoreDiagnostics()).replayAttempt!;
  expect(success.lastSuccessAt).toBe(success.completedAt);
  mocks.fetch.mockResolvedValue(failure());await store.syncLocationEvidence({forceReplay:true});
  expect((await store.getLocationStoreDiagnostics()).replayAttempt).toMatchObject({outcome:"failed",lastSuccessAt:success.completedAt});
  mocks.owner={...owner,userId:"another-owner"};
  await store.configureLocationAccount({...owner,userId:"another-owner",deviceId:"ios-synthetic",timeZone:"Europe/London",savedPlaces:[],acceptedLearnedPlaces:[]});
  expect((await store.getLocationStoreDiagnostics()).replayAttempt).toBeNull();
 });
 it("preserves request identity and the existing backoff despite a shorter diagnostic retry hint",async()=>{
  await seed();const before=db.prepare("select client_batch_id,body_json from location_upload_outbox").get();
  mocks.fetch.mockResolvedValue(failure());await store.syncLocationEvidence();
  const after=db.prepare("select client_batch_id,body_json,next_attempt_at from location_upload_outbox").get()!;
  expect(after).toMatchObject(before!);expect(Date.parse(after.next_attempt_at as string)-Date.now()).toBeGreaterThan(20_000);
 });
 it("seven batches settle across finite maximum-five passes without changing IDs",async()=>{
  for(let i=0;i<7;i++){
   const count=i===6?41:44;
   await persistEvidence(Array.from({length:count},(_,j)=>({clientEvidenceId:`backlog-${i}-${j}`,deviceId:"ios-synthetic",algorithmVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,kind:"provider_status" as const,occurredAt:new Date().toISOString(),receivedAt:new Date().toISOString(),timeZone:"Europe/London",metadata:{}})));
   await store.prepareLocationUploadBatch(owner, {excludeBatchIds: db.prepare("select client_batch_id from location_upload_outbox").all().map(row=>row.client_batch_id as string)});
  }
  const identities=db.prepare("select client_batch_id,body_json from location_upload_outbox order by client_batch_id").all();
  const first=await store.syncLocationEvidence({forceReplay:true});expect(first.remainingPendingEvidence).toBeGreaterThan(0);
  expect(mocks.fetch.mock.calls.filter(([url])=>url.endsWith("/evidence"))).toHaveLength(5);
  const second=await store.syncLocationEvidence({forceReplay:true});expect(second.remainingPendingEvidence).toBe(0);
  expect(db.prepare("select client_batch_id,body_json from location_upload_outbox order by client_batch_id").all()).toEqual(identities);
  expect((await store.getLocationStoreDiagnostics()).acknowledgedEvidenceCount).toBe(305);
 });
});

describe("complete saved-place snapshot replay", () => {
 it.each([
  ["corroborated Visit", {}],
  ["arrival-conflict fallback", { includeVisit: false }]
 ] as const)("keeps the %s local replay in parity with the shared engine", async (_label, options) => {
  const { runLocationEngine } = await import("@dayframe/shared");
  const { savedPlaceArrivalBoundaryFixture } = await import("../../../../../packages/shared/src/location/savedPlaceArrivalBoundaryFixture");
  const fixture = savedPlaceArrivalBoundaryFixture(options);
  await store.configureLocationAccount({
   ...owner,
   deviceId: fixture.evidence[0].deviceId,
   timeZone: "Europe/London",
   savedPlaces: fixture.savedPlaces,
   acceptedLearnedPlaces: []
  }, "v2_review", true);
  await persistEvidence(fixture.evidence);
  await store.prepareLocationUploadBatch(owner);
  const journal = db.prepare("select * from location_evidence_journal order by client_evidence_id").all();
  const uploads = db.prepare("select * from location_upload_outbox order by client_batch_id").all();

  await store.processPendingLocationEvidence(fixture.processingAt);

  const current = db
   .prepare("select segment_json from location_segment_snapshot where account_key=(select account_key from location_account_context)")
   .all()
   .map((row) => JSON.parse(row.segment_json as string));
  current.sort((left, right) =>
   Date.parse(left.startedAt) - Date.parse(right.startedAt) || left.kind.localeCompare(right.kind)
  );
  expect(current).toEqual(runLocationEngine(fixture).segmentUpserts);
  expect(db.prepare("select * from location_evidence_journal order by client_evidence_id").all()).toEqual(journal);
  expect(db.prepare("select * from location_upload_outbox order by client_batch_id").all()).toEqual(uploads);
  expect(db.prepare("select count(*) as n from location_segment_snapshot where account_key='other-account'").get()!.n).toBe(0);
 });

 it("replaces obsolete account snapshots with identical shared output, including empty output", async () => {
  const { incident, place } = await import("../../../../../packages/shared/src/location/savedPlaceQualityFixture");
  const { runLocationEngine } = await import("@dayframe/shared");
  const fixture = incident();
  await store.configureLocationAccount({ ...owner, deviceId: fixture.evidence[0].deviceId, timeZone: "Europe/London", savedPlaces: [place], acceptedLearnedPlaces: [] }, "v2_shadow", true);
  await persistEvidence(fixture.evidence);
  const key = db.prepare("select account_key from location_account_context").get()!.account_key as string;
  db.prepare("insert into location_segment_snapshot values(?,?,?,?)").run(key,"obsolete","{}",fixture.processingAt);
  db.prepare("insert into location_segment_snapshot values(?,?,?,?)").run("other-account","other","{}",fixture.processingAt);
  const journal = db.prepare("select * from location_evidence_journal order by client_evidence_id").all();
  const uploads = db.prepare("select * from location_upload_outbox order by client_batch_id").all();
  await store.processPendingLocationEvidence(fixture.processingAt);
  const current = db.prepare("select segment_json from location_segment_snapshot where account_key=?").all(key).map(r=>JSON.parse(r.segment_json as string));
  expect(current).toEqual(runLocationEngine(fixture).segmentUpserts);
  expect(db.prepare("select * from location_evidence_journal order by client_evidence_id").all()).toEqual(journal);
  expect(db.prepare("select * from location_upload_outbox order by client_batch_id").all()).toEqual(uploads);
  expect(db.prepare("select count(*) n from location_segment_snapshot where account_key='other-account'").get()!.n).toBe(1);
  // A synthetic empty complete journal is different from a partial upload response.
  db.prepare("delete from location_evidence_journal where account_key=?").run(key);
  await store.processPendingLocationEvidence(fixture.processingAt);
  expect(db.prepare("select count(*) n from location_segment_snapshot where account_key=?").get(key)!.n).toBe(0);
  expect(db.prepare("select count(*) n from location_segment_snapshot where account_key='other-account'").get()!.n).toBe(1);
 });
 it("replays the local journal on demand and at most every ten minutes, never after each stored sample (13 Oct)", async () => {
  vi.useFakeTimers({toFake:["Date"]});
  const start=Date.parse("2026-10-13T12:00:00Z");vi.setSystemTime(start);
  const sample=(id:string,at:number)=>({clientEvidenceId:id,deviceId:"ios-synthetic",algorithmVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
   kind:"significant_change" as const,occurredAt:new Date(at).toISOString(),receivedAt:new Date(at).toISOString(),timeZone:"Europe/London",latitude:51.5,longitude:-0.1,horizontalAccuracyMeters:10,metadata:{}});
  await persistEvidence([sample("journal-1",start-60_000)]);
  // Storing a sample did not re-run the engine over the journal.
  expect(db.prepare("select count(*) n from location_engine_state").get()!.n).toBe(0);
  expect((await store.getLocationStoreDiagnostics()).lastLocalReplayAt).toBeNull();
  await store.refreshLocalJournalReplayIfDue(start);
  let diagnostics=await store.getLocationStoreDiagnostics();
  expect(diagnostics).toMatchObject({lastLocalReplayAt:new Date(start).toISOString(),lastLocalReplayInputCount:1});
  expect(diagnostics.lastLocalReplayComputeMs).toBeGreaterThanOrEqual(0);
  // Five minutes on, with a new sample: not due, so nothing re-runs.
  vi.setSystemTime(start+5*60_000);
  await persistEvidence([sample("journal-2",start+4*60_000)]);
  await store.refreshLocalJournalReplayIfDue(start+5*60_000);
  diagnostics=await store.getLocationStoreDiagnostics();
  expect(diagnostics).toMatchObject({lastLocalReplayAt:new Date(start).toISOString(),lastLocalReplayInputCount:1});
  // Ten minutes after the last run it is due again and reads both rows.
  await store.refreshLocalJournalReplayIfDue(start+10*60_000);
  diagnostics=await store.getLocationStoreDiagnostics();
  expect(diagnostics).toMatchObject({lastLocalReplayAt:new Date(start+10*60_000).toISOString(),lastLocalReplayInputCount:2});
  // An explicit replay always runs.
  await store.processPendingLocationEvidence(new Date(start+11*60_000).toISOString());
  expect((await store.getLocationStoreDiagnostics()).lastLocalReplayAt).toBe(new Date(start+11*60_000).toISOString());
 });
 it("a failing local journal replay never rejects: it records an error name, keeps the last snapshot and retries at most every ten minutes (stability audit location-4)", async () => {
  vi.useFakeTimers({toFake:["Date"]});
  const start=Date.parse("2026-10-13T12:00:00Z");vi.setSystemTime(start);
  await persistEvidence([{clientEvidenceId:"journal-ok",deviceId:"ios-synthetic",algorithmVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
   kind:"significant_change",occurredAt:new Date(start-60_000).toISOString(),receivedAt:new Date(start-60_000).toISOString(),timeZone:"Europe/London",latitude:51.5,longitude:-0.1,horizontalAccuracyMeters:10,metadata:{}}]);
  await store.refreshLocalJournalReplayIfDue(start);
  const state=db.prepare("select * from location_engine_state").all();
  const key=db.prepare("select account_key from location_account_context").get()!.account_key as string;
  // A stored row a later schema no longer parses (synthetic, already uploaded so sync never reads it).
  db.prepare("insert into location_evidence_journal(client_evidence_id,account_key,occurred_at,expires_at,evidence_json,upload_state,inserted_at) values(?,?,?,?,?,?,?)")
   .run("journal-poison",key,new Date(start).toISOString(),new Date(start+7*86_400_000).toISOString(),JSON.stringify({kind:"not-a-kind"}),"acknowledged",new Date(start).toISOString());
  vi.setSystemTime(start+10*60_000);
  await expect(store.refreshLocalJournalReplayIfDue(start+10*60_000)).resolves.toEqual([]);
  let diagnostics=await store.getLocationStoreDiagnostics();
  expect(diagnostics).toMatchObject({lastLocalReplayAt:new Date(start).toISOString(),lastLocalReplayInputCount:1,
   lastLocalReplayFailedAt:new Date(start+10*60_000).toISOString(),lastLocalReplayError:"ZodError",localReplayFailureCount:1});
  expect(JSON.stringify(diagnostics)).not.toContain("not-a-kind");
  expect(db.prepare("select * from location_engine_state").all()).toEqual(state);
  // A failure is throttled like a run, so a poison row cannot cost the engine on every call.
  await store.refreshLocalJournalReplayIfDue(start+15*60_000);
  expect((await store.getLocationStoreDiagnostics()).localReplayFailureCount).toBe(1);
  await store.refreshLocalJournalReplayIfDue(start+20*60_000);
  expect((await store.getLocationStoreDiagnostics()).localReplayFailureCount).toBe(2);
  // Upload and the server replay are untouched.
  await expect(store.syncLocationEvidence({forceReplay:true})).resolves.toBeTruthy();
  expect(mocks.fetch.mock.calls.some(([url])=>String(url).endsWith("/replay"))).toBe(true);
 });
 it("never takes another backend's replay time as this account's (Codex r1 on #381)", async () => {
  vi.useFakeTimers({toFake:["Date"]});
  const start=Date.parse("2026-10-13T12:00:00Z");vi.setSystemTime(start);
  const key=`sync_diagnostics:${owner.workspaceId}:${owner.userId}`;
  db.prepare("insert into location_store_metadata(key,value,updated_at) values(?,?,?)").run(key,JSON.stringify({
   lastLocalReplayAt:new Date(start-60_000).toISOString(),lastLocalReplayInputCount:99,
   diagnosticBinding:{version:1,backend:"https://another.invalid",account:`${owner.workspaceId}:${owner.userId}`}}),new Date(start).toISOString());
  // A diagnostics write for this backend drops the other backend's fields instead of stamping them as its own.
  await store.syncLocationEvidence({forceReplay:true});
  const stored=JSON.parse(db.prepare("select value from location_store_metadata where key=?").get(key)!.value as string);
  expect(stored.diagnosticBinding.backend).toBe("https://fixture.invalid");
  expect(stored).not.toHaveProperty("lastLocalReplayAt");
  expect(stored).not.toHaveProperty("lastLocalReplayInputCount");
  // So a minute-old replay on another backend does not hold back this account's refresh.
  await store.refreshLocalJournalReplayIfDue(start);
  expect((await store.getLocationStoreDiagnostics()).lastLocalReplayAt).toBe(new Date(start).toISOString());
 });
 it("rolls back pruning and state when replacement fails", async () => {
  await seed();
  const key = db.prepare("select account_key from location_account_context").get()!.account_key as string;
  db.prepare("insert into location_segment_snapshot values(?,?,?,?)").run(key,"obsolete","{}",new Date().toISOString());
  const before = db.prepare("select * from location_segment_snapshot").all();
  const state = db.prepare("select * from location_engine_state").all();
  db.exec("create trigger fail_replay before insert on location_store_metadata when NEW.key = 'last_engine_state' begin select raise(FAIL,'synthetic replay failure'); end");
  await expect(store.processPendingLocationEvidence()).rejects.toThrow();
  expect(db.prepare("select * from location_segment_snapshot").all()).toEqual(before);
  expect(db.prepare("select * from location_engine_state").all()).toEqual(state);
 });
});
describe("Oversized Location uploads", () => {
 const rejectSize = async () => new Response(JSON.stringify({ error: "Location evidence batch is too large." }), { status: 413 });
 const sizes = () => mocks.fetch.mock.calls
  .filter(([url]) => String(url).endsWith("/evidence"))
  .map(([, init]) => JSON.parse(String(init.body)).evidence.length);

 it("retries the same queued evidence in smaller batches, then restores normal sizes", async () => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  await seed(4);
  mocks.fetch.mockImplementationOnce(rejectSize);
  await store.syncLocationEvidence();
  expect(db.prepare("select upload_state from location_evidence_journal").all().map(row => row.upload_state))
   .toEqual(Array(4).fill("pending"));
  await store.syncLocationEvidence();
  expect(sizes()).toEqual([4, 2, 2]);
  expect(db.prepare("select count(*) as total from location_evidence_journal where upload_state = 'acknowledged'").get()?.total).toBe(4);

  vi.setSystemTime(now + 24 * 60 * 60 * 1000);
  await seed(4, "next-day");
  await store.syncLocationEvidence();
  expect(sizes()).toEqual([4, 2, 2, 4]);
 });

 it("does not transfer the smaller batch limit when the account changes", async () => {
  await seed(4);
  mocks.fetch.mockImplementationOnce(rejectSize);
  await store.syncLocationEvidence();
  const other = { ...owner, userId: "91000000-0000-4000-8000-000000000003" };
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  mocks.owner = other;
  expect(await store.configureLocationAccount({ ...other, deviceId: "ios-synthetic", timeZone: "Europe/London", savedPlaces: [], acceptedLearnedPlaces: [] }, "v2_shadow", true)).not.toBeNull();
  vi.setSystemTime(now + 60_000);
  await seed(4, "other", other);
  await store.syncLocationEvidence();
  expect(sizes()).toEqual([4, 4]);
  expect(db.prepare("select count(*) as total from location_evidence_journal where upload_state = 'pending'").get()?.total).toBe(4);
 });

 it("keeps the normal batch limit when only one oversized reading was rejected", async () => {
  await seed();
  mocks.fetch.mockImplementationOnce(rejectSize);
  await store.syncLocationEvidence();
  expect(db.prepare("select upload_state from location_evidence_journal").get()?.upload_state).toBe("rejected");
  await seed(4, "normal");
  await store.syncLocationEvidence();
  expect(sizes()).toEqual([1, 4]);
 });
});

describe("Motion & Fitness upload batches",()=>{
 it("never shares a batch with location readings, so a server refusing motion cannot take them with it",async()=>{
  const at=(i:number)=>new Date(Date.now()-600_000+i*10_000).toISOString();
  await persistEvidence(Array.from({length:6},(_,i)=>i%2===0
   ?{clientEvidenceId:`fix-${i}`,deviceId:"ios-synthetic",algorithmVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,kind:"significant_change" as const,occurredAt:at(i),receivedAt:new Date().toISOString(),timeZone:"Europe/London",latitude:51.5,longitude:-0.1,horizontalAccuracyMeters:10,metadata:{}}
   :{clientEvidenceId:`motion-${i}`,deviceId:"ios-synthetic",algorithmVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,kind:"motion_activity" as const,occurredAt:at(i),receivedAt:new Date().toISOString(),timeZone:"Europe/London",latitude:null,longitude:null,metadata:{motionActivity:"walking" as const,motionConfidence:"high" as const}}));
  // A server without the motion schema refuses any batch that contains it.
  mocks.fetch.mockImplementation(async(url:string,init:RequestInit)=>{
   if(url.endsWith("/replay"))return new Response(JSON.stringify(replay()));
   const body=JSON.parse(String(init.body));
   if(body.evidence.some((e:{kind:string})=>e.kind==="motion_activity"))return new Response(JSON.stringify({error:"Invalid location evidence batch."}),{status:400});
   return new Response(JSON.stringify({ok:true,acknowledgedEvidenceIds:body.evidence.map((e:{clientEvidenceId:string})=>e.clientEvidenceId),rolloutMode:"v2_shadow",warnings:[]}));
  });
  for(let pass=0;pass<4;pass+=1)await store.syncLocationEvidence({forceUploadRetry:true});
  const batches=db.prepare("select body_json from location_upload_outbox").all().map(row=>JSON.parse(String(row.body_json)).evidence.map((e:{kind:string})=>e.kind));
  expect(batches.length).toBeGreaterThanOrEqual(2);
  for(const kinds of batches)expect(new Set(kinds.map((kind:string)=>kind==="motion_activity")).size).toBe(1);
  const states=Object.fromEntries(db.prepare("select client_evidence_id id, upload_state s from location_evidence_journal").all().map(row=>[row.id,row.s]));
  expect(states).toEqual({"fix-0":"acknowledged","fix-2":"acknowledged","fix-4":"acknowledged","motion-1":"rejected","motion-3":"rejected","motion-5":"rejected"});
 });
});
describe("Dashboard reload after a location pass",()=>{
 it("asks the replay for its change count and returns it",async()=>{
  await seed(1);
  mocks.fetch.mockImplementation(async(url:string,init:RequestInit)=>{
   if(url.endsWith("/replay")){
    expect((init.headers as Record<string,string>)["x-dayframe-semantic-change-count"]).toBe("1");
    return new Response(JSON.stringify({...replay(),semanticSegmentCount:3,semanticChangeCount:0}));
   }
   const body=JSON.parse(String(init.body));return new Response(JSON.stringify({ok:true,acknowledgedEvidenceIds:body.evidence.map((e:{clientEvidenceId:string})=>e.clientEvidenceId),replayVersion:LOCATION_ENGINE_V2_CONFIG.algorithmVersion,rolloutMode:"v2_shadow",warnings:[]}));
  });
  const result=await store.syncLocationEvidence({forceReplay:true,forceUploadRetry:true});
  expect(result).toMatchObject({acknowledgedCount:1,replayed:true,semanticSegmentCount:3,semanticChangeCount:0});
  expect(store.locationSyncChangedDashboard(result)).toBe(false);
 });
 it("reloads only for real Review changes, and falls back to the old rule without a count",()=>{
  const changed=store.locationSyncChangedDashboard;
  expect(changed({acknowledgedCount:5,replayed:true,semanticSegmentCount:4,semanticChangeCount:0})).toBe(false);
  expect(changed({acknowledgedCount:0,replayed:true,semanticSegmentCount:4,semanticChangeCount:2})).toBe(true);
  // Older servers send no count; a pass without a replay has none either.
  expect(changed({acknowledgedCount:5,replayed:true,semanticSegmentCount:0})).toBe(true);
  expect(changed({acknowledgedCount:0,replayed:true,semanticSegmentCount:2})).toBe(true);
  expect(changed({acknowledgedCount:3,replayed:false,semanticChangeCount:0})).toBe(true);
  expect(changed({acknowledgedCount:0,replayed:false})).toBe(false);
 });
});
describe("location journal query plans (performance.md: no unbounded journal reads)",()=>{
 const TABLES=/\b(location_evidence_journal|location_upload_outbox)\b/;
 const plan=(sql:string)=>(db.prepare(`explain query plan ${sql}`).all() as Array<{detail:string}>).map(row=>row.detail);
 const scans=(details:string[])=>details.filter(detail=>/^SCAN (location_evidence_journal|location_upload_outbox)\b/.test(detail));
 it("every journal and upload-outbox statement in the store searches an index, never scans the table",async()=>{
  const {readFileSync}=await import("node:fs");
  const source=readFileSync(new URL("./store.ts",import.meta.url),"utf8");
  const statements=[...source.matchAll(/(?:getFirstAsync|getAllAsync|runAsync)(?:<[^(]*?>)?\(\s*(`[^`]*`|"[^"]*")/g)]
   .map(match=>match[1].slice(1,-1)).filter(sql=>TABLES.test(sql));
  const templated=statements.filter(sql=>sql.includes("${"));
  const plain=statements.filter(sql=>!sql.includes("${"));
  // The three templated statements are checked below in their no-exclusion form; a new one must be added there.
  expect(templated).toHaveLength(3);
  expect(plain.length).toBeGreaterThan(15);
  const offenders=plain.flatMap(sql=>{const found=scans(plan(sql));return found.length?[`${sql.replace(/\s+/g," ").slice(0,90)} → ${found.join("; ")}`]:[];});
  expect(offenders).toEqual([]);
 });
 it("the settled upload-body expiry searches its partial index (location-5)",()=>{
  const detail=plan(store.SETTLED_UPLOAD_EXPIRY_SQL.replace("updated_at < ?","updated_at < '2026-01-01T00:00:00Z'").replace("limit ?","limit 50"));
  expect(scans(detail)).toEqual([]);
  expect(detail.join(" ")).toContain("location_upload_outbox_settled_idx");
 });
 it("the templated upload and retention statements search indexes too",()=>{
  const templated=[
   `select account_key, client_batch_id, body_json, attempt_count from location_upload_outbox
     where account_key = ? and state = 'pending' and (?=1 or next_attempt_at is null or next_attempt_at <= ?)
     order by created_at, client_batch_id limit 1`,
   `select evidence_json from location_evidence_journal where account_key = ? and upload_state = 'pending'
     order by occurred_at, client_evidence_id limit ?`,
   `delete from location_evidence_journal where client_evidence_id in (
     select client_evidence_id from location_evidence_journal
     where upload_state in ('acknowledged', 'rejected') and ${store.MOTION_KIND_EXPRESSION} = 1
     order by case upload_state when 'acknowledged' then 0 else 1 end, occurred_at limit ?)`
  ];
  for(const sql of templated)expect(scans(plan(sql))).toEqual([]);
 });
});
describe("Motion & Fitness local retention",()=>{
 it("retention's per-sample queries use indexes instead of scanning the journal",()=>{
  const plan=(sql:string)=>JSON.stringify(db.prepare(`explain query plan ${sql}`).all());
  expect(plan(store.RETENTION_EXPIRY_SQL.replace("?","'2026-01-01T00:00:00Z'"))).toContain("location_evidence_expires_idx");
  for(const motion of [true,false]){
   const detail=plan(store.retentionKindCountSql(motion));
   expect(detail).toContain("COVERING INDEX location_evidence_motion_idx");
   expect(detail).not.toMatch(/"SCAN location_evidence_journal"/);
  }
 });
 it("never lets frequent motion records displace uploaded location evidence",async()=>{
  const key=`${owner.workspaceId}:${owner.userId}`;
  const insert=db.prepare("insert into location_evidence_journal (client_evidence_id, account_key, occurred_at, expires_at, evidence_json, upload_state, inserted_at) values (?, ?, ?, ?, ?, 'acknowledged', ?)");
  const now=Date.now(),expires=new Date(now+86_400_000).toISOString();
  for(let i=0;i<4_900;i+=1)insert.run(`fix-${i}`,key,new Date(now-3_600_000+i).toISOString(),expires,JSON.stringify({kind:"significant_change"}),new Date(now).toISOString());
  for(let i=0;i<600;i+=1)insert.run(`motion-${i}`,key,new Date(now-7_200_000+i).toISOString(),expires,JSON.stringify({kind:"motion_activity"}),new Date(now).toISOString());
  await store.applyLocationRetention();
  const count=(kind:string)=>Number(db.prepare(`select count(*) n from location_evidence_journal where json_extract(evidence_json,'$.kind') = ?`).get(kind)!.n);
  expect(count("significant_change")).toBe(4_900);
  expect(count("motion_activity")).toBe(600);
 });
});
