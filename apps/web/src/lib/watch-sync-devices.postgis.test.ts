import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pool } from "./db";
import { hashSessionToken } from "./auth/local";
import * as transport from "./live-activity-push";
import { notifyWatchSyncDevices, registerWatchSyncDevice } from "./watch-sync-devices";

// Runs only against a disposable local database: DATABASE_URL=postgres://…@127.0.0.1:54322/dayframe_watchsync_test
const databaseUrl = process.env.DATABASE_URL;
const disposable = databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1" &&
  new URL(databaseUrl).pathname === "/dayframe_watchsync_test";
const owner = { workspaceId: randomUUID(), userId: randomUUID() };
const session = { ...owner, authMode: "local" as const, scopes: ["app:read", "app:write"] };

async function signIn() {
  const token = randomUUID();
  await pool.query(`insert into auth_sessions (workspace_id, user_id, token_hash, expires_at)
    values ($1, $2, $3, statement_timestamp() + interval '1 hour')`, [owner.workspaceId, owner.userId, hashSessionToken(token)]);
  return token;
}

describe.runIf(Boolean(disposable))("Watch timer pushes on disposable PostGIS", () => {
  const sent: unknown[] = [];
  beforeAll(async () => {
    await pool.query("insert into workspaces (id, name) values ($1, 'Watch sync fixture')", [owner.workspaceId]);
    await pool.query("insert into users (id, email, name) values ($1, $2, 'Watch sync fixture')", [
      owner.userId, `watch-sync-qa-${owner.userId}@example.com`
    ]);
    await pool.query("insert into workspace_members (workspace_id, user_id) values ($1, $2)", [owner.workspaceId, owner.userId]);
    vi.spyOn(transport, "prepareTimerSyncPush").mockImplementation((input) => async () => {
      sent.push(input);
      return { ok: true, invalidToken: false };
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await pool.query("delete from workspaces where id = $1", [owner.workspaceId]);
    await pool.query("delete from users where id = $1", [owner.userId]);
    await pool.end();
  });

  it("sends the running block, then nothing once the session that registered is revoked", async () => {
    const token = await signIn();
    const device = { token: "d".repeat(64), environment: "production" as const };
    await expect(registerWatchSyncDevice(session, token, device)).resolves.toBe(true);
    // Registering again (a relaunch) keeps one row.
    await expect(registerWatchSyncDevice(session, token, device)).resolves.toBe(true);
    const entryId = randomUUID();
    await pool.query(`insert into time_entries (id, workspace_id, user_id, source, started_at)
      values ($1, $2, $3, 'manual_app', '2026-12-01T09:00:00Z')`, [entryId, owner.workspaceId, owner.userId]);

    sent.length = 0;
    await expect(notifyWatchSyncDevices(session)).resolves.toEqual({ devices: 1, delivered: 1 });
    expect(sent).toEqual([expect.objectContaining({
      token: device.token,
      timer: expect.objectContaining({ entryId, startedAt: "2026-12-01T09:00:00.000Z", asOf: expect.any(Number) })
    })]);

    await pool.query("update time_entries set stopped_at = statement_timestamp() where id = $1", [entryId]);
    sent.length = 0;
    await notifyWatchSyncDevices(session);
    expect(sent).toEqual([expect.objectContaining({ timer: expect.objectContaining({ entryId: null, startedAt: null }) })]);

    await pool.query("update auth_sessions set revoked_at = statement_timestamp() where token_hash = $1", [hashSessionToken(token)]);
    sent.length = 0;
    await expect(notifyWatchSyncDevices(session)).resolves.toEqual({ devices: 0, delivered: 0 });
    await expect(registerWatchSyncDevice(session, token, device)).resolves.toBe(false);
  });

  it("carries today's covered time in the iPhone's zone, counting overlaps once", async () => {
    const token = await signIn();
    const timeZone = "Pacific/Kiritimati";
    await registerWatchSyncDevice(session, token, { token: "f".repeat(64), environment: "production", timeZone });
    await pool.query("delete from time_entries where workspace_id = $1", [owner.workspaceId]);
    const { rows: [clock] } = await pool.query(
      "select extract(epoch from now() - date_trunc('day', now(), $1))::int as elapsed", [timeZone]);
    // One block since before local midnight, still running, over two finished ones: the day so far, once.
    await pool.query(`insert into time_entries (workspace_id, user_id, source, started_at, stopped_at) values
      ($1, $2, 'manual_app', now() - interval '30 hours', null),
      ($1, $2, 'manual_app', now() - interval '26 hours', now() - interval '1 second'),
      ($1, $2, 'manual_app', now() - interval '50 hours', now() - interval '40 hours')`, [owner.workspaceId, owner.userId]);
    sent.length = 0;
    await notifyWatchSyncDevices(session);
    const { timer } = sent.find((push) => (push as { token: string }).token === "f".repeat(64)) as
      { timer: { display: { todaySeconds: number } } };
    expect(timer.display.todaySeconds).toBeGreaterThanOrEqual(clock.elapsed);
    expect(timer.display.todaySeconds).toBeLessThan(clock.elapsed + 30);
    await pool.query("delete from time_entries where workspace_id = $1", [owner.workspaceId]);
    await pool.query("delete from dayframe_sync.watch_sync_devices where workspace_id = $1", [owner.workspaceId]);
  });

  it("moves a token to the newest sign-in and only pushes there", async () => {
    const first = await signIn();
    const second = await signIn();
    const device = { token: "e".repeat(64), environment: "development" as const };
    await registerWatchSyncDevice(session, first, device);
    await registerWatchSyncDevice(session, second, device);
    expect((await pool.query("select 1 from dayframe_sync.watch_sync_devices where token = $1", [device.token])).rowCount).toBe(1);
    await pool.query("update auth_sessions set revoked_at = statement_timestamp() where token_hash = $1", [hashSessionToken(first)]);
    sent.length = 0;
    await notifyWatchSyncDevices(session);
    expect(sent).toEqual([expect.objectContaining({ token: device.token })]);
  });
});
