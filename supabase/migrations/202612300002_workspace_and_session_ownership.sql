-- A Live Activity registration belongs to the app session that made it, so a sign-out or password reset
-- ends its Lock Screen Stop and its updates.
alter table public.live_activity_push_tokens
  add column if not exists session_id uuid references public.auth_sessions(id) on delete set null;

create index if not exists idx_live_activity_push_tokens_session
  on public.live_activity_push_tokens (session_id) where session_id is not null;

-- Live Activities already on a Lock Screen keep working: they take the account's one signed-in iPhone.
update public.live_activity_push_tokens t
set session_id = phone.session_id
from (
  select d.workspace_id, d.user_id, min(d.session_id::text)::uuid as session_id
  from dayframe_sync.watch_sync_devices d
  join public.auth_sessions s on s.id = d.session_id and s.revoked_at is null and s.expires_at > now()
  group by d.workspace_id, d.user_id
  having count(distinct d.session_id) = 1
) phone
where t.session_id is null and t.invalidated_at is null
  and t.workspace_id = phone.workspace_id and t.user_id = phone.user_id;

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
