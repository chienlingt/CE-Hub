// server/services/assignableSlotsSpec.js
//
// Pure rules behind the admin "Assign Order to Timeslot" picker (Manage Orders):
// which dates and sessions an order can go to, how full each session is, and
// which trucks can take it. No database access here; assignableSlotsService.js
// loads the inputs and resolves a pick to a time slot row.
//
// Model this follows (see slotGeneration.js and planningService.js):
//   - a session is one of APPOINTMENT_SESSIONS (morning, afternoon, evening);
//   - it usually has one generated row with no truck, which gets a truck when
//     its first order lands (slotResources.js); the planning run adds one row
//     per truck. Rows with other windows (old seed data) are left out.
//   - capacity is max_dos_per_slot per date + session, counted the way
//     slotRecommendSpec.bookingWindow counts it, so this agrees with the Odoo
//     availability feed.

const { APPOINTMENT_SESSIONS } = require('./odooAppointmentSessions');
const { bookingWindow } = require('./slotRecommendSpec');
const { truckBlock, addDays } = require('./fleetAvailabilitySpec');
const { isSlotOpenForOrders } = require('./slotOpenness');

const SESSIONS = Object.keys(APPOINTMENT_SESSIONS);
const DEFAULT_DAYS = 14;
const MAX_DAYS = 60;
const CLOSED_ORDER = /^(delivered|completed|cancelled|canceled)$/i;

const hhmm = (value) => (value ? String(value).slice(0, 5) : '');
const isDateKey = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

/** `days` query param: the default when absent, null when invalid or over the cap. */
function parseDays(raw) {
  if (raw === undefined || raw === '') return DEFAULT_DAYS;
  if (!/^\d+$/.test(String(raw))) return null;
  const days = Number(raw);
  return days >= 1 && days <= MAX_DAYS ? days : null;
}

/** Session of a slot row whose window is exactly a standard session, else null. */
function standardSession(slot) {
  const start = hhmm(slot?.time_window_start);
  const end = hhmm(slot?.time_window_end);
  return SESSIONS.find(s => APPOINTMENT_SESSIONS[s][0] === start && APPOINTMENT_SESSIONS[s][1] === end) ?? null;
}

const isOpenRow = (slot) => slot.available_flag !== false && isSlotOpenForOrders(slot);
const activeOrderCount = (slot, excludeOrderId) =>
  (slot.orders || []).filter(o => o.id !== excludeOrderId && !CLOSED_ORDER.test(o.order_status ?? '')).length;

/**
 * Open row the automatic choice uses: the one with the fewest active orders whose
 * truck is not blocked (a row with no truck yet counts as free). Ties keep the
 * earlier row. null when there is none (a new row is then made on assign).
 */
function chooseAutoRow(openRows, blockedTruckIds, excludeOrderId) {
  let best = null;
  let bestCount = Infinity;
  for (const row of openRows) {
    if (row.truck_id && blockedTruckIds.has(row.truck_id)) continue;
    const count = activeOrderCount(row, excludeOrderId);
    if (count < bestCount) { best = row; bestCount = count; }
  }
  return best;
}

/**
 * Dates, sessions and trucks for the picker.
 * @param {object} args
 * @param {string} args.today      KL 'YYYY-MM-DD'
 * @param {string} [args.from]     first date listed (default today)
 * @param {string} args.nowTime    KL 'HH:MM' (a session that has ended today is unavailable)
 * @param {number} [args.days]     dates listed, from `from` inclusive
 * @param {object[]} args.slots    time_slots rows in range, each with orders [{ id, order_status }]
 * @param {object[]} args.trucks   [{ id, plate_no, tone, driver_name }]
 * @param {object[]} args.blockoffs resource_blockoffs rows (B.4)
 * @param {object[]} args.orders   orders as bookingWindow reads them, each with id
 * @param {number} [args.cap]      max_dos_per_slot (Infinity when unset)
 * @param {string} [args.excludeOrderId] the order being assigned: never counted against itself
 */
