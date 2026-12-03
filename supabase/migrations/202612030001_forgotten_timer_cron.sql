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

-- The hosted pg_net queue grants PUBLIC access to enqueued headers. Use a
-- bounded direct HTTPS call so the Vault credential never enters a queue.
create extension if not exists http with schema extensions;

-- Install the job separately after checking the dispatcher and configuring this project's Vault.
-- Passing a disposable entry ID lets a deliberate Preview test avoid sweeping other owners.
create or replace function dayframe_sync.dispatch_due_forgotten_timer_reminders(p_entry_id uuid default null)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  target text;
  bearer text;
  response_status integer;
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

  -- Hosted pgsql-http 1.6 uses session-local curl options. Cron runs this
  -- function on a dedicated connection with a fresh handle.
  if not (
    extensions.http_set_curlopt('CURLOPT_CONNECTTIMEOUT', '2')
    and extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '15000')
    and extensions.http_set_curlopt('CURLOPT_SSL_VERIFYPEER', '1')
    and extensions.http_set_curlopt('CURLOPT_SSL_VERIFYHOST', '2')
  ) then
    raise exception 'Unable to configure secure reminder dispatch';
  end if;

  select response.status into response_status
  from extensions.http((
    -- pgsql-http 1.6 follows redirects on GET but not HEAD.
    'HEAD',
    target || '/api/cron/forgotten-timers'
      || case when p_entry_id is null then '' else '?entryId=' || p_entry_id::text end,
    array[extensions.http_header('Authorization', 'Bearer ' || bearer)],
    null,
    null
  )::extensions.http_request) as response;

  if response_status not between 200 and 299 then
    raise exception 'Forgotten-timer dispatcher returned HTTP %', response_status;
  end if;
  perform extensions.http_reset_curlopt();
  return response_status;
exception when others then
  perform extensions.http_reset_curlopt();
  raise;
end;
$$;

revoke all on function dayframe_sync.dispatch_due_forgotten_timer_reminders(uuid)
  from public, anon, authenticated, service_role;
