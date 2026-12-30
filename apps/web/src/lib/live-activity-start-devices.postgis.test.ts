import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashSessionToken } from "./auth/local";
import { pool } from "./db";
import * as transport from "./live-activity-push";
import { registerLiveActivityStartDevice, startLiveActivities } from "./live-activity-start-devices";

// Runs only against a disposable local database: DATABASE_URL=postgres://…@127.0.0.1:54322/dayframe_watchsync_test
const databaseUrl = process.env.DATABASE_URL;
const disposable = databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1" &&
  new URL(databaseUrl).pathname === "/dayframe_watchsync_test";
const owner = { workspaceId: randomUUID(), userId: randomUUID() };
const session = { ...owner, authMode: "local" as const, scopes: ["app:read", "app:write"] };
const device = { token: "a".repeat(64), environment: "production" as const };

describe.runIf(Boolean(disposable))("Live Activity starts on disposable PostGIS", () => {
  const send = vi.fn();
  let sessionToken = "";
  const start = async () => {
    const id = randomUUID();
    await pool.query("update time_entries set stopped_at = now() where workspace_id = $1 and stopped_at is null", [owner.workspaceId]);
    await pool.query(`insert into time_entries (id, workspace_id, user_id, source, started_at, description)
      values ($1, $2, $3, 'manual_app', now(), 'Plan')`, [id, owner.workspaceId, owner.userId]);
    return id;
  };
  beforeAll(async () => {
    await pool.query("insert into workspaces (id, name) values ($1, 'Start push fixture')", [owner.workspaceId]);
    await pool.query("insert into users (id, email, name) values ($1, $2, 'Start push fixture')", [
      owner.userId, `start-push-qa-${owner.userId}@example.com`
    ]);
    await pool.query("insert into workspace_members (workspace_id, user_id) values ($1, $2)", [owner.workspaceId, owner.userId]);
    vi.spyOn(transport, "prepareLiveActivityStart").mockReturnValue(send);
  });
  beforeEach(async () => {
    send.mockReset().mockResolvedValue({ ok: true, status: 200, reason: null, invalidToken: false });
    sessionToken = randomUUID();
    await pool.query(`insert into auth_sessions (workspace_id, user_id, token_hash, expires_at)
      values ($1, $2, $3, now() + interval '1 hour')`, [owner.workspaceId, owner.userId, hashSessionToken(sessionToken)]);
    await registerLiveActivityStartDevice(session, sessionToken, device);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await pool.query("delete from workspaces where id = $1", [owner.workspaceId]);
    await pool.query("delete from users where id = $1", [owner.userId]);
    await pool.end();
  });

  it("asks a device once per block, however many requests race, and again for the next block", async () => {
    const id = await start();
    const results = await Promise.all([startLiveActivities(session), startLiveActivities(session), startLiveActivities(session)]);
    expect(results.reduce((sum, result) => sum + result.claimed, 0)).toBe(1);
    expect(send).toHaveBeenCalledExactlyOnceWith({ ...device,
      entry: expect.objectContaining({ id, description: "Plan", startedAt: expect.any(String) }) });
    // A relaunch registers again without bringing it back.
    await registerLiveActivityStartDevice(session, sessionToken, device);
    await expect(startLiveActivities(session)).resolves.toEqual({ claimed: 0, delivered: 0 });
    await start();
    await expect(startLiveActivities(session)).resolves.toEqual({ claimed: 1, delivered: 1 });
  });

  it("sends nothing with no block running, for a block already shown, or after sign-out", async () => {
    await start();
    await pool.query("update time_entries set stopped_at = now() where workspace_id = $1", [owner.workspaceId]);
    expect((await startLiveActivities(session)).claimed).toBe(0);
    const shown = await start();
    await pool.query(`insert into live_activity_push_tokens (workspace_id, user_id, token, activity_id, active_entry_id, environment)
      values ($1, $2, $3, 'activity', $4, 'production')`, [owner.workspaceId, owner.userId, "b".repeat(64), shown]);
    expect((await startLiveActivities(session)).claimed).toBe(0);
    await start();
    await pool.query("update auth_sessions set revoked_at = now() where workspace_id = $1", [owner.workspaceId]);
    expect((await startLiveActivities(session)).claimed).toBe(0);
    await expect(registerLiveActivityStartDevice(session, sessionToken, device)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("forgets a token APNs says is no longer valid", async () => {
    await start();
    send.mockResolvedValue({ ok: false, status: 410, reason: "Unregistered", invalidToken: true });
    await expect(startLiveActivities(session)).resolves.toEqual({ claimed: 1, delivered: 0 });
    expect((await pool.query("select 1 from dayframe_sync.live_activity_start_devices where token = $1", [device.token])).rowCount).toBe(0);
  });
});
