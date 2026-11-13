-- D-118: stops the document job scheduler. Jobs stay as they are; uploads, retries and status checks still run them.
select cron.unschedule('document-jobs-tick');
delete from vault.secrets where name in ('job_runner_secret', 'vercel_protection_bypass');
