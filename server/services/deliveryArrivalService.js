// server/services/deliveryArrivalService.js
//
// "Mark arrived": the driver taps it on an order when they reach the customer. The
// time is stored in orders.actual_arrival_date_time and the Odoo "Arrived" status
// is queued through the outbox. Completing the delivery then requires it
// (see deliveryGates.js), and keeps this time instead of overwriting it.
//
//   - Who:          the order's crew: order, trip, truck or delivery team (orderCrew.js)
//   - When:         only while the order is out for delivery (Delivering / In Progress)
//   - Idempotent:   tapping again returns the time already recorded; it never moves
//   - Atomic:       the arrival time and the queued Odoo event commit together, or neither does
//   - Odoo:         event SLOT_STATUS_CHANGED with status "Arrived", queued once per order

const prisma = require('../prismaClient');
const { enqueueOdooStatusEvent } = require('./odooEventOutbox');
const { ELIGIBLE_STATUSES } = require('./deliveryFailureService');
const { upsertEmployeeLocation } = require('./deliveryLifecycleService');
const { CREW_SLOT_SELECT, isCrewMember } = require('./orderCrew');

const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value || '');
const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

/**
 * @param {string} orderId
 * @param {{ employeeId: string, latitude?: number|null, longitude?: number|null }} params
 * @returns {Promise<{ order: object, arrivedAt: Date, alreadyArrived: boolean }>}
 * @throws Error with .statusCode / .code for HTTP responses
 */
async function markOrderArrived(orderId, { employeeId, latitude, longitude } = {}, db = prisma, deps = { enqueueOdooStatusEvent }) {
  if (!isUuid(orderId)) throw fail(400, 'INVALID_ORDER', 'Invalid order id.');
  if (!employeeId) throw fail(400, 'EMPLOYEE_REQUIRED', 'employee_id is required.');

  const order = await db.orders.findUnique({
    where: { id: orderId },
    include: {
      time_slots: { select: CREW_SLOT_SELECT },
    },
  });
  if (!order) throw fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
  if (!isCrewMember(order, employeeId)) {
    throw fail(403, 'NOT_ASSIGNED_DRIVER', 'Forbidden: only the assigned driver or assistant can mark this order as arrived.');
  }
  // Tapping twice, or two crew members tapping, keeps the first time.
  if (order.actual_arrival_date_time && ELIGIBLE_STATUSES.includes(order.order_status)) {
    return { order, arrivedAt: order.actual_arrival_date_time, alreadyArrived: true };
  }
  if (!ELIGIBLE_STATUSES.includes(order.order_status)) {
    throw fail(409, 'INELIGIBLE_STATUS', `Cannot mark arrival: the order is "${order.order_status}". It must be out for delivery.`);
  }

  // The arrival time and the Odoo "Arrived" outbox row are saved together: if queuing the
  // message fails, the arrival is rolled back too and the driver sees an error and taps
  // again. Saving them apart lost the message for good, because a second tap returns
  // "already arrived" without queuing anything. Odoo itself is still told later, by the
  // outbox worker, never inline.
  const now = new Date();
  const result = await db.$transaction(async tx => {
    const claimed = await tx.orders.updateMany({
      where: { id: orderId, actual_arrival_date_time: null, order_status: { in: ELIGIBLE_STATUSES } },
      data: { actual_arrival_date_time: now, updated_at: now },
    });
    const fresh = await tx.orders.findUnique({ where: { id: orderId } });
    if (claimed.count === 0) {
      if (fresh?.actual_arrival_date_time) return { order: fresh, arrivedAt: fresh.actual_arrival_date_time, alreadyArrived: true };
      throw fail(409, 'INELIGIBLE_STATUS', 'The order changed while marking arrival; reload and retry.');
    }
    if (fresh.odoo_order_ref) await deps.enqueueOdooStatusEvent(tx, orderId, 'Arrived');
    return { order: fresh, arrivedAt: now, alreadyArrived: false };
  }, { timeout: 15000 });

  // Best effort, after the commit: a failed location save never undoes the arrival.
  if (!result.alreadyArrived) await upsertEmployeeLocation(employeeId, latitude, longitude);
  return result;
}

module.exports = { markOrderArrived, isCrewMember };
