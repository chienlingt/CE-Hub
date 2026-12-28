// server/integrationOutboxCron.js
//
// Integration Outbox Worker (A.3.2a)
//
// Runs every minute and processes pending rows from integration_outbox.
// Dispatches each row to the appropriate handler based on event_type / target.
// On success → marks processed. On failure → increments attempts and schedules retry.
//
// CE Hub -> Odoo callbacks (FRD INT-04, INT-07..INT-11) have two transports, chosen by
// ODOO_CALLBACK_TRANSPORT (docs/odoo-callback-spec.md):
//   http — every callback row is posted as one envelope to ODOO_CALLBACK_URL
//          (odooCallbackEnvelope.js + odooCallbackTransport.js)
//   rpc  — default; the JSON-RPC field writes and Log Notes below
//
// Handlers (rpc):
//   target: 'odoo'          — SLOT_STATUS_CHANGED → writeOdooDeliveryStatus + writeOdooExtendedFields
//                             (first event of an attempt posts the attempt Log Note; Delivered
//                             posts the INT-08/09 result Log Note and attaches the proof files;
//                             Loaded/Arrived also get writeOdooOrderLines; Delivered writes its
//                             x_delivered_time + x_order_lines_json in the same write as the status)
//                             ORDER_FAILED (A5.3)     → triggerOdooFailureNotification: x_delivery_status='failed'
//                                                       + attempt Log Note (FRD INT-07/INT-10) + extended fields
//                                                       + evidence attachments
//                             DRIVER_CHANGED          → driver/vehicle fields + crew-change Log Note (INT-07)
//                             ORDER_SCHEDULED         → writeOdooDeliveryStatus('Scheduled' — no-op) + extended fields
//                             ORDER_APPROVAL_CANCELLED → clears the confirmed appointment (extended fields)
//                             (both legacy — no longer enqueued; kept so queued rows drain)
//                             APPOINTMENT_CONFIRMATION    → writeOdooAppointmentResult (FRD INT-04) + crew fields once the trip is approved
//                             APPOINTMENT_CHANGE_DECISION → writeOdooAppointmentDecision (FRD INT-11)
//   target: 'notification'  — CUSTOMER_ON_THE_WAY / CUSTOMER_D1_REMINDER → no-op (Odoo messages customers)
//   target: 'internal'      — SLOT_DEPARTED / SLOT_ENDED → no-op (logging only)

const {
  writeOdooDeliveryStatus, deliveredResultFields, writeOdooExtendedFields, writeOdooOrderLines, triggerOdooFailureNotification,
  writeOdooAppointmentResult, writeOdooAppointmentDecision, postOdooDeliveryResultNote,
  postOdooAttemptNote, writeOdooDriverChange, attachOdooFiles,
} = require('./services/odooService');
const { assertOutboundLineIdentity } = require('./services/odooLineIdentity');
const { buildEnvelope, CALLBACK_ROW_TYPES } = require('./services/odooCallbackEnvelope');
const { sendCallback, callbackTransport } = require('./services/odooCallbackTransport');
const { proofFilesFor } = require('./services/odooProofFiles');
const {
  fetchPendingBatch,
  markProcessed,
  recordFailure,
} = require('./services/integrationOutboxService');
const prisma = require('./prismaClient');

let _running = false; // prevent overlapping runs
// ── Odoo handler ─────────────────────────────────────────────────────────────

async function handleOdoo(row) {
  if (!process.env.ODOO_URL) {
    console.log('[OutboxWorker] ODOO_URL not set — skipping Odoo event:', row.event_type);
    return;
  }

  // `odooRef`/`status` are legacy-shaped payloads from before the shared payload
  // builder existed; new rows carry `do_ref`/`status` (see odooPayloadBuilder.js).
  // Support both so already-queued rows from before this change still process.
  const payload = row.payload || {};
  const odooRef = payload.do_ref || payload.odooRef;
  const status  = payload.status;
  if (!odooRef) {
    console.warn('[OutboxWorker] Odoo row missing odooRef — marking dead:', row.id);
    throw new Error('Missing odooRef in payload');
  }

  // Validate old queued line IDs before any external status/line write.
  if (['Loaded', 'Arrived'].includes(status)) assertOutboundLineIdentity(payload);

  const reopenFailed = await reopensFailedAttempt(payload);
  // Delivered carries its result lines in the same write as the status (see deliveredResultFields).
  const extraFields = status === 'Delivered' ? deliveredResultFields(payload) : {};
  const statusResult = await writeOdooDeliveryStatus(odooRef, status, { reopenFailed, extraFields });
  if (statusResult?.status_ignored) {
    console.log(`[OutboxWorker] Ignored older status ${status} for ${odooRef}`);
    return;
  }
  // FRD INT-07: the first status of each delivery attempt opens its Log Note history.
  if (['Picked', 'Loaded', 'Delivering', 'Arrived'].includes(status)) await postOdooAttemptNote(odooRef, payload);
  await writeOdooExtendedFields(odooRef, payload);
  // Loaded/Arrived line JSON (behind ODOO_SEND_EXTENDED_FIELDS, non-fatal). Delivered
  // already wrote its delivered/undelivered/damaged lines with the status above.
  if (['Loaded', 'Arrived'].includes(status)) {
    await writeOdooOrderLines(odooRef, payload.order_lines, payload.order_line_model);
  }
  // INT-08/09 result record: Log Note on the DO, retried if Odoo refuses it.
  let note = '';
  if (status === 'Delivered') {
    const attached = await attachOdooFiles(odooRef, await proofFilesFor(payload));
    note = ` (Log Note ${(await postOdooDeliveryResultNote(odooRef, payload)).log_note}, ${attached.attached} file(s) attached)`;
  }
  console.log(`[OutboxWorker] Odoo sync: ${odooRef} → ${status}${note}`);
}

