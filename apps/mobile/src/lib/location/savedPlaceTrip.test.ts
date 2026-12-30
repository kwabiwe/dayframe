import { describe, expect, it } from "vitest";
import type { DayframeMotionActivityRecord } from "../../../modules/dayframe-motion-activity";
import { savedPlaceTripMode } from "./savedPlaceTrip";

const minute = 60_000;

function motion(at: number, activity: "stationary" | "walking" | "automotive"): DayframeMotionActivityRecord {
  return {
    startMs: at * minute, confidence: "high", stationary: activity === "stationary",
    walking: activity === "walking", automotive: activity === "automotive",
    cycling: false, running: false, unknown: false
  };
}

describe("savedPlaceTripMode", () => {
  it("recognises a direct trip with a brief stop", () => {
    expect(savedPlaceTripMode([motion(-1, "automotive"), motion(5, "stationary"), motion(6, "automotive")], 0, 12 * minute))
      .toBe("automotive");
  });

  it("uses an intermediate stop or missing motion to leave a trip unlogged", () => {
    expect(savedPlaceTripMode([motion(0, "automotive"), motion(4, "stationary"), motion(9, "automotive")], 0, 20 * minute))
      .toBeNull();
    expect(savedPlaceTripMode([motion(0, "automotive"), motion(4, "stationary"), motion(7, "automotive")], 0, 20 * minute))
      .toBeNull();
    expect(savedPlaceTripMode([motion(5, "walking")], 0, 20 * minute)).toBeNull();
    expect(savedPlaceTripMode([], 0, 20 * minute)).toBeNull();
  });

  it("does not infer coverage from a truncated history or an unusually long window", () => {
    expect(savedPlaceTripMode(Array.from({ length: 200 }, (_, index) => motion(index / 60, "walking")), 0, 10 * minute)).toBeNull();
    expect(savedPlaceTripMode([motion(0, "walking")], 0, 91 * minute)).toBeNull();
  });
});
