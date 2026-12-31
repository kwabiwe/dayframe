import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboard = readFileSync(new URL("./DayframeDashboard.tsx", import.meta.url), "utf8");

describe("shortcut Stop hand-off contract", () => {
  it("the Dashboard hands Stop requests to its targeted Stop only when authenticated with timer state", () => {
    expect(dashboard).toContain("useShortcutStopHandoff(authState === \"authenticated\" && data !== null, async (requestedAt) => {");
    const handOff = dashboard.slice(dashboard.indexOf("useShortcutStopHandoff(authState"), dashboard.indexOf("Linking.addEventListener(\"url\""));
    // Every wait is followed by a check that the same person is still signed in.
    expect(handOff).toMatch(/await showQueuedLinkStart\(\);\s+if \(!sameSession\(\)\) return false;/);
    // The block shown may not be what ran, so the Stop names its moment, saved before the block shown is stopped;
    // a Stop that couldn't be saved is never reported as done.
    expect(handOff.indexOf('stopScope: "running_at"')).toBeGreaterThan(0);
    expect(handOff.indexOf('stopScope: "running_at"')).toBeLessThan(handOff.indexOf("stopActiveTimerRef.current("));
    expect(handOff).toMatch(/if \(sameSession\(\)\) Alert\.alert\("Block not stopped"[^\n]+\n\s+return false;/);
    // Nothing is awaited between choosing the block shown and stopping it, and a later block is never chosen.
    const chosen = handOff.slice(handOff.indexOf("const shown = "), handOff.indexOf("stopActiveTimerRef.current("));
    expect(chosen).toContain("Date.parse(shown.startedAt) < requestedAt");
    expect(chosen.replace("if (target) await ", "")).not.toContain("await");
    // Every publication of server data, a recovery's too, first learns which block a temporary ID became.
    const recovered = dashboard.slice(dashboard.indexOf("async function applyRecoveredDashboardBootstrap("));
    expect(recovered.indexOf("of matches ?? []) optimisticTimerIds.current.set(")).toBeGreaterThan(0);
    expect(recovered.indexOf("of matches ?? []) optimisticTimerIds.current.set(")).toBeLessThan(recovered.indexOf("publishDashboardData(next)"));
    // Matches that couldn't be read leave the block's identity unknown, so the Watch keeps its Stop.
    expect(recovered).toContain("if (!matches) timerIdCorrelationsLoaded.current = false;");
    expect(dashboard.match(/timerIdCorrelationsLoaded\.current = durableWork\??\.timerAcknowledgements !== undefined;/g)).toHaveLength(2);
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
