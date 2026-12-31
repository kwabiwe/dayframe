import { describe, expect, it, vi } from "vitest";

const { bridge, addListener } = vi.hoisted(() => ({
  bridge: {
    completeTimerCommand: vi.fn(),
    updateTimerSnapshot: vi.fn(),
    updateTimerDisplay: vi.fn(),
    watchAppInstalled: vi.fn(async () => false),
    completeServerTimerRefresh: vi.fn()
  },
  addListener: vi.fn(() => ({ remove: vi.fn() }))
}));

vi.mock("react", () => ({
  useEffect: (effect: () => unknown) => effect(),
  useMemo: (compute: () => unknown) => compute(),
  useRef: (current: unknown) => ({ current })
}));
vi.mock("react-native", () => ({
  NativeEventEmitter: class { addListener = addListener; },
  NativeModules: { DayframeWatchBridge: bridge },
  Platform: { OS: "ios" }
}));

const { registerStart } = vi.hoisted(() => ({ registerStart: vi.fn() }));
vi.mock("./mobileAccount", () => ({ readActiveMobileAccount: async () => ({ userId: "u", workspaceId: "w" }) }));
vi.mock("./watchSyncDevice", () => ({ registerLiveActivityStartDevice: registerStart, registerWatchSyncDevice: vi.fn() }));

import { blockColorsFor, paletteColorFor } from "@dayframe/shared";
function listenerFor(event: string) {
  const calls = addListener.mock.calls as unknown as Array<[string, (body: never) => void]>;
  const call = calls.filter(([name]) => name === event).at(-1);
  if (!call) throw new Error(`No ${event} listener`);
  return call[1] as (body: unknown) => void;
}

import { buildWatchDisplay, useLiveActivityStartPush, useWatchTimer, WATCH_NEUTRAL_FILL, WATCH_SEGMENT_LIMIT, watchStartTime, watchStopTime } from "./watchTimer";

it("acknowledges a durable Watch Start with the new timer before the dashboard effect runs again", async () => {
  const idle = { ownerKey: "workspace:owner:0", entryId: null, startedAt: null };
  const running = { ...idle, entryId: "block-1", startedAt: "2026-11-30T10:31:00.000Z" };
  const apply = vi.fn().mockResolvedValue(running);

  bridge.updateTimerSnapshot.mockClear();
  useWatchTimer(true, idle.ownerKey, null, null, () => idle, apply);
  const listener = listenerFor("dayframeWatchTimerCommand");
  listener({ requestId: "start-1", action: "start" });

  await vi.waitFor(() => expect(bridge.completeTimerCommand).toHaveBeenCalledWith("start-1", running));
  expect(bridge.updateTimerSnapshot).toHaveBeenCalledExactlyOnceWith(idle.ownerKey, null, null, null, false);
});

it("tells the Watch the temporary ID a synced block had, so a Stop it holds still finds it", () => {
  bridge.updateTimerSnapshot.mockClear();
  const synced = { ownerKey: "w:u:0", entryId: "block-1", startedAt: "2026-12-30T10:31:00.000Z", aliasId: "optimistic-active-timer:1", identityKnown: true };
  useWatchTimer(true, synced.ownerKey, synced.entryId, synced.startedAt, () => synced, vi.fn());
  expect(bridge.updateTimerSnapshot).toHaveBeenCalledExactlyOnceWith("w:u:0", "block-1", synced.startedAt, "optimistic-active-timer:1", true);
});

it("refreshes after a timer push, then lets the iPhone end the push's background time", async () => {
  const order: string[] = [];
  bridge.completeServerTimerRefresh.mockImplementation(() => { order.push("complete"); });
  const refresh = vi.fn(async () => { order.push("refresh"); });
  useWatchTimer(true, "w:u:0", null, null, () => null, vi.fn(), null, 0, refresh);
  listenerFor("dayframeWatchServerTimer")({ requestId: "push-1" });
  await vi.waitFor(() => expect(bridge.completeServerTimerRefresh).toHaveBeenCalledWith("push-1"));
  expect(order).toEqual(["refresh", "complete"]);

  bridge.completeServerTimerRefresh.mockClear();
  useWatchTimer(true, "w:u:0", null, null, () => null, vi.fn(), null, 0, async () => { throw new Error("offline"); });
  listenerFor("dayframeWatchServerTimer")({ requestId: "push-2" });
  await vi.waitFor(() => expect(bridge.completeServerTimerRefresh).toHaveBeenCalledWith("push-2"));
});

it("registers the push-to-start token for a signed-in account only", async () => {
  registerStart.mockResolvedValue("registered");
  useLiveActivityStartPush(null, 0);
  useLiveActivityStartPush("w:u:0", 1);
  await vi.waitFor(() => expect(registerStart).toHaveBeenCalledExactlyOnceWith({ userId: "u", workspaceId: "w" }));
});

