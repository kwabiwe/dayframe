import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RequestSession } from "./session";

// Run with DAYFRAME_OWNERSHIP_TEST_DATABASE_URL pointing at a disposable local *_test database.
// Synthetic ids, names and times only. What one person's request may name, read or change (review, 30 Dec 2026).
const databaseUrl = process.env.DAYFRAME_OWNERSHIP_TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeWithDatabase = databaseUrl ? describe : describe.skip;
let database: pg.Pool;

type Person = { session: RequestSession; categoryId: string; token: string; sessionId: string };

async function person(name: string, workspaceId: string = randomUUID()): Promise<Person> {
  const { hashSessionToken } = await import("./auth/local");
  const userId = randomUUID();
  const categoryId = randomUUID();
  const token = `token-${userId}`;
  const sessionId = randomUUID();
  await database.query("insert into users (id, email, name) values ($1, $2, $3)", [userId, `${userId}@example.test`, name]);
  await database.query("insert into workspaces (id, name) values ($1, $2) on conflict do nothing", [workspaceId, name]);
  await database.query("insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner')", [workspaceId, userId]);
  await database.query("insert into categories (id, workspace_id, name, color) values ($1, $2, $3, 'blue')", [categoryId, workspaceId, `${name} secret`]);
  await database.query(
    `insert into auth_sessions (id, user_id, workspace_id, token_hash, expires_at) values ($1, $2, $3, $4, now() + interval '1 day')`,
    [sessionId, userId, workspaceId, hashSessionToken(token)]
  );
  return { session: { workspaceId, userId, authMode: "local", scopes: ["app:write"] }, categoryId, token, sessionId };
}

const hour = (value: number) => new Date(Date.UTC(2026, 10, 3, value)).toISOString();

