import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import type { RequestSession } from "../session";

// Run with DAYFRAME_CORRECTIONS_TEST_DATABASE_URL pointing at a disposable local *_test database
// (base or ordered schema). Synthetic ids and coordinates only. Location v4 step 11.
const databaseUrl = process.env.DAYFRAME_CORRECTIONS_TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const workspaceId = "66000000-0000-4000-8000-000000000001";
const userId = "66000000-0000-4000-8000-000000000002";
const otherWorkspaceId = "66000000-0000-4000-8000-000000000011";
const homeId = "66000000-0000-4000-8000-000000000101";
const otherPlaceId = "66000000-0000-4000-8000-000000000102";
const session: RequestSession = { workspaceId, userId, authMode: "dev", scopes: ["app:read"] };
const at = (minutes: number) => new Date(Date.parse("2026-10-20T00:00:00.000Z") + minutes * 60_000).toISOString();
let database: pg.Pool | null = null;

const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase("timeline corrections on disposable PostgreSQL (location v4 step 11)", () => {
  beforeAll(async () => {
    const target = new URL(databaseUrl!);
    if (!["localhost", "127.0.0.1"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
      throw new Error("Timeline correction integration tests require a disposable local *_test database.");
    }
    database = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    const db = database;
    await db.query("delete from workspaces where id = any($1::uuid[])", [[workspaceId, otherWorkspaceId]]);
    await db.query("delete from users where id = $1", [userId]);
    await db.query("insert into users (id, email, name) values ($1, 'corrections@example.test', 'C')", [userId]);
    await db.query("insert into workspaces (id, name) values ($1, 'Corrections'), ($2, 'Other')", [workspaceId, otherWorkspaceId]);
    await db.query("insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner')", [workspaceId, userId]);
    await db.query(
      `insert into places (id, workspace_id, name, latitude, longitude, radius_meters) values ($1, $2, 'Home', 10, 20, 100), ($3, $4, 'Elsewhere', 11, 21, 100)`,
      [homeId, workspaceId, otherPlaceId, otherWorkspaceId]);
    const stay = async (segmentId: string, start: number, stop: number | null) => (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, $3, 'device-1', 'finalised', $4, $5, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography, '{"placeMatchKind":"unknown"}'::jsonb)
       returning id`,
      [workspaceId, userId, segmentId, at(start), stop == null ? null : at(stop)])).rows[0].id;
    const first = await stay("seg-a", 0, 480);
    const second = await stay("seg-b", 520, 700);
    const third = await stay("seg-c", 760, null);
    const trip = async (segmentId: string, start: number, stop: number, from: string, to: string) => (await db.query<{ id: string }>(
      `insert into commute_segments (workspace_id, user_id, device_id, client_segment_id, algorithm_version, status, started_at, stopped_at,
         from_stay_segment_id, to_stay_segment_id, confidence, metadata)
       values ($1, $2, 'device-1', $3, 'location-v2.0', 'finalised', $4, $5, $6, $7, 'medium', $8::jsonb) returning id`,
      [workspaceId, userId, segmentId, at(start), at(stop), from, to, JSON.stringify({ legs: [
        { startedAt: at(start), stoppedAt: at(start + 10), mode: "walking", confidence: "sure", distanceMeters: 700 },
        { startedAt: at(start + 10), stoppedAt: at(stop), mode: "automotive", confidence: "unsure", runnerUp: "bus", distanceMeters: 9000 }] })])).rows[0].id;
    const firstTrip = await trip("trip-1", 480, 520, first, second);
    const secondTrip = await trip("trip-2", 700, 760, second, third);
    // The second trip's open Review suggestion, and a block made from the first trip.
    const reviewEvent = (await db.query<{ id: string }>(
      `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
       values ($1, $2, 'location_learning', 'commute_detected', $3, 'medium', '{"clientSegmentId":"trip-2"}'::jsonb, 'needs_review') returning id`,
      [workspaceId, userId, at(700)])).rows[0].id;
    await db.query(
      `insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status)
       values ($1, $2, $3, $4, 'commute', 'Trip', 'open')`, [workspaceId, userId, reviewEvent, secondTrip]);
    const blockEvent = (await db.query<{ id: string }>(
      `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload)
       values ($1, $2, 'location_learning', 'commute_detected', $3, 'medium', '{"clientSegmentId":"trip-1"}'::jsonb) returning id`,
      [workspaceId, userId, at(480)])).rows[0].id;
    await db.query(
      `insert into time_entries (workspace_id, user_id, source, started_at, stopped_at, created_from_event_id)
       values ($1, $2, 'location_learning', $3, $4, $5)`, [workspaceId, userId, at(480), at(520), blockEvent]);
    // An open Review suggestion for the first place: its event, no block (Codex r1 on #566).
    const suggestion = (await db.query<{ id: string }>(
      `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
       values ($1, $2, 'location_learning', 'unknown_stay', $3, 'low', '{"clientSegmentId":"seg-a","nameSource":"learned"}'::jsonb, 'needs_review') returning id`,
      [workspaceId, userId, at(0)])).rows[0].id;
    await db.query(`update stay_segments set created_from_event_id = $1 where id = $2`, [suggestion, first]);
    await db.query(
      `insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status)
       values ($1, $2, $3, $4, 'unknown_stay', 'Unknown place', 'open')`, [workspaceId, userId, suggestion, first]);
    expect(firstTrip).toBeTruthy();
  });

  afterAll(async () => {
    if (!database) return;
    await database.query("delete from workspaces where id = any($1::uuid[])", [[workspaceId, otherWorkspaceId]]);
    await database.query("delete from users where id = $1", [userId]);
    await database.end();
    const { pool } = await import("../db");
    await pool.end();
  });

  it("sets a place event-first, marks it as set by you, and a newer correction of it replaces the older", async () => {
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    const first = await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-b", placeId: homeId, learnedPlaceId: null }, session);
    expect(first.correction!).toMatchObject({ subject: "place", kind: "place", spanStartedAt: at(520), spanStoppedAt: at(700),
      target: { placeId: homeId, learnedPlaceId: null } });
    const second = await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-b", placeId: null, learnedPlaceId: null }, session);
    // A late retry of a correction a newer one has replaced gets its own answer back, and undoes nothing (step 12).
    const firstId = "66000000-0000-4000-8000-0000000000c0";
    const receipt = await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-c", placeId: homeId, learnedPlaceId: null, clientCorrectionId: firstId }, session);
    const newer = await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-c", placeId: null, learnedPlaceId: null }, session);
    expect(await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-c", placeId: homeId, learnedPlaceId: null, clientCorrectionId: firstId }, session))
      .toEqual(receipt);
    const active = await database!.query(`select id from location_timeline_corrections where workspace_id = $1 and replaced_at is null and span_started_at = $2`, [workspaceId, at(760)]);
    expect(active.rows.map((row) => row.id)).toEqual([newer.correction!.id]);
    await database!.query(`delete from location_timeline_corrections where id = any($1::uuid[])`, [[receipt.correction!.id, newer.correction!.id]]);
    await database!.query(`update stay_segments set place_id = null, metadata = metadata - 'setByYou' where client_segment_id = 'seg-c' and workspace_id = $1`, [workspaceId]);
    const rows = await database!.query<{ id: string; replacedById: string | null; eventType: string; label: string | null }>(
      `select c.id, c.replaced_by_id as "replacedById", e.event_type as "eventType", e.raw_payload ->> 'itemId' as label
         from location_timeline_corrections c join activity_events e on e.id = c.created_from_event_id
        where c.workspace_id = $1 order by c.created_at, c.id`, [workspaceId]);
    expect(rows.rows).toEqual([
      { id: first.correction!.id, replacedById: second.correction!.id, eventType: "timeline_correction", label: "seg-b" },
      { id: second.correction!.id, replacedById: null, eventType: "timeline_correction", label: "seg-b" }
    ]);
    const stay = await database!.query(`select place_id as "placeId", metadata from stay_segments where client_segment_id = 'seg-b' and workspace_id = $1`, [workspaceId]);
    expect(stay.rows[0]).toMatchObject({ placeId: null, metadata: { placeMatchKind: "unknown", setByYou: true } });
    const { getLocationTimeline } = await import("./location-timeline-service");
    const timeline = await getLocationTimeline(session, { date: "2026-10-20", timeZone: "UTC", now: new Date(at(1_000)) });
    expect(timeline.items.find((item) => item.id === "seg-b")).toMatchObject({ setByYou: true });
    expect(timeline.items.find((item) => item.id === "seg-a")).not.toHaveProperty("setByYou");
  });

  it("reads a timeline item's evidence for its sheet's map by the item, with its open Review item when it has one (step 12)", async () => {
    const { getTimelineItemEvidence } = await import("./location-query-service");
    const place = await getTimelineItemEvidence("seg-a", session, { kind: "place", startedAt: at(0) });
    expect(place).toMatchObject({ itemId: "seg-a", segment: { kind: "stay", startedAt: at(0), stoppedAt: at(480) }, display: { title: "Unknown place" } });
    expect(place.reviewItemId).toEqual(expect.any(String));
    const trip = await getTimelineItemEvidence("trip-2", session, { kind: "trip", startedAt: at(700) });
    // A trip is titled as a trip, never after the place it left (Codex r1 on #599).
    expect(trip).toMatchObject({ itemId: "trip-2", segment: { kind: "commute" }, display: { title: "Trip" } });
    expect(trip.reviewItemId).toEqual(expect.any(String));
    expect((await getTimelineItemEvidence("seg-c", session, { kind: "place", startedAt: at(760) })).reviewItemId).toBeNull();
    await expect(getTimelineItemEvidence("seg-missing", session, { kind: "place", startedAt: at(0) })).rejects.toMatchObject({ status: 404 });
    await expect(getTimelineItemEvidence("seg-a", { ...session, workspaceId: otherWorkspaceId }, { kind: "place", startedAt: at(0) }))
      .rejects.toMatchObject({ status: 404 });
    // Another device's stay with the same client id, on another day: the item's own start picks the right one.
    await database!.query(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, 'seg-a', 'device-2', 'finalised', $3, $4, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography, '{}'::jsonb)`,
      [workspaceId, userId, at(-2_000), at(-1_900)]);
    expect((await getTimelineItemEvidence("seg-a", session, { kind: "place", startedAt: at(0) })).segment.startedAt).toBe(at(0));
    expect((await getTimelineItemEvidence("seg-a", session, { kind: "place", startedAt: at(-2_000) })).segment.startedAt).toBe(at(-2_000));
    await expect(getTimelineItemEvidence("seg-a", session, { kind: "trip", startedAt: at(0) })).rejects.toMatchObject({ status: 404 });
    await database!.query(`delete from stay_segments where workspace_id = $1 and device_id = 'device-2'`, [workspaceId]);
  });

  it("refuses another workspace's place, an item that isn't there, and a trip that already has a block", async () => {
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    await expect(correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-a", placeId: otherPlaceId, learnedPlaceId: null }, session))
      .rejects.toMatchObject({ status: 422 });
    await expect(correctLocationTimeline({ kind: "delete", subject: "trip", itemId: "trip-missing" }, session)).rejects.toMatchObject({ status: 404 });
    await expect(correctLocationTimeline({ kind: "delete", subject: "trip", itemId: "trip-1" }, session)).rejects.toMatchObject({ status: 409 });
    // A leg's mode on a trip that is a block is still the person's to set.
    const leg = await correctLocationTimeline({ kind: "leg_mode", subject: "leg", itemId: "trip-1", legStartedAt: at(480), legStoppedAt: at(490), mode: "running" }, session);
    expect(leg.correction!).toMatchObject({ subject: "leg", kind: "leg_mode", target: { mode: "running" } });
    await expect(correctLocationTimeline({ kind: "times", subject: "place", itemId: "seg-a", startedAt: at(900), stoppedAt: at(950) }, session))
      .rejects.toMatchObject({ status: 422 });
  });

  it("sets a leg's mode, and a place's times", async () => {
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    await correctLocationTimeline({ kind: "leg_mode", subject: "leg", itemId: "trip-2", legStartedAt: at(710), legStoppedAt: at(760), mode: "bus" }, session);
    const trip = await database!.query<{ metadata: { legs: unknown[] } }>(
      `select metadata from commute_segments where client_segment_id = 'trip-2' and workspace_id = $1`, [workspaceId]);
    expect(trip.rows[0].metadata.legs).toEqual([
      { startedAt: at(700), stoppedAt: at(710), mode: "walking", confidence: "sure", distanceMeters: 700 },
      { startedAt: at(710), stoppedAt: at(760), mode: "bus", confidence: "sure", distanceMeters: 9000, setByYou: true }
    ]);
    await expect(correctLocationTimeline({ kind: "leg_mode", subject: "leg", itemId: "trip-2", legStartedAt: at(705), legStoppedAt: at(760), mode: "bus" }, session))
      .rejects.toMatchObject({ status: 404 });
    // The walk set to Bus too: one Bus leg, stored at once (card A; Codex r2 on #590).
    const mergeId = "66000000-0000-4000-8000-0000000000c2";
    const merged = await correctLocationTimeline({ kind: "leg_mode", subject: "leg", itemId: "trip-2", legStartedAt: at(700), legStoppedAt: at(710), mode: "bus", clientCorrectionId: mergeId }, session);
    // Its retry finds the legs already joined, and is answered, not refused (step 12).
    expect(await correctLocationTimeline({ kind: "leg_mode", subject: "leg", itemId: "trip-2", legStartedAt: at(700), legStoppedAt: at(710), mode: "bus", clientCorrectionId: mergeId }, session))
      .toEqual(merged);
    const joined = await database!.query<{ metadata: { legs: unknown[] } }>(
      `select metadata from commute_segments where client_segment_id = 'trip-2' and workspace_id = $1`, [workspaceId]);
    expect(joined.rows[0].metadata.legs).toEqual([
      { startedAt: at(700), stoppedAt: at(760), mode: "bus", confidence: "sure", distanceMeters: 9700, setByYou: true }
    ]);
    await correctLocationTimeline({ kind: "times", subject: "place", itemId: "seg-a", startedAt: at(10), stoppedAt: at(470) }, session);
    const stay = await database!.query(`select started_at as "startedAt", stopped_at as "stoppedAt", metadata from stay_segments where client_segment_id = 'seg-a' and workspace_id = $1`, [workspaceId]);
    expect(stay.rows[0]).toMatchObject({ startedAt: new Date(at(10)), stoppedAt: new Date(at(470)), metadata: { setByYou: true } });
  });

  it("takes a trip that wasn't one off the timeline, with its open Review suggestion", async () => {
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    const clientCorrectionId = "66000000-0000-4000-8000-0000000000c1";
    const deleted = await correctLocationTimeline({ kind: "delete", subject: "trip", itemId: "trip-2", clientCorrectionId }, session);
    // Its reply lost, the app sends it again: the same correction, not a 404 for a trip already gone, and no
    // second event (step 12).
    const again = await correctLocationTimeline({ kind: "delete", subject: "trip", itemId: "trip-2", clientCorrectionId }, session);
    expect(again.correction).toEqual(deleted.correction);
    const events = await database!.query(
      `select count(*)::int as n from activity_events where workspace_id = $1 and client_event_id = $2`,
      [workspaceId, `timeline_correction:${clientCorrectionId}`]);
    expect(events.rows[0].n).toBe(1);
    // An id another event already holds is refused, never written under (Codex r1 on #597).
    const taken = "66000000-0000-4000-8000-0000000000c3";
    await database!.query(
      `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, client_event_id)
       values ($1, $2, 'manual_app', 'timer_start', now(), 'high', '{}'::jsonb, $3)`, [workspaceId, userId, `timeline_correction:${taken}`]);
    await expect(correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-a", placeId: null, learnedPlaceId: null, clientCorrectionId: taken }, session))
      .rejects.toMatchObject({ status: 409 });
    // Without its id, the same request is a new one: the trip is gone.
    await expect(correctLocationTimeline({ kind: "delete", subject: "trip", itemId: "trip-2" }, session)).rejects.toMatchObject({ status: 404 });
    const trip = await database!.query(`select status from commute_segments where client_segment_id = 'trip-2' and workspace_id = $1`, [workspaceId]);
    expect(trip.rows[0].status).toBe("superseded");
    const review = await database!.query(
      `select ri.type, ri.status, ri.ignored_scope as "scope", e.review_status as "eventStatus" from review_items ri join activity_events e on e.id = ri.event_id
        where ri.workspace_id = $1 order by ri.type`, [workspaceId]);
    expect(review.rows).toEqual([{ type: "commute", status: "ignored", scope: "superseded", eventStatus: "ignored" },
      { type: "unknown_stay", status: "open", scope: null, eventStatus: "needs_review" }]);
  });

  it("applies the active corrections to replay's segments, and never stores coordinates", async () => {
    const { withTimelineCorrections } = await import("./location-timeline-corrections");
    const client = await database!.connect();
    try {
      const segments = [
        { kind: "stay", clientSegmentId: "seg-a", startedAt: at(0), stoppedAt: at(480), placeId: null, learnedPlaceId: null, placeMatchKind: "unknown" },
        { kind: "commute", clientSegmentId: "trip-2", startedAt: at(700), stoppedAt: at(760) }
      ] as Parameters<typeof withTimelineCorrections>[2];
      const corrected = await withTimelineCorrections(client, session, segments, at(1_000), "device-1");
      // Another iPhone or iPad was somewhere else at the same time: its day keeps its own places and times.
      expect(await withTimelineCorrections(client, session, segments, at(1_000), "device-2")).toBe(segments);
      expect(corrected.map((segment) => [segment.clientSegmentId, segment.startedAt, segment.stoppedAt, "setByYou" in segment]))
        .toEqual([["seg-a", at(10), at(470), true]]);
      await expect(client.query(
        `insert into location_timeline_corrections (workspace_id, user_id, subject, kind, span_started_at, span_stopped_at, target)
         values ($1, $2, 'place', 'place', $3, $4, '{"latitude": 51}'::jsonb)`, [workspaceId, userId, at(0), at(10)])).rejects.toThrow();
    } finally {
      client.release();
    }
  });
  it("ties a correction to its own item's engine span, never a neighbour's (Codex r1 on #566)", async () => {
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    // The first place (engine span 0–480, corrected earlier) now stretches into the second (520–700).
    await correctLocationTimeline({ kind: "times", subject: "place", itemId: "seg-a", startedAt: at(10), stoppedAt: at(560) }, session);
    const neighbour = await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-b", placeId: homeId, learnedPlaceId: null }, session);
    const own = await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-a", placeId: homeId, learnedPlaceId: null }, session);
    expect(own.correction).toMatchObject({ spanStartedAt: at(0), spanStoppedAt: at(480) });
    const kept = await database!.query(`select replaced_at from location_timeline_corrections where id = $1`, [neighbour.correction!.id]);
    expect(kept.rows[0].replaced_at).toBeNull();
  });
  it("offers the corrected place and times in the open Review suggestion, routes the trip from it, and skips a deleted place on replay (Codex r2 on #566)", async () => {
    const db = database!;
    // The first place's open suggestion now offers Home, from 00:10 to 09:20 (its last corrections).
    const suggestion = await db.query(`select suggested_place_id as "placeId", title, suggested_started_at as "startedAt",
        suggested_stopped_at as "stoppedAt" from review_items where workspace_id = $1 and type = 'unknown_stay'`, [workspaceId]);
    expect(suggestion.rows[0]).toMatchObject({ placeId: homeId, title: "Home", startedAt: new Date(at(10)), stoppedAt: new Date(at(560)) });
    const event = await db.query(`select e.suggested_place_id as "placeId" from activity_events e join review_items ri on ri.event_id = e.id
        where ri.workspace_id = $1 and ri.type = 'unknown_stay'`, [workspaceId]);
    expect(event.rows[0].placeId).toBe(homeId);
    // Its title is now the place's, never a learned name Review could teach back (Codex r5 on #566).
    const source = await db.query(`select e.raw_payload ? 'nameSource' as "hasSource" from activity_events e join review_items ri on ri.event_id = e.id
        where ri.workspace_id = $1 and ri.type = 'unknown_stay'`, [workspaceId]);
    expect(source.rows[0].hasSource).toBe(false);
    // Every title Dayframe offered for it, the outgoing ones too (Codex r6 on #566).
    const titles = await db.query(`select e.raw_payload -> 'reviewSuggestedTitles' as titles from activity_events e
        join review_items ri on ri.event_id = e.id where ri.workspace_id = $1 and ri.type = 'unknown_stay'`, [workspaceId]);
    expect(titles.rows[0].titles).toEqual(expect.arrayContaining(["Unknown place", "Home"]));
    // The person's place, never `manual` (a place you are still at closes when you leave), and the trips either
    // side are named from it at emission, as for Review's own corrections (Codex r3/r4 on #566).
    const kept = await db.query(`select client_segment_id as id, continuity_status as status, metadata ->> 'setByYou' as "setByYou"
        from stay_segments where workspace_id = $1 and client_segment_id in ('seg-a', 'seg-b') order by 1`, [workspaceId]);
    expect(kept.rows.map((row) => [row.id, row.status === "manual", row.setByYou])).toEqual([["seg-a", false, "true"], ["seg-b", false, "true"]]);
    const { withCorrectedStayPlaces } = await import("./location-review-semantic-batch");
    const ids = new Map((await db.query<{ client: string; id: string }>(
      `select client_segment_id as client, id from stay_segments where workspace_id = $1 and client_segment_id in ('seg-a', 'seg-b')`, [workspaceId])).rows
      .map((row) => [row.client, row.id] as const));
    const emitted = await withCorrectedStayPlaces(db, session, [
      { kind: "commute", clientSegmentId: "trip-1", fromStaySegmentId: "seg-a", toStaySegmentId: "seg-b", fromPlaceId: null, toPlaceId: null,
        startedAt: at(480), stoppedAt: at(520) }
    ] as Parameters<typeof withCorrectedStayPlaces>[2], ids);
    expect(emitted.correctedMoves.has("trip-1")).toBe(true);
    // A place set to one with no saved id (here unknown; a learned place likewise) still names the trip (Codex r5 on #566).
    const { correctLocationTimeline: correct } = await import("./location-timeline-corrections");
    await correct({ kind: "place", subject: "place", itemId: "seg-c", placeId: null, learnedPlaceId: null }, session);
    const seg = (await db.query<{ id: string }>(`select id from stay_segments where workspace_id = $1 and client_segment_id = 'seg-c'`, [workspaceId])).rows[0].id;
    const learned = await withCorrectedStayPlaces(db, session, [
      { kind: "commute", clientSegmentId: "trip-c", fromStaySegmentId: "seg-c", toStaySegmentId: "seg-c", fromPlaceId: null, toPlaceId: null,
        startedAt: at(800), stoppedAt: at(820) }
    ] as Parameters<typeof withCorrectedStayPlaces>[2], new Map([["seg-c", seg]]));
    expect(learned.correctedMoves.has("trip-c")).toBe(true);
    // There and back at one corrected place is a round trip, learned places too: with no known turnaround it
    // gets no pattern, never a point-to-point one other outings would share (Codex r6 on #566).
    const { namePatternsFor } = await import("./name-patterns");
    const trip = { kind: "commute", clientSegmentId: "trip-c", fromStaySegmentId: "seg-c", toStaySegmentId: "seg-c", fromPlaceId: null,
      toPlaceId: null, startedAt: at(800), stoppedAt: at(820), evidenceIds: [], travelMode: "walking" } as unknown as Parameters<typeof namePatternsFor>[2][number]["segment"];
    const patterns = await namePatternsFor(db, session, [{ clientEventId: "e-trip-c", segment: trip }], new Map([["seg-c", seg]]), new Map(),
      new Map(), new Set(["trip-c"]));
    expect(patterns.has("e-trip-c")).toBe(false);
    expect(emitted.segments[0]).toMatchObject({ fromPlaceId: homeId, toPlaceId: homeId });

    // A place the person picked, then deleted: replay skips that correction instead of writing a missing place back.
    const { correctLocationTimeline, withTimelineCorrections } = await import("./location-timeline-corrections");
    const gone = "66000000-0000-4000-8000-000000000103";
    await db.query(`insert into places (id, workspace_id, name, latitude, longitude, radius_meters) values ($1, $2, 'Gone', 12, 22, 100)`, [gone, workspaceId]);
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-c", placeId: gone, learnedPlaceId: null }, session);
    await db.query(`update stay_segments set place_id = null where place_id = $1`, [gone]);
    await db.query(`delete from places where id = $1`, [gone]);
    const client = await db.connect();
    try {
      const replayed = await withTimelineCorrections(client, session, [
        { kind: "stay", clientSegmentId: "seg-c", startedAt: at(760), stoppedAt: null, placeId: null, learnedPlaceId: null, placeMatchKind: "unknown" }
      ] as Parameters<typeof withTimelineCorrections>[2], at(1_000), "device-1");
      expect(replayed[0]).toMatchObject({ placeId: null });
    } finally {
      client.release();
    }
  });

  it("offers a learned place's linked saved place in the open suggestion, as replay would (Codex r7 on #566)", async () => {
    const db = database!;
    const learnedId = (await db.query<{ id: string }>(
      `insert into learned_places (workspace_id, user_id, place_id, cluster_key, name, latitude, longitude, status, first_seen_at, last_seen_at)
       values ($1, $2, $3, 'zz-cluster', 'Learned spot', 10, 20, 'accepted', $4, $4) returning id`, [workspaceId, userId, homeId, at(0)])).rows[0].id;
    const stayId = (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, 'seg-d', 'device-1', 'finalised', $3, $4, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography, '{"placeMatchKind":"unknown"}'::jsonb)
       returning id`, [workspaceId, userId, at(1_100), at(1_200)])).rows[0].id;
    const eventId = (await db.query<{ id: string }>(
      `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
       values ($1, $2, 'location_learning', 'unknown_stay', $3, 'low', '{"clientSegmentId":"seg-d"}'::jsonb, 'needs_review') returning id`,
      [workspaceId, userId, at(1_100)])).rows[0].id;
    await db.query(`insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status)
       values ($1, $2, $3, $4, 'unknown_stay', 'Unknown place', 'open')`, [workspaceId, userId, eventId, stayId]);
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-d", placeId: null, learnedPlaceId: learnedId }, session);
    const offered = await db.query(`select ri.suggested_place_id as "placeId", ri.title, e.suggested_place_id as "eventPlaceId"
        from review_items ri join activity_events e on e.id = ri.event_id where ri.location_segment_id = $1`, [stayId]);
    expect(offered.rows[0]).toEqual({ placeId: homeId, title: "Home", eventPlaceId: homeId });

    // The place's own default description names it, as replay does (Codex r8 on #566).
    await db.query(`update places set default_activity_description = 'Chores' where id = $1`, [homeId]);
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-d", placeId: null, learnedPlaceId: learnedId }, session);
    const described = await db.query(`select title from review_items where location_segment_id = $1`, [stayId]);
    expect(described.rows[0].title).toBe("Chores");
    await db.query(`update places set default_activity_description = null where id = $1`, [homeId]);
    // An unlinked learned place goes by its trimmed name, and no place at all by "Unknown place", as replay names them (Codex r9 on #566).
    const unlinked = (await db.query<{ id: string }>(
      `insert into learned_places (workspace_id, user_id, cluster_key, name, latitude, longitude, status, first_seen_at, last_seen_at)
       values ($1, $2, 'zz-cluster-2', '  Corner spot  ', 10, 20, 'accepted', $3, $3) returning id`, [workspaceId, userId, at(0)])).rows[0].id;
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-d", placeId: null, learnedPlaceId: unlinked }, session);
    expect((await db.query(`select title from review_items where location_segment_id = $1`, [stayId])).rows[0].title).toBe("Corner spot");
    await db.query(`update review_items set title = 'Chores' where location_segment_id = $1`, [stayId]);
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "seg-d", placeId: null, learnedPlaceId: null }, session);
    expect((await db.query(`select title from review_items where location_segment_id = $1`, [stayId])).rows[0].title).toBe("Unknown place");
  });

  // Step 12 part 4, on a later day: Home, a drive to a place the person wasn't at, a walk on to Home, a trip
  // they didn't take, Home again, and a drive to an unknown place.
  it("joins the trips around a place you weren't at, and the visits around a trip you didn't take", async () => {
    const db = database!;
    const base = 3_000;
    const stay = async (segmentId: string, start: number, stop: number | null, placeId: string | null) => (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, place_id, sample_count, centre, metadata)
       values ($1, $2, $3, 'device-1', 'finalised', $4, $5, $6, 3, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography, '{}'::jsonb) returning id`,
      [workspaceId, userId, segmentId, at(base + start), stop == null ? null : at(base + stop), placeId])).rows[0].id;
    const trip = async (segmentId: string, start: number, stop: number, from: string, to: string, mode: string) => (await db.query<{ id: string }>(
      `insert into commute_segments (workspace_id, user_id, device_id, client_segment_id, algorithm_version, status, started_at, stopped_at,
         from_stay_segment_id, to_stay_segment_id, route_distance_m, route_sample_count, max_gap_seconds, continuity_status, confidence, metadata)
       values ($1, $2, 'device-1', $3, 'location-v2.0', 'finalised', $4, $5, $6, $7, 1000, 4, 60, 'continuous', 'medium', $8::jsonb) returning id`,
      [workspaceId, userId, segmentId, at(base + start), at(base + stop), from, to, JSON.stringify({ travelMode: mode, qualificationReason: "same_place_meaningful_round_trip",
        legs: [{ startedAt: at(base + start), stoppedAt: at(base + stop), mode, confidence: "sure", distanceMeters: 1000 }] })])).rows[0].id;
    const home1 = await stay("j-home-1", 0, 60, homeId);
    const notHere = await stay("j-x", 80, 95, null);
    const home2 = await stay("j-home-2", 120, 150, homeId);
    const home3 = await stay("j-home-3", 160, 200, homeId);
    const last = await stay("j-last", 230, 300, null);
    const t1 = await trip("j-t1", 60, 80, home1, notHere, "automotive");
    const t2 = await trip("j-t2", 95, 120, notHere, home2, "walking");
    const t3 = await trip("j-t3", 150, 160, home2, home3, "walking");
    const t4 = await trip("j-t4", 200, 230, home3, last, "automotive");
    // The place's own open suggestion, and the trip in's.
    const suggest = async (segmentRowId: string, clientSegmentId: string, type: string, from: number, to: number) => {
      const event = (await db.query<{ id: string }>(
        `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
         values ($1, $2, 'location_learning', $3, $4, 'low', $5::jsonb, 'needs_review') returning id`,
        [workspaceId, userId, type === "commute" ? "commute_detected" : "unknown_stay", at(base + from), JSON.stringify({ clientSegmentId })])).rows[0].id;
      await db.query(`insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status, suggested_started_at, suggested_stopped_at)
        values ($1, $2, $3, $4, $5, 'Suggested', 'open', $6, $7)`, [workspaceId, userId, event, segmentRowId, type, at(base + from), at(base + to)]);
    };
    await suggest(notHere, "j-x", "unknown_stay", 80, 95);
    await suggest(t1, "j-t1", "commute", 60, 80);
    const { correctLocationTimeline } = await import("./location-timeline-corrections");

    const { getTripCorrectionActions } = await import("./location-timeline-corrections");
    expect(await getTripCorrectionActions(session, "j-t3", at(base + 150))).toEqual({ remove: true, join: true });
    expect(await getTripCorrectionActions(session, "j-t4", at(base + 200))).toEqual({ remove: true, join: false });
    expect(await getTripCorrectionActions(session, "j-t3", at(base + 149))).toEqual({ remove: false, join: false });
    expect(await getTripCorrectionActions({ ...session, workspaceId: otherWorkspaceId }, "j-t3", at(base + 150)))
      .toEqual({ remove: false, join: false });
    await expect(correctLocationTimeline({ kind: "merge", subject: "trip", itemId: "j-t3", tripStartedAt: at(base + 149) }, session))
      .rejects.toMatchObject({ status: 404 });

    // Refused: no trip after the last place; a trip between Home and an unknown place; a place beside a block.
    await expect(correctLocationTimeline({ kind: "delete", subject: "place", itemId: "j-last" }, session)).rejects.toMatchObject({ status: 422 });
    await expect(correctLocationTimeline({ kind: "merge", subject: "trip", itemId: "j-t4" }, session)).rejects.toMatchObject({ status: 422 });
    const blockEvent = (await db.query<{ id: string }>(
      `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload)
       values ($1, $2, 'location_learning', 'commute_detected', $3, 'medium', '{"clientSegmentId":"j-t4"}'::jsonb) returning id`,
      [workspaceId, userId, at(base + 200)])).rows[0].id;
    const block = (await db.query<{ id: string }>(`insert into time_entries (workspace_id, user_id, source, started_at, stopped_at, created_from_event_id)
       values ($1, $2, 'location_learning', $3, $4, $5) returning id`, [workspaceId, userId, at(base + 200), at(base + 230), blockEvent])).rows[0].id;
    expect(await getTripCorrectionActions(session, "j-t4", at(base + 200))).toEqual({ remove: false, join: false });
    await expect(correctLocationTimeline({ kind: "delete", subject: "place", itemId: "j-home-3" }, session)).rejects.toMatchObject({ status: 409 });
    await db.query(`delete from time_entries where id = $1`, [block]);
    expect((await db.query(`select count(*)::int as n from location_timeline_corrections where workspace_id = $1 and span_started_at >= $2`,
      [workspaceId, at(base)])).rows[0].n).toBe(0);

    // I wasn't here: one trip from Home to Home, low, set by you; the place and the trip out leave the day.
    const notHereCorrection = await correctLocationTimeline({ kind: "delete", subject: "place", itemId: "j-x" }, session);
    expect(notHereCorrection.correction!).toMatchObject({ subject: "place", kind: "delete", spanStartedAt: at(base + 80), spanStoppedAt: at(base + 95) });
    const joinedTrip = (await db.query(
      `select stopped_at as "stoppedAt", to_stay_segment_id as "toStayId", route_distance_m as "distance", route_sample_count as "samples",
              confidence, metadata from commute_segments where id = $1`, [t1])).rows[0];
    expect(joinedTrip).toMatchObject({ toStayId: home2, distance: 2000, samples: 8, confidence: "low", metadata: { setByYou: true } });
    expect(new Date(joinedTrip.stoppedAt).toISOString()).toBe(at(base + 120));
    expect(joinedTrip.metadata.legs.map((leg: { mode: string }) => leg.mode)).toEqual(["automotive", "walking"]);
    expect(joinedTrip.metadata).not.toHaveProperty("travelMode");
    expect(joinedTrip.metadata).not.toHaveProperty("qualificationReason");
    const gone = await db.query(`select id, status from stay_segments where id = $1 union all select id, status from commute_segments where id = $2`, [notHere, t2]);
    expect(gone.rows.map((row) => row.status)).toEqual(["superseded", "superseded"]);
    const suggestions = await db.query(`select location_segment_id as "segmentId", status, notes, suggested_stopped_at as "stoppedAt"
      from review_items where location_segment_id = any($1::uuid[]) order by suggested_started_at`, [[notHere, t1]]);
    // The trip in's suggestion described the old trip: replay offers the one trip afresh (Codex r1 on #603).
    expect(suggestions.rows[0]).toMatchObject({ segmentId: t1, status: "ignored", notes: "You said you weren't here." });
    expect(suggestions.rows[1]).toMatchObject({ segmentId: notHere, status: "ignored", notes: "You said you weren't here." });
    expect(joinedTrip.metadata.correctionSpan).toEqual({ startedAt: at(base + 60), stoppedAt: at(base + 80) });

    // I didn't leave: the two visits to Home are one stay, and the drive after leaves it. The one stay is as
    // finished as its last part (Codex r1 on #603).
    await db.query(`update stay_segments set status = 'closed', metadata = '{"openTrip":{"startedAt":"x"}}'::jsonb where id = $1`, [home3]);
    await correctLocationTimeline({ kind: "merge", subject: "trip", itemId: "j-t3" }, session);
    const merged = (await db.query(`select stopped_at as "stoppedAt", sample_count as "samples", status, metadata from stay_segments where id = $1`, [home2])).rows[0];
    expect(new Date(merged.stoppedAt).toISOString()).toBe(at(base + 200));
    expect(merged).toMatchObject({ samples: 6, status: "closed", metadata: { setByYou: true,
      correctionSpan: { startedAt: at(base + 120), stoppedAt: at(base + 150) } } });
    expect((await db.query(`select status, metadata from stay_segments where id = $1`, [home3])).rows[0]).toEqual({ status: "superseded", metadata: {} });
    expect(merged.metadata.openTrip).toEqual({ startedAt: "x" });
    expect((await db.query(`select status from commute_segments where id = $1`, [t3])).rows[0].status).toBe("superseded");
    expect((await db.query(`select from_stay_segment_id as "fromStayId" from commute_segments where id = $1`, [t4])).rows[0].fromStayId).toBe(home2);

    // The timeline shows the corrected day.
    const { getLocationTimeline } = await import("./location-timeline-service");
    const timeline = await getLocationTimeline(session, { date: at(base).slice(0, 10), timeZone: "UTC", now: new Date(at(base + 400)) });
    const ids = timeline.items.map((item) => item.id).filter((id) => id.startsWith("j-"));
    expect(ids).toEqual(["j-home-1", "j-t1", "j-home-2", "j-t4", "j-last"]);

    // Sunday night through Monday morning, with the second visit outside the first Calendar week.
    const boundary = -24 * 60 - base;
    const sunday = await stay("boundary-sunday", boundary - 40, boundary - 5, homeId);
    const monday = await stay("boundary-monday", boundary + 5, boundary + 30, homeId);
    await trip("boundary-trip", boundary - 5, boundary + 5, sunday, monday, "walking");
    const { getTimelineItemEvidence } = await import("./location-query-service");
    const options = await getTimelineItemEvidence("boundary-trip", session, {
      kind: "trip", startedAt: at(base + boundary - 5), includeTripActions: true
    });
    expect(options.tripActions).toEqual({ remove: true, join: true });
    await correctLocationTimeline({
      kind: "merge", subject: "trip", itemId: "boundary-trip", tripStartedAt: at(base + boundary - 5)
    }, session);
    expect((await db.query("select status from stay_segments where id = $1", [monday])).rows[0].status).toBe("superseded");
  });

  // Step 12 part 4: Logs as on a place with no question and no block.
  it("logs a place as an activity for the time your own blocks don't cover, once per id, and never twice", async () => {
    const db = database!;
    const base = 6_000;
    const placeRow = (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, 'l-place', 'device-1', 'closed', $3, $4, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography, '{}'::jsonb) returning id`,
      [workspaceId, userId, at(base), at(base + 60)])).rows[0].id;
    await db.query(`insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, 'l-open', 'device-1', 'open', $3, null, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography, '{}'::jsonb)`,
      [workspaceId, userId, at(base + 100)]);
    const categoryId = (await db.query<{ id: string }>(
      `insert into categories (workspace_id, name, color) values ($1, 'Errands', 'teal') returning id`, [workspaceId])).rows[0].id;
    // Your own block 10–20 is kept as it is.
    await db.query(`insert into time_entries (workspace_id, user_id, source, started_at, stopped_at) values ($1, $2, 'manual_app', $3, $4)`,
      [workspaceId, userId, at(base + 10), at(base + 20)]);
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    await expect(correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "l-open", categoryId }, session))
      .rejects.toMatchObject({ status: 422 });
    await expect(correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "l-place", categoryId: homeId }, session))
      .rejects.toMatchObject({ status: 422 });
    const id = "66000000-0000-4000-8000-0000000000d1";
    const logged = await correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "l-place", categoryId, description: "Picked up supplies", clientCorrectionId: id }, session);
    expect(logged.logged?.entryIds).toHaveLength(2);
    const blocks = await db.query(`select started_at as "startedAt", stopped_at as "stoppedAt", category_id as "categoryId", source, description
        from time_entries where id = any($1::uuid[]) order by started_at`, [logged.logged!.entryIds]);
    expect(blocks.rows.map((row) => [new Date(row.startedAt).toISOString(), new Date(row.stoppedAt).toISOString()]))
      .toEqual([[at(base), at(base + 10)], [at(base + 20), at(base + 60)]]);
    expect(blocks.rows.every((row) => row.categoryId === categoryId && row.source === "location_learning")).toBe(true);
    expect(blocks.rows.map((row) => row.description)).toEqual(["Picked up supplies", "Picked up supplies"]);
    const original = await db.query(`select description from time_entries where workspace_id = $1 and source = 'manual_app' and started_at = $2`,
      [workspaceId, at(base + 10)]);
    expect(original.rows).toEqual([{ description: null }]);
    // The retry after a lost reply gets the same blocks; a second Logs as is refused, the place being in a block now.
    expect(await correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "l-place", categoryId, description: "Picked up supplies", clientCorrectionId: id }, session))
      .toEqual(logged);
    await expect(correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "l-place", categoryId }, session))
      .rejects.toMatchObject({ status: 409 });
    expect((await db.query(`select status, continuity_status as "continuity" from stay_segments where id = $1`, [placeRow])).rows[0])
      .toEqual({ status: "finalised", continuity: "manual" });
    expect((await db.query(`select count(*)::int as n from location_timeline_corrections where workspace_id = $1 and span_started_at >= $2`,
      [workspaceId, at(base)])).rows[0].n).toBe(0);
    const { getLocationTimeline } = await import("./location-timeline-service");
    const timeline = await getLocationTimeline(session, { date: at(base).slice(0, 10), timeZone: "UTC", now: new Date(at(base + 200)) });
    expect(timeline.items.find((item) => item.id === "l-place")?.blockIds).toEqual(logged.logged!.entryIds);

    // Replay's Review emission sees the decision: no question for it, with its blocks or once they're deleted
    // (Codex r1 on #605).
    const { emitReviewSemanticSegments } = await import("./location-review-semantic-batch");
    const segment = {
      kind: "stay", clientSegmentId: "l-place", algorithmVersion: "location-v2.0", status: "finalised", startedAt: at(base),
      stoppedAt: at(base + 60), placeId: null, learnedPlaceId: null, placeMatchKind: "unknown", candidatePlaceIds: [], sampleCount: 4,
      continuityStatus: "continuous", confidence: "high", evidenceIds: []
    } as never;
    const emit = async () => {
      const client = await db.connect();
      try {
        await client.query("begin");
        await emitReviewSemanticSegments(client, session, [segment], new Map([["l-place", placeRow]]), new Map());
        await client.query("commit");
      } finally {
        client.release();
      }
    };
    await emit();
    await db.query(`delete from time_entries where id = any($1::uuid[])`, [logged.logged!.entryIds]);
    await emit();
    expect((await db.query(`select count(*)::int as n from review_items where location_segment_id = $1`, [placeRow])).rows[0].n).toBe(0);
    expect((await db.query(`select count(*)::int as n from time_entries where workspace_id = $1 and started_at >= $2 and started_at < $3`,
      [workspaceId, at(base), at(base + 60)])).rows[0].n).toBe(1);
  });

  it("never logs a place automatically once you logged it yourself, even a saved place set to log automatically (Codex r2 on #605)", async () => {
    const db = database!;
    const base = 7_000;
    const categoryId = (await db.query<{ id: string }>(
      `insert into categories (workspace_id, name, color) values ($1, 'Gym', 'teal') returning id`, [workspaceId])).rows[0].id;
    const otherId = (await db.query<{ id: string }>(
      `insert into categories (workspace_id, name, color) values ($1, 'Errands', 'amber') returning id`, [workspaceId])).rows[0].id;
    const savedId = (await db.query<{ id: string }>(
      `insert into places (workspace_id, name, latitude, longitude, radius_meters, default_category_id, auto_log)
       values ($1, 'Exampleton Gym', 10, 20, 100, $2, true) returning id`, [workspaceId, categoryId])).rows[0].id;
    const placeRow = (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, place_id, centre, metadata)
       values ($1, $2, 'l-saved', 'device-1', 'closed', $3, $4, $5, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography,
         '{"placeMatchKind":"saved"}'::jsonb) returning id`,
      [workspaceId, userId, at(base), at(base + 60), savedId])).rows[0].id;
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    const logged = await correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "l-saved", categoryId: otherId }, session);
    const { emitReviewSemanticSegments } = await import("./location-review-semantic-batch");
    const segment = {
      kind: "stay", clientSegmentId: "l-saved", algorithmVersion: "location-v2.0", status: "finalised", startedAt: at(base),
      stoppedAt: at(base + 60), placeId: savedId, learnedPlaceId: null, placeMatchKind: "saved", candidatePlaceIds: [savedId], sampleCount: 6,
      continuityStatus: "continuous", confidence: "high", evidenceIds: []
    } as never;
    const emit = async () => {
      const client = await db.connect();
      try {
        await client.query("begin");
        await emitReviewSemanticSegments(client, session, [segment], new Map([["l-saved", placeRow]]), new Map());
        await client.query("commit");
      } finally {
        client.release();
      }
    };
    await emit();
    await db.query(`delete from time_entries where id = any($1::uuid[])`, [logged.logged!.entryIds]);
    await emit();
    const entries = await db.query(`select category_id as "categoryId" from time_entries where workspace_id = $1 and started_at >= $2 and started_at < $3`,
      [workspaceId, at(base), at(base + 60)]);
    expect(entries.rows).toEqual([]);
    expect((await db.query(`select count(*)::int as n from review_items where location_segment_id = $1`, [placeRow])).rows[0].n).toBe(0);
  });
  it("logs only the uncovered part of an unknown visit with a description and no category or place", async () => {
    const db = database!;
    const base = 8_000;
    const placesBefore = await db.query(`select id from places where workspace_id = $1 order by id`, [workspaceId]);
    const placeRow = (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, algorithm_version, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, 'l-ask', 'device-1', 'location-v2.0', 'closed', $3, $4, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography,
         '{"placeMatchKind":"unknown"}'::jsonb) returning id`,
      [workspaceId, userId, at(base), at(base + 60)])).rows[0].id;
    // Its question is on the place's own location event, as replay asks it.
    const eventId = (await db.query<{ id: string }>(
      `insert into activity_events (workspace_id, user_id, client_event_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
       values ($1, $2, 'location-segment:l-ask', 'location_learning', 'unknown_stay', $3, 'medium', '{"clientSegmentId":"l-ask","outingKey":"l-ask-outing"}'::jsonb, 'needs_review')
       returning id`, [workspaceId, userId, at(base)])).rows[0].id;
    const reviewId = (await db.query<{ id: string }>(
      `insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status, suggested_started_at, suggested_stopped_at)
       values ($1, $2, $3, $4, 'unknown_stay', 'Visited Boots', 'open', $5, $6) returning id`,
      [workspaceId, userId, eventId, placeRow, at(base), at(base + 60)])).rows[0].id;
    const otherQuestion = (await db.query<{ id: string }>(
      `with member_event as (
         insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
           values ($1, $2, 'location_learning', 'unknown_stay', $3, 'medium', '{"outingKey":"l-ask-outing"}'::jsonb, 'needs_review')
           returning id
       )
       insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status)
       select $1, $2, member_event.id, stay_segments.id, 'unknown_stay', 'Another visit', 'open'
         from member_event, stay_segments
         where stay_segments.workspace_id = $1 and stay_segments.user_id = $2 and stay_segments.client_segment_id = 'seg-c'
       returning id`,
      [workspaceId, userId, at(base + 90)])).rows[0].id;
    // Your own block covers 0–30: only 30–60 is logged.
    await db.query(`insert into time_entries (workspace_id, user_id, source, started_at, stopped_at) values ($1, $2, 'manual_app', $3, $4)`,
      [workspaceId, userId, at(base), at(base + 30)]);
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    const id = "66000000-0000-4000-8000-0000000000d2";
    const request = { kind: "log_place", subject: "place", itemId: "l-ask", description: "Visiting a friend", visitOnly: true, clientCorrectionId: id };
    await expect(correctLocationTimeline({ ...request, description: "   " }, session)).rejects.toThrow("Enter what you did or choose an activity.");
    const logged = await correctLocationTimeline(request, session);
    expect(logged.logged?.resolvedReviewItemIds).toEqual([reviewId]);
    const blocks = await db.query(`select started_at as "startedAt", stopped_at as "stoppedAt", category_id as "categoryId",
          place_id as "placeId", description
        from time_entries where id = any($1::uuid[]) order by started_at`, [logged.logged!.entryIds]);
    expect(blocks.rows.map((row) => ({ ...row, startedAt: new Date(row.startedAt).toISOString(), stoppedAt: new Date(row.stoppedAt).toISOString() })))
      .toEqual([{ startedAt: at(base + 30), stoppedAt: at(base + 60), categoryId: null, placeId: null, description: "Visiting a friend" }]);
    expect((await db.query(`select id from places where workspace_id = $1 order by id`, [workspaceId])).rows).toEqual(placesBefore.rows);
    // The "?" is ignored (Not now's status), audited as its Not now is; nothing else was logged for it.
    expect((await db.query(`select status from review_items where id = $1`, [reviewId])).rows[0].status).toBe("ignored");
    expect((await db.query(`select status from review_items where id = $1`, [otherQuestion])).rows[0].status).toBe("open");
    expect((await db.query(`select count(*)::int as n from audit_log where workspace_id = $1 and action = 'ignore_once' and entity_id = $2`,
      [workspaceId, placeRow])).rows[0].n).toBe(1);
    // The place's own event was written last: confirmed and logged by you, never left ignored.
    expect((await db.query(`select review_status as "status", raw_payload ->> 'semanticDisposition' as "disposition" from activity_events where id = $1`,
      [eventId])).rows[0]).toEqual({ status: "confirmed", disposition: "logged_by_you" });
    expect((await db.query(`select status, place_id as "placeId", learned_place_id as "learnedPlaceId"
      from stay_segments where id = $1`, [placeRow])).rows[0]).toEqual({ status: "finalised", placeId: null, learnedPlaceId: null });
    // A retry gets the same answer; a phone's queued Not now for the "?" resolves as equivalent.
    expect(await correctLocationTimeline(request, session))
      .toEqual(logged);
    const { resolveLocationReviewAction } = await import("./location-review-service");
    expect(await resolveLocationReviewAction(reviewId, { action: "ignore_once_location" }, session))
      .toMatchObject({ ok: true, alreadyResolved: true, equivalent: true });
  });

  it("logs an outing's stay and its trips: each trip's free time as a Move with its own activity, its question accepted", async () => {
    const db = database!;
    const base = 9_000;
    const categoryId = (await db.query<{ id: string }>(
      `insert into categories (workspace_id, name, color) values ($1, 'Shop', 'teal') returning id`, [workspaceId])).rows[0].id;
    const stayRow = (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, algorithm_version, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, 'o-stay', 'device-1', 'location-v2.0', 'closed', $3, $4, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography,
         '{"placeMatchKind":"unknown"}'::jsonb) returning id`,
      [workspaceId, userId, at(base + 10), at(base + 40)])).rows[0].id;
    const fromRow = (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, algorithm_version, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, 'o-home', 'device-1', 'location-v2.0', 'finalised', $3, $4, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography,
         '{"placeMatchKind":"saved"}'::jsonb) returning id`,
      [workspaceId, userId, at(base - 30), at(base)])).rows[0].id;
    const trip = async (clientSegmentId: string, start: number, stop: number, from: string, to: string) => (await db.query<{ id: string }>(
      `insert into commute_segments (workspace_id, user_id, device_id, client_segment_id, algorithm_version, status, started_at, stopped_at,
         from_stay_segment_id, to_stay_segment_id, confidence, metadata)
       values ($1, $2, 'device-1', $3, 'location-v2.0', 'finalised', $4, $5, $6, $7, 'medium', '{}'::jsonb) returning id`,
      [workspaceId, userId, clientSegmentId, at(base + start), at(base + stop), from, to])).rows[0].id;
    const tripRow = await trip("o-in", 0, 10, fromRow, stayRow);
    const outRow = await trip("o-out", 40, 55, stayRow, fromRow);
    const errandsId = (await db.query<{ id: string }>(
      `insert into categories (workspace_id, name, color, starter_key) values ($1, 'Errands', 'chartreuse', 'errands') returning id`,
      [workspaceId])).rows[0].id;
    const ask = async (clientSegmentId: string, segmentId: string, role: string, eventType: string, start: number, stop: number,
      suggestedCategoryId: string | null = null) => {
      const event = (await db.query<{ id: string }>(
        `insert into activity_events (workspace_id, user_id, client_event_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
         values ($1, $2, $3, 'location_learning', $4, $5, 'medium', $6::jsonb, 'needs_review') returning id`,
        [workspaceId, userId, `location-segment:${clientSegmentId}`, eventType, at(base + start),
          JSON.stringify({ clientSegmentId, outingKey: "outing-1", outingRole: role })])).rows[0].id;
      return (await db.query<{ id: string }>(
        `insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status, suggested_started_at,
           suggested_stopped_at, suggested_category_id)
         values ($1, $2, $3, $4, $5, 'Outing', 'open', $6, $7, $8) returning id`,
        [workspaceId, userId, event, segmentId, eventType, at(base + start), at(base + stop), suggestedCategoryId])).rows[0].id;
    };
    const stayReview = await ask("o-stay", stayRow, "stay", "unknown_stay", 10, 40);
    const tripReview = await ask("o-in", tripRow, "in", "commute_detected", 0, 10, errandsId);
    // The trip home has no activity of its own (it logs as Getting around); a block of yours covers its first 5 minutes.
    const outReview = await ask("o-out", outRow, "out", "commute_detected", 40, 55);
    await db.query(`insert into time_entries (workspace_id, user_id, source, started_at, stopped_at) values ($1, $2, 'manual_app', $3, $4)`,
      [workspaceId, userId, at(base + 38), at(base + 45)]);
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    const id = "66000000-0000-4000-8000-0000000000e1";
    const logged = await correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "o-stay", categoryId, clientCorrectionId: id }, session);
    expect([...logged.logged!.resolvedReviewItemIds].sort()).toEqual([stayReview, tripReview, outReview].sort());
    const statuses = await db.query<{ id: string; status: string }>(`select id, status from review_items where id = any($1::uuid[])`,
      [[stayReview, tripReview, outReview]]);
    expect(Object.fromEntries(statuses.rows.map((row) => [row.id, row.status])))
      .toEqual({ [stayReview]: "ignored", [tripReview]: "accepted", [outReview]: "accepted" });
    // Free time only, your block wins; each trip with its own move activity; the stay with the chosen one.
    const blocks = await db.query<{ id: string; startedAt: Date; stoppedAt: Date; categoryName: string; segment: string | null }>(
      `select te.id, te.started_at as "startedAt", te.stopped_at as "stoppedAt", c.name as "categoryName", ae.raw_payload ->> 'clientSegmentId' as segment
         from time_entries te join categories c on c.id = te.category_id
         join activity_events ae on ae.id = te.created_from_event_id
        where te.id = any($1::uuid[]) order by te.started_at`, [logged.logged!.entryIds]);
    expect(blocks.rows.map((row) => [new Date(row.startedAt).toISOString(), new Date(row.stoppedAt).toISOString(), row.categoryName, row.segment]))
      .toEqual([
        [at(base), at(base + 10), "Errands", "o-in"],
        [at(base + 10), at(base + 38), "Shop", "o-stay"],
        [at(base + 45), at(base + 55), "Getting around", "o-out"]
      ]);
    expect(logged.logged!.placeEntryIds).toEqual(blocks.rows.filter((row) => row.segment === "o-stay").map((row) => row.id));
    // The trips' own location events say you decided them, so replay never asks about them again nor logs them.
    const events = await db.query<{ clientEventId: string; reviewStatus: string; disposition: string }>(
      `select client_event_id as "clientEventId", review_status as "reviewStatus", raw_payload ->> 'semanticDisposition' as disposition
         from activity_events where workspace_id = $1 and client_event_id = any($2::text[]) order by client_event_id`,
      [workspaceId, ["location-segment:o-in", "location-segment:o-out", "location-segment:o-stay"]]);
    expect(events.rows).toEqual([
      { clientEventId: "location-segment:o-in", reviewStatus: "confirmed", disposition: "logged_by_you" },
      { clientEventId: "location-segment:o-out", reviewStatus: "confirmed", disposition: "logged_by_you" },
      { clientEventId: "location-segment:o-stay", reviewStatus: "confirmed", disposition: "logged_by_you" }
    ]);
    // A trip whose own activity is archived (even mid-request) logs as Getting around, never with no activity (Codex r1 on #612).
    expect(blocks.rows.every((row) => row.categoryName)).toBe(true);
    // A retry gets every block it made back, the trips' too.
    const retried = await correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "o-stay", categoryId, clientCorrectionId: id }, session);
    expect([...retried.logged!.entryIds].sort()).toEqual([...logged.logged!.entryIds].sort());
    expect(retried.logged!.placeEntryIds).toEqual(logged.logged!.placeEntryIds);
  });
  it("ensures Getting around before any row is locked whenever an outing's trips are logged, so an archive mid-request never leaves a trip without an activity (Codex r1 on #612)", async () => {
    const db = database!;
    const base = 10_000;
    await db.query(`delete from categories where workspace_id = $1 and starter_key = 'travel'`, [workspaceId]);
    const categoryId = (await db.query<{ id: string }>(
      `insert into categories (workspace_id, name, color) values ($1, 'Cafe', 'teal') returning id`, [workspaceId])).rows[0].id;
    const errandsId = (await db.query<{ id: string }>(`select id from categories where workspace_id = $1 and starter_key = 'errands'`,
      [workspaceId])).rows[0].id;
    const stay = async (clientSegmentId: string, start: number, stop: number) => (await db.query<{ id: string }>(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, algorithm_version, status, started_at, stopped_at, centre, metadata)
       values ($1, $2, $3, 'device-1', 'location-v2.0', 'closed', $4, $5, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography,
         '{"placeMatchKind":"unknown"}'::jsonb) returning id`,
      [workspaceId, userId, clientSegmentId, at(base + start), at(base + stop)])).rows[0].id;
    const fromRow = await stay("p-home", -30, 0);
    const stayRow = await stay("p-cafe", 10, 40);
    const tripRow = (await db.query<{ id: string }>(
      `insert into commute_segments (workspace_id, user_id, device_id, client_segment_id, algorithm_version, status, started_at, stopped_at,
         from_stay_segment_id, to_stay_segment_id, confidence, metadata)
       values ($1, $2, 'device-1', 'p-in', 'location-v2.0', 'finalised', $3, $4, $5, $6, 'medium', '{}'::jsonb) returning id`,
      [workspaceId, userId, at(base), at(base + 10), fromRow, stayRow])).rows[0].id;
    for (const [clientSegmentId, segmentId, role, eventType, start, stop, suggested] of [
      ["p-cafe", stayRow, "stay", "unknown_stay", 10, 40, null], ["p-in", tripRow, "in", "commute_detected", 0, 10, errandsId]
    ] as const) {
      const event = (await db.query<{ id: string }>(
        `insert into activity_events (workspace_id, user_id, client_event_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
         values ($1, $2, $3, 'location_learning', $4, $5, 'medium', $6::jsonb, 'needs_review') returning id`,
        [workspaceId, userId, `location-segment:${clientSegmentId}`, eventType, at(base + start),
          JSON.stringify({ clientSegmentId, outingKey: "outing-2", outingRole: role })])).rows[0].id;
      await db.query(
        `insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status, suggested_started_at,
           suggested_stopped_at, suggested_category_id)
         values ($1, $2, $3, $4, $5, 'Outing', 'open', $6, $7, $8)`,
        [workspaceId, userId, event, segmentId, eventType, at(base + start), at(base + stop), suggested]);
    }
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    await correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "p-cafe", categoryId }, session);
    // Every trip here had its own activity, yet the fallback is there, made before the rows were locked.
    const travel = await db.query(`select 1 from categories where workspace_id = $1 and starter_key = 'travel' and is_archived = false`, [workspaceId]);
    expect(travel.rowCount).toBe(1);
  });

  it("moves a logged visit's block to the corrected place, keeping what the person chose (owner 31 Oct 2026)", async () => {
    const db = database!;
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    const category = async (name: string) => (await db.query<{ id: string }>(
      `insert into categories (workspace_id, name, color) values ($1, $2, 'teal') returning id`, [workspaceId, name])).rows[0].id;
    const gym = await category("Gym");
    const cafes = await category("Cafés");
    const place = async (name: string, categoryId: string | null) => (await db.query<{ id: string }>(
      `insert into places (workspace_id, name, latitude, longitude, radius_meters, default_category_id) values ($1, $2, 10, 20, 100, $3) returning id`,
      [workspaceId, name, categoryId])).rows[0].id;
    const wrong = await place("PureGym", gym);
    const right = await place("Pret", cafes);
    const stay = async (itemId: string, base: number, learnedPlaceId: string | null = null) => {
      const event = (await db.query<{ id: string }>(
        `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, suggested_place_id, review_status)
         values ($1, $2, 'location_learning', 'place_stay', $3, 'high', $4::jsonb, $5, 'confirmed') returning id`,
        [workspaceId, userId, at(base), JSON.stringify({ clientSegmentId: itemId }), wrong])).rows[0].id;
      await db.query(
        `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, place_id,
           created_from_event_id, centre, metadata, learned_place_id)
         values ($1, $2, $3, 'device-1', 'finalised', $4, $5, $6, $7, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography,
           jsonb_build_object('placeMatchKind', $8::text), $9)`,
        [workspaceId, userId, itemId, at(base), at(base + 60), learnedPlaceId ? null : wrong, event, learnedPlaceId ? "learned" : "saved", learnedPlaceId]);
      return event;
    };
    const visit = async (itemId: string, base: number, description: string, categoryId: string, edited: boolean, learnedPlaceId: string | null = null) => {
      const event = await stay(itemId, base, learnedPlaceId);
      return (await db.query<{ id: string }>(
        `insert into time_entries (workspace_id, user_id, source, description, category_id, place_id, started_at, stopped_at, created_from_event_id, user_edited_at)
         values ($1, $2, 'location_auto_log', $3, $4, $5, $6, $7, $8, $9) returning id`,
        [workspaceId, userId, description, categoryId, wrong, at(base), at(base + 60), event, edited ? at(base + 90) : null])).rows[0].id;
    };
    const block = async (id: string) => (await db.query(
      `select place_id as "placeId", description, category_id as "categoryId", started_at as "startedAt", user_edited_at is not null as edited
         from time_entries where id = $1`, [id])).rows[0];

    // Logged by the place: all of it follows, the times stay, and it is the person's now.
    const auto = await visit("logged-auto", 2000, "PureGym", gym, false);
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-auto", placeId: right, learnedPlaceId: null }, session);
    expect(await block(auto)).toMatchObject({ placeId: right, description: "Pret", categoryId: cafes, edited: true });
    expect(new Date((await block(auto)).startedAt).toISOString()).toBe(at(2000));
    expect((await db.query(`select metadata from audit_log where entity_id = $1 and action = 'time_entry.edited'`, [auto])).rows[0].metadata.before)
      .toEqual({ placeId: wrong, description: "PureGym", categoryId: gym });
    expect((await db.query(`select suggested_place_id as id from activity_events where raw_payload ->> 'clientSegmentId' = 'logged-auto'`)).rows[0].id).toBe(right);

    // The person's own title and activity stay; the block still moves.
    const edited = await visit("logged-edited", 2100, "Leg day", gym, true);
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-edited", placeId: right, learnedPlaceId: null }, session);
    expect(await block(edited)).toMatchObject({ placeId: right, description: "Leg day", categoryId: gym });

    // A new place, in one transaction: it has no activity, so the old place's goes rather than staying wrong.
    const created = await visit("logged-new", 2200, "PureGym", gym, false);
    const clientCorrectionId = "66000000-0000-4000-8000-0000000000f7";
    const request = { kind: "place", subject: "place", itemId: "logged-new", placeId: null, learnedPlaceId: null, clientCorrectionId,
      newPlace: { name: "Bakery", latitude: 10, longitude: 20, radiusMeters: 100 } };
    const first = await correctLocationTimeline(request, session);
    expect(await correctLocationTimeline(request, session)).toEqual(first);
    const bakeries = await db.query<{ id: string }>(`select id from places where workspace_id = $1 and name = 'Bakery'`, [workspaceId]);
    expect(bakeries.rows).toHaveLength(1);
    expect(await block(created)).toMatchObject({ placeId: bakeries.rows[0].id, description: "Bakery", categoryId: null });

    // A second place correction still carries the inherited fields, even though the first protected the block from replay.
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-auto", placeId: bakeries.rows[0].id, learnedPlaceId: null }, session);
    expect(await block(auto)).toMatchObject({ placeId: bakeries.rows[0].id, description: "Bakery", categoryId: null });

    // Logs as chose Gym explicitly. Its equality to the old place's default cannot make it inherited.
    await stay("logged-by-person", 2300);
    const manual = await correctLocationTimeline({ kind: "log_place", subject: "place", itemId: "logged-by-person", categoryId: gym }, session);
    const [manualEntry] = manual.logged!.entryIds;
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-by-person", visitStartedAt: at(2300), placeId: right, learnedPlaceId: null }, session);
    expect(await block(manualEntry)).toMatchObject({ placeId: right, description: null, categoryId: gym });

    const { resolveLocationReviewAction } = await import("./location-review-service");
    const confirmVisit = async (itemId: string, base: number, action: unknown) => {
      const event = await stay(itemId, base);
      await db.query(`update activity_events set suggested_category_id = $2, review_status = 'needs_review' where id = $1`, [event, gym]);
      const review = (await db.query<{ id: string }>(
        `insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status,
           suggested_place_id, suggested_category_id, suggested_started_at, suggested_stopped_at)
         select workspace_id, user_id, $1, id, 'location_stay', 'PureGym', 'open', place_id, $2, started_at, stopped_at
           from stay_segments where created_from_event_id = $1 returning id`, [event, gym])).rows[0].id;
      const result = await resolveLocationReviewAction(review, action, session);
      expect(result).toHaveProperty("entryId");
      return (result as { entryId: string }).entryId;
    };
    const plain = await confirmVisit("logged-review-default", 2500, { action: "confirm" });
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-review-default", placeId: right, learnedPlaceId: null }, session);
    expect(await block(plain)).toMatchObject({ placeId: right, description: "Pret", categoryId: cafes });
    const chosen = await confirmVisit("logged-review-chosen", 2600, { action: "edit_and_confirm", edit: { categoryId: gym, description: "Training" } });
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-review-chosen", placeId: right, learnedPlaceId: null }, session);
    expect(await block(chosen)).toMatchObject({ placeId: right, description: "Training", categoryId: gym });

    // Semantic emission used the linked saved place while the stay still had only a learned ID.
    const learned = (await db.query<{ id: string }>(
      `insert into learned_places (workspace_id, user_id, place_id, cluster_key, name, latitude, longitude, first_seen_at, last_seen_at, status)
       values ($1, $2, $3, 'linked-gym', 'Learned gym', 10, 20, $4, $4, 'accepted') returning id`,
      [workspaceId, userId, wrong, at(2400)])).rows[0].id;
    const linked = await visit("logged-linked", 2400, "PureGym", gym, false, learned);
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-linked", placeId: right, learnedPlaceId: null }, session);
    expect(await block(linked)).toMatchObject({ placeId: right, description: "Pret", categoryId: cafes, edited: true });
    await correctLocationTimeline({ kind: "place", subject: "place", itemId: "logged-linked", placeId: null, learnedPlaceId: learned }, session);
    expect(await block(linked)).toMatchObject({ placeId: wrong, description: "PureGym", categoryId: gym, edited: true });

    // Mobile saves from the owned visit's centre using an idempotent request with no coordinates.
    const mobileCreate = { kind: "save_visit_place", subject: "place", itemId: "logged-linked", visitStartedAt: at(2400),
      clientCorrectionId: "66000000-0000-4000-8000-0000000000f8", name: "Mobile bakery", radiusMeters: 100 };
    await expect(correctLocationTimeline({ ...mobileCreate, visitStartedAt: at(2401) }, session)).rejects.toMatchObject({ status: 404 });
    const mobileReceipt = await correctLocationTimeline(mobileCreate, session);
    expect(await correctLocationTimeline(mobileCreate, session)).toEqual(mobileReceipt);
    const mobilePlaces = (await db.query(
      `select id, latitude, longitude from places where workspace_id = $1 and name = 'Mobile bakery'`, [workspaceId])).rows;
    expect(mobilePlaces).toEqual([{ id: mobileReceipt.correction!.target.placeId, latitude: 10, longitude: 20 }]);
    expect(await block(linked)).toMatchObject({ placeId: mobilePlaces[0].id, description: "Mobile bakery", categoryId: null });

    // A legacy block link can be ambiguous when different devices reuse a segment ID.
    await db.query(
      `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, status, started_at, stopped_at, centre)
       values ($1, $2, 'logged-linked', 'device-2', 'finalised', $3, $4, ST_SetSRID(ST_MakePoint(21, 11), 4326)::geography)`,
      [workspaceId, userId, at(2700), at(2760)]);
    await expect(correctLocationTimeline({
      ...mobileCreate, clientCorrectionId: "66000000-0000-4000-8000-0000000000f9", name: "Ambiguous bakery"
    }, session)).rejects.toMatchObject({ status: 409 });
    expect(await block(linked)).toMatchObject({ placeId: mobilePlaces[0].id });
    expect((await db.query(`select 1 from places where workspace_id = $1 and name = 'Ambiguous bakery'`, [workspaceId])).rowCount).toBe(0);

    // Refused: no place is left behind.
    await expect(correctLocationTimeline({ ...request, itemId: "gone", clientCorrectionId: undefined, newPlace: { ...request.newPlace, name: "Orphan" } }, session))
      .rejects.toMatchObject({ status: 404 });
    expect((await db.query(`select 1 from places where workspace_id = $1 and name = 'Orphan'`, [workspaceId])).rowCount).toBe(0);

    // A block's times are still the block's.
    await expect(correctLocationTimeline({ kind: "times", subject: "place", itemId: "logged-auto", startedAt: at(2000), stoppedAt: at(2030) }, session))
      .rejects.toMatchObject({ status: 409 });
  });

  it("keeps a logged trip the person said was a drive when a walking workout arrives", async () => {
    const db = database!;
    const { correctLocationTimeline } = await import("./location-timeline-corrections");
    const { retireHealthCoveredMoveCards } = await import("./health-coverage");
    const client = await db.connect();
    try {
      const logged = async (segmentId: string, start: number) => {
        const event = (await db.query<{ id: string }>(
          `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, review_status)
           values ($1, $2, 'location_learning', 'commute_detected', $3, 'medium', '{"travelMode":"walking","semanticDisposition":"auto_logged"}'::jsonb, 'confirmed') returning id`,
          [workspaceId, userId, at(start)])).rows[0].id;
        await db.query(
          `insert into commute_segments (workspace_id, user_id, device_id, client_segment_id, algorithm_version, status, started_at, stopped_at,
             from_stay_segment_id, to_stay_segment_id, confidence, created_from_event_id, metadata)
           select $1, $2, 'device-1', $3, 'location-v2.0', 'finalised', $4, $5, a.id, b.id, 'medium', $6, $7::jsonb
             from stay_segments a, stay_segments b where a.workspace_id = $1 and b.workspace_id = $1
              and a.client_segment_id = 'seg-a' and b.client_segment_id = 'seg-b'`,
          [workspaceId, userId, segmentId, at(start), at(start + 30), event, JSON.stringify({ travelMode: "walking", legs: [
            { startedAt: at(start), stoppedAt: at(start + 30), mode: "walking", confidence: "likely" }] })]);
        await db.query(
          `insert into health_workouts (workspace_id, user_id, workout_type, started_at, stopped_at) values ($1, $2, 'walking', $3, $4)`,
          [workspaceId, userId, at(start), at(start + 30)]);
        return (await db.query<{ id: string }>(
          `insert into time_entries (workspace_id, user_id, source, started_at, stopped_at, created_from_event_id)
           values ($1, $2, 'location_auto_log', $3, $4, $5) returning id`, [workspaceId, userId, at(start), at(start + 30), event])).rows[0].id;
      };
      const drive = await logged("trip-corrected", 4000);
      const walk = await logged("trip-walked", 4100);
      await correctLocationTimeline({ kind: "leg_mode", subject: "leg", itemId: "trip-corrected", legStartedAt: at(4000), legStoppedAt: at(4030), mode: "automotive" }, session);
      await retireHealthCoveredMoveCards(client, session, { now: at(4200) });
      expect((await db.query<{ id: string }>("select id from time_entries where id = any($1::uuid[])", [[drive, walk]])).rows).toEqual([{ id: drive }]);
    } finally {
      client.release();
    }
  });

  it("saves a merged visit's block and visit with the same place, whichever part was open", async () => {
    const db = database!;
    const { resolveLocationReviewAction } = await import("./location-review-service");
    const part = async (segmentId: string, start: number, stop: number, placeId: string | null) => {
      const event = (await db.query<{ id: string }>(
        `insert into activity_events (workspace_id, user_id, source, event_type, occurred_at, confidence, raw_payload, suggested_place_id, review_status)
         values ($1, $2, 'location_learning', 'unknown_stay', $3, 'medium', '{}'::jsonb, $4, 'needs_review') returning id`,
        [workspaceId, userId, at(start), placeId])).rows[0].id;
      const segment = (await db.query<{ id: string }>(
        `insert into stay_segments (workspace_id, user_id, client_segment_id, device_id, algorithm_version, status, place_id, started_at, stopped_at, centre, created_from_event_id)
         values ($1, $2, $3, 'device-1', 'location-v2.0', 'finalised', $4, $5, $6, ST_SetSRID(ST_MakePoint(20, 10), 4326)::geography, $7) returning id`,
        [workspaceId, userId, segmentId, placeId, at(start), at(stop), event])).rows[0].id;
      return (await db.query<{ id: string }>(
        `insert into review_items (workspace_id, user_id, event_id, location_segment_id, type, title, status, suggested_place_id, suggested_started_at, suggested_stopped_at)
         values ($1, $2, $3, $4, 'location_stay', 'Visit', 'open', $5, $6, $7) returning id`,
        [workspaceId, userId, event, segment, placeId, at(start), at(stop)])).rows[0].id;
    };
    const named = await part("merge-named", 5000, 5020, homeId);
    const unnamed = await part("merge-unnamed", 5025, 5060, null);
    const result = await resolveLocationReviewAction(unnamed, {
      action: "merge_and_confirm", adjacentReviewItemId: named, acknowledgeContradictoryEvidence: true
    }, session) as unknown as { entryId: string; mergedSegmentId: string };
    const saved = await db.query(
      `select te.place_id as block, st.place_id as visit from time_entries te, stay_segments st where te.id = $1 and st.id = $2`,
      [result.entryId, result.mergedSegmentId]);
    expect(saved.rows).toEqual([{ block: homeId, visit: homeId }]);
  });
});
