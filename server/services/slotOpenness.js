// A run (time slot) takes new orders only before it leaves the warehouse.
//
// Depart moves the run's Scheduled orders to Delivering, and refuses a run that is
// already out_for_delivery or completed. So an order put on a run after it left
// stays Scheduled for good: no Leave warehouse, no Mark arrived, no way to deliver it.

const OPEN_STATUS = 'scheduled';

function isSlotOpenForOrders(slot) {
  if (!slot) return false;
  const status = slot.slot_status ?? OPEN_STATUS;
  return status === OPEN_STATUS && !slot.departed_at;
}

// Prisma where-fragment matching the same runs as isSlotOpenForOrders.
const OPEN_SLOT_WHERE = {
  departed_at: null,
  OR: [{ slot_status: null }, { slot_status: OPEN_STATUS }],
};

// Runs that went out: on the road (out_for_delivery) or back (completed). A
// cancelled run never left, so it does not count.
const DEPARTED_SLOT_WHERE = {
  OR: [{ departed_at: { not: null } }, { slot_status: { in: ['out_for_delivery', 'completed'] } }],
};

/**
 * "crewId|session" for every crew whose run in that session already left.
 * Such a crew takes no new DOs that session: one run per lorry per session, as on
 * the Board, so the planner gives the DO to another lorry instead.
 * @param {Array<{delivery_team_id: string|null, time_window_start: string}>} slots
 * @param {(windowStart: string) => string|null} sessionOf
 */
function departedCrewSessions(slots, sessionOf) {
  const keys = new Set();
  for (const slot of slots) {
    const session = slot.delivery_team_id ? sessionOf(slot.time_window_start) : null;
    if (session) keys.add(`${slot.delivery_team_id}|${session}`);
  }
  return keys;
}

function closedSlotMessage(slot) {
  const status = slot?.slot_status || 'departed';
  const label = status === 'out_for_delivery' ? 'already left the warehouse'
    : status === 'completed' ? 'already finished'
    : status === 'cancelled' ? 'been cancelled'
    : 'already left the warehouse';
  return `This run has ${label}, so orders can no longer be added to it. Choose a run that has not departed yet.`;
}

module.exports = { isSlotOpenForOrders, OPEN_SLOT_WHERE, DEPARTED_SLOT_WHERE, departedCrewSessions, closedSlotMessage, SLOT_CLOSED: 'SLOT_CLOSED' };
