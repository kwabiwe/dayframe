import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboard = readFileSync(new URL("./DayframeDashboard.tsx", import.meta.url), "utf8");

describe("shortcut Stop hand-off contract", () => {
  it("the Dashboard hands Stop requests to its targeted Stop only when authenticated with timer state", () => {
    expect(dashboard).toContain("useShortcutStopHandoff(authState === \"authenticated\" && data !== null, async (requestedAt) => {");
    const handOff = dashboard.slice(dashboard.indexOf("useShortcutStopHandoff(authState"), dashboard.indexOf("Linking.addEventListener(\"url\""));
    // Every wait is followed by a check that the same person is still signed in.
    expect(handOff).toMatch(/await showQueuedLinkStart\(\);\s+if \(!sameSession\(\)\) return false;/);
    expect(handOff).toMatch(/await stopActiveTimerRef\.current\([^;]+;\s+if \(!sameSession\(\)\) return stopped;/);
    // The block shown may not be what ran, so the Stop always names its moment too.
    expect(handOff).toContain('stopScope: "running_at"');
    // Nothing is awaited between choosing the block shown and stopping it, and a later block is never chosen.
    const chosen = handOff.slice(handOff.indexOf("const shown = "), handOff.indexOf("stopActiveTimerRef.current("));
    expect(chosen).toContain("Date.parse(shown.startedAt) < requestedAt");
    expect(chosen.replace("target ? await ", "")).not.toContain("await");
    // A Stop waits for a Start still being shown.
    expect(dashboard).toContain("linkStartShown.current.then(projectQueuedLinkStart)");
    expect(dashboard).toContain("stopActiveTimerRef.current = stopActiveTimer;");
    // stopActiveTimer persists a Stop aimed at the running entry, never an untargeted one.
    const start = dashboard.indexOf("async function stopActiveTimer(");
    expect(start).toBeGreaterThanOrEqual(0);
    const stop = dashboard.slice(start, dashboard.indexOf("async function deleteActiveTimer(", start));
    expect(stop).toContain("persistPendingTimerStop({");
    expect(stop).toContain("{ targetEntryId: persistedId }");
  });
});
