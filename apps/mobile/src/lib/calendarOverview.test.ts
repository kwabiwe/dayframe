import { describe, expect, it } from "vitest";
import { calendarArchiveWeek, calendarOverviewBlockGeometry, calendarOverviewDayKeys } from "./calendarOverview";

describe("Calendar overview", () => {
  const minute = (hour: number, minutes = 0, day = 30) => +new Date(2026, 10, day, hour, minutes);
  const bounds = { dayStartMs: minute(0), dayEndMs: +new Date(2026, 11, 1) };

  it("requests the same older week for adjacent days and leaves recent navigation local", () => {
    expect(calendarArchiveWeek("2026-11-30", "2026-12-03")).toBeNull();
    expect(calendarArchiveWeek("2026-10-11", "2026-12-03")).toBe("2026-10-05");
    expect(calendarArchiveWeek("2026-10-05", "2026-12-03")).toBe("2026-10-05");
    expect(calendarArchiveWeek("2026-10-12", "2026-12-03")).toBeNull();
    expect(calendarArchiveWeek("2026-11-24", "2026-12-03", 14)).toBeNull();
    expect(calendarArchiveWeek("2026-11-22", "2026-12-03", 14)).toBe("2026-11-16");
  });

  it("gives an entire Monday-based week across month boundaries", () => {
    expect(calendarOverviewDayKeys("2026-12-01", 7)).toEqual([
      "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06",
    ]);
    expect(calendarOverviewDayKeys("2026-12-01", 3)).toEqual(["2026-11-30", "2026-12-01", "2026-12-02"]);
  });

  it("draws adjacent one-minute blocks without covering earlier blocks", () => {
    const first = calendarOverviewBlockGeometry({ startedAtMs: minute(9), stoppedAtMs: minute(9, 1) }, bounds, minute(10), 0.5);
    const second = calendarOverviewBlockGeometry({ startedAtMs: minute(9, 1), stoppedAtMs: minute(9, 2) }, bounds, minute(10), 0.5);
    expect(first.height).toBeCloseTo(0.9);
    expect(first.top + first.height).toBeCloseTo(second.top);
  });

  it("clips an overnight block and places a running block in local clock time", () => {
    const overnight = calendarOverviewBlockGeometry({ startedAtMs: minute(23, 58, 29), stoppedAtMs: minute(0, 2) }, bounds, minute(10), 0.5);
    const running = calendarOverviewBlockGeometry({ startedAtMs: minute(9), stoppedAtMs: null }, bounds, minute(9, 10), 0.5);
    expect(overnight).toEqual({ top: 0, height: 1.8 });
    expect(running).toEqual({ top: 486, height: 9 });
  });
});
