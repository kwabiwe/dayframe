import {
  EMPTY_LOCATION_ENGINE_STATE, LOCATION_ENGINE_V2_CONFIG, runLocationEngine, type LocationEvidence, type LocationSegment, type OpenTrip
} from "@dayframe/shared";
import { describe, expect, it, vi } from "vitest";
import { withDistinctSegmentIds } from "./location-replay-service";

const session = {
  userId: "30000000-0000-4000-8000-000000000001", workspaceId: "30000000-0000-4000-8000-000000000002",
  authMode: "provider" as const, scopes: []
};
const place = { id: "10000000-0000-4000-8000-000000000003", name: "Library", latitude: 51, longitude: 0, radiusMeters: 100 };

/** One completed hour at the place, made by the real engine. */
function visit(clientEvidenceId: string, day: string) {
  const evidence: LocationEvidence = {
    clientEvidenceId, deviceId: "phone-collision-test", algorithmVersion: LOCATION_ENGINE_V2_CONFIG.algorithmVersion, kind: "visit",
    occurredAt: `${day}T10:00:00.000Z`, endedAt: `${day}T11:00:00.000Z`, receivedAt: `${day}T12:00:00.000Z`,
    timeZone: "UTC", latitude: 51, longitude: 0, horizontalAccuracyMeters: 10
  };
  return runLocationEngine({
    priorState: EMPTY_LOCATION_ENGINE_STATE, config: LOCATION_ENGINE_V2_CONFIG, evidence: [evidence],
    processingAt: `${day}T12:00:00.000Z`, savedPlaces: [place], acceptedLearnedPlaces: []
  }).segmentUpserts[0];
}
const used = (segment: LocationSegment, id = segment.clientSegmentId) => ({ id, startedAt: segment.startedAt, stoppedAt: segment.stoppedAt! });
const distinct = (rows: object[], segments: LocationSegment[], openTrip: object | null = null) => withDistinctSegmentIds(
  { query: vi.fn(async () => ({ rows })) } as never, session, "phone-collision-test", { segmentUpserts: segments, openTrip: openTrip as OpenTrip | null });

describe("segment IDs that two visits share", () => {
  // Two ordinary evidence IDs whose visits get the same 32-bit ID (Codex r4).
  const old = visit("28132f8b-2c9c-45dd-a9e0-0041306df6ce", "2026-12-20");
  const fresh = visit("7ac04e42-48c7-4023-a6e2-661b19a39dae", "2026-12-30");

  it("gives a visit its own ID when an unrelated one already has it, the same one each time", async () => {
    expect(fresh.clientSegmentId).toBe(old.clientSegmentId);
    const [renamed] = (await distinct([used(old)], [fresh])).segmentUpserts;
    expect(renamed).toEqual({ ...fresh, clientSegmentId: `${old.clientSegmentId}_2` });
    const [again] = (await distinct([used(old), used(fresh, renamed.clientSegmentId)], [fresh])).segmentUpserts;
    expect(again.clientSegmentId).toBe(renamed.clientSegmentId);
    // Still its own once the old one is gone.
    expect((await distinct([used(fresh, renamed.clientSegmentId)], [fresh])).segmentUpserts[0].clientSegmentId).toBe(renamed.clientSegmentId);
  });

  it("keeps the ID, and what was decided about it, when only the times moved", async () => {
    const output = await distinct([{ ...used(fresh), stoppedAt: "2026-12-30T10:20:00.000Z" }], [fresh]);
    expect(output.segmentUpserts[0]).toBe(fresh);
    expect((await distinct([], [fresh])).segmentUpserts[0]).toBe(fresh);
  });

  it("moves the trips that name a renamed visit with it, and tells two in one day's replay apart", async () => {
    const trip = {
      kind: "commute", clientSegmentId: "commute_a", fromStaySegmentId: fresh.clientSegmentId, toStaySegmentId: "stay_other",
      startedAt: "2026-12-30T11:00:00.000Z", stoppedAt: "2026-12-30T11:30:00.000Z",
      stops: [{ staySegmentId: fresh.clientSegmentId, startedAt: "2026-12-30T10:00:00.000Z" }],
      outingStayIds: [fresh.clientSegmentId, "stay_other"],
      legs: [{ clientSegmentId: "leg", fromStaySegmentId: fresh.clientSegmentId, toStaySegmentId: "stay_other",
        startedAt: "2026-12-30T11:00:00.000Z", stoppedAt: "2026-12-30T11:10:00.000Z" }]
    } as unknown as LocationSegment;
    const output = await distinct([], [old, fresh, trip], { fromStaySegmentId: fresh.clientSegmentId, startedAt: "2026-12-30T11:40:00.000Z" });
    expect(output.segmentUpserts.map((segment) => segment.clientSegmentId)).toEqual([old.clientSegmentId, `${old.clientSegmentId}_2`, "commute_a"]);
    expect(output.segmentUpserts[2]).toMatchObject({ fromStaySegmentId: `${old.clientSegmentId}_2`, toStaySegmentId: "stay_other",
      stops: [{ staySegmentId: `${old.clientSegmentId}_2` }], outingStayIds: [`${old.clientSegmentId}_2`, "stay_other"],
      legs: [{ clientSegmentId: "leg", fromStaySegmentId: `${old.clientSegmentId}_2`, toStaySegmentId: "stay_other" }] });
    expect(output.openTrip).toMatchObject({ fromStaySegmentId: `${old.clientSegmentId}_2` });
  });

  it("gives a trip's legs their own IDs too, since they stand in for it", async () => {
    const leg = (clientSegmentId: string, start: string, stop: string) => ({ kind: "commute", clientSegmentId, fromStaySegmentId: "stay_a",
      toStaySegmentId: "stay_b", startedAt: `2026-12-30T${start}:00.000Z`, stoppedAt: `2026-12-30T${stop}:00.000Z` });
    const trip = { ...leg("commute_a", "11:00", "11:30"), legs: [leg("commute_a", "11:00", "11:10"), leg("commute_old", "11:10", "11:30")] };
    const other = leg("commute_b", "12:00", "12:30");
    const later = { ...leg("commute_c", "13:00", "13:30"), legs: [leg("commute_b", "13:00", "13:10")] };
    const [first, , last] = (await distinct([{ id: "commute_old", startedAt: "2026-12-01T09:00:00.000Z", stoppedAt: "2026-12-01T09:30:00.000Z" }],
      [trip, other, later] as unknown as LocationSegment[])).segmentUpserts as unknown as Array<typeof trip>;
    // Its own trip's ID is fine: only one of the two is ever kept.
    expect(first.clientSegmentId).toBe("commute_a");
    expect(first.legs.map((item) => item.clientSegmentId)).toEqual(["commute_a", "commute_old_2"]);
    expect(last.legs.map((item) => item.clientSegmentId)).toEqual(["commute_b_2"]);
  });
});
