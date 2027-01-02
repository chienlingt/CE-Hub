// server/services/odooAppointmentService.js
//
// FRD INT-03/04/05 — Confirm Appointment from the Odoo DOO — and INT-11 —
// Request Edit / Cancel Appointment. Confirmation is asynchronous: the request
// is stored here, then appointmentCheckService confirms it at once when the
// booking-time hard checks pass; otherwise it waits for an admin to confirm or
// reject it (routes/orders.js). Results go back to Odoo through the outbox. Edit/cancel requests reuse odoo_change_requests
// so they are reviewed in the existing Sync Monitor.

const { Prisma } = require('@prisma/client');
const prisma = require('../prismaClient');
const { ingestOrder } = require('./odooOrderIngestService');
const { preparationError, normalizePreparation } = require('./odooPreparation');
const { assertIncomingLineIdentity } = require('./odooLineIdentity');
const { unitsFor, summarizeUnits } = require('./orderProductUnits');
const { snapshot, hash } = require('./odooChangeReviewService');
const { APPOINTMENT_SESSIONS } = require('./odooAppointmentSessions');

const EDITABLE_STATUSES = ['Pending', 'Scheduled', 'Failed'];
const ACTIVE_APPOINTMENT = ['requested', 'confirmed'];
// Once loading has started, a booking change or cancellation is still possible, but an admin decides.
const MOVING_STATUSES = ['Loaded', 'Delivering', 'In Progress', 'Installing'];
const CHANGEABLE_STATUSES = [...EDITABLE_STATUSES, ...MOVING_STATUSES];

const invalid = message => preparationError(message, 'INVALID_APPOINTMENT');
const optionalText = (value, max) => value == null || (typeof value === 'string' && value.length <= max);

