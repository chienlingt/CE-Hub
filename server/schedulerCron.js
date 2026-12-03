// server/schedulerCron.js
//
// B.1 Stage B: the daily planning run (services/planningService.js) for
// tomorrow, at planning_cutoff + planning_run_offset_minutes (default 18:00 KL),
// every day including Sundays and public holidays.
//
// - It waits for the 17:00 Odoo INT-12 fallback sync: while that sync is still
//   queued, running or retrying, it checks again every minute for up to
//   SYNC_WAIT_MINUTES, then runs anyway and notes it in the run summary.
// - Catch-up: at startup (iisnode idles and restarts the app), if today's run
//   time has passed and no run for tomorrow finished after it, it runs once.
// - DOs that arrive after the run are planned by an admin ("Plan {date}");
//   there is no automatic re-run.
// - After it, the advance check (planningService.runForecast) dry-runs
//   D+2..D+7 with estimates only; its leftovers are the Board's warnings.

const cron = require('node-cron');
const prisma = require('./prismaClient');
const { getSchedulerSettings } = require('./services/schedulerSettings');

const TZ = 'Asia/Kuala_Lumpur';
const KL_OFFSET_MS = 8 * 3600 * 1000;
const SYNC_WAIT_MINUTES = 15;
const SYNC_BUSY = ['queued', 'pending', 'running', 'retry_wait'];

let cronJob = null;
let inFlight = null;

// ------------------------------------------------------------------ pure helpers

/** KL calendar date (YYYY-MM-DD) of `now` plus `days`. */
function klDate(now, days = 0) {
  return new Date(now.getTime() + KL_OFFSET_MS + days * 86400000).toISOString().slice(0, 10);
}

/** The instant today's run is due, from 'HH:MM' KL. */
function runInstant(now, runAt) {
  return new Date(`${klDate(now)}T${runAt}:00+08:00`);
}

/**
 * Startup catch-up: run when today's run time has passed and no completed,
 * committed run for tomorrow started at or after it.
 * @param {{now: Date, runAt: string, lastRunStartedAt: Date|null}} args
 */
function needsCatchUp({ now, runAt, lastRunStartedAt }) {
  const due = runInstant(now, runAt);
  if (now < due) return false;
  return !lastRunStartedAt || lastRunStartedAt < due;
}

// ------------------------------------------------------------------ the run

/** True while the Odoo fallback sync started in the last 3 hours is unfinished. */
async function odooSyncBusy(db = prisma) {
  const row = await db.odoo_sync_runs.findFirst({
    where: { status: { in: SYNC_BUSY }, created_at: { gte: new Date(Date.now() - 3 * 3600 * 1000) } },
    select: { id: true },
  });
  return Boolean(row);
}

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/**
 * Plan tomorrow (KL). Waits for the Odoo fallback sync first unless told not to.
 * @param {{trigger?: 'cron'|'catchup', waitForSync?: boolean, now?: Date}} [opts]
 */
async function runDailyPlanning({ trigger = 'cron', waitForSync = true, now = new Date() } = {}) {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const date = klDate(now, 1);
    const notes = [];
    if (waitForSync && process.env.ODOO_URL) {
      let waited = 0;
      while (await odooSyncBusy().catch(() => false)) {
        if (waited >= SYNC_WAIT_MINUTES) {
          notes.push(`Odoo fallback sync still running after ${SYNC_WAIT_MINUTES} min; planned without waiting for it.`);
          break;
        }
        await sleep(60 * 1000);
        waited += 1;
      }
      if (waited && !notes.length) notes.push(`Waited ${waited} min for the Odoo fallback sync.`);
    }
    // Lazy: planningService pulls in Google routing and B.2.
    const { runPlanning, runForecast } = require('./services/planningService');
    try {
      const result = await runPlanning({ date, trigger, notes });
      console.log(`[Planning] ${trigger} run for ${date}: ${result.assigned} placed, ${result.deferred} deferred.`);
      return result;
    } finally {
      // The advance check runs whether or not tomorrow's run succeeded.
      const checked = await runForecast({ now }).catch(err => [{ error: err.message }]);
      console.log(`[Forecast] ${checked.map(c => (c.error ? `${c.date ?? '?'}: failed` : `${c.date}: ${c.deferred}`)).join(', ')}`);
    }
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

async function catchUpIfMissed(settings, now = new Date()) {
  const date = klDate(now, 1);
  const last = await prisma.planning_runs.findFirst({
    where: { plan_date: date, dry_run: false, status: 'completed' },
    orderBy: { started_at: 'desc' },
    select: { started_at: true },
  });
  if (!needsCatchUp({ now, runAt: settings.planning_run_at, lastRunStartedAt: last?.started_at ?? null })) return;
  console.log(`[Planning] Missed today's ${settings.planning_run_at} run; catching up for ${date}.`);
  runDailyPlanning({ trigger: 'catchup', now }).catch(err => console.error('[Planning] Catch-up run failed:', err.message));
}

// ------------------------------------------------------------------ cron control

/**
 * (Re)start the cron job from the stored settings. Safe to call repeatedly:
 * any existing job is stopped first, so disabling really stops it.
 * @param {{catchUp?: boolean}} [opts] catch up a missed run (startup only)
 */
async function initializeSchedulerCron({ catchUp = true } = {}) {
  try {
    if (cronJob) {
      cronJob.stop();
      cronJob = null;
    }
    const settings = await getSchedulerSettings();
    if (!settings.enabled) {
      console.log('[Planning] Scheduler is disabled in settings; the daily run will not happen.');
      return;
    }
    if (!cron.validate(settings.cron_expression)) {
      console.error(`[Planning] Invalid cron expression: ${settings.cron_expression}`);
      return;
    }
    cronJob = cron.schedule(settings.cron_expression, () => {
      runDailyPlanning({ trigger: 'cron' }).catch(err => console.error('[Planning] Daily run failed:', err.message));
    }, { scheduled: true, timezone: TZ });
    console.log(`[Planning] Daily run at ${settings.planning_run_at} KL (${settings.cron_expression}).`);
    if (catchUp) await catchUpIfMissed(settings);
  } catch (error) {
    console.error('[Planning] Failed to initialise the daily run:', error.message);
  }
}

/** Restart after a settings change (cutoff, run offset or enabled). No catch-up. */
async function updateSchedulerCron() {
  await initializeSchedulerCron({ catchUp: false });
}

function stopSchedulerCron() {
  if (cronJob) cronJob.stop();
}

function getCronStatus() {
  return { initialized: Boolean(cronJob), running: Boolean(inFlight) };
}

module.exports = {
  initializeSchedulerCron,
  updateSchedulerCron,
  stopSchedulerCron,
  getCronStatus,
  runDailyPlanning,
  // pure, for tests
  klDate,
  runInstant,
  needsCatchUp,
};
