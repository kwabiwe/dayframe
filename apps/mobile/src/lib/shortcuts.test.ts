import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enqueueEvent: vi.fn(),
  quarantine: vi.fn(async (_actions: readonly unknown[]) => undefined),
  pendingShortcutEvents: vi.fn(),
  removeShortcutEvents: vi.fn(),
  setShortcutCatalog: vi.fn(),
  settingsWrites: vi.fn(),
  settingsStore: new Map<string, unknown>()
}));

vi.mock("react-native", () => ({
  NativeModules: {
    DayframeLiveActivityModule: {
      pendingShortcutEvents: mocks.pendingShortcutEvents,
      removeShortcutEvents: mocks.removeShortcutEvents,
      setShortcutCatalog: mocks.setShortcutCatalog
    }
  },
  Platform: { OS: "ios" },
  Settings: {
    get: (key: string) => mocks.settingsStore.get(key),
    set: (settings: Record<string, unknown>) => {
      mocks.settingsWrites(settings);
      for (const [key, value] of Object.entries(settings)) {
        mocks.settingsStore.set(key, value);
      }
    }
  }
}));

vi.mock("./api", () => ({
  quarantineUnownedShortcutActions: mocks.quarantine,
  readQueue: async () => [],
  // The drain batches the backlog; each event still reaches the per-event mock in order.
  enqueueEvents: async (events: unknown[]) => {
    for (let index = 0; index < events.length; index++) {
      try {
        await mocks.enqueueEvent(events[index]);
      } catch (error) {
        return { acceptedCount: index, error };
      }
    }
    return { acceptedCount: events.length };
  }
}));

vi.mock("./mobileAccount", () => ({
  mobileAccountOwnersEqual: (
    left: { userId?: string; workspaceId?: string } | null,
    right: { userId?: string; workspaceId?: string } | null
  ) => left?.userId === right?.userId && left?.workspaceId === right?.workspaceId,
  readActiveMobileAccount: vi.fn(async () => ({ userId: "user-1", workspaceId: "workspace-1" }))
}));

const {
  clearActiveOwnerNativeShortcutQueue,
  clearShortcutCatalog,
  drainNativeShortcutQueue,
  getNativeShortcutPendingCount,
  hasWaitingShortcutStart,
  readPendingNativeEntryStops,
  syncShortcutCatalog
} = await import("./shortcuts");
const OWNER = { userId: "user-1", workspaceId: "workspace-1" };

