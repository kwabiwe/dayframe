import { query } from "./db";
import { prepareLiveActivityStart, signedInSql, type ActiveTimerRow } from "./live-activity-push";
import type { RequestSession } from "./session";
import { registerSessionDevice, type PushDevice } from "./session-devices";

/** Binds an iPhone's push-to-start token to the calling app session; signing out ends its pushes. */
export function registerLiveActivityStartDevice(session: RequestSession, sessionToken: string, device: PushDevice) {
  return registerSessionDevice(session, sessionToken, (client, sessionId) => client.query(
    `insert into dayframe_sync.live_activity_start_devices (workspace_id, user_id, session_id, token, environment)
     values ($1, $2, $3, $4, $5)
     on conflict (environment, token) do update
       set workspace_id = excluded.workspace_id, user_id = excluded.user_id, session_id = excluded.session_id`,
    [session.workspaceId, session.userId, sessionId, device.token, device.environment]
  ));
}

type ClaimedStart = Omit<ActiveTimerRow, "startedAt"> & { startedAt: Date } & PushDevice;

/**
 * Starts a Live Activity on the account's signed-in iPhones for the block now running. The claim and the
 * read are one statement, so each device is asked at most once per block, and never when the block already
 * has a Live Activity. One attempt: opening the app starts it if this push is lost.
 */
export async function startLiveActivities(session: RequestSession) {
  const send = prepareLiveActivityStart();
  if (!send) return { claimed: 0, delivered: 0 };
  const claimed = await query<ClaimedStart>(
    `with active as (
       select te.id, te.description, te.started_at, c.name as category_name, c.color as category_color
       from public.time_entries te
       left join public.categories c on c.id = te.category_id
       where te.workspace_id = $1 and te.user_id = $2 and te.stopped_at is null
       order by te.started_at desc
       limit 1
     )
     update dayframe_sync.live_activity_start_devices d
     set last_started_entry_id = active.id
     from active, public.auth_sessions s
     where d.workspace_id = $1 and d.user_id = $2
       and d.last_started_entry_id is distinct from active.id
       and s.id = d.session_id and s.workspace_id = d.workspace_id and s.user_id = d.user_id
       and s.revoked_at is null and s.expires_at > statement_timestamp()
       and not exists (
         select 1 from public.live_activity_push_tokens t
         where t.workspace_id = $1 and t.user_id = $2
           and t.active_entry_id = active.id and t.invalidated_at is null and ${signedInSql("t")}
       )
     returning d.token, d.environment, active.id, active.description, active.started_at as "startedAt",
               active.category_name as "categoryName", active.category_color as "categoryColor"`,
    [session.workspaceId, session.userId]
  );
  const results = await Promise.all(claimed.rows.map(async ({ token, environment, startedAt, ...block }) => {
    const entry = { ...block, startedAt: startedAt.toISOString() };
    const result = await send({ token, environment, entry, owner: session });
    if (result.invalidToken) {
      await query(
        "delete from dayframe_sync.live_activity_start_devices where environment = $1 and token = $2",
        [environment, token]
      );
    } else if (!result.ok) {
      console.warn("Dayframe Live Activity start was refused", { environment, status: result.status, reason: result.reason });
    }
    return result.ok;
  }));
  return { claimed: claimed.rows.length, delivered: results.filter(Boolean).length };
}

export async function startLiveActivitiesBestEffort(session: RequestSession) {
  try {
    await startLiveActivities(session);
  } catch (error) {
    console.error("Dayframe Live Activity start push failed", {
      name: error instanceof Error ? error.name : "UnknownError"
    });
  }
}
