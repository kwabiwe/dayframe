import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The route's own pool (used by updatePlace) must point at the disposable database too.
const holder = vi.hoisted(() => {
  if (process.env.DAYFRAME_PLACE_PATCH_TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.DAYFRAME_PLACE_PATCH_TEST_DATABASE_URL;
  }
  return { session: null as unknown };
});

vi.mock("@/lib/ingest-auth", () => ({ resolveRequestSession: vi.fn(async () => holder.session) }));

import { placeCircleKey } from "@dayframe/shared";
import { pool } from "@/lib/db";
import { processActivityEvent } from "@/lib/event-service";
import type { RequestSession } from "@/lib/session";
import { getPlaceVisitStats } from "@/lib/queries";
import { PATCH, POST } from "./route";

// Run with DAYFRAME_PLACE_PATCH_TEST_DATABASE_URL pointing at a disposable local *_test database.
// Drives the real PATCH route → updatePlace → SQL (route.test.ts mocks updatePlace), so it guards
// that a partial PATCH only changes the fields the request actually sent (stability audit server-3).
const databaseUrl = process.env.DAYFRAME_PLACE_PATCH_TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase("place PATCH on disposable PostgreSQL", () => {
  let userId: string;
  let workspaceId: string;
  let placeId: string;
  let categoryId: string;

  beforeAll(() => {
    const target = new URL(databaseUrl!);
    if (!["localhost", "127.0.0.1"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
      throw new Error("Place PATCH integration tests require a disposable local *_test database.");
    }
    if (pool.options.connectionString !== databaseUrl) {
      throw new Error("The app pool is not the disposable test database; run this file in its own worker.");
    }
  });

  beforeEach(async () => {
    userId = randomUUID();
    workspaceId = randomUUID();
    placeId = randomUUID();
    categoryId = randomUUID();
    holder.session = { authMode: "dev", scopes: ["app:read", "app:write"], userId, workspaceId };
    await pool.query("insert into users (id, email, name) values ($1, $2, 'Place PATCH test')", [userId, `place-patch-${userId}@example.test`]);
    await pool.query("insert into workspaces (id, name) values ($1, 'Place PATCH')", [workspaceId]);
    await pool.query("insert into workspace_members (workspace_id, user_id) values ($1, $2)", [workspaceId, userId]);
    await pool.query("insert into categories (id, workspace_id, name, color) values ($1, $2, 'Synthetic category', 'coral')", [categoryId, workspaceId]);
    await pool.query(
      `insert into places (id, workspace_id, name, radius_meters, priority, default_category_id, default_activity_description, logging_enabled, auto_log)
       values ($1, $2, 'Place A', 150, 7, $3, 'Synthetic activity', true, true)`,
      [placeId, workspaceId, categoryId]
    );
  });

  afterEach(async () => {
    await pool.query("delete from workspaces where id = $1", [workspaceId]);
    await pool.query("delete from users where id = $1", [userId]);
  });

  afterAll(async () => {
    await pool.end();
  });

  function patchPlace(body: Record<string, unknown>) {
    return PATCH(new Request("http://localhost/api/places", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: placeId, ...body })
    }));
  }

  async function patch(body: Record<string, unknown>) {
    return (await patchPlace(body)).status;
  }

  async function storedPlace() {
    const result = await pool.query(
      `select name,
              radius_meters as "radiusMeters",
              priority,
              default_category_id as "defaultCategoryId",
              default_activity_description as "defaultActivityDescription",
              logging_enabled as "loggingEnabled",
              auto_log as "autoLog"
         from places where id = $1`,
      [placeId]
    );
    return result.rows[0];
  }

  it.each([
    [{}, true],
    [{ autoLog: false }, false],
    [{ loggingEnabled: false, autoLog: true }, false]
  ])("defaults new places to automatic logging and respects opt-outs (%j)", async (input, autoLog) => {
    const response = await POST(new Request("http://localhost/api/places", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "New saved place", ...input })
    }));
    expect(response.status).toBe(201);
    const { place } = await response.json();
    expect(place.autoLog).toBe(autoLog);
  });

  it("keeps explicit visit consent separate from the old default-on setting", async () => {
    await pool.query("update places set auto_log = false where id = $1", [placeId]);
    const baseline = await (await patchPlace({ name: "Renamed" })).json();
    expect(baseline.place).toMatchObject({ loggingEnabled: true, visitCaptureOptIn: false });

    const enabled = await (await patchPlace({ visitCaptureOptIn: true })).json();
    expect(enabled.place).toMatchObject({ loggingEnabled: true, autoLog: false, visitCaptureOptIn: true });

    const legacyUpdate = await (await patchPlace({ name: "Still opted in" })).json();
    expect(legacyUpdate.place.visitCaptureOptIn).toBe(true);
    expect(await patch({ loggingEnabled: false })).toBe(200);
    const legacyEnable = await (await patchPlace({ loggingEnabled: true })).json();
    expect(legacyEnable.place).toMatchObject({ loggingEnabled: true, visitCaptureOptIn: false });
  });

  it("logs saved-place visits with a running timer and preserves prior decisions and opt-outs", async () => {
    const now = Date.now();
    const visit = (endMinutesAgo: number, confirmedInside = true, dwellMinutes = 20) => ({
      type: "geofence_exit",
      source: "geofence_specific",
      placeId,
      occurredAt: new Date(now - endMinutesAgo * 60_000),
      clientEventId: randomUUID(),
      rawPayload: {
        evidenceKind: "saved_place_visit",
        startedAt: new Date(now - (endMinutesAgo + dwellMinutes) * 60_000).toISOString(),
        stoppedAt: new Date(now - endMinutesAgo * 60_000).toISOString(),
        confirmedInside,
        radiusMeters: 150
      }
    });
    const session = holder.session as RequestSession;
    const first = visit(60);
    const saved = await processActivityEvent(first, session);
    expect(saved.timeEntryId).toBeDefined();
    const repeat = await processActivityEvent(first, session);
    expect(repeat).toMatchObject({ duplicate: true, timeEntryId: saved.timeEntryId });

    const otherTime = visit(90, true, 3);
    const { rows: [timer] } = await pool.query(
      `insert into time_entries(workspace_id,user_id,source,started_at)
       values($1,$2,'manual_app',$3) returning id`,
      [workspaceId, userId, otherTime.rawPayload.startedAt]
    );
    const overlap = await processActivityEvent(otherTime, session);
    expect(overlap.reviewItemId).toBeUndefined();
    expect(overlap.timeEntryId).toBeDefined();
    expect((await pool.query("select stopped_at from time_entries where id = $1", [timer.id])).rows[0].stopped_at).toBeNull();

    const historical = visit(145);
    await pool.query(
      `insert into activity_events (workspace_id,user_id,source,event_type,occurred_at,confidence,review_status,suggested_place_id,raw_payload)
       values($1,$2,'location_learning','geofence_exit',$3,'medium_high','confirmed',$4,$5::jsonb)`,
      [workspaceId, userId, historical.rawPayload.startedAt, placeId, JSON.stringify({
        semanticDisposition: "auto_logged", stoppedAt: historical.rawPayload.stoppedAt
      })]
    );
    const priorDecision = await processActivityEvent(historical, session);
    expect(priorDecision.timeEntryId).toBeUndefined();
    expect(priorDecision.reviewItemId).toBeUndefined();
    expect(priorDecision.candidate.action).toBe("record_only");

    const withBoundaries = await processActivityEvent(visit(15, false), session);
    expect(withBoundaries.reviewItemId).toBeUndefined();
    expect(withBoundaries.timeEntryId).toBeDefined();

    // The place as it is now logs; the same visit made at the circle it had before being moved is asked.
    const { rows: [circle] } = await pool.query('select latitude, longitude, radius_meters as "radiusMeters" from places where id = $1', [placeId]);
    const here = visit(600), movedSince = visit(700);
    const loggedHere = await processActivityEvent({ ...here, rawPayload: { ...here.rawPayload, placeCircle: placeCircleKey(circle) } }, session);
    expect(loggedHere.timeEntryId).toBeDefined();
    const askedMoved = await processActivityEvent({ ...movedSince, rawPayload: { ...movedSince.rawPayload,
      placeCircle: placeCircleKey({ ...circle, latitude: 10 }) } }, session);
    expect(askedMoved.timeEntryId).toBeUndefined();
    expect(askedMoved.reviewItemId).toBeDefined();

    const unsure = visit(200);
    const asked = await processActivityEvent({ ...unsure, rawPayload: { ...unsure.rawPayload, uncertain: "competing_place" } }, session);
    expect(asked.reviewItemId).toBeDefined();
    expect(asked.timeEntryId).toBeUndefined();

    const driveBy = await processActivityEvent(visit(3, true, 1), session);
    expect(driveBy.reviewItemId).toBeUndefined();
    expect(driveBy.timeEntryId).toBeUndefined();
    const shortWithoutFix = await processActivityEvent(visit(8, false, 3), session);
    expect(shortWithoutFix.reviewItemId).toBeUndefined();
    expect(shortWithoutFix.timeEntryId).toBeUndefined();

    // Resized or archived while the visit waited on the phone: it happened, so it is asked, never dropped.
    const resized = visit(230);
    const late = await processActivityEvent({ ...resized, rawPayload: { ...resized.rawPayload, radiusMeters: 120 } }, session);
    expect(late.reviewItemId).toBeDefined();
    expect(late.timeEntryId).toBeUndefined();
    const short = visit(340, true, 3);
    const lateShort = await processActivityEvent({ ...short, rawPayload: { ...short.rawPayload, radiusMeters: 120 } }, session);
    expect(lateShort.reviewItemId).toBeDefined();
    await pool.query("update places set archived_at = now() where id = $1", [placeId]);
    const archivedSince = await processActivityEvent(visit(260), session);
    expect(archivedSince.reviewItemId).toBeDefined();
    await pool.query("update places set archived_at = now() - interval '6 hours' where id = $1", [placeId]);
    expect((await processActivityEvent(visit(290), session)).candidate.action).toBe("record_only");
    await pool.query("update places set archived_at = null where id = $1", [placeId]);

    expect(await patch({ visitCaptureOptIn: false })).toBe(200);
    const revoked = await processActivityEvent(visit(120), session);
    expect(revoked.candidate.action).toBe("record_only");
    expect(revoked.reviewItemId).toBeUndefined();
    expect(revoked.timeEntryId).toBeUndefined();
    const stats = await getPlaceVisitStats(session);
    expect(stats).toEqual([expect.objectContaining({ placeId, visitsLast30Days: 9 })]);
  });

  it("a name-only PATCH keeps the place's logging defaults and other fields", async () => {
    expect(await patch({ name: "Place B" })).toBe(200);
    expect(await storedPlace()).toEqual({
      name: "Place B",
      radiusMeters: 150,
      priority: 7,
      defaultCategoryId: categoryId,
      defaultActivityDescription: "Synthetic activity",
      loggingEnabled: true,
      autoLog: true
    });
  });

  it("turning Log automatically off alone keeps the default activity", async () => {
    expect(await patch({ autoLog: false })).toBe(200);
    expect(await storedPlace()).toMatchObject({
      name: "Place A",
      defaultCategoryId: categoryId,
      defaultActivityDescription: "Synthetic activity",
      loggingEnabled: true,
      autoLog: false
    });
  });

  it("an explicit null still clears a default", async () => {
    expect(await patch({ defaultActivityDescription: null })).toBe(200);
    expect(await storedPlace()).toMatchObject({ defaultCategoryId: categoryId, defaultActivityDescription: null, autoLog: true });
  });

  it("turning logging off still clears both defaults and Log automatically", async () => {
    expect(await patch({ loggingEnabled: false })).toBe(200);
    expect(await storedPlace()).toMatchObject({
      defaultCategoryId: null,
      defaultActivityDescription: null,
      loggingEnabled: false,
      autoLog: false
    });
  });

  it("a full save (what both clients send) keeps its values", async () => {
    expect(await patch({
      name: "Place A",
      loggingEnabled: true,
      autoLog: true,
      defaultCategoryId: categoryId,
      defaultActivityDescription: "Synthetic activity"
    })).toBe(200);
    expect(await storedPlace()).toMatchObject({ defaultCategoryId: categoryId, defaultActivityDescription: "Synthetic activity", autoLog: true });
  });
});
