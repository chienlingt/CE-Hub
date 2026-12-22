// server/routes/time-slots.js
const express = require('express');
const { summarizeDelivery } = require('../services/deliverySummary');
const router  = express.Router();
const prisma  = require('../prismaClient');
const { withCrewChangeNotice } = require('../services/odooCrewChangeService');
const { departTimeSlot, endTimeSlotTrip, upsertEmployeeLocation } = require('../services/deliveryLifecycleService');
const { optimizeScheduledSlot, DEFAULT_WAREHOUSE_ADDRESS } = require('../services/intelligentRouteOptimizationService');
const {
  enqueueSlotDepartureSideEffects,
  enqueueSlotEndTripSideEffects,
  enqueueNextOnTheWay,
} = require('../services/integrationOutboxService');
const { verifySecret } = require('../middleware/odooWebhookAuth');
const { MAX_DAYS, parseDays, getAvailability } = require('../services/availabilityService');
const assignableSpec = require('../services/assignableSlotsSpec');
const { getAssignable } = require('../services/assignableSlotsService');
const { requireReviewAdmin } = require('../middleware/odooApprovalAuth');

// ── GET /api/time-slots/availability  (INT-01) ─────────────────────────────
// Dates and sessions Odoo may show the salesperson. Requires x-odoo-secret.
// Must be declared BEFORE /:id routes to avoid being matched as an id.
//
// Query params:
//   ?days=N — dates after the first bookable date (default 30, max 90, else 400)
router.get('/availability', verifySecret, async (req, res) => {
  const days = parseDays(req.query.days);
  if (days === null) {
    return res.status(400).json({ error: `days must be a whole number from 1 to ${MAX_DAYS}` });
  }
  try {
    res.json(await getAvailability({ days }));
  } catch (err) {
    console.error('GET /api/time-slots/availability error', err);
    res.status(500).json({ error: 'Failed to load availability' });
  }
});

// ── GET /api/time-slots/assignable  (Manage Orders › Assign to Timeslot) ───
// Dates from today, each with the three standard sessions: spots left, whether
// it can take an order, the automatic choice and every truck with its load and
// block-offs. Admin session required (it carries counts and fleet details).
// Must be declared BEFORE /:id routes to avoid being matched as an id.
//
// Query params:
//   ?days=N      dates listed, today included (default 14, max 60)
//   ?order_id=ID the order being assigned, so it is not counted against itself
router.get('/assignable', requireReviewAdmin, async (req, res) => {
  const days = assignableSpec.parseDays(req.query.days);
  if (days === null) {
    return res.status(400).json({ error: `days must be a whole number from 1 to ${assignableSpec.MAX_DAYS}` });
  }
  try {
    res.json(await getAssignable({ days, orderId: req.query.order_id || null }));
  } catch (err) {
    console.error('GET /api/time-slots/assignable error', err);
    res.status(500).json({ error: 'Failed to load timeslots' });
  }
});

