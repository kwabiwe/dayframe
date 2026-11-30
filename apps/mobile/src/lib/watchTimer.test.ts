import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ NativeEventEmitter: class {}, NativeModules: {}, Platform: { OS: "ios" } }));

import { blockColorsFor, paletteColorFor } from "@dayframe/shared";
import { buildWatchDisplay, WATCH_NEUTRAL_FILL, WATCH_SEGMENT_LIMIT, watchStopTime } from "./watchTimer";

describe("buildWatchDisplay", () => {
  it("names the running activity in its dark block colours and keeps its description", () => {
    const display = buildWatchDisplay({
      activeEntry: { id: "block-1", categoryName: "Deep work", categoryColor: "blue", categoryId: "cat-1", description: " Watch concepts " },
      segments: [],
      totalSeconds: 0,
      goalMinutes: 480,
    });
    const colors = blockColorsFor("blue", "dark", "Deep work");
    expect(display).toMatchObject({
      entryId: "block-1",
      activityName: "Deep work",
      activityFill: colors.fill,
      activityText: colors.text,
      title: "Watch concepts",
      goalSeconds: 28_800,
    });
  });

  it("sends a bare block with no activity colours and no placeholder title", () => {
    const display = buildWatchDisplay({
      activeEntry: { id: "block-1", categoryName: null, categoryColor: null, categoryId: null, description: "  " },
      segments: [],
      totalSeconds: 0,
      goalMinutes: 0,
    });
    expect(display).toMatchObject({ activityName: null, activityFill: null, activityText: null, title: null, goalSeconds: null });
  });

  it("rounds today down to whole minutes and limits the strip", () => {
    const segments = Array.from({ length: 6 }, (_, index) => ({ name: `A${index}`, color: index === 1 ? null : "lime", seconds: 600 + index * 61 }));
    const display = buildWatchDisplay({ activeEntry: null, segments, totalSeconds: 12_345, goalMinutes: null });
    expect(display.todaySeconds).toBe(12_300);
    expect(display.segments).toHaveLength(WATCH_SEGMENT_LIMIT);
    expect(display.segments[0]).toEqual({ fill: paletteColorFor("lime", "A0", "dark"), seconds: 600 });
    expect(display.segments[1]).toEqual({ fill: WATCH_NEUTRAL_FILL, seconds: 660 });
    expect(display.segments.every((segment) => segment.seconds % 60 === 0)).toBe(true);
  });

  it("reads the same within a minute, so the Watch is told at most once a minute", () => {
    const at = (seconds: number) => buildWatchDisplay({
      activeEntry: null,
      segments: [{ name: "Gym", color: "lime", seconds }],
      totalSeconds: seconds,
      goalMinutes: 480,
    });
    expect(JSON.stringify(at(3_601))).toBe(JSON.stringify(at(3_659)));
    expect(JSON.stringify(at(3_660))).not.toBe(JSON.stringify(at(3_659)));
  });
});

describe("watchStopTime", () => {
  const start = "2026-11-28T10:00:00.000Z";
  const now = Date.parse("2026-11-28T11:00:00.000Z");

  it("stops now when the Watch sent no time", () => {
    expect(watchStopTime(start, undefined, now)).toBe("2026-11-28T11:00:00.000Z");
    expect(watchStopTime(start, "not a time", now)).toBe("2026-11-28T11:00:00.000Z");
  });

  it("keeps a queued Stop at the moment it was pressed", () => {
    expect(watchStopTime(start, "2026-11-28T10:25:00.000Z", now)).toBe("2026-11-28T10:25:00.000Z");
  });

  it("never stops before the block began or after now", () => {
    expect(watchStopTime(start, "2026-11-28T09:00:00.000Z", now)).toBe(start);
    expect(watchStopTime(start, "2026-11-28T12:00:00.000Z", now)).toBe("2026-11-28T11:00:00.000Z");
  });
});
