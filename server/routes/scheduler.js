// server/routes/scheduler.js
const express = require('express');
const router = express.Router();
const prisma = require('../prismaClient');
const { getSchedulerSettings, getSettingsView, updateSchedulerSettings, SettingsValidationError } = require('../services/schedulerSettings');
const { rowToApi, klDateSession, teamBlock } = require('../services/fleetAvailabilitySpec');
const { loadTeams } = require('../services/fleetAvailabilityService');
const { geocodeAddress } = require('../services/googleRoutingService');
const { requireReviewAdmin } = require('../middleware/odooApprovalAuth');
const { updateSchedulerCron } = require('../schedulerCron');
const { validateRequest: validateRecommendRequest } = require('../services/slotRecommendSpec');
const { recommendSlots } = require('../services/slotRecommendService');
const { suggestAddresses, geocodeCandidates } = require('../services/addressLookupService');
const { runPlanning, runForecast, listRuns, planStatus, PlanningError } = require('../services/planningService');
const { isSlotOpenForOrders, closedSlotMessage, SLOT_CLOSED } = require('../services/slotOpenness');


/**
 * GET /api/scheduler/config
 * Every B.1 setting, plus the read-only delivery windows, the valid ranges
 * (so the client does not hardcode them) and the live fleet count by tonnage.
 */
router.get('/config', async (req, res) => {
  try {
    const view = await getSettingsView();
    res.json({ success: true, ...view });
  } catch (error) {
    console.error('GET /api/scheduler/config error', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch scheduler configuration',
      details: error.message
    });
  }
});

/**
 * PUT /api/scheduler/config
 * Partial update. Admin session required. 400 carries per-field `errors`.
 * Changes apply to the next run and new bookings; nothing existing is moved.
 */
router.put('/config', requireReviewAdmin, async (req, res) => {
  try {
    const { config, warnings } = await updateSchedulerSettings(req.body ?? {}, {
      employeeId: req.reviewAdmin?.id,
      geocode: geocodeAddress,
      onScheduleChange: () => updateSchedulerCron(),
    });
    res.json({ success: true, config, warnings, message: 'Scheduler configuration updated successfully' });
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      return res.status(400).json({ success: false, error: 'Invalid scheduler settings', code: 'INVALID_SETTINGS', errors: error.errors });
    }
    console.error('PUT /api/scheduler/config error', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update scheduler configuration',
      details: error.message
    });
  }
});

/**
 * POST /api/scheduler/recommend
 * B.1 Part 1: which date + session could take a new DO. Advisory; books nothing.
 * Body: { address, items: [{ name, quantity, dismantle? }], not_before?, days? }
 * Admin session only (it calls Google per request).
 */
/**
 * POST /api/scheduler/plan  { date: 'YYYY-MM-DD', dry_run?: boolean }
 * B.1 Part 2 planning run for one date: packs booked DOs into team trips
 * ('assigned', admin approves), asks B.2 to sequence them and records DOs that
 * could not be placed, with a reason and a suggested alternative.
 * dry_run previews the packing only (nothing written, travel estimated).
 */
router.post('/plan', requireReviewAdmin, async (req, res) => {
  const date = typeof req.body?.date === 'string' ? req.body.date : '';
  const dryRun = req.body?.dry_run === true;
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10); // KL
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    return res.status(400).json({ success: false, error: 'date must be YYYY-MM-DD', code: 'INVALID_REQUEST' });
  }
  if (date < today) {
    return res.status(400).json({ success: false, error: 'Cannot plan a past date', code: 'PAST_DATE' });
  }
  try {
    const result = await runPlanning({ date, dryRun, trigger: 'manual', createdBy: req.reviewAdmin?.id ?? null });
    res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof PlanningError) {
      return res.status(error.status).json({ success: false, error: error.message, code: error.code });
    }
    console.error('POST /api/scheduler/plan error', error);
    res.status(500).json({ success: false, error: 'Planning run failed', details: error.message });
  }
});

