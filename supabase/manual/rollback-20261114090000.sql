-- D-118 rollback. Unschedule first (supabase/manual/unschedule-document-jobs.sql), so no run writes here meanwhile.
-- Deletes only the record of scheduler runs; touches no job, document, reading, order or retailer data.
drop table if exists public.job_runner_ticks;
