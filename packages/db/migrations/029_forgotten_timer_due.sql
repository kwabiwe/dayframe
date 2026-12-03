-- Keep the scheduler's existence check and the dispatcher's selection on the same rows.
create or replace view dayframe_sync.due_forgotten_timer_reminders
with (security_invoker = true) as
select e.id as entry_id, e.started_at, d.workspace_id, d.user_id, d.session_id, d.token, d.environment
from public.time_entries e
join dayframe_sync.forgotten_timer_devices d
  on d.workspace_id = e.workspace_id and d.user_id = e.user_id
join public.auth_sessions s
  on s.id = d.session_id and s.workspace_id = d.workspace_id and s.user_id = d.user_id
where e.stopped_at is null
  and e.started_at <= statement_timestamp() - interval '8 hours'
  and s.revoked_at is null and s.expires_at > statement_timestamp()
  and not exists (
    select 1 from dayframe_sync.forgotten_timer_reminders r where r.entry_id = e.id
  )
  and not exists (
    select 1 from public.time_entries newer
    where newer.workspace_id = e.workspace_id and newer.user_id = e.user_id
      and newer.stopped_at is null
      and (newer.started_at, newer.id) > (e.started_at, e.id)
  );

revoke all on dayframe_sync.due_forgotten_timer_reminders from public;
