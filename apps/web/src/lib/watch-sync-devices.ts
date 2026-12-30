import { blockColorsFor } from "@dayframe/shared";
import { query } from "./db";
import { prepareTimerSyncPush, type TimerSyncDisplay } from "./live-activity-push";
import type { RequestSession } from "./session";
import { registerSessionDevice, type PushDevice } from "./session-devices";

export type WatchSyncDevice = PushDevice & { timeZone?: string };

/** An account rarely has more than one or two iPhones; this bounds a push fan-out. */
const DEVICE_LIMIT = 5;

/** Binds an iPhone's push token to the calling app session; signing out ends its pushes. */
export function registerWatchSyncDevice(session: RequestSession, sessionToken: string, device: WatchSyncDevice) {
  return registerSessionDevice(session, sessionToken, (client, sessionId) => client.query(
    `insert into dayframe_sync.watch_sync_devices (workspace_id, user_id, session_id, token, environment, time_zone)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (environment, token) do update
       set workspace_id = excluded.workspace_id, user_id = excluded.user_id, session_id = excluded.session_id,
           time_zone = excluded.time_zone`,
    [session.workspaceId, session.userId, sessionId, device.token, device.environment, device.timeZone ?? null]
  ));
}

type DeviceTimerRow = PushDevice & {
  entryId: string | null;
  startedAt: Date | null;
  description: string | null;
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  todaySeconds: number | null;
  asOf: string;
};

/**
 * After a timer change, sends the account's current timer to its registered iPhones (live sessions
 * only). The timer is read once, after the change committed, so every device gets the same truth.
 * Today's total is covered time, overlaps counted once, as the iPhone's Today counts it.
 */
export async function notifyWatchSyncDevices(session: RequestSession) {
  const rows = await query<DeviceTimerRow>(
    `select d.token, d.environment, active.id as "entryId", active.started_at as "startedAt",
            active.description, active.category_id as "categoryId", active.category_name as "categoryName",
            active.category_color as "categoryColor", today.seconds as "todaySeconds",
            (extract(epoch from statement_timestamp()) * 1000)::bigint::text as "asOf"
     from dayframe_sync.watch_sync_devices d
     join public.auth_sessions s on s.id = d.session_id and s.workspace_id = d.workspace_id and s.user_id = d.user_id
     left join lateral (
       select te.id, te.started_at, te.description, te.category_id, c.name as category_name, c.color as category_color
       from public.time_entries te
       left join public.categories c on c.id = te.category_id
       where te.workspace_id = d.workspace_id and te.user_id = d.user_id and te.stopped_at is null
       order by te.started_at desc
       limit 1
     ) active on true
     left join lateral (
       select coalesce(sum(extract(epoch from upper(span) - lower(span))), 0)::int as seconds
       from (
         select unnest(range_agg(tstzrange(
           greatest(te.started_at, day.start), least(te.stopped_at, statement_timestamp())
         ))) as span
         from (select date_trunc('day', statement_timestamp(), d.time_zone) as start) day
         join public.time_entries te on te.workspace_id = d.workspace_id and te.user_id = d.user_id
           and te.started_at < statement_timestamp()
           and (te.stopped_at is null or te.stopped_at > day.start)
       ) covered
     ) today on d.time_zone is not null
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
        asOf: Number(row.asOf),
        display: watchDisplay(row)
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

/** The same name, colours and title the iPhone sends its Watch (`buildWatchDisplay`): Midnight colours. */
function watchDisplay(row: DeviceTimerRow): TimerSyncDisplay {
  const activityName = row.categoryName?.trim() || null;
  const colors = activityName ? blockColorsFor(row.categoryColor ?? row.categoryId, "dark", activityName) : null;
  return {
    title: row.description?.trim().slice(0, 200) || null,
    activityName,
    activityFill: colors?.fill ?? null,
    activityText: colors?.text ?? null,
    todaySeconds: row.todaySeconds
  };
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