// An event from a newer delivery attempt may move the DO off `failed`: true when the
// order's latest failure belongs to an earlier attempt than this event.
async function reopensFailedAttempt(payload) {
  if (!(payload?.attempt_no > 1) || !payload.ce_hub_order_ref) return false;
  const latest = await prisma.delivery_failure_events.findFirst({
    where: { order_id: payload.ce_hub_order_ref }, orderBy: { created_at: 'desc' }, select: { attempt_no: true },
  });
  return !!latest && latest.attempt_no < payload.attempt_no;
}

// ── DRIVER_CHANGED handler — FRD INT-07 driver change ─────────────────────
async function handleDriverChanged(row) {
  const payload = row.payload || {};
  const result = await writeOdooDriverChange(payload.do_ref, payload, row.id);
  console.log(`[OutboxWorker] DRIVER_CHANGED: ${payload.do_ref} crew updated (Log Note ${result.log_note})`);
}

// ── HTTP transport — one envelope per callback row ────────────────────────
async function handleCallbackHttp(row) {
  const envelope = buildEnvelope(row, { files: await proofFilesFor(row.payload) });
  if (!envelope) {
    console.log(`[OutboxWorker] ${row.event_type} (${row.payload?.status || '-'}) has no Odoo callback; skipped.`);
    return;
  }
  const result = await sendCallback(envelope);
  if (envelope.event_type === 'failed' && row.payload?.failure_event_id) {
    await prisma.delivery_failure_events.updateMany({ where: { id: row.payload.failure_event_id }, data: { odoo_sync_status: 'synced' } });
  }
  console.log(`[OutboxWorker] Callback ${envelope.event_type} → ${envelope.do_ref}: HTTP ${result.status}${result.duplicate ? ' (already received)' : ''}`);
}

// ── A5.3: ORDER_FAILED handler — write Failed status to Odoo ──────────────

async function handleOrderFailed(row) {
  const payload = row.payload || {};
  const result = await triggerOdooFailureNotification(payload);
  await attachOdooFiles(payload.do_ref || payload.odooRef, await proofFilesFor(payload));
  if (payload.failure_event_id) await prisma.delivery_failure_events.updateMany({
    where: { id: payload.failure_event_id }, data: { odoo_sync_status: 'synced' },
  });
  console.log(`[OutboxWorker] ORDER_FAILED: Odoo accepted the failure for ${payload.do_ref || payload.odooRef} (Log Note ${result?.log_note})`);
}

// ── ORDER_SCHEDULED handler — write the assigned window back to Odoo ──────
// writeOdooDeliveryStatus is a no-op for 'Scheduled' (not in CE_HUB_STATUS_MAP);
// only the extended (still-unconfirmed) fields carry anything for this event.

async function handleOrderScheduled(row) {
  if (!process.env.ODOO_URL) {
    console.log('[OutboxWorker] ODOO_URL not set — skipping ORDER_SCHEDULED:', row.id);
    return;
  }

  const payload = row.payload || {};
  const odooRef = payload.do_ref;
  if (!odooRef) {
    console.log('[OutboxWorker] ORDER_SCHEDULED skipped (no do_ref) for order', payload.ce_hub_order_ref);
    return;
  }

  await writeOdooExtendedFields(odooRef, payload);
  console.log(`[OutboxWorker] ORDER_SCHEDULED: pushed schedule fields for ${odooRef}`);
}

// ── ORDER_APPROVAL_CANCELLED handler — admin undid an approval ────────────
// FRD §05: the confirmation result carries a status of Confirmed / rejected /
// cancelled / error. A cancelled confirmation clears the appointment fields on
// the Odoo side. Rides on writeOdooExtendedFields, so it carries the same
// still-unconfirmed field names and the ODOO_SEND_EXTENDED_FIELDS gate.

async function handleOrderApprovalCancelled(row) {
  if (!process.env.ODOO_URL) {
    console.log('[OutboxWorker] ODOO_URL not set — skipping ORDER_APPROVAL_CANCELLED:', row.id);
    return;
  }

  const payload = row.payload || {};
  const odooRef = payload.do_ref;
  if (!odooRef) {
    console.log('[OutboxWorker] ORDER_APPROVAL_CANCELLED skipped (no do_ref) for order', payload.ce_hub_order_ref);
    return;
  }

  await writeOdooExtendedFields(odooRef, {
    ...payload,
    scheduled_start: null, scheduled_end: null,
    driver_name: null, driver_phone: null, driver_ref: null, assistant_name: null, assistant_phone: null, assistant_ref: null,
  });
  console.log(`[OutboxWorker] ORDER_APPROVAL_CANCELLED: cleared confirmed appointment for ${odooRef}`);
}

