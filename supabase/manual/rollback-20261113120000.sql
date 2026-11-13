-- D-117 rollback. Run only with DOCUMENT_JOBS unset (or the app rolled back to before D-117): the jobs path needs these
-- tables. Deletes the record of document jobs and their steps; touches no document, reading, order or retailer data.
drop table if exists public.document_job_steps;
drop table if exists public.document_jobs;
