-- Keeps pg_net's response log from bloating the database.
--
-- WHY
-- scheduler-tick-cron calls net.http_post every minute, so pg_net writes
-- ~1,440 rows/day to net._http_response and deletes them again after its
-- 6 hour TTL. Autovacuum has not processed the table since 2026-08-05, so
-- the space those deletes free is never reused and the file only grows.
-- After the 2026-09-12 truncate it grew back to 198 MB holding 360 live rows
-- (~20 kB), and took the database to 490 MB of the Free plan's 500 MB, where
-- Supabase switches it to read-only. A VACUUM FULL on 2026-12-19 brought it
-- back to 520 kB.
--
-- A plain VACUUM each night marks that space reusable, so the table stays
-- around a day's worth of rows (~1 MB) instead of growing without bound.
-- See docs/operations/database-size-reclaim.md.
--
-- SAFETY
-- Plain VACUUM never blocks pg_net's inserts or deletes, and on a table this
-- small it finishes in milliseconds. It changes no rows. The postgres role
-- holds MAINTAIN on the table (Postgres 17), which is all VACUUM needs.
-- pg_cron runs the command outside a transaction block, as VACUUM requires.

do $$
begin
  -- Idempotent: unschedule first so re-running this migration (or a
  -- db reset) does not create a duplicate job.
  perform cron.unschedule('vacuum-pg-net-responses');
exception
  when others then
    -- unschedule raises if the job does not exist; that is the normal path on
    -- a first run.
    null;
end;
$$;

-- 03:41 UTC, after purge-cron-run-history at 03:17.
select cron.schedule(
  'vacuum-pg-net-responses',
  '41 3 * * *',
  $job$vacuum net._http_response$job$
);

comment on extension pg_cron is
  'Scheduled jobs. purge-cron-run-history trims cron.job_run_details to 7 days nightly; without it the table grows unbounded at ~1440 rows/day from scheduler-tick-cron. vacuum-pg-net-responses vacuums net._http_response nightly so space freed by pg_net''s TTL deletes is reused.';
