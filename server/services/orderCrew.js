// server/services/orderCrew.js
//
// Who may act on an order out on delivery (mark arrived, record a partial delivery).
// The crew is everyone the run names, from any of these places:
//   - the order's own driver (orders.employee_id)
//   - the trip's driver and assistant (lorry_trips, set at Leave warehouse)
//   - the truck's default driver and assistant
//   - the run's delivery team: its primary driver, assistant driver and members
//
// The team counts because the driver page shows an order to every member of the
// slot's delivery team (GET /api/driver/jobs). Without it, a run whose truck has
// no default crew has an empty trip crew, and nobody could act on its orders.

/** Prisma `select` for orders.time_slots that loads everything isCrewMember reads. */
const CREW_SLOT_SELECT = {
  truck:         { select: { driver_id: true, assistant_id: true } },
  lorry_trip:    { select: { driver_id: true, assistant_id: true } },
  delivery_team: {
    select: {
      primary_driver_id:   true,
      assistant_driver_id: true,
      assignments:         { select: { employee_id: true } },
    },
  },
};

/**
 * @param {{ employee_id?: string|null, time_slots?: object|null }} order  loaded with CREW_SLOT_SELECT
 * @param {string} employeeId
 * @returns {boolean}
 */
function isCrewMember(order, employeeId) {
  if (!employeeId) return false;
  const slot = order?.time_slots;
  const team = slot?.delivery_team;
  return [
    order?.employee_id,
    slot?.lorry_trip?.driver_id, slot?.lorry_trip?.assistant_id,
    slot?.truck?.driver_id, slot?.truck?.assistant_id,
    team?.primary_driver_id, team?.assistant_driver_id,
    ...(team?.assignments ?? []).map(a => a.employee_id),
  ].some(id => id && id === employeeId);
}

/**
 * Driver and assistant to record on the trip at Leave warehouse.
 * The run's delivery team is the per-run assignment, so it wins; the truck's
 * default crew fills whatever the team leaves empty.
 *
 * @param {{ truck?: object|null, delivery_team?: object|null }} slot
 * @returns {{ driver_id: string|null, assistant_id: string|null }}
 */
function tripCrewForSlot(slot) {
  const team = slot?.delivery_team;
  const truck = slot?.truck;
  return {
    driver_id:    team?.primary_driver_id   ?? truck?.driver_id    ?? null,
    assistant_id: team?.assistant_driver_id ?? truck?.assistant_id ?? null,
  };
}

module.exports = { CREW_SLOT_SELECT, isCrewMember, tripCrewForSlot };
