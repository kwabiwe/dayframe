-- Existing default-on values cannot prove that a user chose to enable trip logging.
alter table users add column if not exists trip_auto_log_opted_in_at timestamptz;
update users
set log_trips_automatically = false
where log_trips_automatically and trip_auto_log_opted_in_at is null;
alter table users alter column log_trips_automatically set default false;