// ── GET /api/time-slots/active  (A.3.7) ────────────────────────────────────
// Returns all slots currently out_for_delivery with order count summary.
// Must be declared BEFORE /:id routes to avoid being matched as an id.
//
// Query params:
//   ?date=today     (default) — only slots whose date matches today in Asia/KL timezone
//   ?date=all       — no date restriction (all out_for_delivery slots)
//   ?date=YYYY-MM-DD — exact slot date match
router.get('/active', async (req, res) => {
  try {
    const { date: dateParam } = req.query;

    // Resolve today in Asia/Kuala_Lumpur
    const todayKL = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' }); // 'YYYY-MM-DD'

    const where = { slot_status: 'out_for_delivery' };
    if (!dateParam || dateParam === 'today') {
      where.date = todayKL;
    } else if (dateParam !== 'all') {
      where.date = dateParam; // specific YYYY-MM-DD
    }
    // dateParam === 'all' → no date filter added

    const activeSlots = await prisma.time_slots.findMany({
      where,
      include: {
        truck:         { select: { plate_no: true } },
        delivery_team: { select: { id: true, team_type: true } },
        orders: {
          select: {
            id: true,
            order_status: true,
            odoo_order_ref: true,
            overdue_reminder_sent_at: true,
            customers: { select: { full_name: true } },
          },
        },
      },
      orderBy: { departed_at: 'asc' },
    });

    const result = activeSlots.map(slot => {
      const totalOrders     = slot.orders.length;
      const deliveredOrders = slot.orders.filter(o => o.order_status === 'Delivered').length;
      const activeOrders    = slot.orders.filter(o => o.order_status === 'Delivering').length;
      const overdueOrders   = slot.orders.filter(o =>
        o.order_status === 'Delivering' && slot.date && slot.date < todayKL
      ).length;

      return {
        id:                 slot.id,
        date:               slot.date,
        time_window_start:  slot.time_window_start,
        time_window_end:    slot.time_window_end,
        slot_status:        slot.slot_status,
        departed_at:        slot.departed_at,
        truck_plate:        slot.truck?.plate_no || null,
        delivery_team:      slot.delivery_team   || null,
        orders: {
          total:     totalOrders,
          delivering: activeOrders,
          delivered: deliveredOrders,
          remaining: totalOrders - deliveredOrders,
          overdue:   overdueOrders,
        },
        order_summaries: slot.orders.map(o => ({
          id:                       o.id,
          odoo_order_ref:           o.odoo_order_ref || null,
          customer_name:            o.customers?.full_name || null,
          order_status:             o.order_status,
          overdue_reminder_sent_at: o.overdue_reminder_sent_at || null,
        })),
      };
    });

    res.json(result);
  } catch (err) {
    console.error('GET /api/time-slots/active error', err);
    res.status(500).json({ error: 'Failed to fetch active time slots', details: err.message });
  }
});

// Same delivery-team test as server/routes/driver.js (private there; kept in sync manually).
function isDeliveryTeamType(team) {
  return (team?.team_type || '').toLowerCase().includes('delivery');
}

// ── GET /api/time-slots/schedule ───────────────────────────────────────────
// Full execution payload for the Delivery Schedule page: every slot status for
// one date, with the per-order detail the schedule view renders and scans
// against. Distinct from /active, which stays a lean out_for_delivery summary
// for LiveDeliveries. Must be declared BEFORE /:id routes.
//
// Query params:
//   ?date=YYYY-MM-DD  — slot date (absent or 'today' → today in Asia/KL)
//   ?team_id=<uuid>   — filter to one delivery team ('all' or absent → no filter)
//   ?employee_id=<id> — resolve this employee's delivery-team assignments only;
//                       never filters slots (office staff can browse any team)
//
// Slots whose orders are all outside the execution statuses are omitted, so a
// slot with only Cancelled/Failed orders disappears from the page (matches the
// old client-side grouping behavior).
router.get('/schedule', async (req, res) => {
  try {
    const { date: dateParam, team_id: teamId, employee_id: employeeId } = req.query;

    const todayKL = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' });
    const resolvedDate = (!dateParam || dateParam === 'today') ? todayKL : dateParam;

    const EXEC_STATUSES = ['Scheduled', 'Loaded', 'Delivering', 'In Progress', 'Delivered'];

    const teamsP = prisma.teams.findMany({
      where: { available_flag: true, team_type: { contains: 'delivery', mode: 'insensitive' } },
      select: { id: true, team_type: true },
    });

    const assignmentsP = employeeId
      ? prisma.employee_team_assignments.findMany({
          where: { employee_id: employeeId },
          include: { team: { select: { id: true, team_type: true } } },
        })
      : Promise.resolve([]);

    const slotsP = prisma.time_slots.findMany({
      where: {
        date: resolvedDate,
        ...(teamId && teamId !== 'all' ? { delivery_team_id: teamId } : {}),
      },
      include: {
        truck:          { select: { plate_no: true } },
        delivery_team:  { select: { id: true, team_type: true } },
        orders: {
          where:   { order_status: { in: EXEC_STATUSES } },
          orderBy: [{ truck_loading_sequence: 'asc' }, { scheduled_start_date_time: 'asc' }],
          select: {
            id: true, order_status: true, odoo_order_ref: true, truck_loading_sequence: true,
            delivery_address: true, original_delivery_address: true, remarks_delivery_address: true,
            remarks_contact_name: true, remarks_contact_phone: true,
            delivery_notes: true, remarks_driver_notes: true,
            delivery_start_date_time: true, delivery_end_date_time: true,
            customer_rating: true, customer_feedback: true, proof_of_delivery_url: true,
            customers: { select: { full_name: true, phone: true, address: true, city: true, state: true } },
            buildings: { select: { building_name: true } },
            order_products: {
              select: {
                id: true, quantity: true, handling_status: true, assigned_serial: true, odoo_product_name: true,
                products: { select: { id: true, product_name: true, estimated_installation_time_min: true } },
              },
            },
          },
        },
      },
      orderBy: { time_window_start: 'asc' },
    });

    const [teams, assignments, slots] = await Promise.all([teamsP, assignmentsP, slotsP]);
    const assigned_team_ids = [...new Set(
      assignments.filter(a => isDeliveryTeamType(a.team)).map(a => a.team.id)
    )];

    res.json({ teams, assigned_team_ids, slots: slots.filter(s => s.orders.length > 0) });
  } catch (err) {
    console.error('GET /api/time-slots/schedule error', err);
    res.status(500).json({ error: 'Failed to fetch delivery schedule', details: err.message });
  }
});

