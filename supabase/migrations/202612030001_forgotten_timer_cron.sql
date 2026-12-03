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
revoke all on dayframe_sync.due_forgotten_timer_reminders from anon, authenticated, service_role;

create extension if not exists pg_net with schema extensions;

-- The async queue holds request headers until the worker consumes them.
revoke select on net.http_request_queue from public, anon, authenticated, service_role;

-- Install the job separately after checking the dispatcher and configuring this project's Vault.
-- Passing a disposable entry ID lets a deliberate Preview test avoid sweeping other owners.
create or replace function dayframe_sync.request_forgotten_timer_sweep(p_entry_id uuid default null)
returns bigint
language plpgsql
security invoker
set search_path = ''
as $$
declare
  target text;
  bearer text;
begin
  if not exists (
    select 1 from dayframe_sync.due_forgotten_timer_reminders r
    where p_entry_id is null or r.entry_id = p_entry_id
  ) then
    return null;
  end if;

  select decrypted_secret into strict target
  from vault.decrypted_secrets where name = 'dayframe_forgotten_timer_cron_origin';
  select decrypted_secret into strict bearer
  from vault.decrypted_secrets where name = 'dayframe_forgotten_timer_cron_bearer';

  if target is null or target !~ '^https://[a-z0-9-]+\.vercel\.app$'
    or (p_entry_id is null and target <> 'https://dayframe-web.vercel.app')
    or bearer is null or length(bearer) < 32 then
    raise exception 'Forgotten-timer cron Vault configuration is invalid';
  end if;

  return net.http_get(
    url := target || '/api/cron/forgotten-timers',
    params := case when p_entry_id is null then '{}'::jsonb
      else jsonb_build_object('entryId', p_entry_id) end,
    headers := jsonb_build_object('Authorization', 'Bearer ' || bearer),
    timeout_milliseconds := 30000
  );
end;
$$;

revoke all on function dayframe_sync.request_forgotten_timer_sweep(uuid)
  from public, anon, authenticated, service_role;