function asResult(error) {
  if (!error.status) throw error;
  return { success: false, action: error.status === 409 ? 'blocked' : error.status === 404 ? 'not_found' : 'invalid', error: error.message, code: error.code };
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizeAppointment(appointment) {
  if (!appointment || typeof appointment !== 'object' || Array.isArray(appointment)) throw invalid('appointment is required.');
  const { request_ref, requested_date, requested_session, requirements, delivery_document } = appointment;
  if (typeof request_ref !== 'string' || !request_ref.trim() || request_ref.length > 100) throw invalid('appointment.request_ref must be a non-empty string (max 100).');
  if (!isCalendarDate(requested_date)) throw invalid(`appointment.requested_date must be a YYYY-MM-DD date (received ${JSON.stringify(requested_date) ?? 'nothing'}).`);
  if (!APPOINTMENT_SESSIONS[requested_session]) throw invalid(`appointment.requested_session must be one of ${Object.keys(APPOINTMENT_SESSIONS).join(', ')} (received ${JSON.stringify(requested_session) ?? 'nothing'}).`);
  if (requirements != null && (typeof requirements !== 'object' || Array.isArray(requirements))) throw invalid('appointment.requirements must be an object.');
  if (!optionalText(delivery_document, 30)) throw invalid('appointment.delivery_document must be a string (max 30).');
  return {
    request_ref: request_ref.trim(), requested_date, requested_session,
    requirements: requirements ?? null, delivery_document: delivery_document?.trim() || null,
  };
}

const hasScans = order => (order.order_products || []).some(item => unitsFor(item).some(unit => unit.handling_status !== 'pending'));
const hasDelivery = order => (order.order_products || []).some(item => (item.delivered_quantity || 0) > 0 || item.item_delivery_status === 'delivered');

const hasStarted = order => MOVING_STATUSES.includes(order.order_status) || hasScans(order);

// Whether the order moved too far from what Odoo saw to approve this request. Loading and driver updates keep
// changing an order that has started, so from then on only a change to the booking itself counts. A cancellation
// stays valid while the order moves on; the blockers judge it as it is now.
function isStale(request, order) {
  if (request.request_kind === 'order_cancel') return false;
  if (!hasStarted(order)) return hash(snapshot(order)) !== request.baseline_hash;
  const was = request.changes?.[0]?.before;
  return !was || was.status !== order.appointment_status
    || was.date !== order.requested_appointment_date || was.session !== order.requested_appointment_session;
}

// Nothing is arranged or handled yet, so cancelling needs no admin.
function cancelsWithoutReview(order) {
  return order.order_status === 'Pending' && !ACTIVE_APPOINTMENT.includes(order.appointment_status)
    && !order.time_slot_id && !hasScans(order) && !hasDelivery(order);
}

// Approve-time and request-time guard. A booking change or a cancellation can be
// reviewed until something has been delivered. The edit cutoff applies only before
// loading starts.
function appointmentBlockers(order, cancelOrder = false) {
  const blockers = [];
  if (!cancelOrder && !ACTIVE_APPOINTMENT.includes(order.appointment_status)) blockers.push('This DOO has no active CE Hub appointment to change.');
  const configuredLead = process.env.ODOO_APPOINTMENT_EDIT_MIN_LEAD_HOURS;
  if (!cancelOrder && !hasStarted(order) && configuredLead !== undefined && configuredLead !== '') {
    const hours = Number(configuredLead), start = order.scheduled_start_date_time && new Date(order.scheduled_start_date_time).getTime();
    if (!Number.isFinite(hours) || hours < 0) blockers.push('Appointment edit cutoff configuration is invalid.');
    else if (start && Date.now() > start - hours * 3600000) blockers.push('The configured appointment edit cutoff has passed.');
  }
  if (hasDelivery(order)) blockers.push(cancelOrder ? 'An order that is fully or partly delivered cannot be cancelled.' : 'A full or partial delivered result cannot be rescheduled through appointment editing.');
  if (!CHANGEABLE_STATUSES.includes(order.order_status)) blockers.push(`The ${cancelOrder ? 'order cannot be cancelled' : 'appointment cannot change'} because the order is ${order.order_status}.`);
  return blockers;
}

/**
 * POST /api/webhooks/odoo/order with an `appointment` block. Creates/updates the DO through
 * pushOrder and records the requested date/session. The same request_ref is an
 * INT-05 retry and never re-applies anything.
 */
async function requestAppointment(payload) {
  try {
    const appointment = normalizeAppointment(payload?.appointment);
    if (!payload?.name) throw invalid('Payload must include name (DO reference).');

    assertIncomingLineIdentity(payload);
    normalizePreparation(payload.order_lines, payload.doo_ready === true);
    const stored = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
    const existing = await tx.orders.findFirst({ where: { odoo_order_ref: payload.name }, include: { order_products: true, customers: true } });

    // A DO the 5 PM fallback imported carries a reference CE Hub built itself. When Odoo later sends its own request for the
    // SAME date and session while that request is still pending, adopt Odoo's reference instead of refusing it as a second
    // request. A different date or session still needs the controlled edit workflow. The checks below then run as a retry.
    const adoptsFallbackRequest = existing && existing.appointment_request_ref !== appointment.request_ref
      && existing.appointment_status === 'requested' && existing.appointment_requirements?.source === 'odoo_fallback'
      && existing.requested_appointment_date === appointment.requested_date
      // A DO imported without a preferred time takes the session Odoo now sends.
      && [null, appointment.requested_session].includes(existing.requested_appointment_session);
    if (adoptsFallbackRequest) {
      const adopted = await tx.orders.update({ where: { id: existing.id }, data: {
        appointment_request_ref: appointment.request_ref,
        requested_appointment_session: appointment.requested_session,
        appointment_requirements: appointment.requirements ?? Prisma.DbNull,
        delivery_document_requirement: appointment.delivery_document,
        updated_at: new Date(),
      } });
      existing.appointment_request_ref = adopted.appointment_request_ref;
      existing.requested_appointment_session = adopted.requested_appointment_session;
      existing.appointment_requirements = adopted.appointment_requirements;
      existing.delivery_document_requirement = adopted.delivery_document_requirement;
    }

    if (existing && existing.appointment_request_ref === appointment.request_ref) {
      const incoming = normalizePreparation(payload.order_lines, payload.doo_ready ?? existing.doo_ready);
      const differs = [
        existing.odoo_picking_id !== payload.id && 'picking id',
        existing.requested_appointment_date !== appointment.requested_date && `date (${existing.requested_appointment_date} before, ${appointment.requested_date} now)`,
        existing.requested_appointment_session !== appointment.requested_session && `session (${existing.requested_appointment_session} before, ${appointment.requested_session} now)`,
        hash(existing.appointment_requirements ?? null) !== hash(appointment.requirements ?? null) && 'requirements',
        (existing.delivery_document_requirement || null) !== appointment.delivery_document && 'delivery document',
      ].filter(Boolean);
      const unchanged = existing.odoo_picking_id === payload.id
        && existing.requested_appointment_date === appointment.requested_date
        && existing.requested_appointment_session === appointment.requested_session
        && hash(existing.appointment_requirements ?? null) === hash(appointment.requirements ?? null)
        && (existing.delivery_document_requirement || null) === appointment.delivery_document
        && incoming.length === existing.order_products.length
        && incoming.every(line => {
          const old = existing.order_products.find(item => item.odoo_line_id === line.odoo_line_id);
          return old && old.quantity === line.quantity && old.prepared_quantity === line.prepared_quantity
            && old.odoo_product_name === line.odoo_product_name && old.serial_tracking === line.serial_tracking
            && hash(unitsFor(old).map(unit => unit.assigned_serial).filter(Boolean)) === hash(line.assigned_serials);
        });
      if (!unchanged) throw preparationError(`request_ref was already used with different appointment or item data. Changed: ${differs.join(', ') || 'order lines (items, quantities or serials)'}. Use a new reference after the controlled edit workflow.`, 'REQUEST_REFERENCE_CONFLICT', 409);
      if (payload.doo_ready !== undefined && payload.doo_ready !== existing.doo_ready) throw preparationError('DOO readiness changed; send the controlled readiness update separately.', 'REQUEST_REFERENCE_CONFLICT', 409);
      const headerFields = { delivery_address: 'delivery_address', delivery_city: 'delivery_city', delivery_state_name: 'delivery_state', delivery_zip: 'delivery_postcode', delivery_remarks: 'delivery_remarks', salesperson_name: 'salesperson_name', salesperson_phone: 'salesperson_phone', sales_order_name: 'odoo_sales_ref' };
      const contactFields = { partner_name: 'full_name', partner_email: 'email', partner_phone: 'phone' };
      if (Object.entries(headerFields).some(([key, column]) => payload[key] != null && payload[key] !== (existing[column] ?? ''))
        || Object.entries(contactFields).some(([key, column]) => payload[key] != null && payload[key] !== (existing.customers?.[column] ?? ''))) throw preparationError('request_ref cannot be reused to change the DO snapshot.', 'REQUEST_REFERENCE_CONFLICT', 409);
      return {
        success: true, action: 'previously_received', order_id: existing.id, request_ref: appointment.request_ref,
        confirmation_status: existing.appointment_status === 'requested' ? 'pending' : existing.appointment_status,
        ...(existing.appointment_status !== 'requested' && { result: await require('./odooPayloadBuilder').buildAppointmentPayload(existing.id, existing.appointment_status, tx) }),
      };
    }
    if (existing?.appointment_status === 'confirmed') {
      throw preparationError('This DOO already has a confirmed appointment. Use Request Edit Appointment to change it.', 'APPOINTMENT_ALREADY_CONFIRMED', 409);
    }
    if (existing?.appointment_status === 'requested') throw preparationError('An appointment request is already pending. Retry its original request_ref or wait for its decision.', 'APPOINTMENT_REQUEST_PENDING', 409);

    const { appointment: _appointment, ...doPayload } = payload;
    if (existing?.order_status === 'Failed') throw preparationError('Approve an appointment edit and complete physical return/reconciliation before requesting another appointment.', 'RETURN_RECONCILIATION_REQUIRED', 409);
    const result = await ingestOrder(doPayload, tx);
    if (!result.success) return result;

    const [sessionStart] = APPOINTMENT_SESSIONS[appointment.requested_session];
    await tx.orders.update({
      where: { id: result.order_id },
      data: {
        appointment_request_ref:       appointment.request_ref,
        requested_appointment_date:    appointment.requested_date,
        requested_appointment_session: appointment.requested_session,
        appointment_requirements:      appointment.requirements ?? Prisma.DbNull,
        delivery_document_requirement: appointment.delivery_document,
        appointment_status:            'requested',
        appointment_message:           null,
        preferred_timeslot:            new Date(`${appointment.requested_date}T${sessionStart}:00+08:00`),
        updated_at:                    new Date(),
      },
    });

    await require('./odooProgressService').recordPickedMilestone(tx, result.order_id);
    return {
      success: true,
      action: result.action === 'pending_approval' ? 'pending_approval' : 'appointment_requested',
      order_id: result.order_id,
      request_ref: appointment.request_ref,
      confirmation_status: 'pending',
      ...(result.request_id && { request_id: result.request_id, review_status: result.review_status }),
    };
    }, { timeout: 20000 });

    // Stage A: confirm the requested date + session now when the hard checks
    // pass. Odoo still gets 'pending' here and learns the outcome via the
    // outbox. A DO whose data change awaits review is left for the admin.
    if (stored?.success && stored.action === 'appointment_requested') {
      await require('./appointmentCheckService').autoConfirmAppointment(stored.order_id, stored.request_ref);
    }
    return stored;
  } catch (error) {
    return asResult(error);
  }
}

