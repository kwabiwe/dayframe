-- iPhones that relay timer changes to a paired Apple Watch. Each token is bound to one live Dayframe
-- app session; a silent push carries the account's current timer and nothing else.
create table if not exists dayframe_sync.watch_sync_devices (
  workspace_id uuid not null,
  user_id uuid not null,
  session_id uuid not null references public.auth_sessions(id) on delete cascade,
  token text not null check (char_length(token) between 32 and 512 and token ~ '^[a-f0-9]+$'),
  environment text not null check (environment in ('development', 'production')),
  primary key (environment, token),
  foreign key (workspace_id, user_id) references public.workspace_members(workspace_id, user_id) on delete cascade
);

create index if not exists idx_watch_sync_devices_owner
  on dayframe_sync.watch_sync_devices (workspace_id, user_id);

alter table dayframe_sync.watch_sync_devices enable row level security;
revoke all on table dayframe_sync.watch_sync_devices from anon, authenticated;
