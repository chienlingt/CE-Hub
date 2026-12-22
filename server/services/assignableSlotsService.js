// server/services/assignableSlotsService.js
//
// Loads what assignableSlotsSpec.js needs, and turns an admin's pick
// (date + session + optional truck) into a time slot row for PATCH /api/orders/:id.

const prisma = require('../prismaClient');
const spec = require('./assignableSlotsSpec');
const { APPOINTMENT_SESSIONS } = require('./odooAppointmentSessions');
const { klToday, addDays } = require('./fleetAvailabilitySpec');
const { loadRows } = require('./fleetAvailabilityService');
const { OPEN_SLOT_WHERE } = require('./slotOpenness');
const { getSchedulerSettings } = require('./schedulerSettings');

const KL_OFFSET_MS = 8 * 60 * 60 * 1000;
const klTime = (now) => new Date(now.getTime() + KL_OFFSET_MS).toISOString().slice(11, 16);

class AssignPickError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const REASON_TEXT = {
  ended: 'This session has already ended.',
  closed: 'This session is closed.',
  no_trucks: 'No truck is free in this session.',
  full: 'This session is full.',
};

async function loadInputs(db, { from, to }) {
  const [slots, trucks, blockoffs, orders, settings] = await Promise.all([
    db.time_slots.findMany({
      where: { date: { gte: from, lte: to } },
      select: {
        id: true, date: true, time_window_start: true, time_window_end: true, truck_id: true,
        slot_status: true, available_flag: true, departed_at: true,
        orders: { select: { id: true, order_status: true } },
      },
      orderBy: [{ date: 'asc' }, { time_window_start: 'asc' }, { created_at: 'asc' }],
    }),
    db.trucks.findMany({
      select: { id: true, plate_no: true, tone: true, employees_trucks_driver_idToemployees: { select: { name: true, display_name: true } } },
    }),
    loadRows(db, { from, to }),
    db.orders.findMany({
      where: {
        OR: [
          { time_slots: { date: { gte: from, lte: to } } },
          { time_slot_id: null, requested_appointment_date: { gte: from, lte: to } },
        ],
      },
      select: {
        id: true, order_status: true, appointment_status: true,
        requested_appointment_date: true, requested_appointment_session: true,
        time_slots: { select: { date: true, time_window_start: true, slot_status: true } },
      },
    }),
    getSchedulerSettings(),
  ]);
  return {
    slots,
    trucks: trucks.map(t => {
      const driver = t.employees_trucks_driver_idToemployees;
      return { id: t.id, plate_no: t.plate_no, tone: t.tone, driver_name: driver?.display_name || driver?.name || null };
    }),
    blockoffs,
    orders,
    cap: Number(settings.max_dos_per_slot) || Infinity,
  };
}

/** GET /api/time-slots/assignable body. */
async function getAssignable({ days = spec.DEFAULT_DAYS, orderId = null, from = null, now = new Date(), db = prisma } = {}) {
  const today = klToday(now);
  const start = from && from > today ? from : today;
  const inputs = await loadInputs(db, { from: start, to: addDays(start, days - 1) });
  return spec.buildAssignable({ today, from: start, nowTime: klTime(now), days, excludeOrderId: orderId, ...inputs });
}

/**
 * Slot row for a pick, made or claimed if needed.
 * - truckId: that truck's open row in the session; else the session's empty
 *   row with no truck, given this truck; else a new row for this truck.
 * - no truckId: the automatic choice (assignableSlotsSpec.chooseAutoRow); else
 *   a new row with no truck (slotResources.js gives it one on assign).
 * A truck's row also gets that truck's delivery team when there is exactly one.
 * @returns {Promise<{ slotId: string, undo: null | { type: 'delete'|'unclaim', slotId: string } }>}
 * @throws {AssignPickError} when the session or truck cannot take the order
 */
async function resolvePick({ date, session, truckId, orderId, now = new Date(), db = prisma }) {
  if (date < klToday(now)) throw new AssignPickError(409, 'SESSION_UNAVAILABLE', 'This date has passed.');
  const view = await getAssignable({ days: 1, orderId, from: date, now, db });
  const s = view.dates[0]?.sessions.find(x => x.session === session);
  if (!s) throw new AssignPickError(400, 'BAD_SESSION', 'Unknown session');
  if (!s.available) throw new AssignPickError(409, 'SESSION_UNAVAILABLE', REASON_TEXT[s.reason] || 'This session is not available.');

  const [start, end] = APPOINTMENT_SESSIONS[session];

  if (!truckId) {
    if (s.auto.slot_id) return { slotId: s.auto.slot_id, undo: null };
    const created = await db.time_slots.create({
      data: { date, time_window_start: start, time_window_end: end, available_flag: true, slot_status: 'scheduled', created_at: new Date() },
      select: { id: true },
    });
    return { slotId: created.id, undo: { type: 'delete', slotId: created.id } };
  }

  const truck = s.trucks.find(t => t.id === truckId);
  if (!truck) throw new AssignPickError(404, 'TRUCK_NOT_FOUND', 'Truck not found');
  if (!truck.available) {
    const why = truck.reason === 'departed' ? 'has already left for this session' : 'is not available in this session';
    throw new AssignPickError(409, 'TRUCK_UNAVAILABLE', `${truck.plate_no} ${why}.`);
  }
  if (truck.slot_id) return { slotId: truck.slot_id, undo: null };

  const teams = await db.teams.findMany({ where: { truck_id: truckId, available_flag: true }, select: { id: true, team_type: true } });
  const deliveryTeams = teams.filter(t => (t.team_type || '').toLowerCase().includes('delivery'));
  const teamId = deliveryTeams.length === 1 ? deliveryTeams[0].id : null;

  const empty = await db.time_slots.findFirst({
    where: { date, time_window_start: start, time_window_end: end, truck_id: null, orders: { none: {} }, ...OPEN_SLOT_WHERE, NOT: { available_flag: false } },
    select: { id: true },
    orderBy: { created_at: 'asc' },
  });
  if (empty) {
    await db.time_slots.update({ where: { id: empty.id }, data: { truck_id: truckId, delivery_team_id: teamId } });
    return { slotId: empty.id, undo: { type: 'unclaim', slotId: empty.id } };
  }
  const created = await db.time_slots.create({
    data: { date, time_window_start: start, time_window_end: end, truck_id: truckId, delivery_team_id: teamId, available_flag: true, slot_status: 'scheduled', created_at: new Date() },
    select: { id: true },
  });
  return { slotId: created.id, undo: { type: 'delete', slotId: created.id } };
}

/** Put a slot back as it was when the assign that resolved it did not go through. */
async function undoPick(undo, db = prisma) {
  if (!undo) return;
  try {
    const orders = await db.orders.count({ where: { time_slot_id: undo.slotId } });
    if (orders > 0) return;
    if (undo.type === 'delete') await db.time_slots.delete({ where: { id: undo.slotId } });
    else await db.time_slots.update({ where: { id: undo.slotId }, data: { truck_id: null, delivery_team_id: null } });
  } catch (err) {
    console.error(`[AssignPick] Could not undo slot ${undo.slotId}:`, err.message);
  }
}

module.exports = { AssignPickError, getAssignable, resolvePick, undoPick };