// ── GET /api/time-slots/:id/status  (A.3.7) ────────────────────────────────
// Single slot summary with order breakdown.
router.get('/:id/status', async (req, res) => {
  try {
    const slot = await prisma.time_slots.findUnique({
      where: { id: req.params.id },
      include: {
        truck: {
          select: {
            plate_no: true,
            employees_trucks_driver_idToemployees: {
              select: { id: true, name: true, display_name: true, contact_number: true },
            },
            employees_trucks_assistant_idToemployees: {
              select: { id: true, name: true, display_name: true, contact_number: true },
            },
          },
        },
        delivery_team: {
          select: {
            id: true,
            team_type: true,
            assignments: {
              select: {
                employee: { select: { id: true, name: true, display_name: true, contact_number: true } },
              },
            },
          },
        },
        lorry_trip: true,
        orders: {
          select: {
            id: true,
            order_status: true,
            delivery_address: true,
            odoo_order_ref: true,
            overdue_reminder_sent_at: true,
            customers: { select: { full_name: true, phone: true } },
            order_products: { select: { id: true, quantity: true, delivered_quantity: true, item_delivery_status: true, unit_scans: true, odoo_product_name: true, products: { select: { product_name: true } } } },
          },
          orderBy: { truck_loading_sequence: 'asc' },
        },
      },
    });

    if (!slot) return res.status(404).json({ error: 'Time slot not found' });

    // Resolve started_by employee (who triggered depart)
    let startedByEmployee = null;
    if (slot.started_by) {
      startedByEmployee = await prisma.employees.findUnique({
        where: { id: slot.started_by },
        select: { id: true, name: true, display_name: true, contact_number: true },
      }).catch(() => null);
    }

    // Build deduped contacts array
    // Sources: started_by, truck driver, truck assistant, delivery team members
    const contactMap = new Map();
    const addContact = (emp, role) => {
      if (!emp?.id) return;
      if (contactMap.has(emp.id)) {
        contactMap.get(emp.id).roles.push(role);
      } else {
        contactMap.set(emp.id, {
          id:    emp.id,
          name:  emp.display_name || emp.name || 'Unknown',
          phone: emp.contact_number || null,
          roles: [role],
        });
      }
    };

    if (startedByEmployee) addContact(startedByEmployee, 'Trip lead');
    if (slot.truck?.employees_trucks_driver_idToemployees)    addContact(slot.truck.employees_trucks_driver_idToemployees,    'Truck driver');
    if (slot.truck?.employees_trucks_assistant_idToemployees) addContact(slot.truck.employees_trucks_assistant_idToemployees, 'Assistant');
    for (const a of (slot.delivery_team?.assignments || [])) {
      if (a.employee) addContact(a.employee, 'Delivery team');
    }

    // Sort: Trip lead first, then truck driver/assistant, then team
    const roleOrder = ['Trip lead', 'Truck driver', 'Assistant', 'Delivery team'];
    const contacts = Array.from(contactMap.values()).sort((a, b) => {
      const aMin = Math.min(...a.roles.map(r => roleOrder.indexOf(r)).filter(i => i >= 0));
      const bMin = Math.min(...b.roles.map(r => roleOrder.indexOf(r)).filter(i => i >= 0));
      return aMin - bMin;
    });

    const totalOrders     = slot.orders.length;
    const deliveredOrders = slot.orders.filter(o => o.order_status === 'Delivered').length;

    res.json({
      id:               slot.id,
      date:             slot.date,
      time_window_start: slot.time_window_start,
      time_window_end:  slot.time_window_end,
      slot_status:      slot.slot_status || 'scheduled',
      departed_at:      slot.departed_at,
      ended_at:         slot.ended_at,
      truck_plate:      slot.truck?.plate_no || null,
      delivery_team:    { id: slot.delivery_team?.id || null, team_type: slot.delivery_team?.team_type || null },
      lorry_trip:       slot.lorry_trip      || null,
      contacts,
      orders: {
        total:     totalOrders,
        delivered: deliveredOrders,
        remaining: totalOrders - deliveredOrders,
        items: slot.orders.map(o => ({
          id:                        o.id,
          order_status:              o.order_status,
          delivery_address:          o.delivery_address,
          odoo_order_ref:            o.odoo_order_ref || null,
          overdue_reminder_sent_at:  o.overdue_reminder_sent_at || null,
          customer_name:             o.customers?.full_name || null,
          customer_phone:            o.customers?.phone || null,
          delivery_summary:          summarizeDelivery(o),
        })),
      },
    });
  } catch (err) {
    console.error('GET /api/time-slots/:id/status error', err);
    res.status(500).json({ error: 'Failed to fetch slot status', details: err.message });
  }
});

