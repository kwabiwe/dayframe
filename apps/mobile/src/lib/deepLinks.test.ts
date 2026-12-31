import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  enqueueEvent: vi.fn()
}));

vi.mock("./api", () => ({
  enqueueEvent: apiMocks.enqueueEvent
}));

const account = vi.hoisted(() => ({ epoch: 0 }));
vi.mock("./mobileAccount", () => ({ currentMobileAccountEpoch: () => account.epoch }));

vi.mock("expo-linking", () => ({
  parse: vi.fn()
}));

const { enqueueShortcutAction, takeQueuedLinkStarts } = await import("./deepLinks");
const { resetShortcutStopRequestsForTests, takeShortcutStopRequest } = await import("./shortcutStopRequests");

describe("tocblocs deep links", () => {
  beforeEach(() => {
    apiMocks.enqueueEvent.mockReset();
    apiMocks.enqueueEvent.mockResolvedValue([]);
    takeQueuedLinkStarts();
  });

  it("queues a link Start as the app's own Start does, without requiring a category", async () => {
    await enqueueShortcutAction("action/start", {}, { route: "action/start" });

    const [event] = apiMocks.enqueueEvent.mock.calls[0]!;
    expect(event).toEqual({
      localId: expect.stringMatching(/^optimistic-active-timer:\d+:link\d+$/),
      source: "shortcut",
      type: "timer_start",
      occurredAt: expect.any(Date),
      categoryId: undefined,
      description: undefined,
      rawPayload: { route: "action/start", startedAt: event.occurredAt.toISOString() }
    });
    expect(takeQueuedLinkStarts()).toEqual([event.localId]);
    expect(takeQueuedLinkStarts()).toEqual([]);
  });

  it("keeps explicit Shortcut description values", async () => {
    await enqueueShortcutAction(
      "action/start",
      { category: "Family", description: "School pickup", workspace: "Personal" },
      { route: "action/start" }
    );

    expect(apiMocks.enqueueEvent).toHaveBeenCalledWith(expect.objectContaining({
      source: "shortcut",
      type: "timer_start",
      description: "School pickup",
      rawPayload: expect.objectContaining({ categoryName: "Family", route: "action/start", workspaceName: "Personal" })
    }));
  });

  it("starts one block for a link both URL handlers report, and tries again after a failed save", async () => {
    const link = () => enqueueShortcutAction("action/start", { description: "Reading" });
    apiMocks.enqueueEvent.mockRejectedValueOnce(new Error("Synthetic storage failure"));
    await expect(link()).rejects.toThrow("Synthetic storage failure");
    await Promise.all([link(), link()]);
    expect(apiMocks.enqueueEvent).toHaveBeenCalledTimes(2);
    expect(takeQueuedLinkStarts()).toHaveLength(1);
  });

  it("saves a Start before the Stop opened just after it, and stops at the moment asked for", async () => {
    resetShortcutStopRequestsForTests();
    let save!: (queue: unknown[]) => void;
    apiMocks.enqueueEvent.mockReturnValueOnce(new Promise((resolve) => { save = resolve; }));
    const starting = enqueueShortcutAction("action/start", { description: "Walk" });
    const before = Date.now();
    const stopping = enqueueShortcutAction("action/stop", {});
    const after = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(takeShortcutStopRequest()).toBeNull();
    save([]);
    await Promise.all([starting, stopping]);
    const requestedAt = takeShortcutStopRequest()!;
    expect(requestedAt).toBeGreaterThanOrEqual(before);
    expect(requestedAt).toBeLessThanOrEqual(after);
  });

  it("drops a Stop whose sign-in ended while the Start before it was being saved", async () => {
    resetShortcutStopRequestsForTests();
    let save!: (queue: unknown[]) => void;
    apiMocks.enqueueEvent.mockReturnValueOnce(new Promise((resolve) => { save = resolve; }));
    const starting = enqueueShortcutAction("action/start", { description: "Swim" });
    const stopping = enqueueShortcutAction("action/stop", {});
    account.epoch += 1;
    save([]);
    await Promise.all([starting, stopping]);
    expect(takeShortcutStopRequest()).toBeNull();
  });

  it("starts again after a Stop, while the other handler's report of the first link is still one block", async () => {
    resetShortcutStopRequestsForTests();
    const start = (reporter: "url" | "route") => enqueueShortcutAction("action/start", { description: "Stretch" }, { [reporter]: "x" });
    await start("url");
    await enqueueShortcutAction("action/stop", {});
    await start("route");
    expect(apiMocks.enqueueEvent).toHaveBeenCalledTimes(1);
    await start("url");
    await start("route");
    expect(apiMocks.enqueueEvent).toHaveBeenCalledTimes(2);
  });

  it("hands a Shortcut Stop to the Dashboard instead of queueing a Stop with no target", async () => {
    // An untargeted timer_stop is marked permanently failed when the queue is read and never sent.
    resetShortcutStopRequestsForTests();
    await enqueueShortcutAction("action/stop", {}, { route: "action/stop" });
    await enqueueShortcutAction("action/stop", {}, { url: "dayframe://action/stop" });

    expect(apiMocks.enqueueEvent).not.toHaveBeenCalled();
    expect(takeShortcutStopRequest()).toEqual(expect.any(Number));
    expect(takeShortcutStopRequest()).toBeNull();
  });
});
