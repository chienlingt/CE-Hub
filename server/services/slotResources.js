// server/services/slotResources.js
//
// Keeps a time slot's team and truck in step with its orders after a manual
// move (PATCH /api/orders/:id, reject, appointment decisions). Moved out of the
// retired FIFO engine (services/scheduler.js) unchanged:
//   - no 'Scheduled' orders left  -> release the slot's team/truck
//   - otherwise keep the slot's delivery team if it is still a delivery team,
//     else pick the least-used one; keep its truck if it is big enough for the
//     slot's volume, else pick the least-used truck that is
// The planning run (planningService.js) writes team + truck itself and does not
// use this.

const prisma = require('../prismaClient');
const { releaseSlotAssignment } = require('./slotRelease');

function truckVolumeCm3(truck) {
  return Number(truck?.length_cm || 0) * Number(truck?.width_cm || 0) * Number(truck?.height_cm || 0);
}

function maxOneTonCapacity(trucks) {
  let max = 0;
  for (const truck of trucks) {
    const tone = Number(truck?.tone || 0);
    const volume = truckVolumeCm3(truck);
    if (tone > 0 && tone <= 1 && volume > max) max = volume;
  }
  return max;
}

function orderVolumeCm3(order) {
  let total = 0;
  for (const op of order.order_products || []) {
    const p = op.products || {};
    total += Number(p.package_length_cm || 0) * Number(p.package_width_cm || 0) * Number(p.package_height_cm || 0)
      * Math.max(Number(op.quantity || 0), 1);
  }
  return total;
}

function hasRole(team, keyword) {
  const key = String(keyword || '').toLowerCase();
  return (team?.assignments || []).some(a => (a?.employee?.role?.name || '').toLowerCase().includes(key));
}

async function deliveryTeams() {
  const teams = await prisma.teams.findMany({
    where: { available_flag: true },
    include: { assignments: { include: { employee: { include: { role: true } } } } },
  });
  return teams.filter(t => (t.team_type || '').toLowerCase().includes('delivery') && hasRole(t, 'delivery'));
}

async function usageCounts(field, ids) {
  const map = new Map(ids.map(id => [id, 0]));
  if (!ids.length) return map;
  const rows = await prisma.time_slots.groupBy({ by: [field], where: { [field]: { in: ids } }, _count: { id: true } });
  for (const r of rows) map.set(r[field], r._count.id);
  return map;
}

function leastUsed(items, counts) {
  let best = null;
  for (const item of items) {
    if (!best || (counts.get(item.id) ?? 0) < (counts.get(best.id) ?? 0)) best = item;
  }
  return best;
}

async function updateTimeslotResources(timeslotId) {
  if (!timeslotId) return;
  try {
    const orders = await prisma.orders.findMany({
      where: { time_slot_id: timeslotId, order_status: 'Scheduled' },
      include: { order_products: { include: { products: true } } },
    });
    if (!orders.length) {
      await releaseSlotAssignment(prisma, timeslotId);
      return;
    }
    const timeslot = await prisma.time_slots.findUnique({ where: { id: timeslotId } });
    if (!timeslot) return;

    const volume = orders.reduce((sum, o) => sum + orderVolumeCm3(o), 0);
    const [teams, trucks] = await Promise.all([deliveryTeams(), prisma.trucks.findMany()]);

    const team = teams.find(t => t.id === timeslot.delivery_team_id)
      ?? leastUsed(teams, await usageCounts('delivery_team_id', teams.map(t => t.id)));

    const requiredTone = volume > 0 && volume > maxOneTonCapacity(trucks) ? 3 : 1;
    const fits = t => Number(t?.tone || 0) >= requiredTone && truckVolumeCm3(t) >= volume;
    const current = trucks.find(t => t.id === timeslot.truck_id);
    let truck = current && fits(current) ? current : null;
    if (!truck) {
      const counts = await usageCounts('truck_id', trucks.map(t => t.id));
      truck = trucks.filter(fits).sort((a, b) => (
        ((counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0))
        || (Number(a.tone || 0) - Number(b.tone || 0))
        || (truckVolumeCm3(a) - truckVolumeCm3(b))
      ))[0] ?? null;
    }

    await prisma.time_slots.update({
      where: { id: timeslotId },
      data: { delivery_team_id: team?.id || null, truck_id: truck?.id || null },
    });
  } catch (error) {
    console.error(`[SlotResources] Failed to update resources for timeslot ${timeslotId}:`, error.message);
  }
}

module.exports = { updateTimeslotResources };
