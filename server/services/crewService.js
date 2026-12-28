// server/services/crewService.js
//
// Loads teams as crews for B.1: loadTeams() (B.4) plus the truck's size. Rules
// live in crewSpec.js.

const prisma = require('../prismaClient');
const { loadTeams } = require('./fleetAvailabilityService');
const { boxCm3 } = require('./slotRecommendSpec');

async function loadCrews(db = prisma) {
  const teams = await loadTeams(db);
  const truckIds = [...new Set(teams.map(t => t.truck?.id).filter(Boolean))];
  const trucks = truckIds.length
    ? await db.trucks.findMany({ where: { id: { in: truckIds } }, select: { id: true, tone: true, plate_no: true, length_cm: true, width_cm: true, height_cm: true } })
    : [];
  const truckById = new Map(trucks.map(t => [t.id, t]));
  return teams.map(t => {
    const truck = t.truck ? truckById.get(t.truck.id) : null;
    return {
      ...t,
      truck: truck
        ? { id: truck.id, plate_no: truck.plate_no, tone: truck.tone, volume_cm3: boxCm3(truck.length_cm, truck.width_cm, truck.height_cm) }
        : null,
    };
  });
}

module.exports = { loadCrews };
