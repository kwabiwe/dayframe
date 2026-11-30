import { describe, expect, it } from "vitest";
import { dashboardPresentationLayout } from "./dashboardPresentationLayout";

describe("adaptive dashboard layout", () => {
  it.each([
    [375, 1, false],
    [440, 1, false],
    [626, 3, false],
    [744, 3, true],
    [834, 3, true],
    [1_024, 7, true],
    [1_366, 7, true],
  ])("lays out a %i-point window", (width, calendarColumns, split) => {
    expect(dashboardPresentationLayout(width, 1)).toEqual({ calendarColumns, split });
  });

  it("uses fewer panes when text requires more room", () => {
    expect(dashboardPresentationLayout(834, 2)).toEqual({ calendarColumns: 1, split: false });
    expect(dashboardPresentationLayout(1_366, 2)).toEqual({ calendarColumns: 3, split: true });
  });
});