describe("publishing who is signed in", () => {
  const display = buildWatchDisplay({ activeEntry: null, segments: [], totalSeconds: 600, goalMinutes: 480 });

  it("publishes an automatic entry while the timer remains idle", () => {
    const owner = { ownerKey: "workspace:owner:0", entryId: null, startedAt: null };
    bridge.updateTimerDisplay.mockClear();
    for (const totalSeconds of [11280, 33780]) {
      const model = buildWatchDisplay({
        activeEntry: null, goalMinutes: 720, totalSeconds,
        segments: [{ name: "Gym", color: "lime", seconds: totalSeconds }]
      });
      useWatchTimer(true, owner.ownerKey, null, null, () => owner, vi.fn(), model);
    }
    expect(bridge.updateTimerDisplay.mock.calls.map(([value]) => value.todaySeconds)).toEqual([11280, 33780]);
  });

  it("publishes nothing while the app is still finding out, so the iPhone keeps its saved state", () => {
    bridge.updateTimerSnapshot.mockClear();
    bridge.updateTimerDisplay.mockClear();
    bridge.watchAppInstalled.mockClear();
    useWatchTimer(false, null, null, null, () => null, vi.fn(), display);
    expect(bridge.updateTimerSnapshot).not.toHaveBeenCalled();
    expect(bridge.updateTimerDisplay).not.toHaveBeenCalled();
    expect(bridge.watchAppInstalled).not.toHaveBeenCalled();
  });

  it("publishes a sign-out as no owner and no display", () => {
    bridge.updateTimerSnapshot.mockClear();
    bridge.updateTimerDisplay.mockClear();
    useWatchTimer(true, null, null, null, () => null, vi.fn(), display);
    expect(bridge.updateTimerSnapshot).toHaveBeenCalledExactlyOnceWith(null, null, null, null, false);
    expect(bridge.updateTimerDisplay).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("asks about a paired Watch before registering for timer pushes, and skips without one", async () => {
    bridge.watchAppInstalled.mockClear();
    const owner = { ownerKey: "workspace:owner:0", entryId: null, startedAt: null };
    useWatchTimer(true, owner.ownerKey, null, null, () => owner, vi.fn(), display);
    await vi.waitFor(() => expect(bridge.watchAppInstalled).toHaveBeenCalledOnce());
  });
});

describe("buildWatchDisplay", () => {
  it("names the running activity in its dark block colours and keeps its description", () => {
    const display = buildWatchDisplay({
      activeEntry: { id: "block-1", categoryName: "Deep work", categoryColor: "blue", categoryId: "cat-1", description: " Watch concepts " },
      segments: [],
      totalSeconds: 0,
      goalMinutes: 480,
    });
    const colors = blockColorsFor("blue", "dark", "Deep work");
    expect(display).toMatchObject({
      entryId: "block-1",
      activityName: "Deep work",
      activityFill: colors.fill,
      activityText: colors.text,
      title: "Watch concepts",
      goalSeconds: 28_800,
    });
  });

  it("sends a bare block with no activity colours and no placeholder title", () => {
    const display = buildWatchDisplay({
      activeEntry: { id: "block-1", categoryName: null, categoryColor: null, categoryId: null, description: "  " },
      segments: [],
      totalSeconds: 0,
      goalMinutes: 0,
    });
    expect(display).toMatchObject({ activityName: null, activityFill: null, activityText: null, title: null, goalSeconds: null });
  });

  it("rounds today down to whole minutes and limits the strip", () => {
    const segments = Array.from({ length: 6 }, (_, index) => ({ name: `A${index}`, color: index === 1 ? null : "lime", seconds: 600 + index * 61 }));
    const display = buildWatchDisplay({ activeEntry: null, segments, totalSeconds: 12_345, goalMinutes: null });
    expect(display.todaySeconds).toBe(12_300);
    expect(display.segments).toHaveLength(WATCH_SEGMENT_LIMIT);
    expect(display.segments[0]).toEqual({ fill: paletteColorFor("lime", "A0", "dark"), seconds: 600 });
    expect(display.segments[1]).toEqual({ fill: WATCH_NEUTRAL_FILL, seconds: 660 });
    expect(display.segments.every((segment) => segment.seconds % 60 === 0)).toBe(true);
  });

  it("reads the same within a minute, so the Watch is told at most once a minute", () => {
    const at = (seconds: number) => buildWatchDisplay({
      activeEntry: null,
      segments: [{ name: "Gym", color: "lime", seconds }],
      totalSeconds: seconds,
      goalMinutes: 480,
    });
    expect(JSON.stringify(at(3_601))).toBe(JSON.stringify(at(3_659)));
    expect(JSON.stringify(at(3_660))).not.toBe(JSON.stringify(at(3_659)));
  });
});

describe("watchStopTime", () => {
  const start = "2026-11-28T10:00:00.000Z";
  const now = Date.parse("2026-11-28T11:00:00.000Z");

  it("stops now when the Watch sent no time", () => {
    expect(watchStopTime(start, undefined, now)).toBe("2026-11-28T11:00:00.000Z");
    expect(watchStopTime(start, "not a time", now)).toBe("2026-11-28T11:00:00.000Z");
  });

  it("keeps a queued Stop at the moment it was pressed", () => {
    expect(watchStopTime(start, "2026-11-28T10:25:00.000Z", now)).toBe("2026-11-28T10:25:00.000Z");
  });

  it("never stops before the block began or after now", () => {
    expect(watchStopTime(start, "2026-11-28T09:00:00.000Z", now)).toBe(start);
    expect(watchStopTime(start, "2026-11-28T12:00:00.000Z", now)).toBe("2026-11-28T11:00:00.000Z");
  });
});

describe("watchStartTime", () => {
  const now = Date.parse("2026-12-30T10:05:20.000Z");
  it("keeps the moment Start was pressed on the Watch", () => {
    expect(watchStartTime("2026-12-30T10:05:00.000Z", now)).toBe("2026-12-30T10:05:00.000Z");
  });
  it.each([undefined, "nonsense", "2026-12-30T10:05:21.000Z", "2026-12-30T09:00:00.000Z"])("starts now for %s", (requested) => {
    expect(watchStartTime(requested, now)).toBe("2026-12-30T10:05:20.000Z");
  });
});
