-- Explicit local maintenance, after bulk imports have stopped.
-- Leave unrelated jobs and the existing cutoff, schedule and retry settings intact.
DO $resume$
DECLARE
  policy record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  SELECT job_id, scheduled, config INTO STRICT policy
    FROM timescaledb_information.jobs
   WHERE hypertable_schema = 'public' AND hypertable_name = 'candles'
     AND proc_name = 'policy_compression';

  IF (policy.config->>'compress_after')::interval IS DISTINCT FROM interval '30 days' THEN
    RAISE EXCEPTION 'Unexpected compression cutoff for public.candles';
  END IF;
  IF NOT policy.scheduled THEN
    PERFORM alter_job(policy.job_id, scheduled => true);
  END IF;
END
$resume$;
