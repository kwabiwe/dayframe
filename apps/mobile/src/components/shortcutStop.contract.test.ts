import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboard = readFileSync(new URL("./DayframeDashboard.tsx", import.meta.url), "utf8");

describe("shortcut Stop hand-off contract", () => {
  it("the Dashboard hands Stop requests to its targeted Stop only when authenticated with timer state", () => {
    expect(dashboard).toContain("useShortcutStopHandoff(authState === \"authenticated\" && data !== null, async (requestedAt) => {\n    await showQueuedLinkStart();");
    // The block shown as the link arrives is the one it stops, whatever is running once Undo settles.
    expect(dashboard).toContain("return shown ? stopActiveTimerRef.current(shown, new Date(requestedAt).toISOString()) : false;");
    expect(dashboard).toContain("stopActiveTimerRef.current = stopActiveTimer;");
    // stopActiveTimer persists a Stop aimed at the running entry, never an untargeted one.
    const start = dashboard.indexOf("async function stopActiveTimer(");
    expect(start).toBeGreaterThanOrEqual(0);
    const stop = dashboard.slice(start, dashboard.indexOf("async function deleteActiveTimer(", start));
    expect(stop).toContain("persistPendingTimerStop({");
    expect(stop).toContain("{ targetEntryId: persistedId }");
  });
});