// ── APPOINTMENT_CONFIRMATION handler — FRD INT-04 result to Odoo ──────────
// confirmed (admin approval) / cancelled (approval undone) / rejected.

async function handleAppointmentConfirmation(row) {
  const payload = row.payload || {};
  if (!process.env.ODOO_URL || !payload.do_ref) throw new Error('Appointment synchronization blocked: Odoo URL or DO reference missing.');
  const written = await writeOdooAppointmentResult(payload.do_ref, payload);
  if (written !== true) throw new Error('Odoo did not acknowledge appointment confirmation.');
}

async function handleAppointmentChangeDecision(row) {
  const payload = row.payload || {};
  if (!process.env.ODOO_URL || !payload.do_ref) throw new Error('Appointment decision blocked: Odoo URL or DO reference missing.');
  const written = await writeOdooAppointmentDecision(payload.do_ref, payload);
  if (written !== true) throw new Error('Odoo did not acknowledge appointment decision.');
}

// ── Customer messages ─────────────────────────────────────────────────────────
// CE Hub no longer messages customers. Odoo does, from the status updates it receives. Old queued
// CUSTOMER_ON_THE_WAY / CUSTOMER_D1_REMINDER rows are marked processed without sending anything.
async function handleCustomerMessageRetired(row) {
  console.log(`[OutboxWorker] ${row.event_type} skipped: customer messages are handled by Odoo.`);
}

// ── FALLBACK_POLL_COMPLETE handler ────────────────────────────────────────────
// Internal run audit only. Fallback does not trigger customer notifications.
async function handleFallbackPollComplete(row) {
  const { date, run_id, status, synced_dos = [], skipped_dos = [], failed_dos = [] } = row.payload || {};
  console.log('[OutboxWorker] FALLBACK_POLL_COMPLETE:', run_id || row.id, date, status || 'legacy',
    'synced:', synced_dos.length, 'skipped:', skipped_dos.length, 'failed:', failed_dos.length);
}

// ── Internal event handler (logging only) ─────────────────────────────────────

async function handleInternal(row) {
  console.log(`[OutboxWorker] Internal event processed: ${row.event_type} — ${JSON.stringify(row.payload)}`);
}

// ── Dispatcher ────────────────────────────────────────────────────────────────

async function dispatchRow(row) {
  if (row.target === 'odoo' && callbackTransport() === 'http' && CALLBACK_ROW_TYPES.includes(row.event_type)) {
    return handleCallbackHttp(row);
  }
  switch (row.event_type) {
    case 'SLOT_STATUS_CHANGED':
      if (row.target === 'odoo') return handleOdoo(row);
      break;
    case 'ORDER_FAILED':
      return handleOrderFailed(row);
    case 'ORDER_SCHEDULED':
      return handleOrderScheduled(row);
    case 'ORDER_APPROVAL_CANCELLED':
      return handleOrderApprovalCancelled(row);
    case 'APPOINTMENT_CONFIRMATION':
      return handleAppointmentConfirmation(row);
    case 'APPOINTMENT_CHANGE_DECISION':
      return handleAppointmentChangeDecision(row);
    case 'DRIVER_CHANGED':
      return handleDriverChanged(row);
    case 'CUSTOMER_ON_THE_WAY':
    case 'CUSTOMER_D1_REMINDER':
      return handleCustomerMessageRetired(row);
    case 'FALLBACK_POLL_COMPLETE':
      return handleFallbackPollComplete(row);
    case 'SLOT_DEPARTED':
    case 'SLOT_ENDED':
      return handleInternal(row);
    default:
      console.warn(`[OutboxWorker] Unknown event_type: ${row.event_type}`);
  }
}

// ── Worker ────────────────────────────────────────────────────────────────────

async function runOutboxWorker() {
  if (_running) return;
  _running = true;

  try {
    const rows = await fetchPendingBatch(20);
    if (!rows.length) return;

    console.log(`[OutboxWorker] Processing ${rows.length} pending rows…`);

    for (const row of rows) {
      if (row.payload?.preview_only || row.idempotency_key?.startsWith('sync_preview:') || (row.payload?.do_ref || row.payload?.odooRef || '').startsWith('SYNC-DEMO-')) continue;
      try {
        await dispatchRow(row);
        await markProcessed(row.id);
      } catch (err) {
        console.error(`[OutboxWorker] Row ${row.id} (${row.event_type}) failed:`, err.message);
        await recordFailure(row.id, err.message, row.attempts, { permanent: err.permanent === true });
      }
    }
  } catch (err) {
    console.error('[OutboxWorker] Fatal error in runOutboxWorker:', err.message);
  } finally {
    _running = false;
  }
}

module.exports = { runOutboxWorker, dispatchRow };
