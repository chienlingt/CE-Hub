// Why Odoo's data could not be saved, in words an admin can act on.
// Shared by the Sync Monitor's incoming orders and run history.
export const WHY_FAILED = {
  SERIAL_DUPLICATE: 'A serial number on this order is already used by another order, or is listed twice.',
  ORDER_NOT_FOUND: 'CE Hub does not have this delivery order yet.',
  ODOO_REFERENCE_MISMATCH: 'The order number does not match the one CE Hub already has for this Odoo record.',
  ODOO_REFERENCE_CONFLICT: 'This order number is already registered to another order.',
  REQUEST_REFERENCE_CONFLICT: 'Odoo reused an old booking number with different details.',
  APPOINTMENT_ALREADY_CONFIRMED: 'This order already has a confirmed booking. Odoo must ask to edit it instead.',
  APPOINTMENT_REQUEST_PENDING: 'This order already has a booking waiting for a decision.',
  APPOINTMENT_CHANGE_PENDING: 'A change to this booking is already waiting for approval.',
  APPOINTMENT_LOCKED: 'This order can no longer be changed or cancelled because of how far the delivery has gone.',
  NO_ACTIVE_APPOINTMENT: 'This order has no booking to change.',
  RETURN_RECONCILIATION_REQUIRED: 'The last delivery failed and the returned goods have not been sorted out yet.',
  RECONCILIATION_REQUIRED: 'The change does not fit with the work already done on this order.',
  PREPARATION_LOCKED: 'The items can no longer be changed because scanning or delivery has started.',
  INVALID_APPOINTMENT: 'The delivery date or time slot sent by Odoo is missing or not valid.',
  INVALID_PREPARATION: 'Some item details sent by Odoo are missing or not valid.',
};