function reviewResult(request, order) {
  return {
    success: true, action: request.status === 'pending' ? 'pending_approval' : 'previously_reviewed',
    request_id: request.id, review_status: request.status, order_id: order.id, order_status: order.order_status,
  };
}

/**
 * POST /api/webhooks/odoo/appointment-change — Odoo's Request Edit / Cancel
 * Appointment. Stored for CE Hub admin review; nothing changes until approval.
 */
async function requestAppointmentChange(payload, { cancelOrder = false } = {}) {
  try {
    // Odoo sends false for a field left blank (info pack 9.4).
    const blankAsNull = value => (value === false ? null : value);
    const { id, name, request_ref, action } = payload || {};
    const reason = blankAsNull(payload?.reason), requested_by = blankAsNull(payload?.requested_by);
    if (!name || !Number.isInteger(id) || id <= 0) throw preparationError('id (stock.picking.id) and name (DO reference) are required.', 'INVALID_APPOINTMENT_CHANGE');
    if (!['edit', 'cancel'].includes(action)) throw preparationError('action must be edit or cancel.', 'INVALID_APPOINTMENT_CHANGE');
    if (typeof request_ref !== 'string' || !request_ref.trim() || request_ref.length > 100) throw preparationError('request_ref must be a non-empty string (max 100).', 'INVALID_APPOINTMENT_CHANGE');
    if (!optionalText(reason, 2000) || !optionalText(requested_by, 255)) throw preparationError('reason and requested_by must be strings.', 'INVALID_APPOINTMENT_CHANGE');

    return await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
      const order = await tx.orders.findFirst({ where: { odoo_order_ref: name }, include: { order_products: true, customers: true } });
      if (!order) throw preparationError(`Order not found for ref: ${name}`, 'ORDER_NOT_FOUND', 404);
      if (order.odoo_picking_id != null && order.odoo_picking_id !== id) throw preparationError('DO reference does not match its Odoo picking id.', 'ODOO_REFERENCE_MISMATCH', 409);

      const kind = cancelOrder ? 'order_cancel' : `appointment_${action}`;
      const key = hash({ orderId: order.id, kind, request_ref: request_ref.trim() });
      const prior = await tx.odoo_change_requests.findUnique({ where: { request_key: key } });
      if (prior) return reviewResult(prior, order);

      if (!cancelOrder && !ACTIVE_APPOINTMENT.includes(order.appointment_status)) throw preparationError('This DOO has no active CE Hub appointment to change.', 'NO_ACTIVE_APPOINTMENT', 409);
      const blockers = appointmentBlockers(order, cancelOrder);
      if (blockers.length) throw preparationError(blockers.join(' '), 'APPOINTMENT_LOCKED', 409);
      const pending = await tx.odoo_change_requests.findFirst({ where: { order_id: order.id, status: 'pending', request_kind: { in: ['appointment_edit', 'appointment_cancel', 'order_cancel'] } } });
      if (pending) throw preparationError('An appointment change is already awaiting approval. Reuse its request_ref.', 'APPOINTMENT_CHANGE_PENDING', 409);

      const before = snapshot(order);
      const request = await tx.odoo_change_requests.create({ data: {
        order_id: order.id, do_ref: order.odoo_order_ref, request_kind: kind, request_key: key,
        payload: { id, name, request_ref: request_ref.trim(), action, reason: reason?.trim() || null, requested_by: requested_by?.trim() || null },
        before_snapshot: before, baseline_hash: hash(before),
        changes: [{
          field: 'appointment',
          label: cancelOrder ? 'Cancel DO — remove from active work, retain history' : action === 'edit' ? 'Request edit appointment' : 'Request cancel appointment',
          before: {
            status: order.appointment_status,
            date: order.requested_appointment_date, session: order.requested_appointment_session,
            scheduled_start: order.scheduled_start_date_time, scheduled_end: order.scheduled_end_date_time,
          },
          after: reason?.trim() || null,
        }],
        status: 'pending',
      } });
      // The reply to Odoo is the same as for a reviewed request; the approval
      // follows through the outbox as usual.
      if (cancelOrder && cancelsWithoutReview(order)) await approveAutomatically(tx, request);
      return reviewResult(request, order);
    }, { timeout: 20000 });
  } catch (error) {
    return asResult(error);
  }
}

