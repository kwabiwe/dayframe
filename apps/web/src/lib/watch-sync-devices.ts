import { hashSessionToken } from "./auth/local";
import { pool, query } from "./db";
import { prepareTimerSyncPush } from "./live-activity-push";
import type { RequestSession } from "./session";

type Device = { token: string; environment: "development" | "production" };

/** An account rarely has more than one or two iPhones; this bounds a push fan-out. */
const DEVICE_LIMIT = 5;

/**
 * Binds an iPhone's push token to the calling app session. A token moves with a new sign-in, and a
 * sign-out (which revokes the session) ends its pushes: there is no separate unregister.
 */
export async function registerWatchSyncDevice(session: RequestSession, sessionToken: string, device: Device) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const authenticated = await client.query<{ id: string }>(
      `select id from public.auth_sessions
       where token_hash = $1 and workspace_id = $2 and user_id = $3
         and revoked_at is null and expires_at > statement_timestamp()
       for share`,
      [hashSessionToken(sessionToken), session.workspaceId, session.userId]
    );
    const ownerSession = authenticated.rows[0];
    if (!ownerSession) {
      await client.query("rollback");
      return false;
    }
    await client.query(
      `insert into dayframe_sync.watch_sync_devices (workspace_id, user_id, session_id, token, environment)
       values ($1, $2, $3, $4, $5)
       on conflict (environment, token) do update
         set workspace_id = excluded.workspace_id, user_id = excluded.user_id, session_id = excluded.session_id`,
      [session.workspaceId, session.userId, ownerSession.id, device.token, device.environment]
    );
    await client.query("commit");
    return true;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

type DeviceTimerRow = Device & {
  entryId: string | null;
  startedAt: Date | null;
  asOf: string;
};

/**
 * After a timer change, sends the account's current timer to its registered iPhones (live sessions
 * only). The timer is read once, after the change committed, so every device gets the same truth.
 */
export async function notifyWatchSyncDevices(session: RequestSession) {
  const rows = await query<DeviceTimerRow>(
    `select d.token, d.environment, active.id as "entryId", active.started_at as "startedAt",
            (extract(epoch from statement_timestamp()) * 1000)::bigint::text as "asOf"
     from dayframe_sync.watch_sync_devices d
     join public.auth_sessions s on s.id = d.session_id and s.workspace_id = d.workspace_id and s.user_id = d.user_id
     left join lateral (
       select id, started_at from public.time_entries
       where workspace_id = d.workspace_id and user_id = d.user_id and stopped_at is null
       order by started_at desc
       limit 1
     ) active on true
     where d.workspace_id = $1 and d.user_id = $2
       and s.revoked_at is null and s.expires_at > statement_timestamp()
     order by coalesce(s.last_used_at, s.created_at) desc
     limit ${DEVICE_LIMIT}`,
    [session.workspaceId, session.userId]
  );
  let delivered = 0;
  for (const row of rows.rows) {
    const send = prepareTimerSyncPush({
      token: row.token,
      environment: row.environment,
      timer: {
        workspaceId: session.workspaceId,
        userId: session.userId,
        entryId: row.entryId,
        startedAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
        asOf: Number(row.asOf)
      }
    });
    if (!send) break;
    const result = await send();
    if (result.ok) delivered += 1;
    if (result.invalidToken) {
      await query(
        "delete from dayframe_sync.watch_sync_devices where environment = $1 and token = $2",
        [row.environment, row.token]
      );
    }
  }
  return { devices: rows.rowCount ?? rows.rows.length, delivered };
}

export async function notifyWatchSyncDevicesBestEffort(session: RequestSession) {
  try {
    await notifyWatchSyncDevices(session);
  } catch (error) {
    console.error("Dayframe Watch timer push failed", {
      name: error instanceof Error ? error.name : "UnknownError"
    });
  }
}