/**
 * GET /api/scheduler/plan/runs?date=YYYY-MM-DD
 * Recent planning runs (newest first) with their summaries.
 */
router.get('/plan/runs', requireReviewAdmin, async (req, res) => {
  const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : null;
  try {
    res.json({ success: true, runs: await listRuns({ date }) });
  } catch (error) {
    console.error('GET /api/scheduler/plan/runs error', error);
    res.status(500).json({ success: false, error: 'Could not load planning runs', details: error.message });
  }
});

/**
 * POST /api/scheduler/plan/forecast
 * Runs the advance check (D+2..D+7, estimates only, no trips written) now,
 * as the nightly job does after the 18:00 run.
 */
router.post('/plan/forecast', requireReviewAdmin, async (req, res) => {
  try {
    res.json({ success: true, dates: await runForecast() });
  } catch (error) {
    console.error('POST /api/scheduler/plan/forecast error', error);
    res.status(500).json({ success: false, error: 'Advance check failed', details: error.message });
  }
});

/**
 * GET /api/scheduler/plan/status?from=YYYY-MM-DD&to=YYYY-MM-DD (at most 62 days)
 * Per date: the latest committed planning run and the DOs it deferred, with
 * reason and suggestion, plus the date's warnings: from D+2 on, the advance
 * check's leftovers; up to D+1, the committed run's (plus skill_warnings: DOs
 * planned on a team without the skilled driver they need). Read-only, so view-only
 * Board users get it too.
 */
router.get('/plan/status', async (req, res) => {
  const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
  const { from, to } = req.query;
  if (!isDate(from) || !isDate(to) || from > to || (Date.parse(to) - Date.parse(from)) / 86400000 > 62) {
    return res.status(400).json({ success: false, error: 'from and to must be YYYY-MM-DD, from <= to, at most 62 days apart', code: 'INVALID_REQUEST' });
  }
  try {
    res.json({ success: true, dates: await planStatus({ from, to }) });
  } catch (error) {
    console.error('GET /api/scheduler/plan/status error', error);
    res.status(500).json({ success: false, error: 'Could not load planning status', details: error.message });
  }
});

/**
 * GET /api/scheduler/recommend/items
 * Product names on Information > Item, for the Find a slot picker. Read-only
 * (unlike /api/performance/items, which also picks up new order lines).
 */
router.get('/recommend/items', requireReviewAdmin, async (req, res) => {
  try {
    const rows = await prisma.item_point_rates.findMany({
      orderBy: { item_name: 'asc' },
      select: { item_name: true, requires_installer: true, item_type: { select: { name: true, requires_installer: true } } },
    });
    res.json({
      success: true,
      items: rows.map(r => ({
        name: r.item_name,
        item_type: r.item_type?.name ?? null,
        requires_installer: Boolean(r.requires_installer ?? r.item_type?.requires_installer),
      })),
    });
  } catch (error) {
    console.error('GET /api/scheduler/recommend/items error', error);
    res.status(500).json({ success: false, error: 'Could not load items', details: error.message });
  }
});

/**
 * GET /api/scheduler/recommend/addresses?q=happy
 * Type-ahead for the Find a slot address box from CE Hub's own data: buildings,
 * then past delivery addresses. No Google call.
 */
router.get('/recommend/addresses', requireReviewAdmin, async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (q.length < 2 || q.length > 200) {
    return res.status(400).json({ success: false, error: 'q must be 2 to 200 characters', code: 'INVALID_REQUEST' });
  }
  try {
    res.json({ success: true, suggestions: await suggestAddresses(q) });
  } catch (error) {
    console.error('GET /api/scheduler/recommend/addresses error', error);
    res.status(500).json({ success: false, error: 'Could not load address suggestions', details: error.message });
  }
});

