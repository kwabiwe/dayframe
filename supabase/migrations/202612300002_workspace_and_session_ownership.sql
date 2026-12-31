-- A Live Activity registration belongs to the app session that made it, so a sign-out or password reset
-- ends its Lock Screen Stop and its updates.
alter table public.live_activity_push_tokens
  add column if not exists session_id uuid references public.auth_sessions(id) on delete set null;

create index if not exists idx_live_activity_push_tokens_session
  on public.live_activity_push_tokens (session_id) where session_id is not null;

-- One registered before this has no session, and nothing says which phone made it: it stays without one, so its
-- Stop and updates wait until that phone registers it again.

-- Leaving a workspace ends the app sessions opened in it.
create or replace function public.dayframe_end_removed_member_sessions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.auth_sessions set revoked_at = now()
  where user_id = old.user_id and workspace_id = old.workspace_id and revoked_at is null;
  return null;
end;
$$;
revoke all on function public.dayframe_end_removed_member_sessions() from public;

drop trigger if exists end_removed_member_sessions on public.workspace_members;
create trigger end_removed_member_sessions
  after delete on public.workspace_members
  for each row execute function public.dayframe_end_removed_member_sessions();

update public.auth_sessions s set revoked_at = now()
where s.revoked_at is null and not exists (
  select 1 from public.workspace_members m where m.user_id = s.user_id and m.workspace_id = s.workspace_id
);

-- A timeline correction belongs to the phone or iPad whose day it changed. One made before this takes the
-- device of the item it names when only one device has that item. One left without a device is kept but not applied.
alter table public.location_timeline_corrections add column if not exists device_id text;
update public.location_timeline_corrections c set device_id = item.device_id
from (
  select correction.id, min(segment.device_id) as device_id
  from public.location_timeline_corrections correction
  join public.activity_events event on event.id = correction.created_from_event_id
  join (
    select workspace_id, user_id, client_segment_id, device_id from public.stay_segments
    union all
    select workspace_id, user_id, client_segment_id, device_id from public.commute_segments
  ) segment on segment.workspace_id = correction.workspace_id and segment.user_id = correction.user_id
    and segment.client_segment_id = event.raw_payload ->> 'itemId'
  where correction.device_id is null
  group by correction.id
  having count(distinct segment.device_id) = 1
) item
where item.id = c.id;

-- When a person last cleared their location history: older readings that arrive later are not stored.
create table if not exists dayframe_sync.location_evidence_purges (
  workspace_id uuid not null,
  user_id uuid not null,
  purged_at timestamptz not null,
  primary key (workspace_id, user_id),
  foreign key (workspace_id, user_id) references public.workspace_members(workspace_id, user_id) on delete cascade
);

-- A row may name only its own workspace's activities, places, projects, clients and events. The foreign keys
-- accept any workspace's ID, so another workspace's is refused exactly as an ID that does not exist is.
create or replace function public.dayframe_check_workspace_references()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  reference text;
  referenced uuid;
  previous uuid;
  found_here boolean;
begin
  -- Each argument is "column:table".
  foreach reference in array tg_argv loop
    execute format('select ($1).%I', split_part(reference, ':', 1)) into referenced using new;
    if referenced is null then continue; end if;
    if tg_op = 'UPDATE' and new.workspace_id = old.workspace_id then
      execute format('select ($1).%I', split_part(reference, ':', 1)) into previous using old;
      if previous = referenced then continue; end if;
    end if;
    execute format('select exists (select 1 from public.%I where id = $1 and workspace_id = $2)', split_part(reference, ':', 2))
      into found_here using referenced, new.workspace_id;
    if not found_here then
      raise foreign_key_violation using
        message = format('%s.%s is not in this workspace', tg_table_name, split_part(reference, ':', 1)),
        table = tg_table_name, column = split_part(reference, ':', 1);
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists check_workspace_references on public.projects;
create trigger check_workspace_references
  before insert or update of workspace_id, client_id, category_id on public.projects
  for each row when (new.client_id is not null or new.category_id is not null)
  execute function public.dayframe_check_workspace_references('client_id:clients', 'category_id:categories');

