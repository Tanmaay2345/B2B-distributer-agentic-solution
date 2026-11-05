-- D-084 rollback, only after the app has been rolled back to a version from before D-084 (that code never reads this
-- table). With D-084 code still deployed, dropping it stops all paid reading and voice, by design (fail closed).
-- This deletes the record of reading attempts. It touches no document, order or retailer data.
drop table if exists public.voice_provider_calls;
drop table if exists public.voice_reservations;
drop table if exists public.reading_provider_calls;
drop table if exists public.reading_blocks;
drop table if exists public.demo_passes;
drop table if exists public.reading_reservations;