async function approveAutomatically(tx, request) {
  const effect = await applyAppointmentDecision(tx, request, 'approve');
  const reviewed = await tx.odoo_change_requests.update({ where: { id: request.id }, data: {
    status: 'approved', reviewed_by_name: 'CE Hub (automatic)',
    review_note: 'No booking or work on this order yet, so no review was needed.', reviewed_at: new Date(),
  } });
  await require('./odooAppointmentOutbox').queueDecision(tx, reviewed, effect.order);
}

/**
 * Called inside decideRequest's transaction for appointment_* kinds. Approval
 * releases the slot so the DOO goes back to Pending; Odoo is told to clear its
 * confirmed appointment and re-enable Confirm Appointment. Rejection changes
 * nothing locally. Returns what finishAppointmentDecision needs after commit.
 */
async function applyAppointmentDecision(tx, request, decision) {
  let order = await tx.orders.findUnique({ where: { id: request.order_id }, include: { order_products: true, time_slots: true } });
  if (decision !== 'approve') return { order, previousSlotId: null };
  if (!order) throw preparationError('The order no longer exists.', 'ORDER_NOT_FOUND', 404);

  await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
  const comparable = await tx.orders.findUnique({ where: { id: order.id }, include: { order_products: true, customers: true, time_slots: true } });
  const cancelOrder = request.request_kind === 'order_cancel';
  if (isStale(request, comparable)) throw preparationError('The appointment changed since this request. Reject it and submit a fresh request.', 'STALE_CHANGE_REQUEST', 409);
  order = comparable;
  const blockers = appointmentBlockers(order, cancelOrder);
  if (blockers.length) throw preparationError(blockers.join(' '), 'APPOINTMENT_LOCKED', 409);

  // A Failed DO going back to Pending starts its next delivery attempt (FRD INT-07):
  // its Odoo events get new attempt-scoped keys and the last attempt's unit outcomes
  // are cleared, while delivery_failure_events keeps the history.
  // A booking change approved after loading started also begins a new attempt: the goods must be loaded again.
  const started = !cancelOrder && hasStarted(order);
  const newAttempt = !cancelOrder && (order.order_status === 'Failed' || started);
  if (newAttempt) await startNextAttempt(tx, order);
  await tx.orders.update({ where: { id: order.id }, data: {
    time_slot_id: null, scheduled_start_date_time: null, scheduled_end_date_time: null,
    assignment_status: 'unassigned', order_status: cancelOrder ? 'Cancelled' : 'Pending',
    ...((cancelOrder || started) && { employee_id: null }),
    ...(started && { dispatched_by: null, delivery_start_date_time: null, actual_start_date_time: null }),
    ...(newAttempt && { number_of_attempts: (order.number_of_attempts > 0 ? order.number_of_attempts : 1) + 1 }),
    appointment_status: 'cancelled',
    appointment_message: request.payload?.reason || null, appointment_confirmed_at: null,
    updated_at: new Date(),
  } });
  // loading_started tells the decision sent to Odoo to take its delivery status back.
  return { order: { ...order, loading_started: started }, previousSlotId: order.time_slot_id };
}