describe("native Shortcut bridge", () => {
  beforeEach(() => {
    mocks.enqueueEvent.mockReset();
    mocks.enqueueEvent.mockResolvedValue([]);
    mocks.pendingShortcutEvents.mockReset();
    mocks.pendingShortcutEvents.mockResolvedValue([]);
    mocks.removeShortcutEvents.mockReset();
    mocks.removeShortcutEvents.mockResolvedValue(0);
    mocks.settingsStore.clear();
    mocks.settingsWrites.mockReset();
    mocks.setShortcutCatalog.mockReset();
    mocks.setShortcutCatalog.mockImplementation(async (value: string) => {
      mocks.settingsStore.set("dayframe.shortcutCatalog.v1", value);
    });
  });

  it("writes the catalog natively, never through React Native's Settings", () => {
    const bootstrap = {
      user: { id: "user-1", email: "user@example.com", name: "User" },
      workspace: { id: "workspace-1", name: "Personal" },
      categories: [{ id: "category-1", name: "Focus", color: "lime", isPinned: true }]
    };

    syncShortcutCatalog(bootstrap);
    expect(mocks.setShortcutCatalog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(mocks.setShortcutCatalog.mock.calls[0]?.[0])).workspace.id).toBe("workspace-1");

    clearShortcutCatalog();
    expect(mocks.setShortcutCatalog).toHaveBeenLastCalledWith("");
    expect(mocks.settingsWrites).not.toHaveBeenCalled();
  });

  it("mirrors non-secret native Shortcut config with the catalog", () => {
    syncShortcutCatalog({
      user: { id: "user-1", email: "user@example.com", name: "User" },
      workspace: { id: "workspace-1", name: "Personal" },
      categories: [
        { id: "category-2", name: "Family", color: "coral", isPinned: true },
        { id: "category-1", name: "Focus", color: "lime", isPinned: true }
      ]
    });

    expect(JSON.parse(String(mocks.settingsStore.get("dayframe.shortcutCatalog.v1")))).toEqual({
      user: { id: "user-1" },
      workspace: { id: "workspace-1", name: "Personal" },
      categories: [
        { color: "#F2475E", id: "category-2", lightColor: "#D0344C", name: "Family" },
        { color: "#16D2A6", id: "category-1", lightColor: "#0FBF95", name: "Focus" }
      ]
    });
  });

  it("reads this account's Lock Screen Stops still in the native queue without moving them (Codex r1 on #578)", async () => {
    const stop = {
      localId: "ios-live-activity-stop-1",
      type: "timer_stop",
      occurredAt: "2026-10-24T09:00:00.000Z",
      rawPayload: { origin: "ios_live_activity", stopScope: "entry", targetActivityId: "activity-1", targetEntryId: "entry-1" },
      userId: OWNER.userId,
      workspaceId: OWNER.workspaceId
    };
    mocks.pendingShortcutEvents.mockResolvedValue([
      stop,
      { ...stop, localId: "other-account", userId: "user-2" },
      { ...stop, localId: "legacy-unscoped", userId: undefined, workspaceId: undefined },
      { ...stop, localId: "running-at", rawPayload: { origin: "ios_app_shortcut", stopScope: "running_at" } },
      { ...stop, localId: "start", type: "shortcut_action" }
    ]);

    const stops = await readPendingNativeEntryStops(OWNER);

    expect(stops).toEqual([{
      ...OWNER,
      localId: "ios-live-activity-stop-1",
      source: "shortcut",
      type: "timer_stop",
      occurredAt: new Date("2026-10-24T09:00:00.000Z"),
      queuedAt: "2026-10-24T09:00:00.000Z",
      rawPayload: stop.rawPayload
    }]);
    expect(mocks.removeShortcutEvents).not.toHaveBeenCalled();
    expect(mocks.enqueueEvent).not.toHaveBeenCalled();
  });

  it("finds a Siri Start of this account still waiting in the native queue, between two moments", async () => {
    const start = { localId: "siri-start", type: "shortcut_action", occurredAt: "2026-10-24T09:00:00.000Z", rawPayload: {}, userId: OWNER.userId, workspaceId: OWNER.workspaceId };
    const at = Date.parse(start.occurredAt);
    mocks.pendingShortcutEvents.mockResolvedValue([start]);
    expect(await hasWaitingShortcutStart(OWNER, Number.NEGATIVE_INFINITY, at + 1)).toBe(true);
    expect(await hasWaitingShortcutStart(OWNER, at + 1, at + 2)).toBe(false);
    expect(await hasWaitingShortcutStart(OWNER, at - 2, at - 1)).toBe(false);
    mocks.pendingShortcutEvents.mockResolvedValue([{ ...start, userId: "user-2" }, { ...start, type: "timer_stop" }]);
    expect(await hasWaitingShortcutStart(OWNER, Number.NEGATIVE_INFINITY, at + 1)).toBe(false);
  });

  it("moves native pending Shortcut events into the normal offline queue", async () => {
    mocks.pendingShortcutEvents.mockResolvedValue([
      {
        localId: "native-shortcut-1",
        type: "shortcut_action",
        occurredAt: "2026-07-12T03:50:00.000Z",
        categoryId: "category-1",
        description: "School run",
        rawPayload: { origin: "ios_app_intent", categoryName: "Family" },
        userId: OWNER.userId,
        workspaceId: OWNER.workspaceId
      },
      {
        localId: "native-shortcut-2",
        type: "timer_stop",
        occurredAt: "2026-07-12T04:05:00.000Z",
        rawPayload: { origin: "ios_app_intent" },
        userId: OWNER.userId,
        workspaceId: OWNER.workspaceId
      }
    ]);

    await expect(drainNativeShortcutQueue(OWNER)).resolves.toEqual({
      transferredCount: 2,
      transferredLocalIds: ["native-shortcut-1", "native-shortcut-2"]
    });

    expect(mocks.enqueueEvent).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueEvent).toHaveBeenNthCalledWith(1, {
      owner: OWNER,
      localId: "native-shortcut-1",
      source: "shortcut",
      type: "shortcut_action",
      occurredAt: new Date("2026-07-12T03:50:00.000Z"),
      categoryId: "category-1",
      description: "School run",
      rawPayload: { origin: "ios_app_intent", categoryName: "Family" }
    });
    expect(mocks.enqueueEvent).toHaveBeenNthCalledWith(2, {
      owner: OWNER,
      localId: "native-shortcut-2",
      source: "shortcut",
      type: "timer_stop",
      occurredAt: new Date("2026-07-12T04:05:00.000Z"),
      categoryId: undefined,
      description: undefined,
      rawPayload: { origin: "ios_app_intent" }
    });
    expect(mocks.removeShortcutEvents).toHaveBeenCalledWith(["native-shortcut-1", "native-shortcut-2"]);
  });

  it("only acknowledges native Shortcut events that transferred before a failure", async () => {
    mocks.pendingShortcutEvents.mockResolvedValue([
      {
        localId: "native-shortcut-1",
        type: "shortcut_action",
        occurredAt: "2026-07-12T03:50:00.000Z",
        rawPayload: { origin: "ios_app_intent" },
        userId: OWNER.userId,
        workspaceId: OWNER.workspaceId
      },
      {
        localId: "native-shortcut-2",
        type: "timer_stop",
        occurredAt: "2026-07-12T04:05:00.000Z",
        rawPayload: { origin: "ios_app_intent" },
        userId: OWNER.userId,
        workspaceId: OWNER.workspaceId
      }
    ]);
    mocks.enqueueEvent
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("AsyncStorage failed"));

    await expect(drainNativeShortcutQueue(OWNER)).rejects.toThrow("AsyncStorage failed");

    expect(mocks.removeShortcutEvents).toHaveBeenCalledWith(["native-shortcut-1"]);
  });

  it("counts and drains only native events owned by the active account", async () => {
    mocks.pendingShortcutEvents.mockResolvedValue([
      {
        localId: "owned",
        type: "shortcut_action",
        occurredAt: "2026-07-12T03:50:00.000Z",
        userId: OWNER.userId,
        workspaceId: OWNER.workspaceId
      },
      {
        localId: "other-account",
        type: "shortcut_action",
        occurredAt: "2026-07-12T03:51:00.000Z",
        userId: "user-2",
        workspaceId: "workspace-2"
      }
    ]);

    await expect(getNativeShortcutPendingCount(OWNER)).resolves.toBe(1);
    await expect(drainNativeShortcutQueue(OWNER)).resolves.toMatchObject({
      transferredCount: 1,
      transferredLocalIds: ["owned"]
    });
    expect(mocks.removeShortcutEvents).toHaveBeenCalledWith(["owned"]);
  });

  it("removes native events without an account instead of sending them for whoever is signed in", async () => {
    mocks.pendingShortcutEvents.mockResolvedValue([{
      localId: "legacy-unscoped",
      type: "shortcut_action",
      occurredAt: "2026-07-12T03:50:00.000Z"
    }]);

    await expect(getNativeShortcutPendingCount(OWNER)).resolves.toBe(0);
    await expect(drainNativeShortcutQueue(OWNER)).resolves.toEqual({ transferredCount: 0, transferredLocalIds: [] });
    expect(mocks.enqueueEvent).not.toHaveBeenCalled();
    expect(mocks.quarantine).toHaveBeenLastCalledWith([expect.objectContaining({ localId: "legacy-unscoped", type: "shortcut_action" })]);
    expect(mocks.removeShortcutEvents).toHaveBeenCalledWith(["legacy-unscoped"]);
    expect(mocks.quarantine.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.removeShortcutEvents.mock.invocationCallOrder.at(-1)!);
  });

  it("leaves an action without an account in the native queue when it can't be kept aside", async () => {
    mocks.pendingShortcutEvents.mockResolvedValue([{ localId: "legacy-unscoped", type: "timer_stop" }]);
    mocks.quarantine.mockRejectedValueOnce(new Error("storage full"));
    await expect(drainNativeShortcutQueue(OWNER)).resolves.toEqual({ transferredCount: 0, transferredLocalIds: [] });
    expect(mocks.removeShortcutEvents).not.toHaveBeenCalled();
  });

  it("does not adopt partially scoped or other-account native events", async () => {
    mocks.pendingShortcutEvents.mockResolvedValue([
      {
        localId: "missing-workspace",
        type: "shortcut_action",
        userId: OWNER.userId
      },
      {
        localId: "other-account",
        type: "shortcut_action",
        userId: "user-2",
        workspaceId: "workspace-2"
      }
    ]);

    await expect(getNativeShortcutPendingCount(OWNER)).resolves.toBe(0);
    await expect(drainNativeShortcutQueue(OWNER)).resolves.toEqual({
      transferredCount: 0,
      transferredLocalIds: []
    });
    expect(mocks.enqueueEvent).not.toHaveBeenCalled();
    expect(mocks.removeShortcutEvents).toHaveBeenCalledExactlyOnceWith(["missing-workspace"]);
  });

  it("clears owned and legacy events at logout without deleting another account's work", async () => {
    mocks.pendingShortcutEvents.mockResolvedValue([
      {
        localId: "owned",
        type: "shortcut_action",
        userId: OWNER.userId,
        workspaceId: OWNER.workspaceId
      },
      {
        localId: "legacy-unscoped",
        type: "timer_stop"
      },
      {
        localId: "other-account",
        type: "shortcut_action",
        userId: "user-2",
        workspaceId: "workspace-2"
      }
    ]);
    mocks.removeShortcutEvents.mockResolvedValue(2);

    await expect(clearActiveOwnerNativeShortcutQueue(OWNER)).resolves.toBe(2);
    expect(mocks.removeShortcutEvents).toHaveBeenCalledWith([
      "owned",
      "legacy-unscoped"
    ]);
  });
});
