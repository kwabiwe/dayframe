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
    // An answer the app asked for waits, and a crossing iOS reports replaces it, in the background as well.
    expect(patch).toContain("BOOL requested = [_requestedStates containsObject:identifier];");
    expect(patch).toContain("eventType:eventType initialState:YES];");
    expect(patch).not.toContain("UIApplicationStateBackground");
    for (const crossing of ["didEnterRegion", "didExitRegion"]) {
      expect(patch).toMatch(new RegExp(`${crossing}:\\(CLRegion \\*\\)region\\n.*\\n\\+\\s+\\[_pendingAnswers removeObjectForKey`));
    }
  });

  it("rejects a Visit iOS delivers after monitoring stopped", () => {
    const service = read("modules/dayframe-location-visits/ios/DayframeLocationVisitService.swift");
    for (const callback of ["didVisit visit: CLVisit) {", "didUpdateLocations locations: [CLLocation]) {"]) {
      expect(service.split(callback)[1].trimStart()).toMatch(/^guard admitsLocations else \{ return \}/);
    }
  });

  it("sends the moment Stop was pressed on the Watch", () => {
    expect(read("ios/DayframeWatch/DayframeWatchApp.swift"))
      .toContain('if case .stop(_, let at) = kind { message["stoppedAt"] = formatter.string(from: at) }');
  });

  it("lets only the newest press of an Apple Health switch change what is shown or saved", () => {
    const update = read("app/settings.tsx").split("async function updateHealthImportPreference(")[1].split("/** Saves a Health type's mapping")[0];
    expect(update.indexOf("showOnly(enabled)")).toBeLessThan(update.indexOf("await "));
    expect(update).toMatch(/if \(!stillWanted\(\)\) return;\s+const saved = await setHealthImportPreference/);
  });
});
