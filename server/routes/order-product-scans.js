const router = require('express').Router();
const prisma = require('../prismaClient');
const { unitsFor, expandUnits, summarizeUnits } = require('../services/orderProductUnits');
const { enqueue } = require('../services/integrationOutboxService');
const { enqueueOdooStatusEvent } = require('../services/odooEventOutbox');
const { isOdooManaged, preparationProblem } = require('../services/odooPreparation');

// Serial edits and scans share one transaction/lock, including single-unit lines.
// This prevents two simultaneous scans from claiming the same serial.
router.use(async (req, res, next) => {
  const match = /^\/(\d+)(?::(\d+))?\/(assigned-serial|handling-status|picking-status|mark-loaded|cancel-scan|scan)\/?$/.exec(req.path);
  if (!match || !['PATCH', 'DELETE'].includes(req.method)) return next();
  const [, lineId, unitNumber, action] = match;
  if ((action === 'scan') !== (req.method === 'DELETE')) return next();
  const fail = (status, error, code) => { throw Object.assign(new Error(error), { status, code }); };
  try {
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
      const item = await tx.order_products.findUnique({ where: { id: Number(lineId) }, include: { products: true } });
      if (!item) fail(404, 'Item not found');
      const order = await tx.orders.findUnique({ where: { id: item.order_id }, include: { order_products: true } });
      const managed = isOdooManaged(order, item);
      if (action === 'assigned-serial' && managed) fail(409, 'Odoo controls this serial assignment. Correct it in Odoo and synchronize the DOO.', 'ODOO_SERIAL_READ_ONLY');
      // The screen hides cancelled orders, but an out-of-date page can still send a load.
      if (['mark-loaded', 'handling-status', 'picking-status'].includes(action) && order.order_status === 'Cancelled') {
        fail(409, 'This order is cancelled. Do not load it.', 'ORDER_CANCELLED');
      }
      if ((action === 'mark-loaded' || (['handling-status', 'picking-status'].includes(action) && req.body?.stage === 'loading')) && managed) {
        const problem = preparationProblem(order);
        if (problem) fail(409, problem, 'ODOO_NOT_READY');
      }
      const units = unitsFor(item);
      if (units.length > 1 && !unitNumber) fail(400, 'Select an individual unit to edit or scan.');
      const index = Number(unitNumber || 1) - 1;
      const unit = units[index];
      if (!unit) fail(404, 'Item unit not found');
      const { employee_id, stage } = req.body || {};
      const serial = typeof req.body?.serial_number === 'string' ? req.body.serial_number.trim() : '';
      const adminAction = ['assigned-serial', 'cancel-scan', 'scan'].includes(action);
      if (adminAction) {
        const employee = employee_id && await tx.employees.findUnique({ where: { id: employee_id }, include: { role: true } });
        if (!employee || employee.active_flag === false || employee.role?.name?.trim().toLowerCase() !== 'admin') fail(403, 'Admin access required.');
      }
      if (action === 'assigned-serial' || action === 'handling-status' || action === 'picking-status') {
        if (!serial) fail(400, 'Serial number is required.');
        const lines = await tx.order_products.findMany({ include: { orders: { select: { order_status: true } } } });
        const conflict = lines.some(line => {
          if (action !== 'assigned-serial' && ['Delivered', 'Completed', 'Cancelled', 'Failed'].includes(line.orders?.order_status)) return false;
          return unitsFor(line).some((other, otherIndex) => !(line.id === item.id && otherIndex === index)
            && ['assigned_serial', 'loaded_serial', 'unloaded_serial'].some(field => other[field]?.trim().toLowerCase() === serial.toLowerCase()));
        });
        if (conflict) fail(409, `Serial "${serial}" is duplicated.`, 'SERIAL_DUPLICATE');
      }
      let milestone;
      if (action === 'assigned-serial') {
        unit.assigned_serial = serial;
        if (['loaded', 'unloaded'].includes(unit.handling_status)) unit.loaded_serial = serial;
        if (unit.handling_status === 'unloaded') unit.unloaded_serial = serial;
      } else if (action === 'scan' || action === 'cancel-scan') {
        if (action === 'cancel-scan' && stage !== 'loading') fail(400, 'stage must be loading');
        if (action === 'cancel-scan' && unit.handling_status !== 'loaded') fail(400, 'This scan cannot be cancelled at its current stage.');
        // Cancelling a load and resetting an item both put it back to pending.
        Object.assign(unit, { handling_status: 'pending', loaded_serial: null, loaded_at: null, loaded_by: null, unloaded_serial: null, unloaded_at: null, unloaded_by: null });
      } else if (action === 'mark-loaded') {
        // An item with no serial number cannot be scanned, so it is marked loaded by hand.
        // One that Odoo (or an admin) gave a serial must be scanned instead.
        if (unit.handling_status !== 'pending') fail(409, 'This item is already loaded.', 'ALREADY_LOADED');
        if (unit.assigned_serial) fail(409, 'This item has a serial number, so it must be scanned.', 'SERIAL_REQUIRED');
        if (item.serial_tracking !== 'none' && managed) fail(409, 'Awaiting the serial number from Odoo. This item must be scanned.', 'ODOO_SERIAL_MISSING');
        Object.assign(unit, { handling_status: 'loaded', loaded_serial: null, loaded_at: new Date().toISOString(), loaded_by: employee_id || null });
        milestone = 'Loaded';
      } else {
        // Loading is the only scan stage. Arrival is marked by the driver (POST /orders/:id/arrive).
        if (stage !== 'loading') fail(400, 'stage must be loading', 'STAGE_NOT_SUPPORTED');
        if (unit.handling_status !== 'pending') fail(409, `Serial "${serial}" is duplicated.`, 'SERIAL_DUPLICATE');
        const expected = unit.assigned_serial;
        if (managed && item.serial_tracking === 'none') fail(409, 'This item has no serial number. Use Mark loaded.', 'NO_SERIAL_USE_BUTTON');
        if (managed && !expected) fail(409, 'This unit has no Odoo-assigned serial.', 'ODOO_SERIAL_MISSING');
        if (expected && expected.trim().toLowerCase() !== serial.toLowerCase()) fail(400, `Serial mismatch. Expected: ${expected}`, 'SERIAL_MISMATCH');
        // Matching ignores case and spaces, so save the assigned spelling ("ST-1001"), not what was typed ("st-1001").
        // A unit with no assigned serial keeps what was scanned.
        Object.assign(unit, { handling_status: 'loaded', loaded_serial: expected?.trim() || serial, loaded_at: new Date().toISOString(), loaded_by: employee_id || null });
        milestone = 'Loaded';
      }
      const updated = await tx.order_products.update({ where: { id: item.id }, data: summarizeUnits(units), include: { products: true } });
      if (milestone) {
        const siblings = await tx.order_products.findMany({ where: { order_id: item.order_id } });
        if (!siblings.flatMap(unitsFor).every(other => ['loaded', 'unloaded'].includes(other.handling_status))) milestone = null;
      }
      return { updated: expandUnits(updated)[index], orderId: item.order_id, milestone };
    }, { timeout: 15000 });
    if (result.milestone) {
      enqueueOdooStatusEvent(prisma, result.orderId, result.milestone).catch(error => console.error('[Unit scan] Outbox enqueue failed:', error.message));
    }
    res.json({ success: true, orderProduct: result.updated });
  } catch (error) {
    if (!error.status) console.error('[Unit scan]', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Unable to update item unit.', code: error.code });
  }
});

module.exports = router;
