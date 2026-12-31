import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TimerCacheAcknowledgement } from "./timerCacheAcknowledgements";

const h = vi.hoisted(() => ({ correlations: new Map<string, string>(), receipts: [] as unknown[], unreadable: false }));
vi.mock("./api", () => ({ readQueue: vi.fn(async () => []), readTimerEntryIdCorrelations: vi.fn(async () => new Map(h.correlations)) }));
vi.mock("./durableLocalProjection", () => ({ projectDurableLocalWork: vi.fn() }));
vi.mock("./shortcuts", () => ({ readPendingNativeEntryStops: vi.fn(async () => []) }));
vi.mock("./timeEntryOutbox", () => ({ readPendingTimeEntryCommands: vi.fn(async () => []) }));
vi.mock("./timerCacheAcknowledgements", () => ({ readTimerCacheAcknowledgements: vi.fn(async () => { if (h.unreadable) throw new Error("unreadable"); return h.receipts; }) }));
vi.mock("./timerStopOutbox", () => ({ readPendingTimerStops: vi.fn(async () => []), pendingTimerStopsForOwner: (stops: unknown[]) => stops }));
const { readDurableLocalWork, readTimerIdMatches } = await import("./durableLocalWork");

const owner = { userId: "user", workspaceId: "workspace" };
const local = "optimistic-active-timer:1";
const started = (commandId: string, id: string) =>
  ({ commandId, revision: 1, effect: { kind: "start", block: { id } } }) as unknown as TimerCacheAcknowledgement;

describe("durable local work", () => {
  beforeEach(() => { h.correlations.clear(); h.receipts = []; h.unreadable = false; });

  it("knows which block a synced Start became when only its receipt was saved", async () => {
    h.receipts = [started(local, "real"), started("edit-command", "other")];
    expect([...(await readDurableLocalWork(owner)).correlations]).toEqual([[local, "real"]]);
    expect([...await readTimerIdMatches(owner)]).toEqual([[local, "real"]]);
  });

  it("says when the receipts couldn't be read, instead of taking them for none", async () => {
    h.unreadable = true;
    expect((await readDurableLocalWork(owner)).timerAcknowledgements).toBeUndefined();
    await expect(readTimerIdMatches(owner)).rejects.toThrow("unreadable");
  });

  it("keeps a match already saved", async () => {
    h.correlations.set(local, "saved");
    h.receipts = [started(local, "real")];
    expect((await readDurableLocalWork(owner)).correlations.get(local)).toBe("saved");
  });
});
