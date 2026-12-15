-- Run with psql in a disposable TimescaleDB database.
\set ON_ERROR_STOP on
BEGIN;
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE TABLE public.candles (symbol text NOT NULL, ts timestamptz NOT NULL);
SELECT create_hypertable('public.candles','ts');
ALTER TABLE public.candles SET (timescaledb.compress, timescaledb.compress_segmentby = 'symbol');
SELECT add_compression_policy('public.candles', interval '30 days') AS target \gset
SELECT alter_job(:target, scheduled => false);
SELECT add_retention_policy('public.candles', interval '400 days') AS other \gset
SELECT alter_job(:other, scheduled => false);
CREATE TEMP TABLE original AS
  SELECT job_id, config, schedule_interval, proc_name
    FROM timescaledb_information.jobs WHERE job_id IN (:target, :other);

\ir resume-candles-compression.sql
\ir resume-candles-compression.sql

DO $test$
BEGIN
  IF (SELECT count(*) FROM timescaledb_information.jobs j
        JOIN original USING (job_id, config, schedule_interval, proc_name)
       WHERE j.scheduled = (j.proc_name = 'policy_compression')) <> 2 THEN
    RAISE EXCEPTION 'Only the compression job should resume with its original settings';
  END IF;
END
$test$;
ROLLBACK;