drop trigger if exists check_workspace_references on public.places;
create trigger check_workspace_references
  before insert or update of workspace_id, default_project_id, default_category_id on public.places
  for each row when (new.default_project_id is not null or new.default_category_id is not null)
  execute function public.dayframe_check_workspace_references('default_project_id:projects', 'default_category_id:categories');

drop trigger if exists check_workspace_references on public.activity_events;
create trigger check_workspace_references
  before insert or update of workspace_id, suggested_project_id, suggested_category_id, suggested_place_id on public.activity_events
  for each row when (new.suggested_project_id is not null or new.suggested_category_id is not null or new.suggested_place_id is not null)
  execute function public.dayframe_check_workspace_references('suggested_project_id:projects', 'suggested_category_id:categories', 'suggested_place_id:places');

drop trigger if exists check_workspace_references on public.time_entries;
create trigger check_workspace_references
  before insert or update of workspace_id, project_id, category_id, place_id, created_from_event_id on public.time_entries
  for each row when (new.project_id is not null or new.category_id is not null or new.place_id is not null or new.created_from_event_id is not null)
  execute function public.dayframe_check_workspace_references('project_id:projects', 'category_id:categories', 'place_id:places', 'created_from_event_id:activity_events');

drop trigger if exists check_workspace_references on public.review_items;
create trigger check_workspace_references
  before insert or update of workspace_id, event_id, suggested_project_id, suggested_category_id, suggested_place_id on public.review_items
  for each row when (new.event_id is not null or new.suggested_project_id is not null or new.suggested_category_id is not null or new.suggested_place_id is not null)
  execute function public.dayframe_check_workspace_references('event_id:activity_events', 'suggested_project_id:projects', 'suggested_category_id:categories', 'suggested_place_id:places');

drop trigger if exists check_workspace_references on public.location_name_patterns;
create trigger check_workspace_references
  before insert or update of workspace_id, category_id on public.location_name_patterns
  for each row when (new.category_id is not null)
  execute function public.dayframe_check_workspace_references('category_id:categories');

alter table dayframe_sync.location_evidence_purges enable row level security;
revoke all on table dayframe_sync.location_evidence_purges from anon, authenticated;

-- Health imports and learned places are one person's, like the location tables (202607200001): another member
-- of the workspace can neither read nor change them with their own sign-in. The server is unaffected.
do $$
declare
  table_name text;
begin
  foreach table_name in array array['learned_places', 'health_sleep_segments', 'health_workouts']
  loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('drop policy if exists "workspace members can read" on public.%I', table_name);
    execute format('drop policy if exists "workspace members can write" on public.%I', table_name);
    execute format('drop policy if exists "users can manage own rows" on public.%I', table_name);
    execute format(
      'create policy "users can manage own rows" on public.%I for all using (user_id = auth.uid() and public.dayframe_is_workspace_member(workspace_id)) with check (user_id = auth.uid() and public.dayframe_is_workspace_member(workspace_id))',
      table_name
    );
  end loop;
end $$;

-- What happened to a block (who set its end, say) is written by the server alone; members still read it.
drop policy if exists "workspace members can write" on public.audit_log;
revoke insert, update, delete, truncate on table public.audit_log from anon, authenticated;

-- Signing in is all the app uses Supabase for: every read and change goes through tocblocs' own server, which
-- checks the app session. A provider sign-in from before a password reset or sign-out stays valid until it
-- expires, so it opens no table directly. The policies above and in earlier migrations stay as a second line.
do $$
declare
  relation record;
begin
  for relation in
    select c.oid::regclass as name, c.relkind from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S')
      and pg_has_role(current_user, c.relowner, 'USAGE')
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
  loop
    execute format('revoke all on %s %s from anon, authenticated',
      case when relation.relkind = 'S' then 'sequence' else 'table' end, relation.name);
  end loop;
end $$;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
