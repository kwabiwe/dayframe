import { blockColorsFor } from "@dayframe/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const session = {
  userId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000010",
  authMode: "provider" as const,
  scopes: ["app:read", "app:write"]
};

const mocks = vi.hoisted(() => ({ query: vi.fn(), prepareTimerSyncPush: vi.fn(), send: vi.fn() }));

vi.mock("./db", () => ({ query: mocks.query, pool: { connect: vi.fn() } }));
vi.mock("./live-activity-push", async (original) => ({
  ...(await original<typeof import("./live-activity-push")>()),
  prepareTimerSyncPush: mocks.prepareTimerSyncPush
}));

const { notifyWatchSyncDevices } = await import("./watch-sync-devices");
const { timerSyncPushBody } = await import("./live-activity-push");

describe("Watch timer pushes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.prepareTimerSyncPush.mockReturnValue(mocks.send);
    mocks.send.mockResolvedValue({ ok: true, invalidToken: false });
  });

  it("sends each live device the account's current timer, read once after the change", async () => {
    mocks.query.mockResolvedValueOnce({
      rowCount: 2,
      rows: [
        { token: "a".repeat(64), environment: "production", entryId: "block-1",
          startedAt: new Date("2026-12-01T09:00:00.000Z"), asOf: "1764579600000",
          description: " Quarterly plan ", categoryId: "c1", categoryName: "Work", categoryColor: "violet", todaySeconds: 5400 },
        { token: "b".repeat(64), environment: "development", entryId: null, startedAt: null, asOf: "1764579600000" }
      ]
    });
    await expect(notifyWatchSyncDevices(session)).resolves.toEqual({ devices: 2, delivered: 2 });
    expect(mocks.query.mock.calls[0][1]).toEqual([session.workspaceId, session.userId]);
    expect(mocks.query.mock.calls[0][0]).toMatch(/revoked_at is null/);
    expect(mocks.prepareTimerSyncPush).toHaveBeenNthCalledWith(1, {
      token: "a".repeat(64),
      environment: "production",
      timer: { workspaceId: session.workspaceId, userId: session.userId, entryId: "block-1",
        startedAt: "2026-12-01T09:00:00.000Z", asOf: 1764579600000,
        display: { title: "Quarterly plan", activityName: "Work", activityFill: blockColorsFor("violet", "dark", "Work").fill,
          activityText: blockColorsFor("violet", "dark", "Work").text, todaySeconds: 5400 } }
    });
    expect(mocks.prepareTimerSyncPush.mock.calls[1][0].timer).toMatchObject({ entryId: null, startedAt: null });
  });

  it("forgets a token APNs says is no longer valid", async () => {
    mocks.query
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ token: "c".repeat(64), environment: "production",
        entryId: null, startedAt: null, asOf: "1" }] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] });
    mocks.send.mockResolvedValue({ ok: false, invalidToken: true });
    await notifyWatchSyncDevices(session);
    expect(mocks.query).toHaveBeenLastCalledWith(
      "delete from dayframe_sync.watch_sync_devices where environment = $1 and token = $2",
      ["production", "c".repeat(64)]
    );
  });

  it("sends nothing without APNs configuration", async () => {
    mocks.query.mockResolvedValueOnce({ rowCount: 1, rows: [{ token: "a".repeat(64), environment: "production",
      entryId: null, startedAt: null, asOf: "1" }] });
    mocks.prepareTimerSyncPush.mockReturnValue(null);
    await expect(notifyWatchSyncDevices(session)).resolves.toEqual({ devices: 1, delivered: 0 });
  });

  it("is a silent push with the timer and what the Watch draws around it: no alert, well under 4 KB", () => {
    const display = { title: "é".repeat(200), activityName: "Work", activityFill: "#7C5CFF", activityText: "#FFFFFF", todaySeconds: 60 };
    const sent = timerSyncPushBody({ workspaceId: "w", userId: "u", entryId: "e",
      startedAt: "2026-12-01T09:00:00.000Z", asOf: 5, display });
    expect(Buffer.byteLength(sent)).toBeLessThan(1024);
    const body = JSON.parse(sent);
    expect(body).toEqual({ aps: { "content-available": 1 }, kind: "timer-sync", workspaceId: "w", userId: "u",
      entryId: "e", startedAt: "2026-12-01T09:00:00.000Z", asOf: 5, display });
  });
});