// ── GET /api/time-slots ───────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const timeSlots = await prisma.time_slots.findMany();
    res.json(timeSlots);
  } catch (err) {
    console.error('GET /api/time-slots error', err);
    res.status(500).json({ error: 'Failed to fetch time slots', details: err.message });
  }
});

// ── POST /api/time-slots  ─────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const timeSlot = await prisma.time_slots.create({ data: req.body });
    res.status(201).json(timeSlot);
  } catch (err) {
    console.error('POST /api/time-slots error', err);
    res.status(500).json({ error: 'Failed to create time slot', details: err.message });
  }
});

// ── POST /api/time-slots/:id/depart  (A.3.1 — delivery event detection) ─────
// Trigger: warehouse confirms truck has departed with all items loaded.
// Side effects: enqueues Odoo sync + customer on-the-way notifications.
router.post('/:id/depart', async (req, res) => {
  const { employee_id, latitude, longitude } = req.body || {};

  try {
    // Refresh traffic immediately before departure. This is best-effort: a
    // Google outage must never prevent a fully loaded truck from leaving.
    const lat = latitude  != null ? parseFloat(latitude)  : null;
    const lng = longitude != null ? parseFloat(longitude) : null;
    const config = await prisma.scheduler_config.findFirst();
    await optimizeScheduledSlot(req.params.id, {
      warehouseAddress: config?.warehouse_address || DEFAULT_WAREHOUSE_ADDRESS,
      warehouseCoords: config?.warehouse_latitude != null && config?.warehouse_longitude != null
        ? { lat: Number(config.warehouse_latitude), lon: Number(config.warehouse_longitude) }
        : null,
      originCoords: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lon: lng } : null,
      departureAt: new Date(),
      reason: 'departure_traffic_check',
      dynamic: true,
    }).catch(err => console.warn('[Depart] Route traffic check skipped:', err.message));

    const { timeSlot, ordersUpdated, lorryTrip, activeOrders } = await departTimeSlot(
      req.params.id,
      { employeeId: employee_id }
    );

    // Upsert driver location on depart (best-effort)
    upsertEmployeeLocation(employee_id, lat, lng).catch(() => {});

    // Enqueue Odoo sync for each dispatched order (non-blocking)
    enqueueSlotDepartureSideEffects(timeSlot.id, activeOrders).catch(e =>
      console.error('[Depart] enqueueSlotDepartureSideEffects failed:', e.message)
    );

    // FR-03-003: only the first stop's customer is told on departure; the next
    // customer is told as each stop is delivered or failed.
    enqueueNextOnTheWay(timeSlot.id).catch(e =>
      console.error('[Depart] enqueueNextOnTheWay failed:', e.message)
    );

    res.json({
      success:        true,
      time_slot:      timeSlot,
      orders_updated: ordersUpdated.length,
      lorry_trip:     lorryTrip,
    });
  } catch (err) {
    if (err.code === 'INVALID_UUID')      return res.status(400).json({ error: err.message, code: err.code });
    if (err.code === 'SLOT_NOT_FOUND')  return res.status(404).json({ error: err.message, code: err.code });
    if (err.code === 'ALREADY_DEPARTED' || err.code === 'TRIP_COMPLETED')
      return res.status(409).json({ error: err.message, code: err.code });
    if (err.code === 'ITEMS_NOT_LOADED')
      return res.status(400).json({ error: err.message, code: err.code, unloaded: err.unloaded });
    console.error('POST /api/time-slots/:id/depart error', err);
    res.status(500).json({ error: 'Failed to depart time slot', details: err.message });
  }
});

