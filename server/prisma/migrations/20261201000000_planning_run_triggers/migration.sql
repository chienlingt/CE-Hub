-- B.1 planning run triggers: 'catchup' (missed 18:00 run, run at startup) and
-- 'forecast' (nightly advance check for D+2..D+7, recorded dry run).
ALTER TABLE "planning_runs" DROP CONSTRAINT "planning_runs_trigger_check";
ALTER TABLE "planning_runs" ADD CONSTRAINT "planning_runs_trigger_check"
  CHECK ("trigger" IN ('cron', 'manual', 'catchup', 'forecast'));
