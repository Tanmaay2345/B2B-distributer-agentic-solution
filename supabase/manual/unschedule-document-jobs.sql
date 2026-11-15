-- D-118: stops the document job scheduler and removes its secrets from Vault. Safe to run more than once (no error
-- when the job or the secrets are already gone). Jobs and tasks stay as they are; readings started afterwards still
-- run in their own request. To pause instead of removing:
--   select cron.alter_job(jobid, active := false) from cron.job where jobname = 'document-jobs-tick';
select cron.unschedule(jobid) from cron.job where jobname = 'document-jobs-tick';
delete from vault.secrets where name in ('job_runner_secret', 'vercel_protection_bypass');
select count(*) as tick_jobs_left from cron.job where command ilike '%/api/internal/jobs/tick%';
