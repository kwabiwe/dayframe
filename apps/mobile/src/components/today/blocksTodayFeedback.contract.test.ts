import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dashboard = readFileSync(fileURLToPath(new URL("../DayframeDashboard.tsx", import.meta.url)), "utf8");

const timerSurface = readFileSync(fileURLToPath(new URL("../accessibility/TodayTimerSurface.tsx", import.meta.url)), "utf8");

function body(start: string) {
  const index = dashboard.indexOf(start);
  expect(index).toBeGreaterThan(-1);
  return dashboard.slice(index, dashboard.indexOf("\n  }\n", index));
}

// motion.md: haptics and landings confirm committed actions only, never refresh or rollback.
describe("Today Blocks feedback", () => {
  it("plays Start feedback only after the local start is accepted", () => {
    const start = body("function startFromToday(");
    expect(start).toMatch(/startTask\([^)]*\)\.then\(\(accepted\) => \{\s*if \(!accepted\) return;\s*playHaptic\("start"\);\s*setLiveLanding\(nextLandingRequest\(\)\);/);
  });

  it("plays the Stop composite and lands or flies the stopped row only after the Stop intent persists", () => {
    const stop = body("function stopFromToday(");
    expect(stop).toContain("const entryId = latestData.current?.activeEntry?.id;");
    // Reduce Motion (or nothing to measure) keeps the row landing; otherwise the flight measures first.
    expect(stop).toMatch(/if \(reduceMotion \|\| !entryId \|\| !presentation \|\| !stopFlightOverlayReady\(\)\) \{\s*runStopFromToday\(entryId, null\);/);
    const run = body("function runStopFromToday(");
    expect(run).toMatch(/if \(!accepted \|\| !entryId\) \{\s*dropFlight\(\);\s*return;\s*\}[\s\S]*?if \(flightToken !== null && !stopFlightLedger\.isLive\(flightToken\)\) return;\s*playHaptic\("stop", flightToken !== null \? \{ stopLandingDelayMs: STOP_FLIGHT\.durationMs \} : undefined\);[\s\S]*?setLiveLanding\(null\);\s*if \(flightToken === null \|\| !flightHasRow\) \{[\s\S]*?setRowLanding\(nextLandingRequest\(\[entryId\]\)\);/);
    // A Stop that throws drops the ghost too.
    expect(run).toContain("}, dropFlight);");
    // A refused Stop drops the ghost before any haptic.
    expect(run.indexOf("dropFlight();")).toBeLessThan(run.indexOf("playHaptic"));
  });

  it("warns on a committed delete and lands restored rows on Undo", () => {
    expect(dashboard).toContain('if (coordinator.activate(prepared.token)) playHaptic("delete");');
    const undo = body("function undoDeletion(");
    expect(undo).toContain("getDeletionCoordinator().undo(pendingDeletion.token);");
    expect(undo).not.toContain('playHaptic("undoRestore")');
    const restore = body("function getDeletionCoordinator(");
    expect(restore).toMatch(/undoHeldTimeEntryDeletes\(owner, commandIds, isCurrent\)\.then\(\(undone\) => \{\s*if \(!isCurrent\(\)\) return;\s*if \(!undone\) \{\s*reportFailure\(\);\s*return;\s*\}[\s\S]*?playHaptic\("undoRestore"\);\s*setRowLanding\(nextLandingRequest\(entryIds\)\);/);
  });

  it("never plays haptics from refresh, reconciliation or rollback paths", () => {
    const calls = [...dashboard.matchAll(/playHaptic\("(\w+)"[,)]/g)].map((match) => match[1]);
    // "tick" is the selection haptic for tapping a day in "Earlier this week" and for tapping
    // "Where today went" and a Calendar layout choice (user actions).
    // The second "start" is the sheet's Start again for a bare block (a committed user action).
    // Undo haptics confirm a drag edit, a deletion, a Calendar List answer, a place's Logs as, or a running Split.
    expect(calls.sort()).toEqual([
      "delete", "delete", "start", "start", "stop", "tick", "tick", "tick",
      "undoRestore", "undoRestore", "undoRestore", "undoRestore", "undoRestore"
    ]);
    expect(dashboard).toMatch(/const changeCalendarMode = \(mode: WideCalendarMode\) => \{\s*playHaptic\("tick"\)/);
    expect(dashboard).toContain("onChange={changeCalendarMode}");
    expect(dashboard).toContain("onChangeMode={changeCalendarMode}");
    const drag = body("async function saveCalendarDrag(");
    expect(drag).toMatch(/undoHeldTimeEntryUpdate\([^)]*\)\.then\(\(undone\) => \{\s*if \(!undone\) return;[\s\S]*?if \(!undoStillCurrent\(\)\) return;[\s\S]*?playHaptic\("undoRestore"\);/);
    expect(body("const openCalendarDay = useCallback(")).toContain('playHaptic("tick")');
    expect(body("const openReportsToday = useCallback(")).toContain('playHaptic("tick")');
    for (const path of ["function rejectOptimisticTimerStart(", "async function syncQueuedEventsAndReload("]) {
      const index = dashboard.indexOf(path);
      if (index >= 0) expect(body(path)).not.toContain("playHaptic(");
    }
  });

  it("does not fade the live block's details in on Start; the expansion only fades them out on Stop", () => {
    expect(dashboard).toMatch(/useLayoutEffect\(\(\) => \{\s*const toValue = hasLiveActiveTimer \? 1 : 0;[\s\S]*?if \(reduceMotion \|\| hasLiveActiveTimer\) \{\s*activeTimerExpansion\.setValue\(toValue\);/);
  });

  it("moves Today's checks chip with the card and mosaic above it (location v4 step 14)", () => {
    expect(dashboard).toContain("checks={<TodayChecksChip ");
    expect(timerSurface).toContain("<Reanimated.View layout={layout}>{checks}</Reanimated.View>");
  });
});
