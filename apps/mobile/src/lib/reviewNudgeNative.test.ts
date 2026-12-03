import { describe, expect, it, vi } from "vitest";
import { installDayframeForegroundNotificationHandler, subscribeReviewNudgeOpens } from "./reviewNudgeNative";

const notifications = vi.hoisted(() => ({
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(),
  getLastNotificationResponseAsync: vi.fn(),
  clearLastNotificationResponseAsync: vi.fn()
}));
vi.mock("expo-notifications", () => notifications);
vi.mock("react-native", () => ({ NativeModules: {} }));
vi.mock("./config", () => ({ DAYFRAME_API_BASE: "https://test.invalid" }));
vi.mock("./mobile-network", () => ({}));
vi.mock("./secure-session", () => ({}));

describe("Dayframe foreground notifications", () => {
  it("shows only the current account's Review alert and the current block's eight-hour alert", async () => {
    const isCurrentAccount = vi.fn(async (key: string | null) => key === "current-account");
    const isCurrentForgottenTimer = vi.fn(async (id: string) => id === "current-block");
    installDayframeForegroundNotificationHandler({ isCurrentAccount, isCurrentForgottenTimer });
    const [{ handleNotification }] = notifications.setNotificationHandler.mock.lastCall!;
    const handle = (data: Record<string, unknown>) => handleNotification({ request: data.kind === "forgotten-timer" ? {
      content: { data: null },
      trigger: { type: "push", payload: data }
    } : { content: { data } } });

    for (const [data, show] of [
      [{ kind: "review-nudge", accountKey: "current-account" }, true],
      [{ kind: "review-nudge", accountKey: "old-account" }, false],
      [{ kind: "forgotten-timer", entryId: "current-block" }, true],
      [{ kind: "forgotten-timer", entryId: "finished-block" }, false],
      [{ kind: "forgotten-timer", entryId: null }, false],
      [{ kind: "tracking-stopped" }, false]
    ] as const) {
      expect(await handle(data)).toEqual({
        shouldShowBanner: show,
        shouldShowList: show,
        shouldPlaySound: show,
        shouldSetBadge: false
      });
    }
    expect(isCurrentForgottenTimer.mock.calls).toEqual([["current-block"], ["finished-block"]]);
  });
});

describe("notification taps", () => {
  it("leaves an eight-hour alert to iOS and routes only the Review alert", async () => {
    const timer = { notification: { request: {
      content: { data: { kind: "forgotten-timer", entryId: "running-block" } },
      trigger: { type: "push", payload: { kind: "forgotten-timer", entryId: "running-block" } }
    } } };
    notifications.getLastNotificationResponseAsync.mockResolvedValue(timer);
    const remove = vi.fn();
    notifications.addNotificationResponseReceivedListener.mockReturnValue({ remove });
    const routeToReview = vi.fn();
    const unsubscribe = subscribeReviewNudgeOpens(routeToReview);
    const [handle] = notifications.addNotificationResponseReceivedListener.mock.lastCall!;
    await Promise.resolve();

    handle(timer);
    expect(routeToReview).not.toHaveBeenCalled();
    expect(notifications.clearLastNotificationResponseAsync).not.toHaveBeenCalled();

    handle({ notification: { request: { content: { data: { kind: "review-nudge", accountKey: "current-account" } } } } });
    expect(routeToReview).toHaveBeenCalledExactlyOnceWith("current-account");
    unsubscribe();
    expect(remove).toHaveBeenCalledOnce();
  });
});