function buildAssignable({ today, from = today, nowTime, days = DEFAULT_DAYS, slots = [], trucks = [], blockoffs = [], orders = [], cap = Infinity, excludeOrderId = null }) {
  const last = addDays(from, days - 1);

  const booked = new Map();
  for (const order of orders) {
    if (order.id === excludeOrderId) continue;
    const w = bookingWindow(order, { from, to: last });
    if (w) booked.set(`${w.date}|${w.session}`, (booked.get(`${w.date}|${w.session}`) ?? 0) + 1);
  }

  const rowsByKey = new Map();
  for (const slot of slots) {
    const session = standardSession(slot);
    if (!session || !isDateKey(slot.date)) continue;
    const key = `${slot.date}|${session}`;
    if (!rowsByKey.has(key)) rowsByKey.set(key, []);
    rowsByKey.get(key).push(slot);
  }

  const dates = [];
  for (let date = from; date <= last; date = addDays(date, 1)) {
    const sessions = SESSIONS.map((session) => {
      const [start, end] = APPOINTMENT_SESSIONS[session];
      const rows = rowsByKey.get(`${date}|${session}`) ?? [];
      const openRows = rows.filter(isOpenRow);
      const count = booked.get(`${date}|${session}`) ?? 0;
      const left = Number.isFinite(cap) ? Math.max(cap - count, 0) : null;

      const blockedTruckIds = new Set();
      const truckOptions = trucks.map((truck) => {
        const block = truckBlock(truck, date, session, blockoffs);
        if (block) blockedTruckIds.add(truck.id);
        const own = rows.filter(r => r.truck_id === truck.id);
        const ownOpen = own.filter(isOpenRow);
        const orderCount = ownOpen.reduce((sum, r) => sum + activeOrderCount(r, excludeOrderId), 0);
        let reason = null;
        if (block) reason = block.reason || 'blocked';
        else if (own.length && !ownOpen.length) reason = 'departed';
        return {
          id: truck.id,
          plate_no: truck.plate_no || 'No plate',
          tone: truck.tone ?? null,
          driver_name: truck.driver_name ?? null,
          orders: orderCount,
          slot_id: ownOpen[0]?.id ?? null,
          available: !reason,
          reason,
        };
      });
      truckOptions.sort((a, b) => (
        (Number(b.available) - Number(a.available))
        || (b.orders - a.orders)
        || a.plate_no.localeCompare(b.plate_no)
      ));

      const freeTrucks = truckOptions.filter(t => t.available).length;
      let reason = null;
      if (date === today && nowTime >= end) reason = 'ended';
      else if (rows.length > 0 && openRows.length === 0) reason = 'closed';
      else if (trucks.length > 0 && freeTrucks === 0) reason = 'no_trucks';
      else if (left === 0) reason = 'full';

      const autoRow = chooseAutoRow(openRows, blockedTruckIds, excludeOrderId);
      const autoTruck = autoRow?.truck_id ? truckOptions.find(t => t.id === autoRow.truck_id) : null;

      return {
        session, start, end,
        booked: count,
        cap: Number.isFinite(cap) ? cap : null,
        left,
        available: !reason,
        reason,
        auto: {
          slot_id: autoRow?.id ?? null,
          truck_id: autoTruck?.id ?? null,
          plate_no: autoTruck?.plate_no ?? null,
        },
        trucks: truckOptions,
      };
    });
    dates.push({ date, sessions });
  }
  return { today, cap: Number.isFinite(cap) ? cap : null, dates };
}

/**
 * Validate the { date, session, truck_id } part of an assign request.
 * @returns {{ value?: { date, session, truckId }, error?: string }}
 */
function validatePick(body = {}) {
  if (!isDateKey(body.date)) return { error: 'date must be YYYY-MM-DD' };
  if (!SESSIONS.includes(body.session)) return { error: `session must be one of ${SESSIONS.join(', ')}` };
  const truckId = body.truck_id ?? null;
  if (truckId !== null && (typeof truckId !== 'string' || !truckId)) return { error: 'truck_id must be a truck id or null' };
  return { value: { date: body.date, session: body.session, truckId } };
}

module.exports = {
  SESSIONS,
  DEFAULT_DAYS,
  MAX_DAYS,
  parseDays,
  standardSession,
  chooseAutoRow,
  buildAssignable,
  validatePick,
};
