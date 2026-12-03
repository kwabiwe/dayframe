-- Existing explicit Log automatically choices count as opt-in while this is unset.
-- Legacy default-on suggestions alone do not authorise passive saved-place capture.
alter table public.places add column if not exists visit_capture_opt_in boolean;