// ── POST /api/time-slots/:id/end-trip  (A.3.6 / A.3.5 / A.3.6) ─────────────
// Trigger: driver/admin confirms truck returned — all orders must be terminal.
router.post('/:id/end-trip', async (req, res) => {
  const { employee_id } = req.body || {};

  try {
    const { timeSlot, lorryTrip } = await endTimeSlotTrip(
      req.params.id,
      { employeeId: employee_id }
    );

    // Load all orders for the slot for outbox side effects
    const slotOrders = await prisma.orders.findMany({
      where:  { time_slot_id: req.params.id },
      select: { id: true, order_status: true, odoo_order_ref: true },
    });

    enqueueSlotEndTripSideEffects(timeSlot.id, slotOrders).catch(e =>
      console.error('[EndTrip] enqueueSlotEndTripSideEffects failed:', e.message)
    );

    res.json({
      success:    true,
      time_slot:  timeSlot,
      lorry_trip: lorryTrip,
    });
  } catch (err) {
    if (err.code === 'INVALID_UUID')      return res.status(400).json({ error: err.message, code: err.code });
    if (err.code === 'SLOT_NOT_FOUND')    return res.status(404).json({ error: err.message, code: err.code });
    if (err.code === 'SLOT_NOT_ACTIVE')   return res.status(400).json({ error: err.message, code: err.code });
    if (err.code === 'ORDERS_NOT_TERMINAL')
      return res.status(400).json({ error: err.message, code: err.code, blocking: err.blocking });
    console.error('POST /api/time-slots/:id/end-trip error', err);
    res.status(500).json({ error: 'Failed to end trip', details: err.message });
  }
});

// ── PUT /api/time-slots/:id ───────────────────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    // FRD INT-07: moving the slot to another truck changes its DOs' driver/vehicle.
    const timeSlot = await withCrewChangeNotice([req.params.id], () => prisma.time_slots.update({
      where: { id: req.params.id },
      data:  req.body,
    }));
    res.json(timeSlot);
  } catch (err) {
    console.error('PUT /api/time-slots/:id error', err);
    if (err.code === 'P2025') return res.status(404).json({ error: 'Time slot not found' });
    res.status(500).json({ error: 'Failed to update time slot', details: err.message });
  }
});

// ── DELETE /api/time-slots/:id ────────────────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    await prisma.time_slots.delete({ where: { id: req.params.id } });
    res.json({ message: 'Time slot deleted successfully' });
  } catch (err) {
    console.error('DELETE /api/time-slots/:id error', err);
    if (err.code === 'P2025') return res.status(404).json({ error: 'Time slot not found' });
    res.status(500).json({ error: 'Failed to delete time slot', details: err.message });
  }
});

module.exports = router;
