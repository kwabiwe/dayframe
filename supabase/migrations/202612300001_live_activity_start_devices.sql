-- iPhones that can be told to start a Live Activity (ActivityKit push-to-start) when a block starts away
-- from the app. Each token is bound to one live app session. `last_started_entry_id` makes a start at
-- most once per block and device, so an edit or a retry never brings back one the person dismissed.
create table if not exists dayframe_sync.live_activity_start_devices (
  workspace_id uuid not null,
  user_id uuid not null,
  session_id uuid not null references public.auth_sessions(id) on delete cascade,
  token text not null check (char_length(token) between 32 and 512 and token ~ '^[a-f0-9]+$'),
  environment text not null check (environment in ('development', 'production')),
  last_started_entry_id uuid,
  primary key (environment, token),
  foreign key (workspace_id, user_id) references public.workspace_members(workspace_id, user_id) on delete cascade
);

create index if not exists idx_live_activity_start_devices_owner
  on dayframe_sync.live_activity_start_devices (workspace_id, user_id);

-- The iPhone's time zone, so a Watch push can carry today's total without the iPhone loading the day.
alter table dayframe_sync.watch_sync_devices
  add column if not exists time_zone text check (time_zone is null or char_length(time_zone) between 1 and 64);

alter table dayframe_sync.live_activity_start_devices enable row level security;
revoke all on table dayframe_sync.live_activity_start_devices from anon, authenticated;