/**
 * POST /api/scheduler/recommend/check-address  { address }
 * "Check address": Google Geocoding matches (up to 3), each flagged precise,
 * for the user to confirm. Writes nothing.
 */
router.post('/recommend/check-address', requireReviewAdmin, async (req, res) => {
  const address = typeof req.body?.address === 'string' ? req.body.address.trim() : '';
  if (address.length < 3 || address.length > 300) {
    return res.status(400).json({ success: false, error: 'address must be 3 to 300 characters', code: 'INVALID_REQUEST' });
  }
  try {
    res.json({ success: true, candidates: await geocodeCandidates(address) });
  } catch (error) {
    if (error.code !== 'NO_KEY') console.error('POST /api/scheduler/recommend/check-address error', error.message);
    res.status(502).json({ success: false, error: error.message, code: error.code ?? 'GOOGLE_ERROR' });
  }
});

router.post('/recommend', requireReviewAdmin, async (req, res) => {
  // Step 1. Validate the request; steps 2-9 are in slotRecommendService.recommendSlots.
  const { value, errors } = validateRecommendRequest(req.body ?? {});
  if (!value) {
    return res.status(400).json({ success: false, error: 'Invalid recommendation request', code: 'INVALID_REQUEST', errors });
  }
  try {
    const result = await recommendSlots(value);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('POST /api/scheduler/recommend error', error);
    res.status(500).json({ success: false, error: 'Could not recommend a slot', details: error.message });
  }
});

/**
 * GET /api/scheduler/blockoffs?from=YYYY-MM-DD&to=YYYY-MM-DD&resource_type=fleet|truck_type|truck|team|employee
 * Block-off rows overlapping the range (all when no range given), for the
 * schedule board. They are created and removed under /api/fleet-availability.
 */
router.get('/blockoffs', async (req, res) => {
  try {
    const { from, to, resource_type } = req.query;
    const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? ''));
    const where = {};
    if (resource_type) where.resource_type = String(resource_type);
    if (isDate(to)) where.start_date = { lte: new Date(`${to}T00:00:00Z`) };
    if (isDate(from)) where.end_date = { gte: new Date(`${from}T00:00:00Z`) };
    const rows = await prisma.resource_blockoffs.findMany({ where, orderBy: [{ start_date: 'asc' }] });
    res.json({ success: true, blockoffs: rows.map(rowToApi) });
  } catch (error) {
    console.error('GET /api/scheduler/blockoffs error', error);
    res.status(500).json({ success: false, error: 'Failed to fetch block-offs', details: error.message });
  }
});

/**
 * GET /api/scheduler/status
 * Get scheduler status and next run time
 */
router.get('/status', async (req, res) => {
  try {
    const config = await getSchedulerSettings();

    res.json({
      success: true,
      status: {
        enabled: config.enabled,
        last_run_at: config.last_run_at,
        planning_run_at: config.planning_run_at,
        cron_expression: config.cron_expression,
        ...require('../schedulerCron').getCronStatus(),
      }
    });
  } catch (error) {
    console.error('GET /api/scheduler/status error', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch scheduler status',
      details: error.message
    });
  }
});

/**
 * PUT /api/orders/:id/reschedule
 * Move an order to a different timeslot
 */
