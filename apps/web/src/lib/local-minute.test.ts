import { describe, expect, it } from "vitest";
import { dateTimeLocalInputToIsoCandidates, localMinuteNearest } from "./format";

describe("localMinuteNearest", () => {
  it("returns an ordinary minute whatever the original", () => {
    expect(localMinuteNearest("2026-08-04T09:30", "2026-08-04T01:00:00.000Z")).toBe(dateTimeLocalInputToIsoCandidates("2026-08-04T09:30")[0]);
  });

  it("keeps the original's occurrence of a repeated minute, and has none for a skipped one", () => {
    // Whichever zone the tests run in: find this year's changes, if it has any.
    const minutes = Array.from({ length: 365 * 24 }, (_, hour) => {
      const date = new Date(Date.UTC(2026, 0, 1, hour, 30));
      const pad = (value: number) => String(value).padStart(2, "0");
      return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:30`;
    });
    for (const minute of minutes) {
      const candidates = dateTimeLocalInputToIsoCandidates(minute);
      if (candidates.length === 1) continue;
      if (!candidates.length) expect(localMinuteNearest(minute, "2026-06-01T00:00:00.000Z")).toBeNull();
      for (const candidate of candidates) expect(localMinuteNearest(minute, candidate)).toBe(candidate);
    }
  });
});
