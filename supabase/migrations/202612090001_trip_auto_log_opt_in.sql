-- Existing default-on values cannot prove that a user chose to enable trip logging.
alter table public.users add column if not exists trip_auto_log_opted_in_at timestamptz;
update public.users
set log_trips_automatically = false
where log_trips_automatically and trip_auto_log_opted_in_at is null;
alter table public.users alter column log_trips_automatically set default false;