router.put('/orders/:id/reschedule', requireReviewAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { time_slot_id } = req.body;

    if (!time_slot_id) {
      return res.status(400).json({
        success: false,
        error: 'time_slot_id is required'
      });
    }

    // Verify timeslot exists
    const timeslot = await prisma.time_slots.findUnique({
      where: { id: time_slot_id }
    });

    if (!timeslot) {
      return res.status(404).json({
        success: false,
        error: 'Timeslot not found'
      });
    }

    const current = await prisma.orders.findUnique({ where: { id }, select: { time_slot_id: true } });
    if (current?.time_slot_id !== time_slot_id && !isSlotOpenForOrders(timeslot)) {
      return res.status(409).json({ success: false, error: closedSlotMessage(timeslot), code: SLOT_CLOSED });
    }

    // Update order
    const order = await prisma.orders.update({
      where: { id },
      data: {
        time_slot_id,
        updated_at: new Date()
      },
      include: {
        buildings: true,
        customers: true,
        order_products: { include: { products: true } }
      }
    });

    console.log(`✅ Order ${id} rescheduled to timeslot ${time_slot_id}`);

    res.json({
      success: true,
      order,
      message: 'Order rescheduled successfully'
    });
  } catch (error) {
    console.error('PUT /api/orders/:id/reschedule error', error);
    if (error.code === 'P2025') {
      return res.status(404).json({
        success: false,
        error: 'Order not found'
      });
    }
    res.status(500).json({
      success: false,
      error: 'Failed to reschedule order',
      details: error.message
    });
  }
});

/**
 * GET /api/installation-schedules
 * Get all installation schedules
 */
router.get('/installation-schedules', async (req, res) => {
  try {
    const schedules = await prisma.installation_schedules.findMany({
      include: {
        orders: {
          include: {
            customers: true,
            buildings: true,
            order_products: { include: { products: true } }
          }
        },
        team: {
          include: {
            assignments: { include: { employee: true } }
          }
        }
      },
      orderBy: {
        estimated_arrival_time: 'asc'
      }
    });

    res.json({
      success: true,
      schedules,
      count: schedules.length
    });
  } catch (error) {
    console.error('GET /api/installation-schedules error', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch installation schedules',
      details: error.message
    });
  }
});

/**
 * PUT /api/installation-schedules/:id
 * Update installation schedule status
 */
router.put('/installation-schedules/:id', requireReviewAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, estimated_arrival_time, installation_team_id } = req.body;

    // B.4: an installer team blocked for that date and session cannot be assigned.
    if (installation_team_id) {
      const current = await prisma.installation_schedules.findUnique({ where: { id }, select: { estimated_arrival_time: true } });
      const when = klDateSession(estimated_arrival_time || current?.estimated_arrival_time);
      if (when) {
        const rows = await prisma.resource_blockoffs.findMany({
          where: { start_date: { lte: new Date(`${when.date}T00:00:00Z`) }, end_date: { gte: new Date(`${when.date}T00:00:00Z`) } },
        });
        // Loaded even without block-off rows: installers' weekly off days block too.
        const team = (await loadTeams()).find(t => t.id === installation_team_id);
        const block = teamBlock(team ?? installation_team_id, when.date, when.session, rows);
        if (block) {
          const who = block.staff ? ` (${block.staff.name})` : '';
          const reason = block.reason === 'off_day' ? 'weekly off day' : block.reason;
          return res.status(400).json({
            success: false, code: 'TEAM_BLOCKED',
            error: `This team is blocked on ${when.date} (${when.session}): ${reason}${who}${block.note ? ` - ${block.note}` : ''}.`,
          });
        }
      }
    }

    const updateData = { updated_at: new Date() };

    if (status) updateData.status = status;
    if (estimated_arrival_time) updateData.estimated_arrival_time = new Date(estimated_arrival_time);
    if (installation_team_id) updateData.installation_team_id = installation_team_id;

    const schedule = await prisma.installation_schedules.update({
      where: { id },
      data: updateData,
      include: {
        orders: true,
        teams: true
      }
    });

    console.log(`✅ Installation schedule ${id} updated`);

    res.json({
      success: true,
      schedule,
      message: 'Installation schedule updated successfully'
    });
  } catch (error) {
    console.error('PUT /api/installation-schedules/:id error', error);
    if (error.code === 'P2025') {
      return res.status(404).json({
        success: false,
        error: 'Installation schedule not found'
      });
    }
    res.status(500).json({
      success: false,
      error: 'Failed to update installation schedule',
      details: error.message
    });
  }
});

module.exports = router;
