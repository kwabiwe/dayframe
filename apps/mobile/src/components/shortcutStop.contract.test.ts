import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboard = readFileSync(new URL("./DayframeDashboard.tsx", import.meta.url), "utf8");

describe("shortcut Stop hand-off contract", () => {
  it("the Dashboard hands Stop requests to its targeted Stop only when authenticated with timer state", () => {
    expect(dashboard).toContain("useShortcutStopHandoff(authState === \"authenticated\" && data !== null, async (requestedAt) => {");
    const handOff = dashboard.slice(dashboard.indexOf("useShortcutStopHandoff(authState"), dashboard.indexOf("Linking.addEventListener(\"url\""));
    // Every wait is followed by a check that the same person is still signed in.
    expect(handOff).toMatch(/await showQueuedLinkStart\(\);\s+if \(!sameSession\(\)\) return false;/);
    expect(handOff).toMatch(/await hasWaitingShortcutStart\([^;]+;\s+if \(!sameSession\(\)\) return false;/);
    // A block that isn't shown is stopped by its moment, never dropped.
    expect(handOff).toContain('stopScope: "running_at"');
    // A Stop waits for a Start still being shown.
    expect(dashboard).toContain("linkStartShown.current.then(projectQueuedLinkStart)");
    // The block shown as the link arrives is the one it stops, whatever is running once Undo settles.
    expect(dashboard).toContain("if (shown && !waiting) return stopActiveTimerRef.current(shown, new Date(requestedAt).toISOString());");
    expect(dashboard).toContain("stopActiveTimerRef.current = stopActiveTimer;");
    // stopActiveTimer persists a Stop aimed at the running entry, never an untargeted one.
    const start = dashboard.indexOf("async function stopActiveTimer(");
    expect(start).toBeGreaterThanOrEqual(0);
    const stop = dashboard.slice(start, dashboard.indexOf("async function deleteActiveTimer(", start));
    expect(stop).toContain("persistPendingTimerStop({");
    expect(stop).toContain("{ targetEntryId: persistedId }");
  });
});
