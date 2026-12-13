// server/services/remarksParseService.js
//
// FR-01-003: delivery remarks are parsed with the LLM when an order is synchronised from Odoo, so the admin does not
// have to open the order first. The parse runs in the background, AFTER the sync transaction has committed (the LLM
// call is slow and must not hold the sync's database lock). A parser failure is logged and never fails the sync.
// Admins can still correct the result by hand (FR-01-007) and ManageOrders still parses on open as a safety net.

const prisma = require('../prismaClient');
const { queueAddress } = require('./routeGeocodeCache');
const { getOrderAddress } = require('./googleRoutingService');

const COMMIT_WAIT_MS = 3000;     // let the sync transaction commit before reading the order
const MAX_LOOKUPS = 4;           // the order may not exist if the sync rolled back
const inFlight = new Set();

/**
 * Save a parsed result on the order: the remarks address becomes the active delivery address, the Odoo address is kept
 * in original_delivery_address, and the contact is stored beside it. The customer's own phone is never changed.
 */
async function applyParsedRemarks(orderId, { delivery_address, phone, contact_name, driver_notes }, db = prisma) {
  const order = await db.orders.findUnique({ where: { id: orderId } });
  if (!order) return null;
  // '' marks "parsed, nothing found", so the same remarks are not sent to the LLM again.
  const nothingFound = !delivery_address && !phone && !contact_name && !driver_notes;
  const data = {
    updated_at: new Date(),
    original_delivery_address: order.original_delivery_address || order.delivery_address,
    remarks_delivery_address: delivery_address || null,
    remarks_contact_phone: phone || null,
    remarks_contact_name: contact_name || null,
    remarks_driver_notes: driver_notes || (nothingFound ? '' : null),
  };
  if (delivery_address) data.delivery_address = delivery_address;
  if (driver_notes) data.delivery_notes = driver_notes;
  const updated = await db.orders.update({ where: { id: orderId }, data });
  if (delivery_address) await queueAddress(getOrderAddress(updated), db).catch(() => {});
  return updated;
}

// Nothing to do when there are no remarks or they have already been parsed (any parsed field is set).
const needsParsing = o => !!(o && o.delivery_remarks && o.delivery_remarks.trim()
  && o.remarks_delivery_address == null && o.remarks_contact_phone == null
  && o.remarks_contact_name == null && o.remarks_driver_notes == null);

async function parseOrderRemarks(orderId, { parse } = {}) {
  const parseDeliveryRemarks = parse || require('./llmParserService').parseDeliveryRemarks;
  for (let attempt = 0; attempt < MAX_LOOKUPS; attempt++) {
    const order = await prisma.orders.findUnique({ where: { id: orderId }, include: { customers: true } });
    if (!order) { await new Promise(r => setTimeout(r, COMMIT_WAIT_MS)); continue; }
    if (!needsParsing(order)) return { skipped: true };
    const parsed = await parseDeliveryRemarks(order.delivery_remarks, order.delivery_address || '', order.customers?.phone || '');
    // Only values the LLM found in the remarks are saved, never the Odoo defaults.
    await applyParsedRemarks(orderId, {
      delivery_address: parsed.has_address ? parsed.delivery_address : null,
      phone: parsed.has_phone ? parsed.phone : null,
      contact_name: parsed.contact_name || null,
      driver_notes: parsed.driver_notes || null,
    });
    return { parsed: true };
  }
  return { skipped: true };
}

/** Fire and forget: call right after an order is created or updated by a sync. Never throws. */
function queueRemarksParse(orderId, hasRemarks = true) {
  if (process.env.REMARKS_PARSE_ON_SYNC === 'off') return;   // e.g. tests, or to stop LLM spend
  if (!orderId || !hasRemarks || inFlight.has(orderId)) return;
  inFlight.add(orderId);
  setTimeout(() => {
    parseOrderRemarks(orderId)
      .catch(err => console.warn(`[RemarksParse] order ${orderId} not parsed on sync: ${err.message}`))
      .finally(() => inFlight.delete(orderId));
  }, COMMIT_WAIT_MS).unref?.();
}

module.exports = { applyParsedRemarks, parseOrderRemarks, queueRemarksParse, needsParsing };
