// server/services/appointmentCheckService.js
//
// B.1 Stage A: confirm an Odoo appointment at booking time
// (plan ~/.claude/plans/b1-planning-run.md, Step 1).
//
// When Odoo books a date + session, CE Hub runs the slot recommender's hard
// checks for that one window (slotRecommendSpec.evaluateWindows) plus "too late
// to book" and "address located". Then (slotRecommendSpec.appointmentVerdict):
//   confirm  every check passes: Odoo hears 'confirmed' with the date and
//            session (team, truck and route come at the planning run, Stage B)
//   reject   a real "no" for that session (full, no team/truck, access
//            hours, too late...): Odoo hears 'rejected' with the reason and the
//            salesperson books another session. No admin step.
//   hold     CE Hub's own data is the problem (address not located, check
//            error): the DO stays 'requested' for an admin to fix the data and
//            confirm (POST /api/orders/:id/confirm-appointment) or reject.
// The last result is kept on orders.appointment_check either way.

const prisma = require('../prismaClient');
const spec = require('./slotRecommendSpec');
const { getSchedulerSettings } = require('./schedulerSettings');
const { serviceMinutesForOrders } = require('./serviceTime');
const { loadRows } = require('./fleetAvailabilityService');
const { loadCrews } = require('./crewService');
const { dateRange, closedSessions } = require('./availabilityService');
const { loadBookedOrders, linesVolume } = require('./slotRecommendService');
const { ORDER_INCLUDE } = require('./planningService');
const routing = require('./googleRoutingService');

// Same lock as the webhook, approvals and the planning run.
const APPOINTMENT_LOCK = 19761019;

const BUILDING_SELECT = {
  id: true, building_name: true, postal_code: true, address: true, latitude: true, longitude: true,
  access_time_window_start: true, access_time_window_end: true, pre_registration_required: true,
};

/**
 * Hard checks for the DO's requested date + session. Reads only; no Google
 * call (address_located uses coordinates already cached by locateOrder).
 * @returns {Promise<{pass, failed, date, session, checked_at}>}
 */
async function checkAppointment(orderId, { db = prisma, now = new Date() } = {}) {
  const order = await db.orders.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
  if (!order) throw new Error(`Order ${orderId} not found`);
  const date = order.requested_appointment_date;
  const session = order.requested_appointment_session;
  const checkedAt = now.toISOString();
  if (!date || !spec.SESSIONS.includes(session)) {
    return { pass: false, action: 'hold', failed: [{ code: 'no_request', label: 'No requested date and session', detail: null }], date, session, checked_at: checkedAt };
  }

  const settings = await getSchedulerSettings();
  const [truckRows, teams, blockoffs, slots, booked, buildings, coords] = await Promise.all([
    db.trucks.findMany({ select: { id: true, tone: true, plate_no: true, length_cm: true, width_cm: true, height_cm: true } }),
    loadCrews(db),
    loadRows(db, { from: date, to: date }),
    db.time_slots.findMany({
      where: { date },
      select: { date: true, time_window_start: true, available_flag: true, slot_status: true },
    }),
    loadBookedOrders(db, { from: date, to: date }),
    order.buildings ? Promise.resolve([]) : db.buildings.findMany({ select: BUILDING_SELECT }),
    routing.getCachedOrderCoords(order).catch(() => null),
  ]);

  const building = order.buildings
    ?? spec.matchBuilding([order.delivery_address, order.delivery_postcode].filter(Boolean).join(', '), buildings);
  const trucks = truckRows.map(t => ({ id: t.id, tone: t.tone, plate_no: t.plate_no, volume_cm3: spec.boxCm3(t.length_cm, t.width_cm, t.height_cm) }));

  // The DO was ingested as 'requested' already, so it is in the booked list:
  // count everyone else, then add this DO as the job.
  const others = booked.filter(b => b.order.id !== order.id);
  const service = await serviceMinutesForOrders([order, ...others.map(b => b.order)], { settings, db });
  const mine = service.get(order.id);
  const job = {
    service_minutes: Math.ceil(mine?.totalMinutes ?? 0),
    requires_installer: Boolean(mine?.requiresInstaller),
    volume_cm3: linesVolume((order.order_products ?? []).map(l => ({ quantity: l.quantity, product: l.products }))),
  };
  const bookings = others.map(({ order: o, date: d, session: s }) => ({
    order_id: o.id, date: d, session: s,
    service_minutes: service.get(o.id)?.totalMinutes ?? 0,
    volume_cm3: linesVolume((o.order_products ?? []).map(l => ({ quantity: l.quantity, product: l.products }))),
  }));

  const window = spec.evaluateWindows({
    dates: [date], settings, job, building, trucks, teams, blockoffs, bookings,
    closedSessions: closedSessions(slots),
  }).find(w => w.session === session) ?? null;

  const verdict = spec.appointmentVerdict({
    date, window, addressLocated: Boolean(coords), firstBookableDate: dateRange(now, 1).first,
    address: routing.getOrderAddress(order) || '',
  });
  return { ...verdict, date, session, checked_at: checkedAt };
}

