import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const dashboard = read("src/components/DayframeDashboard.tsx");

// Full review, 30 Dec 2026: component wiring with no unit seam of its own.
describe("account and block ownership in the iPhone screens", () => {
  it("keeps the running editor on the block it was opened for", () => {
    expect(dashboard).toContain("timerEntryIdentity(activeEntryForDisplay.id) !== timerEntryIdentity(presentedActiveEntry.id));");
    expect(dashboard).toContain("const retainedActiveEntryForSheet = editedBlockReplaced ? presentedActiveEntry");
    expect(dashboard).not.toContain("onStop={stopActiveTimer}");
  });

  it("shows a queued Start only while its own session is signed in", () => {
    const start = dashboard.slice(dashboard.indexOf("async function startTaskWith("), dashboard.indexOf("function rejectOptimisticTimerStart("));
    const queued = start.indexOf("await enqueueEvent(");
    const check = start.lastIndexOf("if (generation !== noticeSessionGeneration.current)");
    expect(check).toBeGreaterThan(queued);
    expect(check).toBeLessThan(start.indexOf("optimisticStartTimer(current, pendingEntry)"));
  });

  it("names one save per Add time draft", () => {
    expect(dashboard).toContain("manualEntryCommandId.current ??=");
    expect(dashboard.slice(dashboard.indexOf("function presentManualEntry("), dashboard.indexOf("function presentCompletedEntry("))).toContain("manualEntryCommandId.current = null;");
  });

  it("saves the Apple Health choices before connecting starts automatic sync", () => {
    const connect = read("app/onboarding.tsx").split("function connectHealth()")[1].split("function turnOnReminders()")[0];
    expect(connect.indexOf("await applyHealthPick(pick)")).toBeGreaterThan(-1);
    expect(connect.indexOf("await applyHealthPick(pick)")).toBeLessThan(connect.indexOf("requestHealthKitPermissions()"));
  });

  it("tells a state found on opening the app from a crossing iOS saw", () => {
    const patch = read("../../patches/expo-location+56.0.23.patch");
    expect(patch).toContain('+                           @"initialState": @(initialState),');
    expect(patch).toContain("applicationState != UIApplicationStateBackground;");
  });
});