async function startNextAttempt(tx, order) {
  for (const item of order.order_products || []) {
    const units = unitsFor(item).map(unit => {
      const { delivery_outcome: _o, undelivered_reason: _r, damage_evidence: _e, ...rest } = unit;
      return { ...rest, handling_status: 'pending', loaded_serial: null, loaded_by: null, loaded_at: null, unloaded_serial: null, unloaded_by: null, unloaded_at: null };
    });
    await tx.order_products.update({
      where: { id: item.id },
      data: { ...summarizeUnits(units), item_delivery_status: 'pending', delivered_quantity: null },
    });
  }
}

async function finishAppointmentDecision(reviewed, effect) {
  if (effect.previousSlotId) {
    const { updateTimeslotResources } = require('./slotResources');
    await updateTimeslotResources(effect.previousSlotId)
      .catch(e => console.error('[OdooAppointment] Slot resources not refreshed:', e.message));
  }
  // Decision was durably queued inside the approval transaction.
}

module.exports = {
  requestOrderCancellation: payload => requestAppointmentChange({ ...payload, action: 'cancel' }, { cancelOrder: true }),
  requestAppointment,
  requestAppointmentChange,
  appointmentBlockers,
  isStale,
  hasStarted,
  applyAppointmentDecision,
  finishAppointmentDecision,
};