describeWithDatabase("Workspace and session ownership on disposable PostgreSQL", () => {
  let mine: Person;
  let theirs: Person;

  beforeAll(async () => {
    const target = new URL(databaseUrl!);
    if (!["localhost", "127.0.0.1"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
      throw new Error("Ownership tests require a disposable local *_test database.");
    }
    vi.stubEnv("DAYFRAME_AUTH_MODE", "local");
    vi.stubEnv("APNS_BUNDLE_ID", "");
    vi.stubEnv("DAYFRAME_LOCATION_SAVED_PLACES_ONLY", "0");
    database = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    mine = await person("Mine");
    theirs = await person("Theirs");
  });

  afterAll(async () => {
    if (!database) return;
    for (const { session } of [mine, theirs]) {
      await database.query("delete from workspaces where id = $1", [session.workspaceId]);
      await database.query("delete from users where id = $1", [session.userId]);
    }
    await database.end();
    const { pool } = await import("./db");
    await pool.end();
    vi.unstubAllEnvs();
  });

  it("refuses another workspace's activity on a place, a project or a row written straight to the database", async () => {
    const { createEntity, createPlace, TimeEntryValidationError, updatePlace } = await import("./event-service");
    const place = { name: "Desk", latitude: 1, longitude: 1, radiusMeters: 100 };
    await expect(createPlace({ ...place, defaultCategoryId: theirs.categoryId }, mine.session)).rejects.toThrow(TimeEntryValidationError);
    await expect(createEntity("project", { name: "P", categoryId: theirs.categoryId }, mine.session)).rejects.toThrow(TimeEntryValidationError);
    const saved = await createPlace({ ...place, defaultCategoryId: mine.categoryId }, mine.session);
    expect(saved.defaultCategoryName).toBe("Mine secret");
    await expect(updatePlace(saved.id, { defaultCategoryId: theirs.categoryId }, mine.session)).rejects.toThrow(TimeEntryValidationError);

    const insert = (categoryId: string) => database.query(
      "insert into time_entries (workspace_id, user_id, category_id, started_at, stopped_at) values ($1, $2, $3, $4, $5) returning id",
      [mine.session.workspaceId, mine.session.userId, categoryId, hour(1), hour(2)]
    );
    await expect(insert(theirs.categoryId)).rejects.toMatchObject({ code: "23503" });
    const { rows: [row] } = await insert(mine.categoryId);
    await expect(database.query("update time_entries set category_id = $1 where id = $2", [theirs.categoryId, row.id]))
      .rejects.toMatchObject({ code: "23503" });
    // Deleting an activity still clears it from its blocks.
    const { rows: [gone] } = await database.query("insert into categories (workspace_id, name, color) values ($1, 'Gone', 'red') returning id", [mine.session.workspaceId]);
    await database.query("update time_entries set category_id = $1 where id = $2", [gone.id, row.id]);
    await database.query("delete from categories where id = $1", [gone.id]);
    expect((await database.query("select category_id from time_entries where id = $1", [row.id])).rows[0].category_id).toBeNull();
  });

  it("saves a retried manual block once, and refuses a changed one", async () => {
    const { createManualEntry, ManualEntryAlreadySavedError } = await import("./event-service");
    const input = { categoryId: mine.categoryId, description: "Read", startedAt: hour(3), stoppedAt: hour(4), tagNames: ["deep"] };
    const command: string = `web-manual-${randomUUID()}`;
    const results = await Promise.all([1, 2, 3].map(() => createManualEntry(input, mine.session, command)));
    expect(new Set(results.map(({ id }) => id)).size).toBe(1);
    expect(results.filter(({ replayed }) => !replayed)).toHaveLength(1);
    await expect(createManualEntry({ ...input, stoppedAt: hour(5) }, mine.session, command)).rejects.toThrow(ManualEntryAlreadySavedError);
    // A second block on purpose, and another person's same command, are their own.
    expect((await createManualEntry(input, mine.session, `web-manual-${randomUUID()}`)).id).not.toBe(results[0].id);
    expect((await createManualEntry({ ...input, categoryId: theirs.categoryId }, theirs.session, command)).replayed).toBe(false);
  });

  it("renames a tag without touching what another member wrote", async () => {
    const { renameTag, createTag } = await import("./tag-service");
    const member = await person("Member", mine.session.workspaceId);
    const tag = await createTag({ name: "focus" }, mine.session);
    const write = async (owner: Person) => {
      const { rows: [entry] } = await database.query(
        "insert into time_entries (workspace_id, user_id, description, started_at, stopped_at) values ($1, $2, 'Plan #focus', $3, $4) returning id",
        [owner.session.workspaceId, owner.session.userId, hour(6), hour(7)]
      );
      await database.query("insert into time_entry_tags (workspace_id, time_entry_id, tag_id) values ($1, $2, $3)", [owner.session.workspaceId, entry.id, tag.id]);
      return entry.id as string;
    };
    const [own, other] = [await write(mine), await write(member)];
    await renameTag(tag.id, { name: "attention" }, mine.session);
    const { rows } = await database.query("select id, description from time_entries where id = any($1::uuid[])", [[own, other]]);
    expect(Object.fromEntries(rows.map((row) => [row.id, row.description]))).toEqual({ [own]: "Plan #attention", [other]: "Plan #focus" });
    await database.query("delete from users where id = $1", [member.session.userId]);
  });

  it("leaves one running block when a split meets a Start", async () => {
    vi.stubEnv("DAYFRAME_TIMER_TRIP_CHECKS", "0");
    const { processActivityEvent, splitActiveEntry } = await import("./event-service");
    const start = (minutesAgo: number) => {
      const startedAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      return processActivityEvent({
        source: "mobile_app", type: "timer_start", occurredAt: startedAt, categoryId: mine.categoryId,
        clientEventId: `mobile-start-${randomUUID()}`, rawPayload: { origin: "mobile_timer", startedAt }
      }, mine.session);
    };
    for (let round = 0; round < 5; round += 1) {
      await start(30 - round * 5);
      await Promise.allSettled([splitActiveEntry(mine.session), start(28 - round * 5)]);
      const { rows } = await database.query(
        "select count(*)::int as running from time_entries where workspace_id = $1 and user_id = $2 and stopped_at is null",
        [mine.session.workspaceId, mine.session.userId]
      );
      expect(rows[0].running).toBe(1);
    }
  });

  it("ends a Live Activity's Stop and updates at sign-out, but still sends its End", async () => {
    const { notifyLiveActivities, registerLiveActivity, resolveLiveActivityControlSession } = await import("./live-activity-push");
    const { revokeLocalSession } = await import("./auth/local");
    const { rows: [entry] } = await database.query(
      `insert into time_entries (workspace_id, user_id, source, description, started_at)
       values ($1, $2, 'manual_app', 'Live', now() - interval '5 minutes') returning id`,
      [theirs.session.workspaceId, theirs.session.userId]
    );
    const registration = {
      token: randomUUID().replaceAll("-", ""), activityId: "activity-live", activeEntryId: entry.id as string, environment: "development" as const
    };
    await expect(registerLiveActivity(theirs.session, registration, "not-a-session")).rejects.toThrow();
    await registerLiveActivity(theirs.session, registration, theirs.token);
    const control = () => resolveLiveActivityControlSession({
      token: registration.token, activityId: registration.activityId, entryId: registration.activeEntryId
    });
    const event = async () => (await database.query(
      "select o.event from live_activity_delivery_outbox o join live_activity_push_tokens t on t.id = o.token_id where t.token = $1", [registration.token]
    )).rows[0]?.event;
    await notifyLiveActivities(theirs.session);
    expect(await control()).toMatchObject({ userId: theirs.session.userId });
    expect(await event()).toBe("update");

    await revokeLocalSession(theirs.token);
    await expect(control()).rejects.toThrow();
    await notifyLiveActivities(theirs.session);
    expect(await event()).toBe("end");
  });

  it("does not bring cleared location readings back from a late upload", async () => {
    const { ingestLocationEvidence } = await import("./location/location-ingest-service");
    await database.query(
      `insert into dayframe_sync.location_evidence_purges (workspace_id, user_id, purged_at) values ($1, $2, now() - interval '10 minutes')`,
      [mine.session.workspaceId, mine.session.userId]
    );
    const reading = (minutesAgo: number) => {
      const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      return { clientEvidenceId: `reading-${minutesAgo}`, kind: "standard_location", occurredAt: at, receivedAt: at,
        latitude: 1, longitude: 1, horizontalAccuracyMeters: 10 };
    };
    const { LOCATION_ENGINE_V2_CONFIG } = await import("@dayframe/shared");
    const batchOf = (evidence: ReturnType<typeof reading>[], historyMarker?: string) => ({
      clientBatchId: `batch-${randomUUID()}`, deviceId: "qa-device", algorithmVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion,
      timeZone: "Europe/London", rolloutMode: "v2_shadow", historyMarker, evidence
    });
    const stored = async () => (await database.query(
      "select client_evidence_id from location_evidence where workspace_id = $1", [mine.session.workspaceId])).rows.map((row) => row.client_evidence_id);
    // A phone that has not heard of the clearing sent readings from before it, whatever their times say.
    const unaware = await ingestLocationEvidence(batchOf([{ ...reading(-1), clientEvidenceId: "reading-unaware" }]), mine.session);
    expect(unaware.acknowledgedEvidenceIds).toEqual(["reading-unaware"]);
    expect(unaware.historyMarker).toEqual(expect.any(String));
    expect(await stored()).toEqual([]);

    const result = await ingestLocationEvidence(batchOf([reading(20), reading(5)], unaware.historyMarker), mine.session);
    // The phone removed its earlier readings when it took the marker: a time before the clearing is a slow clock.
    expect(result.acknowledgedEvidenceIds).toEqual(["reading-20", "reading-5"]);
    expect((await stored()).sort()).toEqual(["reading-20", "reading-5"]);

    // Made before the next clearing by a phone whose clock runs ahead, and sent (or sent again) after it.
    const batch = batchOf([{ ...reading(-1), clientEvidenceId: "reading-ahead" }], unaware.historyMarker);
    await ingestLocationEvidence(batch, mine.session);
    await database.query("delete from location_evidence where workspace_id = $1", [mine.session.workspaceId]);
    await database.query("update dayframe_sync.location_evidence_purges set purged_at = clock_timestamp() where workspace_id = $1", [mine.session.workspaceId]);
    expect((await ingestLocationEvidence(batch, mine.session)).acknowledgedEvidenceIds).toEqual(["reading-ahead"]);
    expect(await stored()).toEqual([]);
  });

  it("ends a removed member's sessions in that workspace", async () => {
    const { inspectLocalSession } = await import("./auth/local");
    const guest = await person("Guest", mine.session.workspaceId);
    expect((await inspectLocalSession(guest.token)).reason).toBe("session_valid");
    await database.query("delete from workspace_members where workspace_id = $1 and user_id = $2", [mine.session.workspaceId, guest.session.userId]);
    expect((await inspectLocalSession(guest.token)).reason).toBe("session_revoked");
    expect((await inspectLocalSession(mine.token)).reason).toBe("session_valid");
    await database.query("delete from users where id = $1", [guest.session.userId]);
  });

  it("gives no session to someone removed while they were signing in", async () => {
    const { createSession, inspectLocalSession } = await import("./auth/local");
    const guest = await person("Late guest", mine.session.workspaceId);
    const owner = [mine.session.workspaceId, guest.session.userId];
    const [removal, signIn] = await Promise.all([database.connect(), database.connect()]);
    try {
      await removal.query("begin");
      await removal.query("delete from workspace_members where workspace_id = $1 and user_id = $2", owner);
      await signIn.query("begin");
      const outcome = createSession(signIn, guest.session.userId, mine.session.workspaceId, null, new Date()).then(() => "signed in", (error) => error.status);
      await removal.query("select pg_sleep(0.2)");
      await removal.query("commit");
      expect(await outcome).toBe(403);
      await signIn.query("rollback");
    } finally {
      removal.release();
      signIn.release();
    }
    // One saved by any other route still opens nothing.
    await database.query("update auth_sessions set revoked_at = null where id = $1", [guest.sessionId]);
    expect((await inspectLocalSession(guest.token)).reason).toBe("session_revoked");
    await database.query("delete from users where id = $1", [guest.session.userId]);
  });

  it("applies a timeline correction only to the device it was made on", async () => {
    const { activeTimelineCorrections } = await import("./location/location-timeline-corrections");
    const save = (deviceId: string | null) => database.query(
      `insert into location_timeline_corrections (workspace_id, user_id, device_id, subject, kind, span_started_at, span_stopped_at, target)
       values ($1, $2, $3, 'place', 'times', $4, $5, $6::jsonb)`,
      [mine.session.workspaceId, mine.session.userId, deviceId, hour(9), hour(10), JSON.stringify({ startedAt: hour(9), stoppedAt: hour(11) })]);
    await save(null);
    await save("other-phone");
    const client = await database.connect();
    try {
      const read = (deviceId: string) => activeTimelineCorrections(client, mine.session, hour(8), hour(12), deviceId);
      expect(await read("this-phone")).toHaveLength(0);
      expect(await read("other-phone")).toHaveLength(1);
    } finally {
      client.release();
    }
  });
});