/**
 * Geocode the DO's address into B.2's shared cache (Google when missing).
 * Runs outside any transaction. A failure is not fatal: the check then
 * reports address_located as failed.
 */
async function locateOrder(orderId, db = prisma) {
  const order = await db.orders.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
  if (!order) return null;
  return routing.resolveOrderCoords(order).catch(() => null);
}

/**
 * After Odoo's booking is stored: check the requested window, then confirm,
 * reject or hold it (see the header). Only acts while the DO is still
 * 'requested' with the same request_ref (a newer request or an admin decision
 * wins). Never throws: an error is saved on the DO and it stays 'requested'.
 * @returns {Promise<{status: 'confirmed'|'rejected'|'requested'|'skipped', check?}>}
 */
async function autoConfirmAppointment(orderId, requestRef, { db = prisma, now = new Date() } = {}) {
  try {
    await locateOrder(orderId, db);
    return await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${APPOINTMENT_LOCK})`;
      const current = await tx.orders.findUnique({
        where: { id: orderId },
        select: { appointment_status: true, appointment_request_ref: true },
      });
      if (current?.appointment_status !== 'requested' || current.appointment_request_ref !== requestRef) {
        return { status: 'skipped' };
      }
      const check = await checkAppointment(orderId, { db: tx, now });
      if (check.action === 'hold') {
        await tx.orders.update({ where: { id: orderId }, data: { appointment_check: check, updated_at: new Date() } });
        return { status: 'requested', check };
      }
      if (check.action === 'reject') {
        const rejected = await tx.orders.update({
          where: { id: orderId },
          data: {
            appointment_check: check,
            appointment_status: 'rejected',
            appointment_message: spec.rejectionMessage(check).slice(0, 2000),
            updated_at: new Date(),
          },
        });
        await require('./odooAppointmentOutbox').queueResult(tx, rejected, 'rejected', `booking:${requestRef}`);
        return { status: 'rejected', check };
      }
      const changed = await tx.orders.update({
        where: { id: orderId },
        data: {
          appointment_check: check,
          appointment_status: 'confirmed',
          appointment_confirmed_at: new Date(),
          appointment_message: null,
          updated_at: new Date(),
        },
      });
      await require('./odooAppointmentOutbox').queueResult(tx, changed, 'confirmed', `booking:${requestRef}`);
      return { status: 'confirmed', check };
    }, { timeout: 30000 });
  } catch (err) {
    console.error(`[AppointmentCheck] ${orderId}:`, err.message);
    const check = { pass: false, action: 'hold', failed: [{ code: 'check_error', label: 'Check could not run', detail: String(err.message).slice(0, 300) }], checked_at: now.toISOString() };
    await db.orders.update({ where: { id: orderId }, data: { appointment_check: check } }).catch(() => {});
    return { status: 'requested', check };
  }
}

module.exports = { checkAppointment, autoConfirmAppointment, locateOrder };
