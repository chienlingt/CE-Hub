// server/routes/orders.js
const express = require('express');
const { summarizeDelivery } = require('../services/deliverySummary');
const router = express.Router();
const { requireReviewAdmin } = require('../middleware/odooApprovalAuth');
const prisma = require('../prismaClient');
const { expandUnits } = require('../services/orderProductUnits');
const { extractBuildingName, normalizeBuildingName } = require('../utils/addressParser');
const { updateTimeslotResources } = require('../services/slotResources');
const { releaseSlotAssignment } = require('../services/slotRelease');
const { isSlotOpenForOrders, closedSlotMessage, SLOT_CLOSED } = require('../services/slotOpenness');
const { validatePick } = require('../services/assignableSlotsSpec');
const { AssignPickError, resolvePick, undoPick } = require('../services/assignableSlotsService');
const dayjs = require('dayjs');
const { getCoordinatesFromAddress, calculateRoute } = require('../services/routingService');

const { markOrderDelivering, markOrderDelivered, upsertEmployeeLocation } = require('../services/deliveryLifecycleService');
const { enqueueOdooStatusEvent } = require('../services/odooEventOutbox');
const { completePartialDelivery } = require('../services/partialDeliveryService');

const upload = require('../middleware/upload');
const { processDeliveryCompletion } = require('../services/deliveryCompletionService');
const { markOrderArrived } = require('../services/deliveryArrivalService');
const { deliveryBlocker } = require('../services/deliveryGates');

const TRAVEL_FALLBACK_MINUTES = 17;

function getTruckVolumeCm3(truck) {
  const length = Number(truck?.length_cm || 0);
  const width = Number(truck?.width_cm || 0);
  const height = Number(truck?.height_cm || 0);
  return length * width * height;
}

function getMaxCapacityByTone(trucks, tonePredicate) {
  let maxCapacity = 0;
  for (const truck of trucks) {
    const tone = Number(truck?.tone || 0);
    if (!tonePredicate(tone)) continue;
    const volume = getTruckVolumeCm3(truck);
    if (volume > maxCapacity) maxCapacity = volume;
  }
  return maxCapacity;
}

function pickTruckForVolume(trucks, minTone, totalVolumeCm3) {
  const candidates = trucks
    .filter(truck => Number(truck?.tone || 0) >= minTone)
    .map(truck => ({ truck, volume: getTruckVolumeCm3(truck) }))
    .filter(entry => entry.volume >= totalVolumeCm3)
    .sort((a, b) => {
      const toneA = Number(a.truck?.tone || 0);
      const toneB = Number(b.truck?.tone || 0);
      if (toneA !== toneB) return toneA - toneB;
      return a.volume - b.volume;
    });

  return candidates.length > 0 ? candidates[0].truck : null;
}

function teamHasSomeRoles(team, keyword) {
  const key = String(keyword || '').toLowerCase();
  const members = team?.assignments || [];
  if (members.length === 0) return false;
  return members.some(a => {
    const roleName = a?.employee?.role?.name || '';
    return roleName.toLowerCase().includes(key);
  });
}

function isDeliveryTeamType(team) {
  return (team?.team_type || '').toLowerCase().includes('delivery');
}

async function getTeamAssignmentCounts(teamIds, fieldName) {
  if (!teamIds.length) return new Map();
  const rows = await prisma.time_slots.groupBy({
    by: [fieldName],
    where: { [fieldName]: { in: teamIds } },
    _count: { id: true }
  });
  const map = new Map();
  teamIds.forEach(id => map.set(id, 0));
  rows.forEach(r => map.set(r[fieldName], r._count.id));
  return map;
}

async function getTruckAssignmentCounts(truckIds) {
  if (!truckIds.length) return new Map();
  const rows = await prisma.time_slots.groupBy({
    by: ['truck_id'],
    where: { truck_id: { in: truckIds } },
    _count: { id: true }
  });
  const map = new Map();
  truckIds.forEach(id => map.set(id, 0));
  rows.forEach(r => map.set(r.truck_id, r._count.id));
  return map;
}

function pickLeastUsedTeam(teams, countsMap) {
  if (!teams.length) return null;
  let best = teams[0];
  let bestCount = countsMap.get(best.id) ?? 0;
  for (const team of teams) {
    const count = countsMap.get(team.id) ?? 0;
    if (count < bestCount) {
      best = team;
      bestCount = count;
    }
  }
  return best;
}

function pickLeastUsedTruck(trucks, countsMap, requiredTone, totalVolumeCm3) {
  const candidates = trucks
    .map(truck => ({ truck, tone: Number(truck?.tone || 0), volume: getTruckVolumeCm3(truck) }))
    .filter(entry => entry.tone >= requiredTone && entry.volume >= totalVolumeCm3);
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aCount = countsMap.get(a.truck.id) ?? 0;
    const bCount = countsMap.get(b.truck.id) ?? 0;
    if (aCount !== bCount) return aCount - bCount;
    if (a.tone !== b.tone) return a.tone - b.tone;
    return a.volume - b.volume;
  });
  return candidates[0].truck;
}

async function ensureTimeslotAssignments(timeslotId, totalVolumeCm3) {
  const orderCount = await prisma.orders.count({
    where: { time_slot_id: timeslotId, order_status: 'Scheduled' }
  });

  if (orderCount === 0) {
    await releaseSlotAssignment(prisma, timeslotId);
    return;
  }

  const [timeslot, teams, trucks] = await Promise.all([
    prisma.time_slots.findUnique({ where: { id: timeslotId } }),
    prisma.teams.findMany({
      include: { assignments: { include: { employee: { include: { role: true } } } } }
    }),
    prisma.trucks.findMany()
  ]);

  if (!timeslot) return;

  const deliveryCandidates = teams.filter(t => isDeliveryTeamType(t) && teamHasSomeRoles(t, 'delivery'));

  const deliveryCounts = await getTeamAssignmentCounts(deliveryCandidates.map(t => t.id), 'delivery_team_id');

  const deliveryTeam = timeslot.delivery_team_id && deliveryCandidates.some(t => t.id === timeslot.delivery_team_id)
    ? deliveryCandidates.find(t => t.id === timeslot.delivery_team_id)
    : pickLeastUsedTeam(deliveryCandidates, deliveryCounts);

  const maxOneTonCapacity = getMaxCapacityByTone(trucks, tone => tone > 0 && tone <= 1);
  const requiredTone = totalVolumeCm3 > maxOneTonCapacity && maxOneTonCapacity > 0 ? 3 : 1;
  const truckCounts = await getTruckAssignmentCounts(trucks.map(t => t.id));
  const currentTruck = timeslot.truck_id ? trucks.find(t => t.id === timeslot.truck_id) : null;
  const currentTruckFits = currentTruck
    && Number(currentTruck?.tone || 0) >= requiredTone
    && getTruckVolumeCm3(currentTruck) >= totalVolumeCm3;
  const chosenTruck = currentTruckFits ? currentTruck : pickLeastUsedTruck(trucks, truckCounts, requiredTone, totalVolumeCm3);

  await prisma.time_slots.update({
    where: { id: timeslotId },
    data: {
      delivery_team_id: deliveryTeam?.id || null,
      truck_id: chosenTruck?.id || null
    }
  });
}

async function clearTimeslotIfEmpty(timeslotId) {
  const remaining = await prisma.orders.count({
    where: { time_slot_id: timeslotId, order_status: 'Scheduled' }
  });
  if (remaining === 0) {
    await releaseSlotAssignment(prisma, timeslotId);
  }
}

function calculateOrderServiceMinutes(order) {
  let totalDeliveryMinutes = 0;
  let totalInstallationMinutes = 0;
  let hasAnyInstallationNeeded = false;

  for (const op of order.order_products || []) {
    const product = op.products || {};
    const quantity = Number(op.quantity || 0);
    const serviceType = String(op.service_type || '').toLowerCase();

    const customMin = op.custom_installation_time_min ?? null;
    const customMax = op.custom_installation_time_max ?? null;
    const productMin = product.estimated_installation_time_min ?? null;
    const productMax = product.estimated_installation_time_max ?? null;
    const minMinutes = customMin ?? productMin ?? null;
    const maxMinutes = customMax ?? productMax ?? null;
    const hasInstallationEstimate = minMinutes !== null || maxMinutes !== null;
    const requiresInstallerTeam = !!product.installer_team_required_flag;
    const includeInstallation = serviceType
      ? serviceType === 'delivery_installation'
      : (hasInstallationEstimate || requiresInstallerTeam);

    if (includeInstallation) {
      hasAnyInstallationNeeded = true;
      if (op.dismantle_required) {
        const dismantleMinutes = (op.custom_dismantle_time ?? product.dismantle_time) || 0;
        totalInstallationMinutes += Number(dismantleMinutes || 0) * Math.max(quantity, 1);
      }

      let installationMinutes = 0;
      if (minMinutes !== null && maxMinutes !== null) {
        installationMinutes = (Number(minMinutes) + Number(maxMinutes)) / 2;
      } else if (minMinutes !== null) {
        installationMinutes = Number(minMinutes);
      } else if (maxMinutes !== null) {
        installationMinutes = Number(maxMinutes);
      }

      totalInstallationMinutes += installationMinutes * Math.max(quantity, 1);
    }
  }

  totalDeliveryMinutes = order.order_products?.length ? (hasAnyInstallationNeeded ? 0 : 10) : 0;
  return totalDeliveryMinutes + totalInstallationMinutes;
}

function calculateOrderVolumeCm3(order) {
  let totalVolume = 0;
  for (const op of order.order_products || []) {
    const product = op.products || {};
    const length = Number(product.package_length_cm || 0);
    const width = Number(product.package_width_cm || 0);
    const height = Number(product.package_height_cm || 0);
    const quantity = Number(op.quantity || 0);
    totalVolume += length * width * height * Math.max(quantity, 1);
  }
  return totalVolume;
}

async function estimateTravelMinutes(fromAddress, toAddress) {
  if (!fromAddress || !toAddress) {
    return TRAVEL_FALLBACK_MINUTES;
  }

  try {
    const fromCoords = await getCoordinatesFromAddress(fromAddress);
    const toCoords = await getCoordinatesFromAddress(toAddress);
    const route = await calculateRoute([fromCoords, toCoords], new Date());
    const durationSeconds = route.durationWithTraffic ?? route.duration ?? 0;
    return Math.max(Math.ceil(durationSeconds / 60), 1);
  } catch (error) {
    console.warn('[Order Reassign] Travel estimate fallback:', error.message);
    return TRAVEL_FALLBACK_MINUTES;
  }
}

// Missing-DO fallback is automatic only: server/index.js runs it at 5 PM MYT.
// No manual import HTTP endpoint is registered here.

// GET /completed-deliveries — FR-04-004: admin view of completed delivery records
router.get('/completed-deliveries', async (req, res) => {
  try {
    const { date_from, date_to, sync_status } = req.query;

    const where = {
      order_status: { in: ['Delivered'] },
    };

    if (date_from || date_to) {
      where.delivery_end_date_time = {};
      if (date_from) where.delivery_end_date_time.gte = new Date(date_from);
      if (date_to)   where.delivery_end_date_time.lte = new Date(date_to);
    }

    const orders = await prisma.orders.findMany({
      where,
      include: {
        customers:  { select: { full_name: true, phone: true } },
        order_products: { select: { id: true, quantity: true, delivered_quantity: true, item_delivery_status: true, unit_scans: true, odoo_product_name: true, products: { select: { product_name: true } } } },
        employees:  { select: { name: true, display_name: true } },
        time_slots: {
          select: {
            id: true,
            date: true,
            delivery_team: { select: { team_type: true } },
          },
        },
      },
      orderBy: { delivery_end_date_time: 'desc' },
    });

    const deliveredByIds = [...new Set(orders.map(o => o.delivered_by).filter(Boolean))];
    const deliveredByEmployees = deliveredByIds.length
      ? await prisma.employees.findMany({
          where: { id: { in: deliveredByIds } },
          select: { id: true, name: true, display_name: true },
        })
      : [];
    const deliveredByMap = new Map(
      deliveredByEmployees.map(e => [e.id, e.display_name || e.name || null])
    );

    // Attach latest outbox sync status per order
    const orderIds = orders.map(o => o.id);
    const outboxRows = orderIds.length
      ? await prisma.integration_outbox.findMany({
          where: {
            // Attempt-scoped keys: order:{id}:a{n}:odoo:Delivered (older rows: order:{id}:odoo:Delivered).
            OR: orders.map(o => ({ idempotency_key: { startsWith: `order:${o.id}:`, endsWith: ':odoo:Delivered' } })),
          },
          orderBy: { created_at: 'desc' },
        })
      : [];

    const outboxByOrder = {};
    for (const row of outboxRows) {
      const match = row.idempotency_key.match(/^order:([^:]+):/);
      if (match) outboxByOrder[match[1]] = outboxByOrder[match[1]] || row;
    }

    const result = orders.map(o => ({
      id:                     o.id,
      order_status:           o.order_status,
      customer_name:          o.customers?.full_name || '',
      driver_name:            deliveredByMap.get(o.delivered_by)
        || o.employees?.display_name || o.employees?.name
        || null,
      delivery_team_type:     o.time_slots?.delivery_team?.team_type || null,
      completed_at:           o.delivery_end_date_time,
      delivery_evidence:      o.delivery_evidence || [],
      proof_of_delivery_url:  o.proof_of_delivery_url || null,
      odoo_order_ref:         o.odoo_order_ref || null,
      delivery_address:       o.delivery_address || '',
      slot_id:                o.time_slot_id || null,
      delivery_summary:       summarizeDelivery(o),
      odoo_sync: outboxByOrder[o.id]
        ? {
            status:      outboxByOrder[o.id].status,
            last_error:  outboxByOrder[o.id].last_error || null,
            attempts:    outboxByOrder[o.id].attempts,
            processed_at: outboxByOrder[o.id].processed_at || null,
          }
        : null,
    }));

    // Optional client-side filter by sync_status
    const filtered = sync_status
      ? result.filter(r => {
          if (sync_status === 'synced')  return r.odoo_sync?.status === 'processed';
          if (sync_status === 'pending') return !r.odoo_sync || r.odoo_sync.status === 'pending';
          if (sync_status === 'failed')  return r.odoo_sync?.status === 'dead';
          return true;
        })
      : result;

    res.json({ data: filtered, total: filtered.length });
  } catch (err) {
    console.error('GET /api/orders/completed-deliveries error:', err);
    res.status(500).json({ error: 'Server error', details: err.message });
  }
});

const DRIVER_ESCALATION_REASON = 'Driver Escalation';

// Driver order report predicate — full Update→Issue reports AND lightweight escalations
function driverOrderReportWhere(extra = {}) {
  return {
    AND: [
      { issue_reason: { not: null } },
      { issue_reason: { not: '' } },
      { issue_desc: { not: null } },
      { issue_desc: { not: '' } },
      {
        OR: [
          { is_complaint_submitted: true },
          { order_status: 'Issue' },
          { issue_reason: DRIVER_ESCALATION_REASON },
        ],
      },
    ],
    ...extra,
  };
}

// GET /delivery-issues — driver order reports (Cases → Delivery Issues tab)
router.get('/delivery-issues', async (req, res) => {
  try {
    const { status = 'all', priority } = req.query;

    const where = driverOrderReportWhere();

    if (status === 'open') {
      where.OR = [
        { issue_status: null },
        { issue_status: { not: 'resolved' } },
      ];
    } else if (status === 'resolved') {
      where.issue_status = 'resolved';
    }

    if (priority) {
      where.issue_priority_level = { equals: priority, mode: 'insensitive' };
    }

    const orders = await prisma.orders.findMany({
      where,
      include: {
        customers: true,
        employees: { select: { id: true, name: true, display_name: true, email: true } },
        order_products: {
          include: {
            products: { select: { id: true, product_name: true } },
          },
        },
      },
      orderBy: { updated_at: 'desc' },
    });

    res.json(orders);
  } catch (err) {
    console.error('GET /api/orders/delivery-issues error:', err);
    res.status(500).json({ error: 'Server error', details: err.message });
  }
});

// PATCH /:id/escalation-ack — admin acknowledges a driver escalation
router.patch('/:id/escalation-ack', requireReviewAdmin, async (req, res) => {
  try {
    const order = await prisma.orders.findUnique({ where: { id: req.params.id } });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.issue_reason !== DRIVER_ESCALATION_REASON) {
      return res.status(400).json({ error: 'Order is not a driver escalation' });
    }

    const updated = await prisma.orders.update({
      where: { id: req.params.id },
      data:  { is_escalation_acknowledged: true, updated_at: new Date() },
    });

    res.json({ success: true, is_escalation_acknowledged: updated.is_escalation_acknowledged });
  } catch (err) {
    console.error('PATCH /api/orders/:id/escalation-ack error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/', (req, res, next) => req.query.include_sync === 'true' ? requireReviewAdmin(req, res, next) : next());
router.get('/', async (req, res) => {
  try {
    const { status, search, date_from, date_to, sort = 'created_desc' } = req.query;
    const includeProducts = req.query.include_products !== 'false';

    // Build where clause
    const where = {};
    // Driver loading lists use the same direct/team assignment scope as Driver Jobs.
    if (req.query.driver_id) {
      const assignments = await prisma.employee_team_assignments.findMany({
        where: { employee_id: req.query.driver_id }, include: { team: true },
      });
      const deliveryTeamIds = assignments.filter(a => (a.team?.team_type || '').toLowerCase().includes('delivery')).map(a => a.team.id);
      where.AND = [{ OR: [
        { employee_id: req.query.driver_id },
        ...(deliveryTeamIds.length ? [{ time_slots: { delivery_team_id: { in: deliveryTeamIds } } }] : []),
      ] }];
    }

    // Status filter — supports comma-separated values (e.g. "Delivering,Delivered")
    if (status && status !== 'all') {
      const parts = status.split(',').map(s => s.trim()).filter(Boolean);
      where.order_status = parts.length > 1 ? { in: parts } : parts[0];
    }

    // Date range filter (on created_at)
    if (date_from || date_to) {
      where.created_at = {};
      if (date_from) {
        where.created_at.gte = new Date(date_from);
      }
      if (date_to) {
        // Include the entire end date
        const endDate = new Date(date_to);
        endDate.setHours(23, 59, 59, 999);
        where.created_at.lte = endDate;
      }
    }

    // Search filter (customer name, phone, building, order id)
    if (search) {
      where.OR = [
        { id: { contains: search, mode: 'insensitive' } },
        { customers: { full_name: { contains: search, mode: 'insensitive' } } },
        { customers: { phone: { contains: search } } },
        { buildings: { building_name: { contains: search, mode: 'insensitive' } } }
      ];
    }

    // Issues filter — operational failures only; exclude driver order reports
    if (req.query.issues_only === 'true') {
        where.AND = [
            ...(where.AND || []),
            { issue_reason: { not: null } },
            { issue_reason: { not: '' } },
            {
              NOT: {
                AND: [
                  { issue_desc: { not: null } },
                  { issue_desc: { not: '' } },
                  {
                    OR: [
                      { is_complaint_submitted: true },
                      { order_status: 'Issue' },
                      { issue_reason: DRIVER_ESCALATION_REASON },
                    ],
                  },
                ],
              },
            },
        ];
    }

    // Build orderBy clause
    let orderBy = {};
    switch (sort) {
      case 'created_desc':
        orderBy = { created_at: 'desc' };
        break;
      case 'created_asc':
        orderBy = { created_at: 'asc' };
        break;
      case 'scheduled_desc':
        orderBy = { scheduled_start_date_time: 'desc' };
        break;
      case 'scheduled_asc':
        orderBy = { scheduled_start_date_time: 'asc' };
        break;
      case 'customer':
        orderBy = { customers: { full_name: 'asc' } };
        break;
      default:
        orderBy = { created_at: 'desc' };
    }

    const include = {
      customers: true,
      employees: true,
      buildings: true,
      time_slots: { include: { truck: { select: { plate_no: true } }, delivery_team: { select: { id: true, team_type: true } } } },
      // Replacement order(s) created via the Reschedule flow, if any
      rescheduled_to: { select: { id: true, odoo_order_ref: true, order_status: true, created_at: true } },
    };

    if (includeProducts) {
      include.order_products = {
        include: {
          products: {
            select: {
              id: true,
              product_name: true,
              package_length_cm: true,
              package_width_cm: true,
              package_height_cm: true,
              fragile_flag: true,
              installer_team_required_flag: true,
              dismantle_time: true,
              estimated_installation_time_min: true,
              estimated_installation_time_max: true,
              no_lie_down_flag: true,
              dismantle_required_flag: true
            }
          }
        }
      };
    }

    const orders = await prisma.orders.findMany({
      where,
      include,
      orderBy
    });

    // Resolve resolved_by → a display name (audit trail for the Resolved badge)
    const resolvedByIds = [...new Set(orders.map(o => o.resolved_by).filter(Boolean))];
    const resolvedByMap = new Map();
    if (resolvedByIds.length) {
      const resolvers = await prisma.employees.findMany({
        where:  { id: { in: resolvedByIds } },
        select: { id: true, name: true, display_name: true },
      });
      resolvers.forEach(e => resolvedByMap.set(e.id, e.display_name || e.name || null));
    }
    const syncByOrder = new Map();
    if (req.query.include_sync === 'true' && orders.length) {
      const jobs = await prisma.integration_outbox.findMany({
        where: { target: 'odoo', OR: orders.map(order => ({ idempotency_key: { startsWith: `order:${order.id}:` } })) },
        select: { idempotency_key: true, status: true },
      });
      const priority = { processed: 1, pending: 2, dead: 3 };
      jobs.forEach(job => {
        const id = /^order:([^:]+):/.exec(job.idempotency_key)?.[1];
        if (id && (priority[job.status] || 0) > (priority[syncByOrder.get(id)] || 0)) syncByOrder.set(id, job.status);
      });
    }
    const result = orders.map(o => ({
      ...o,
      ...(req.query.include_sync === 'true' ? { odoo_sync: { status: syncByOrder.get(o.id) || 'none' } } : {}),
      resolved_by_name: o.resolved_by ? (resolvedByMap.get(o.resolved_by) || null) : null,
    }));

    res.json(result);
  } catch (err) {
    console.error('GET /api/orders error', err);
    res.status(500).json({ error: 'Failed to fetch orders', details: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const { customer, building, products, employee, service_type, rescheduled_from_order_id, resolved_by } = req.body;

    // Create customer (or use existing if id provided)
    let createdCustomer;
    if (customer.id) {
      // Use existing customer
      createdCustomer = await prisma.customers.findUnique({
        where: { id: customer.id }
      });
    } else {
      // Create new customer
      createdCustomer = await prisma.customers.create({
        data: {
          full_name: customer.full_name,
          email: customer.email,
          phone: customer.phone,
          address: customer.address,
          city: customer.city,
          state: customer.state,
          postcode: customer.postcode,
        },
      });
    }

    // Extract building name from customer address
    const extractedBuildingName = extractBuildingName(customer.address);
    const normalizedName = normalizeBuildingName(extractedBuildingName);

    console.log(`Extracted building name from address "${customer.address}": ${extractedBuildingName}`);

    // Check if building already exists (to share access constraints)
    let existingBuilding = await prisma.buildings.findFirst({
      where: {
        building_name: {
          equals: extractedBuildingName,
          mode: 'insensitive' // Case-insensitive search
        }
      }
    });

    let finalBuilding;

    if (existingBuilding) {
      // Use existing building (shares access constraints)
      console.log(`Using existing building: ${existingBuilding.building_name} (ID: ${existingBuilding.id})`);
      finalBuilding = existingBuilding;
    } else {
      // Create new building with extracted name
      console.log(`Creating new building: ${extractedBuildingName}`);
      finalBuilding = await prisma.buildings.create({
        data: {
          building_name: extractedBuildingName,
          housing_type: building?.housing_type || 'Residential',
          zone_id: building?.zone_id || null,
          postal_code: customer.postcode,
          // Default access constraints (can be updated later by admin)
          loading_bay_available: building?.loading_bay_available || false,
          lift_available: building?.lift_available || false,
          access_time_window_start: building?.access_time_window_start || '08:00',
          access_time_window_end: building?.access_time_window_end || '20:00',
          pre_registration_required: building?.pre_registration_required || false,
          created_at: new Date()
        },
      });
    }

    // Create order
    const order = await prisma.orders.create({
      data: {
        customer_id: createdCustomer.id,
        building_id: finalBuilding.id,
        employee_id: employee || null,
        order_status: 'Pending',
        special_equipment_needed: req.body.special_equipment_needed || null,
        rescheduled_from_order_id: rescheduled_from_order_id || null,
        created_at: new Date(),
        updated_at: new Date(),
        // Snapshot the delivery address at the time of order creation
        delivery_address: customer.address,
        delivery_city: customer.city,
        delivery_postcode: customer.postcode,
        delivery_state: customer.state,
        order_products: {
          create: products.map((p) => ({
            product_id: p.product_id,
            quantity: p.quantity,
            dismantle_required: p.dismantle_required,
            service_type: p.service_type || service_type || 'delivery',
            custom_installation_time_min: p.custom_installation_time_min || null,
            custom_installation_time_max: p.custom_installation_time_max || null,
          })),
        },
      },
      include: {
        customers: true,
        buildings: true,
        order_products: {
          include: {
            products: {
              select: {
                id: true,
                product_name: true,
                package_length_cm: true,
                package_width_cm: true,
                package_height_cm: true,
                fragile_flag: true,
                installer_team_required_flag: true,
                dismantle_time: true,
                estimated_installation_time_min: true,
                estimated_installation_time_max: true,
                no_lie_down_flag: true,
                dismantle_required_flag: true
              }
            }
          }
        },
      },
    });

    // Reschedule link — auto-resolve the source failed case now that its
    // replacement order has actually been created (not just navigated to).
    if (rescheduled_from_order_id) {
      const now = new Date();
      await prisma.orders.update({
        where: { id: rescheduled_from_order_id },
        data:  { issue_status: 'resolved', resolved_by: resolved_by || null, resolved_at: now, updated_at: now },
      }).catch(err =>
        console.error('Failed to auto-resolve source order on reschedule:', err.message)
      );
    }

    res.status(201).json({
      success: true,
      order,
      buildingInfo: {
        buildingId: finalBuilding.id,
        buildingName: finalBuilding.building_name,
        isExisting: !!existingBuilding,
        accessTimeWindowStart: finalBuilding.access_time_window_start,
        accessTimeWindowEnd: finalBuilding.access_time_window_end
      }
    });
  } catch (err) {
    console.error('POST /api/orders error', err);
    res.status(500).json({
      success: false,
      error: 'Failed to create order',
      details: err.message,
    });
  }
});


router.put('/:id', async (req, res) => {
  try {
    const { customer, building, employee, products, ...data } = req.body;

    // Fetch current order
    const existingOrder = await prisma.orders.findUnique({
      where: { id: req.params.id }
    });

    if (!existingOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const previousTimeSlotId = existingOrder.time_slot_id;
    const managedLines = await prisma.order_products.count({ where: { order_id: existingOrder.id, odoo_line_id: { not: null } } });
    if (Object.hasOwn(data, 'doo_ready') || Object.hasOwn(data, 'odoo_picking_id') || ((existingOrder.odoo_picking_id != null || managedLines > 0) && products)) {
      return res.status(409).json({ error: 'Odoo preparation and order lines must be changed through the Odoo integration.', code: 'ODOO_PREPARATION_READ_ONLY' });
    }

    // Check if order status allows editing
    if (existingOrder.order_status === 'Delivered') {
      return res.status(400).json({ error: 'Cannot edit delivered orders' });
    }

    // Check edit deadline if order is scheduled
    if (existingOrder.scheduled_start_date_time) {
      // Fetch edit deadline setting
      const editDeadlineSetting = await prisma.system_settings.findUnique({
        where: { setting_key: 'order_edit_deadline_hours' }
      });

      const deadlineHours = editDeadlineSetting ? parseInt(editDeadlineSetting.setting_value) : 24;
      const scheduledTime = new Date(existingOrder.scheduled_start_date_time);
      const editDeadline = new Date(scheduledTime.getTime() - (deadlineHours * 60 * 60 * 1000));

      if (new Date() > editDeadline) {
        return res.status(400).json({
          error: `Edit deadline has passed. Orders cannot be edited within ${deadlineHours} hours of scheduled delivery.`,
          deadline: editDeadline.toISOString()
        });
      }
    }

    // Build update data
    const updateData = { ...data, updated_at: new Date() };
    if (customer) updateData.customer_id = customer;
    if (building) updateData.building_id = building;
    if (employee) updateData.employee_id = employee;

    // If products array is provided, update order_products
    if (products && Array.isArray(products)) {
      // Only delete CE Hub-managed lines — Odoo-sourced lines have no product_id so are preserved
      await prisma.order_products.deleteMany({
        where: { order_id: req.params.id, NOT: { product_id: null } }
      });

      // Update order with new products
      const order = await prisma.orders.update({
        where: { id: req.params.id },
        data: {
          ...updateData,
          order_products: {
            create: products.map((p) => ({
              product_id: p.product_id,
              quantity: p.quantity,
              dismantle_required: p.dismantle_required,
              service_type: p.service_type || 'delivery',
              custom_installation_time_min: p.custom_installation_time_min || null,
              custom_installation_time_max: p.custom_installation_time_max || null,
            }))
          }
        },
        include: {
          customers: true,
          employees: true,
          buildings: true,
          order_products: {
            include: {
              products: {
                select: {
                  id: true,
                  product_name: true,
                  package_length_cm: true,
                  package_width_cm: true,
                  package_height_cm: true,
                  fragile_flag: true,
                  installer_team_required_flag: true,
                  dismantle_time: true,
                  estimated_installation_time_min: true,
                  estimated_installation_time_max: true,
                  no_lie_down_flag: true,
                  dismantle_required_flag: true
                }
              }
            }
          }
        }
      });

      return res.json({ success: true, order });
    } else {
      // Update order without changing products
      const order = await prisma.orders.update({
        where: { id: req.params.id },
        data: updateData,
        include: {
          customers: true,
          employees: true,
          buildings: true,
          order_products: {
            include: {
              products: {
                select: {
                  id: true,
                  product_name: true,
                  package_length_cm: true,
                  package_width_cm: true,
                  package_height_cm: true,
                  fragile_flag: true,
                  installer_team_required_flag: true,
                  dismantle_time: true,
                  estimated_installation_time_min: true,
                  estimated_installation_time_max: true,
                  no_lie_down_flag: true,
                  dismantle_required_flag: true
                }
              }
            }
          }
        }
      });

      return res.json({ success: true, order });
    }
  } catch (err) {
    console.error('PUT /api/orders/:id error', err);
    if (err.code === 'P2025') {
      return res.status(404).json({ error: 'Order not found' });
    }
    res.status(500).json({ error: 'Failed to update order', details: err.message });
  }
});

// PATCH /:id/status - Update order_status only (shared by delivery/installer)
router.patch('/:id/status', async (req, res) => {
  try {
    const { order_status, employee_id, latitude, longitude } = req.body || {};

    if (!order_status || typeof order_status !== 'string') {
      return res.status(400).json({ error: 'order_status is required' });
    }

    // Treat incoming 'Completed' as 'Delivered' (statuses merged)
    const canonicalStatus = order_status === 'Completed' ? 'Delivered' : order_status;

    const now = new Date();
    const existingOrder = await prisma.orders.findUnique({
      where: { id: req.params.id },
      select: {
        delivery_start_date_time: true,
        delivery_end_date_time: true,
        install_start_date_time: true,
        install_end_date_time: true,
        actual_arrival_date_time: true,
        employee_id: true,
      }
    });

    if (!existingOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const data = {
      order_status: canonicalStatus,
      updated_at: now
    };

    if (canonicalStatus === 'Delivering') {
      data.delivery_start_date_time = now;
      data.actual_start_date_time = now;
    }

    if (canonicalStatus === 'Delivered') {
      data.delivery_end_date_time = now;
      data.actual_arrival_date_time = existingOrder.actual_arrival_date_time || now; // keep the driver's arrival time
      if (latitude  != null) data.delivered_latitude  = parseFloat(latitude);
      if (longitude != null) data.delivered_longitude = parseFloat(longitude);
    }

    if (canonicalStatus === 'Installing') {
      data.install_start_date_time = now;
    }

    const updatedOrder = await prisma.orders.update({
      where: { id: req.params.id },
      data
    });

    // Upsert driver location on every status change (best-effort)
    const driverId = employee_id || existingOrder.employee_id;
    const lat = latitude  != null ? parseFloat(latitude)  : null;
    const lng = longitude != null ? parseFloat(longitude) : null;
    await upsertEmployeeLocation(driverId, lat, lng);

    return res.json({ success: true, order: updatedOrder });
  } catch (err) {
    console.error('PATCH /api/orders/:id/status error', err);
    if (err.code === 'P2025') {
      return res.status(404).json({ error: 'Order not found' });
    }
    res.status(500).json({ error: 'Failed to update order status', details: err.message });
  }
});

// PATCH /:id - Reassign order to different timeslot (admin only)
// Body: { time_slot_id } (a slot row, or null to unassign), or a session pick
// { date, session, truck_id } from Manage Orders › Assign to Timeslot, where
// truck_id null means "assign automatically" (assignableSlotsService.resolvePick).
router.patch('/:id', requireReviewAdmin, async (req, res) => {
  let pickUndo = null;
  try {
    let { time_slot_id } = req.body;
    const { force_truck_tone, scheduled_start_date_time, scheduled_end_date_time } = req.body;
    const isSessionPick = time_slot_id === undefined && req.body.session !== undefined;

    if (time_slot_id === undefined && !isSessionPick) {
      return res.status(400).json({ error: 'time_slot_id is required' });
    }
    let pick = null;
    if (isSessionPick) {
      const checked = validatePick(req.body);
      if (checked.error) return res.status(400).json({ error: checked.error });
      pick = checked.value;
    }

    // Fetch current order
    const existingOrder = await prisma.orders.findUnique({
      where: { id: req.params.id },
      include: {
        customers: true,
        buildings: true,
        order_products: { include: { products: true } }
      }
    });

    if (!existingOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const previousTimeSlotId = existingOrder.time_slot_id;

    // Check if order status allows reassignment
    if (existingOrder.order_status === 'Delivered') {
      return res.status(400).json({ error: 'Cannot reassign delivered orders' });
    }

    if (pick) {
      try {
        const resolved = await resolvePick({ ...pick, orderId: existingOrder.id });
        time_slot_id = resolved.slotId;
        pickUndo = resolved.undo;
      } catch (err) {
        if (err instanceof AssignPickError) return res.status(err.status).json({ error: err.message, code: err.code });
        throw err;
      }
    }

    if (!time_slot_id) {
      const updatedOrder = await prisma.orders.update({
        where: { id: req.params.id },
        data: {
          time_slot_id: null,
          scheduled_start_date_time: null,
          scheduled_end_date_time: null,
          order_status: 'Pending',
          ...(existingOrder.assignment_status === 'approved' && { assignment_status: 'unassigned' }),
          updated_at: new Date()
        },
        include: {
          time_slots: true,
          customers: true,
          buildings: true,
          order_products: {
            include: {
              products: {
                select: {
                  id: true,
                  product_name: true,
                  package_length_cm: true,
                  package_width_cm: true,
                  package_height_cm: true,
                  fragile_flag: true,
                  installer_team_required_flag: true,
                  dismantle_time: true,
                  estimated_installation_time_min: true,
                  estimated_installation_time_max: true,
                  no_lie_down_flag: true,
                  dismantle_required_flag: true
                }
              }
            }
          }
        }
      });

      if (previousTimeSlotId) {
        await updateTimeslotResources(previousTimeSlotId);
      }

      return res.json({
        success: true,
        order: updatedOrder,
        message: 'Order unassigned'
      });
    }

    // Verify new timeslot exists
    const newTimeslot = await prisma.time_slots.findUnique({
      where: { id: time_slot_id }
    });

    if (!newTimeslot) {
      return res.status(404).json({ error: 'Timeslot not found' });
    }

    if (time_slot_id !== previousTimeSlotId && !isSlotOpenForOrders(newTimeslot)) {
      return res.status(409).json({ error: closedSlotMessage(newTimeslot), code: SLOT_CLOSED });
    }

    const slotDate = newTimeslot.date;
    const slotStart = dayjs(`${slotDate} ${newTimeslot.time_window_start}`);
    const slotEnd = dayjs(`${slotDate} ${newTimeslot.time_window_end}`);

    const building = existingOrder.buildings;

    const slotOrders = await prisma.orders.findMany({
      where: {
        time_slot_id,
        id: { not: existingOrder.id }
      },
      include: {
        customers: true,
        buildings: true,
        order_products: { include: { products: true } }
      },
      orderBy: {
        scheduled_end_date_time: 'desc'
      }
    });

    const lastOrder = slotOrders.find(o => o.scheduled_end_date_time);
    const orderVolumeCm3 = calculateOrderVolumeCm3(existingOrder);
    const slotVolumeCm3 = slotOrders.reduce((sum, order) => sum + calculateOrderVolumeCm3(order), 0);
    const totalVolumeCm3 = slotVolumeCm3 + orderVolumeCm3;

    const manualStart = scheduled_start_date_time ? dayjs(scheduled_start_date_time) : null;
    const manualEnd = scheduled_end_date_time ? dayjs(scheduled_end_date_time) : null;

    if (manualStart && manualEnd) {
      if (!manualStart.isValid() || !manualEnd.isValid()) {
        return res.status(400).json({ error: 'Invalid scheduled time provided' });
      }

      if (!manualEnd.isAfter(manualStart)) {
        return res.status(400).json({ error: 'End time must be after start time' });
      }

      if (manualStart.isBefore(slotStart) || manualEnd.isAfter(slotEnd)) {
        return res.status(409).json({
          error: 'Selected time is outside the timeslot window',
          code: 'TIME_WINDOW'
        });
      }

      if (building?.access_time_window_start && building?.access_time_window_end) {
        const accessStart = dayjs(`${slotDate} ${building.access_time_window_start}`);
        const accessEnd = dayjs(`${slotDate} ${building.access_time_window_end}`);
        if (manualStart.isBefore(accessStart) || manualEnd.isAfter(accessEnd)) {
          return res.status(409).json({
            error: 'Order exceeds building access window',
            code: 'ACCESS_WINDOW'
          });
        }
      }

      const hasOverlap = slotOrders.some(existing => {
        const existingStart = existing.scheduled_start_date_time ? dayjs(existing.scheduled_start_date_time) : null;
        const existingEnd = existing.scheduled_end_date_time ? dayjs(existing.scheduled_end_date_time) : null;
        if (!existingStart || !existingEnd) return false;
        return manualStart.isBefore(existingEnd) && manualEnd.isAfter(existingStart);
      });

      if (hasOverlap) {
        return res.status(409).json({
          error: 'Timeslot is occupied for the selected time range',
          code: 'TIME_CONFLICT'
        });
      }

    } else {
      const orderServiceMinutes = calculateOrderServiceMinutes(existingOrder);
      let fromAddress = null;
      if (lastOrder) {
        fromAddress = lastOrder.customers?.address || lastOrder.buildings?.address || lastOrder.buildings?.building_name || null;
      }
      if (!fromAddress) {
        const config = await prisma.scheduler_config.findFirst();
        fromAddress = config?.warehouse_address || null;
      }

      const toAddress = existingOrder.customers?.address || existingOrder.buildings?.address || existingOrder.buildings?.building_name || null;
      const travelMinutes = await estimateTravelMinutes(fromAddress, toAddress);

      let availableStart = slotStart.clone();
      if (lastOrder?.scheduled_end_date_time) {
        const lastEnd = dayjs(lastOrder.scheduled_end_date_time);
        if (lastEnd.isAfter(availableStart)) {
          availableStart = lastEnd;
        }
      }

      let orderStart = availableStart.add(travelMinutes, 'minute');
      if (building?.access_time_window_start) {
        const accessStart = dayjs(`${slotDate} ${building.access_time_window_start}`);
        if (orderStart.isBefore(accessStart)) {
          orderStart = accessStart;
        }
      }

      const orderEnd = orderStart.add(orderServiceMinutes, 'minute');
      if (building?.access_time_window_end) {
        const accessEnd = dayjs(`${slotDate} ${building.access_time_window_end}`);
        if (orderEnd.isAfter(accessEnd)) {
          return res.status(409).json({
            error: 'Order exceeds building access window',
            code: 'ACCESS_WINDOW'
          });
        }
      }

      if (orderEnd.isAfter(slotEnd)) {
        return res.status(409).json({
          error: 'Timeslot is occupied or not enough time in selected timeslot',
          code: 'TIME_WINDOW'
        });
      }

      req.body.scheduled_start_date_time = orderStart.toDate();
      req.body.scheduled_end_date_time = orderEnd.toDate();
    }

    const allTrucks = await prisma.trucks.findMany();
    const maxThreeTonCapacity = getMaxCapacityByTone(allTrucks, tone => tone >= 3);
    if (maxThreeTonCapacity > 0 && totalVolumeCm3 > maxThreeTonCapacity) {
      return res.status(409).json({
        error: 'Truck not fit for this order size',
        code: 'TRUCK_NOT_FIT'
      });
    }

    // Update order timeslot
    const wasApproved = existingOrder.assignment_status === 'approved';
    const updatedOrder = await prisma.orders.update({
      where: { id: req.params.id },
      data: {
        time_slot_id: time_slot_id,
        scheduled_start_date_time: manualStart ? manualStart.toDate() : req.body.scheduled_start_date_time,
        scheduled_end_date_time: manualEnd ? manualEnd.toDate() : req.body.scheduled_end_date_time,
        order_status: 'Scheduled',
        // A confirmed DO moved to another slot goes back to awaiting approval.
        ...(wasApproved && { assignment_status: 'assigned' }),
        updated_at: new Date()
      },
      include: {
        time_slots: true,
        customers: true,
        buildings: true,
        order_products: {
          include: {
            products: {
              select: {
                id: true,
                product_name: true,
                package_length_cm: true,
                package_width_cm: true,
                package_height_cm: true,
                fragile_flag: true,
                installer_team_required_flag: true,
                dismantle_time: true,
                estimated_installation_time_min: true,
                estimated_installation_time_max: true,
                no_lie_down_flag: true,
                dismantle_required_flag: true
              }
            }
          }
        }
      }
    });

    await updateTimeslotResources(time_slot_id);
    if (previousTimeSlotId && previousTimeSlotId !== time_slot_id) {
      await updateTimeslotResources(previousTimeSlotId);
    }

    const slotAfterUpdate = await prisma.time_slots.findUnique({ where: { id: time_slot_id }, select: { delivery_team_id: true, date: true } });

    // Odoo is not told about a slot assignment until it is approved (FRD INT-04):
    // POST /:id/approve sends the confirmed appointment. A moved confirmed DO keeps
    // its Odoo appointment until re-approval.

    console.log(`Order ${req.params.id} reassigned to timeslot ${time_slot_id}`);
    return res.json({ success: true, order: updatedOrder });
  } catch (err) {
    console.error('PATCH /api/orders/:id error', err);
    if (err.code === 'P2025') {
      return res.status(404).json({ error: 'Order not found' });
    }
    res.status(500).json({ error: 'Failed to reassign order', details: err.message });
  } finally {
    // A slot made or claimed for this pick goes back if the order did not land on it.
    if (pickUndo) await undoPick(pickUndo);
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const existing = await prisma.orders.findUnique({ where: { id: req.params.id }, select: { odoo_picking_id: true, odoo_order_ref: true } });
    if (!existing) return res.status(404).json({ error: 'Order not found' });
    if (existing.odoo_picking_id != null || existing.odoo_order_ref) {
      return res.status(409).json({ error: 'Odoo-managed orders must use approval-controlled cancellation; history cannot be permanently deleted.', code: 'ORDER_SOFT_CANCEL_REQUIRED' });
    }
    await prisma.orders.delete({ where: { id: req.params.id } });
    res.json({ message: 'Order deleted successfully' });
  } catch (err) {
    console.error('DELETE /api/orders/:id error', err);
    if (err.code === 'P2025') {
      return res.status(404).json({ error: 'Order not found' });
    }
    res.status(500).json({ error: 'Failed to delete order', details: err.message });
  }
});

// GET /:id — single order (used by notification routing and admin views)
router.get('/:id', async (req, res) => {
  try {
    const order = await prisma.orders.findUnique({
      where: { id: req.params.id },
      include: {
        customers: true,
        employees: { select: { id: true, name: true, display_name: true } },
      },
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (err) {
    console.error('GET /api/orders/:id error:', err);
    res.status(500).json({ error: 'Server error', details: err.message });
  }
});

// GET /:id/loading-status — A2: per-item loading status for an order, and whether it has arrived
router.get('/:id/loading-status', async (req, res) => {
  try {
    const items = await prisma.order_products.findMany({
      where:   { order_id: req.params.id },
      include: { products: { select: { id: true, product_name: true } }, orders: { select: { odoo_picking_id: true, doo_ready: true } } },
      orderBy: { id: 'asc' },
    });

    if (!items.length) {
      return res.json({
        items: [], all_loaded: true,
        ready_to_dispatch: true, loaded_count: 0, total: 0, arrived_at: null,
      });
    }

    // Resolve employee names for loaded_by (and unloaded_by on older records)
    const empIds = [...new Set([
      ...items.filter(i => i.loaded_by).map(i => i.loaded_by),
      ...items.filter(i => i.unloaded_by).map(i => i.unloaded_by),
    ])];

    const empMap = {};
    if (empIds.length > 0) {
      const emps = await prisma.employees.findMany({
        where:  { id: { in: empIds } },
        select: { id: true, name: true, display_name: true },
      });
      emps.forEach(e => { empMap[e.id] = e.name || e.display_name || 'Unknown'; });
    }

    const enriched = items.flatMap(expandUnits).map(item => ({
      ...item,
      is_odoo_managed: item.orders?.odoo_picking_id != null || item.odoo_line_id != null,
      loaded_by_name:   item.loaded_by   ? (empMap[item.loaded_by]   || 'Unknown') : null,
      unloaded_by_name: item.unloaded_by ? (empMap[item.unloaded_by] || 'Unknown') : null,
    }));

    const all_loaded   = enriched.every(i => ['loaded','unloaded'].includes(i.handling_status));

    // Fetch order-level status + delivery info
    const order = await prisma.orders.findUnique({
      where:  { id: req.params.id },
      select: { order_status: true, delivered_by: true, delivery_end_date_time: true, actual_arrival_date_time: true, odoo_picking_id: true, doo_ready: true },
    });

    let deliveredByName = null;
    if (order?.delivered_by) {
      const emp = await prisma.employees.findUnique({
        where:  { id: order.delivered_by },
        select: { name: true, display_name: true },
      });
      deliveredByName = emp?.name || emp?.display_name || null;
    }

    res.json({
      items:             enriched,
      all_loaded,
      ready_to_dispatch: all_loaded && !require('../services/odooPreparation').preparationProblem(order, items),
      doo_ready: order?.doo_ready ?? null,
      serials_assigned: require('../services/odooPreparation').hasCompleteSerialAssignments(items),
      preparation_message: require('../services/odooPreparation').preparationProblem(order, items),
      ready_to_deliver:  all_loaded && !!order?.actual_arrival_date_time,
      loaded_count:   enriched.filter(i => ['loaded','unloaded'].includes(i.handling_status)).length,
      total:          enriched.length,
      arrived_at:     order?.actual_arrival_date_time || null,
      order_status:   order?.order_status || null,
      delivered_by_name: deliveredByName,
      delivered_at:   order?.delivery_end_date_time || null,
    });
  } catch (err) {
    console.error('GET /api/orders/:id/loading-status error', err);
    res.status(500).json({ error: 'Failed to fetch loading status', details: err.message });
  }
});

// GET /:id/failure-history — FR-05-003: every recorded failure across this order and
// its replacement chain (rescheduled_from / rescheduled_to), oldest first. Read-only.
router.get('/:id/failure-history', async (req, res) => {
  try {
    const link = { select: { id: true, odoo_order_ref: true, rescheduled_from_order_id: true } };
    let start = await prisma.orders.findUnique({ where: { id: req.params.id }, ...link });
    if (!start) return res.status(404).json({ error: 'Order not found' });
    const seen = new Set([start.id]);
    while (start.rescheduled_from_order_id && !seen.has(start.rescheduled_from_order_id)) {
      const parent = await prisma.orders.findUnique({ where: { id: start.rescheduled_from_order_id }, ...link });
      if (!parent) break;
      seen.add(parent.id);
      start = parent;
    }
    const chain = new Map([[start.id, start]]);
    for (let frontier = [start.id]; frontier.length;) {
      const children = await prisma.orders.findMany({ where: { rescheduled_from_order_id: { in: frontier } }, ...link });
      frontier = children.filter(child => !chain.has(child.id)).map(child => child.id);
      children.forEach(child => chain.set(child.id, child));
    }
    const events = await prisma.delivery_failure_events.findMany({
      where: { order_id: { in: [...chain.keys()] } }, orderBy: { created_at: 'asc' },
    });
    const driverIds = [...new Set(events.map(e => e.confirmed_by).filter(Boolean))];
    const drivers = new Map((await prisma.employees.findMany({ where: { id: { in: driverIds } }, select: { id: true, name: true } }))
      .map(d => [d.id, d.name]));
    res.json(events.map(e => ({
      id: e.id, order_id: e.order_id, do_ref: chain.get(e.order_id)?.odoo_order_ref || null,
      is_current_order: e.order_id === req.params.id,
      failure_reason: e.failure_reason, failure_desc: e.failure_desc, evidence_urls: e.evidence_urls || [],
      confirmed_by: e.confirmed_by, driver_name: drivers.get(e.confirmed_by) || null,
      odoo_sync_status: e.odoo_sync_status, created_at: e.created_at,
    })));
  } catch (err) {
    console.error('GET /api/orders/:id/failure-history error', err);
    res.status(500).json({ error: 'Failed to fetch failure history', details: err.message });
  }
});

// GET /:id/odoo-chatter-log — FR-06-003: history of Odoo chatter post attempts for this order
router.get('/:id/odoo-chatter-log', async (req, res) => {
  try {
    const rows = await prisma.integration_outbox.findMany({
      where: {
        event_type:      'ODOO_CHATTER_POST',
        idempotency_key: { startsWith: `order:${req.params.id}:odoo_chatter:` },
      },
      orderBy: { created_at: 'desc' },
      take: 5,
    });
    res.json(rows);
  } catch (err) {
    console.error('GET /api/orders/:id/odoo-chatter-log error', err);
    res.status(500).json({ error: 'Failed to fetch Odoo chatter log', details: err.message });
  }
});

// POST /:id/dispatch — Option A: soft-deprecated in favour of POST /api/time-slots/:id/depart.
// Per-order dispatch bypassed the full A3 trip lifecycle (no slot depart, no on-the-way
// notifications, no lorry_trips update). Use slot depart from the driver "Leave warehouse" banner.
//
// Kept here commented out for easy rollback. Returns 410 Gone.
router.post('/:id/dispatch', async (req, res) => {
  return res.status(410).json({
    error: 'Per-order dispatch is no longer supported. Use POST /api/time-slots/:id/depart (driver Leave warehouse) to move orders to Delivering.',
    code:  'USE_SLOT_DEPART',
  });

  /* Original implementation preserved for rollback:
  try {
    const { employee_id } = req.body;

    const items = await prisma.order_products.findMany({
      where:   { order_id: req.params.id },
      include: { products: { select: { product_name: true } } },
    });

    const unloaded = items.filter(i => i.handling_status !== 'loaded');
    if (unloaded.length > 0) {
      return res.status(400).json({
        error:    'Cannot dispatch — not all items have been loaded onto the truck.',
        code:     'ITEMS_NOT_LOADED',
        unloaded: unloaded.map(i => ({
          id:           i.id,
          product_name: i.products?.product_name,
          status:       i.handling_status,
        })),
      });
    }

    const now     = new Date();
    const updated = await markOrderDelivering(req.params.id, { employeeId: employee_id, now });

    let dispatchedByName = null;
    if (employee_id) {
      const emp = await prisma.employees.findUnique({
        where: { id: employee_id },
        select: { name: true, display_name: true },
      });
      dispatchedByName = emp?.name || emp?.display_name || null;
    }

    if (updated.odoo_order_ref) {
      enqueueOdooStatusEvent(prisma, updated.id, 'Delivering').catch(e => console.error('[Dispatch] outbox enqueue failed:', e.message));
    }

    res.json({ success: true, order: updated, dispatched_by_name: dispatchedByName, dispatched_at: now });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Order not found' });
    console.error('POST /api/orders/:id/dispatch error', err);
    res.status(500).json({ error: 'Failed to dispatch order', details: err.message });
  }
  */
});

// POST /:id/arrive — the driver taps "Mark arrived" on an order. Records the arrival time and
// queues the Odoo "Arrived" status. Required before the delivery can be completed.
// Body (JSON): { employee_id, latitude?, longitude? }
router.post('/:id/arrive', async (req, res) => {
  try {
    const { employee_id, latitude, longitude } = req.body || {};
    const result = await markOrderArrived(req.params.id, {
      employeeId: employee_id,
      latitude: latitude != null ? parseFloat(latitude) : null,
      longitude: longitude != null ? parseFloat(longitude) : null,
    });
    res.json({ success: true, already_arrived: result.alreadyArrived, arrived_at: result.arrivedAt, order: result.order });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    console.error('POST /api/orders/:id/arrive error', err);
    res.status(500).json({ error: 'Failed to mark the order as arrived' });
  }
});

// POST /:id/deliver — driver marks order as Delivered once every item is loaded and the order is marked arrived (A2 / A4)
// Accepts multipart/form-data for POD photos (field: photos) and optional signature (field: signature).
// Falls back to JSON body (employee_id only) for backwards compatibility with warehouse tablets.
router.post('/:id/deliver', upload.fields([
  { name: 'photos',    maxCount: 10 },
  { name: 'signature', maxCount: 1  },
]), async (req, res) => {
  try {
    const { employee_id, delivery_notes, signature_data_url, latitude, longitude } = req.body;

    const photoFiles   = req.files?.photos    || [];
    const sigFiles     = req.files?.signature || [];

    // Determine if this is a driver web completion (has POD) or a legacy warehouse tablet call
    const hasAnyPod = photoFiles.length > 0 || sigFiles.length > 0 || !!signature_data_url;

    const lat = latitude  != null ? parseFloat(latitude)  : null;
    const lng = longitude != null ? parseFloat(longitude) : null;

    if (hasAnyPod) {
      // A.4 path — driver web dashboard with full POD + completion chain
      const signatureDataUrl = signature_data_url || null;

      const result = await processDeliveryCompletion(req.params.id, {
        employeeId:       employee_id || null,
        deliveryNotes:    delivery_notes || null,
        photoFiles,
        signatureDataUrl,
        latitude:         lat,
        longitude:        lng,
      });

      return res.json({
        success:         true,
        order:           result.order,
        final_status:    result.finalStatus,
        slot_auto_closed: result.slotAutoClosed,
        auto_departed:   result.autoDeparted,
        odoo_enqueued:   result.odooEnqueued,
        delivered_at:    result.order.delivery_end_date_time,
      });
    }

    // Legacy path — warehouse tablet (no POD files) — existing behaviour preserved
    const items = await prisma.order_products.findMany({
      where:   { order_id: req.params.id },
      include: { products: { select: { product_name: true } } },
    });
    const arrival = await prisma.orders.findUnique({ where: { id: req.params.id }, select: { actual_arrival_date_time: true } });

    const blocker = deliveryBlocker(items, arrival?.actual_arrival_date_time);
    if (blocker) {
      return res.status(blocker.statusCode).json({ error: blocker.message, code: blocker.code, items: blocker.items });
    }

    const now     = new Date();
    const updated = await markOrderDelivered(req.params.id, { employeeId: employee_id, now, latitude: lat, longitude: lng });

    // This path is already gated on every item being loaded and the order arrived (see
    // deliveryBlocker above) — mark every line item delivered at its full ordered quantity
    // so the Odoo completion payload's order_lines are accurate.
    for (const item of items) {
      await prisma.order_products.update({
        where: { id: item.id },
        data:  { item_delivery_status: 'delivered', delivered_quantity: item.quantity },
      }).catch(e => console.error('[A2] order_products delivered-status update failed:', e.message));
    }

    // FR-10: snapshot crew points now that every line is marked delivered.
    await require('../services/incentiveService').awardOrderSafe(updated.id);

    let deliveredByName = null;
    if (employee_id) {
      const emp = await prisma.employees.findUnique({
        where: { id: employee_id }, select: { name: true, display_name: true },
      });
      deliveredByName = emp?.name || emp?.display_name || null;
    }

    console.log(`[A2] Order ${req.params.id} delivered by ${deliveredByName || 'unknown'}`);

    // Enqueue Odoo write-back via outbox — never inline (A.3.2)
    if (updated.odoo_order_ref) {
      enqueueOdooStatusEvent(prisma, updated.id, 'Delivered').catch(e => console.error('[Deliver] outbox enqueue failed:', e.message));
    }

    res.json({ success: true, order: updated, delivered_by_name: deliveredByName, delivered_at: now });
  } catch (err) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'Order not found' });
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    console.error('POST /api/orders/:id/deliver error', err);
    res.status(500).json({ error: 'Failed to mark as delivered', details: err.message });
  }
});

// POST /:id/partial-delivery — driver completes an order with only some units delivered (FRD INT-09).
// Multipart: photos[] and/or signature_data_url (POD, required), employee_id, remarks?, latitude?,
// longitude?, lines (JSON string): [{ order_product_id, delivered_serial_numbers?,
//   undelivered_serial_numbers?, delivered_quantity?, undelivered_reasons?: [{ serial_number? | unit_number?, reason,
//   outcome?: 'undelivered'|'damaged', photo_indexes?: [n] }] }]. damage_photos[] holds the photos that
//   damaged units point to by index (each damaged unit needs at least one).
// Order becomes Delivered and a Delivered event with is_partial: true is queued for Odoo.
router.post('/:id/partial-delivery', upload.fields([
  { name: 'photos', maxCount: 10 },
  { name: 'damage_photos', maxCount: 10 },
]), async (req, res) => {
  try {
    const { employee_id, remarks, latitude, longitude, signature_data_url } = req.body || {};
    let { lines } = req.body || {};
    if (typeof lines === 'string') {
      try { lines = JSON.parse(lines); } catch { return res.status(400).json({ error: 'lines must be valid JSON.', code: 'INVALID_LINES' }); }
    }
    const lat = latitude  != null ? parseFloat(latitude)  : null;
    const lng = longitude != null ? parseFloat(longitude) : null;
    const result = await completePartialDelivery(req.params.id, {
      employee_id, lines, remarks,
      latitude:         Number.isFinite(lat) ? lat : null,
      longitude:        Number.isFinite(lng) ? lng : null,
      photoFiles:       req.files?.photos || [],
      damagePhotoFiles: req.files?.damage_photos || [],
      signatureDataUrl: signature_data_url || null,
    });
    res.json({
      success:      true,
      replayed:     result.replayed,
      is_partial:   true,
      final_status: 'Delivered',
      order:        result.order,
      delivered_at: result.order.delivery_end_date_time,
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    console.error('POST /api/orders/:id/partial-delivery error', err);
    res.status(500).json({ error: 'Failed to record partial delivery', details: err.message });
  }
});

// POST /:id/parse-remarks — Parse delivery remarks using Gemini LLM (A1.3)
router.post('/:id/parse-remarks', async (req, res) => {
  try {
    const order = await prisma.orders.findUnique({
      where:   { id: req.params.id },
      include: { customers: true },
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (!order.delivery_remarks) {
      return res.status(400).json({ error: 'This order has no delivery remarks to parse.' });
    }

    const { parseDeliveryRemarks } = require('../services/llmParserService');

    const parsed = await parseDeliveryRemarks(
      order.delivery_remarks,
      order.delivery_address || '',
      order.customers?.phone  || ''
    );

    res.json({ success: true, parsed });
  } catch (err) {
    console.error('POST /api/orders/:id/parse-remarks error:', err.message);
    res.status(500).json({ error: 'Failed to parse remarks', details: err.message });
  }
});

// POST /:id/apply-parsed — Admin confirms parsed result and applies to order (FR-01-008)
router.post('/:id/apply-parsed', async (req, res) => {
  try {
    const { delivery_address, phone, contact_name, driver_notes } = req.body;

    // delivery_address → remarks address (active); original_delivery_address keeps the Odoo address;
    // remarks_* store the parsed values. Shared with the parse that runs on sync (FR-01-003).
    const updated = await require('../services/remarksParseService')
      .applyParsedRemarks(req.params.id, { delivery_address, phone, contact_name, driver_notes });
    if (!updated) return res.status(404).json({ error: 'Order not found' });

    // NOTE: customers.phone is NOT updated here.
    // remarks_contact_phone is stored separately on the order for the driver's reference.
    // customers.phone stays the customer's own number; the site contact is kept separately above.

    console.log(`[LLM Parser] Applied parsed remarks to order ${req.params.id}`);
    res.json({ success: true, message: 'Parsed data applied to order.' });
  } catch (err) {
    console.error('POST /api/orders/:id/apply-parsed error:', err.message);
    res.status(500).json({ error: 'Failed to apply parsed data', details: err.message });
  }
});

// POST /:id/confirm-appointment — Admin confirms a requested Odoo appointment
// (date + session) that the booking-time checks did not pass, or that arrived
// before they ran. No trip is needed: team, truck and route come from the
// planning run and its trip approval. Odoo hears 'confirmed' with the date.
router.post('/:id/confirm-appointment', require('../middleware/odooApprovalAuth').requireReviewAdmin, async (req, res) => {
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 2000) : '';
    const order = await prisma.orders.findUnique({ where: { id: req.params.id } });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (!order.odoo_order_ref) return res.status(400).json({ error: 'Only Odoo DOs have an appointment to confirm.' });
    if (order.appointment_status !== 'requested') {
      return res.status(409).json({ error: `The appointment is ${order.appointment_status || 'not requested'}; only a requested appointment can be confirmed.`, code: 'APPOINTMENT_NOT_REQUESTED' });
    }
    if (!['Pending', 'Scheduled'].includes(order.order_status)) return res.status(409).json({ error: `Cannot confirm — order is already ${order.order_status}.` });

    const updated = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
      const current = await tx.orders.findUnique({ where: { id: order.id }, select: { appointment_status: true, appointment_request_ref: true } });
      if (current?.appointment_status !== 'requested' || current.appointment_request_ref !== order.appointment_request_ref) {
        throw Object.assign(new Error('Order changed; reload before deciding.'), { statusCode: 409 });
      }
      const changed = await tx.orders.update({
        where: { id: order.id },
        data: {
          appointment_status: 'confirmed', appointment_confirmed_at: new Date(), appointment_message: null,
          appointment_check: { ...(order.appointment_check && typeof order.appointment_check === 'object' ? order.appointment_check : {}),
            confirmed_by: req.reviewAdmin?.id ?? null, override_note: note || null },
          updated_at: new Date(),
        },
      });
      await require('../services/odooAppointmentOutbox').queueResult(tx, changed, 'confirmed', `admin:${order.appointment_request_ref || ''}:${new Date().toISOString()}`);
      return changed;
    });
    res.json({ success: true, order: updated });
  } catch (err) {
    console.error('POST /api/orders/:id/confirm-appointment error', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to confirm appointment' });
  }
});

// POST /:id/approve — Admin approves the DO's trip (team, truck, slot). For an
// Odoo DO the appointment must already be confirmed (Stage A); approval then
// sends the trip details to Odoo as a second 'confirmed' result.
router.post('/:id/approve', require('../middleware/odooApprovalAuth').requireReviewAdmin, async (req, res) => {
  try {
    const order = await prisma.orders.findUnique({
      where:   { id: req.params.id },
      include: { employees: true, time_slots: true },
    });

    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (!order.time_slot_id) {
      return res.status(400).json({
        error: 'Cannot approve — order has no timeslot assigned yet.'
      });
    }

    if (!['Pending', 'Scheduled'].includes(order.order_status)) return res.status(409).json({ error: 'Cannot confirm after delivery has started.' });
    if (order.assignment_status === 'approved') return res.json({ success: true, order });
    if (!order.scheduled_start_date_time || !order.scheduled_end_date_time) return res.status(409).json({ error: 'The assigned slot must have confirmed start and end times.' });
    if (order.odoo_order_ref && order.appointment_status !== 'confirmed') {
      return res.status(409).json({ error: 'Confirm the appointment before approving the trip.', code: 'APPOINTMENT_NOT_CONFIRMED' });
    }
    // Approve the trip. The appointment (date + session) was confirmed earlier.
    const updated = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
      const current = await tx.orders.findUnique({ where: { id: order.id } });
      if (!require('node:util').isDeepStrictEqual(current, Object.fromEntries(Object.entries(order).filter(([k]) => !['employees', 'time_slots'].includes(k))))) {
        throw Object.assign(new Error('Order changed; reload before deciding.'), { statusCode: 409 });
      }
      const changed = await tx.orders.update({
      where: { id: req.params.id },
      data:  {
        assignment_status: 'approved',
        order_status:      order.order_status === 'Pending' ? 'Scheduled' : order.order_status,
        updated_at:        new Date(),
      },
      });
      await require('../services/odooAppointmentOutbox').queueResult(tx, changed, 'confirmed', `trip:${order.time_slot_id}:${new Date().toISOString()}`);
      return changed;
    });

    // Trip details back to the Odoo DO (FRD INT-04) through the outbox.

    res.json({ success: true, order: updated });
  } catch (err) {
    console.error('POST /api/orders/:id/approve error', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to approve assignment' });
  }
});

// POST /:id/unapprove — Admin undoes a trip approval; the DO returns to awaiting
// approval in its slot. Only while the order has not started delivery. The
// appointment stays confirmed; Odoo gets it again with the trip details cleared.
router.post('/:id/unapprove', require('../middleware/odooApprovalAuth').requireReviewAdmin, async (req, res) => {
  try {
    const order = await prisma.orders.findUnique({ where: { id: req.params.id } });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.assignment_status !== 'approved') {
      return res.status(400).json({ error: 'Order is not approved.' });
    }
    if (!['Pending', 'Scheduled'].includes(order.order_status)) {
      return res.status(409).json({ error: `Cannot undo — order is already ${order.order_status}.` });
    }

    const updated = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
      const current = await tx.orders.findUnique({ where: { id: order.id } });
      if (!require('node:util').isDeepStrictEqual(current, Object.fromEntries(Object.entries(order).filter(([k]) => !['employees', 'time_slots'].includes(k))))) {
        throw Object.assign(new Error('Order changed; reload before deciding.'), { statusCode: 409 });
      }
      const changed = await tx.orders.update({
      where: { id: req.params.id },
      data:  {
        assignment_status: 'assigned',
        updated_at: new Date(),
      },
      });
      if (changed.appointment_status === 'confirmed') {
        await require('../services/odooAppointmentOutbox').queueResult(tx, changed, 'confirmed', `untrip:${order.time_slot_id}:${new Date().toISOString()}`);
      }
      return changed;
    });

    res.json({ success: true, order: updated });
  } catch (err) {
    console.error('POST /api/orders/:id/unapprove error', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to undo approval' });
  }
});

// POST /:id/reject-appointment — Admin rejects the requested appointment (FRD
// INT-04 "rejected"). Only while it is still 'requested'; a confirmed one is
// changed through Odoo's Request Edit Appointment (INT-11). The DO leaves any
// slot and goes back to Pending; Odoo keeps it unconfirmed for correction/retry.
router.post('/:id/reject-appointment', require('../middleware/odooApprovalAuth').requireReviewAdmin, async (req, res) => {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 3 || reason.length > 2000) {
      return res.status(400).json({ error: 'Enter a rejection reason (3–2000 characters).' });
    }

    const order = await prisma.orders.findUnique({ where: { id: req.params.id } });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.assignment_status === 'approved') {
      return res.status(409).json({ error: 'Order is already approved. Undo the approval first.' });
    }
    if (order.odoo_order_ref && order.appointment_status !== 'requested') {
      return res.status(409).json({ error: 'Only a requested appointment can be rejected. A confirmed one is changed through Request Edit Appointment in Odoo.', code: 'APPOINTMENT_NOT_REQUESTED' });
    }
    if (!['Pending', 'Scheduled'].includes(order.order_status)) {
      return res.status(409).json({ error: `Cannot reject — order is already ${order.order_status}.` });
    }

    const updated = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order.id}::uuid FOR UPDATE`;
      const current = await tx.orders.findUnique({ where: { id: order.id } });
      if (!require('node:util').isDeepStrictEqual(current, Object.fromEntries(Object.entries(order).filter(([k]) => !['employees', 'time_slots'].includes(k))))) {
        throw Object.assign(new Error('Order changed; reload before deciding.'), { statusCode: 409 });
      }
      const changed = await tx.orders.update({
      where: { id: req.params.id },
      data:  {
        time_slot_id: null, scheduled_start_date_time: null, scheduled_end_date_time: null,
        assignment_status: 'unassigned', order_status: 'Pending',
        ...(order.odoo_order_ref && { appointment_status: 'rejected', appointment_message: reason }),
        updated_at: new Date(),
      },
      });
      await require('../services/odooAppointmentOutbox').queueResult(tx, changed, 'rejected', new Date().toISOString());
      return changed;
    });
    if (order.time_slot_id) await updateTimeslotResources(order.time_slot_id);

    res.json({ success: true, order: updated });
  } catch (err) {
    console.error('POST /api/orders/:id/reject-appointment error', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Failed to reject appointment' });
  }
});

const { confirmFailure } = require('../services/deliveryFailureService');

// PATCH /:id/issue — two paths:
//   1. confirm_failure: true  → A5 driver failure confirmation (deliveryFailureService)
//   2. no flag               → admin triage: update issue_status / item statuses (no A6).
//      Admin login required (NFR-04); the driver failure path stays open to drivers.
const isConfirmFailure = body => body?.confirm_failure === true || body?.confirm_failure === 'true';
router.patch('/:id/issue', upload.array('files', 15),
  (req, res, next) => (isConfirmFailure(req.body) ? next() : requireReviewAdmin(req, res, next)),
  async (req, res) => {
  const orderId = req.params.id;

  // ── Path 1: A5 driver failure confirmation ─────────────────────────────────
  if (isConfirmFailure(req.body)) {
    try {
      const {
        issue_reason,
        issue_desc,
        order_products_status: rawItems,
        employee_id,
        latitude,
        longitude,
      } = req.body;

      // order_products_status may arrive as a JSON string when sent as FormData
      let order_products_status = rawItems;
      if (typeof rawItems === 'string') {
        try { order_products_status = JSON.parse(rawItems); } catch { order_products_status = []; }
      }

      const evidence_paths = (req.files || []).map(f => {
        return `/uploads/orders/del/status/${orderId}/${f.filename}`;
      });

      const order = await confirmFailure(orderId, {
        issue_reason,
        issue_desc,
        order_products_status: order_products_status || [],
        employee_id: employee_id || undefined,
        evidence_paths,
      });

      // Upsert driver location on failure confirmation (best-effort)
      const lat = latitude  != null ? parseFloat(latitude)  : null;
      const lng = longitude != null ? parseFloat(longitude) : null;
      await upsertEmployeeLocation(employee_id, lat, lng);

      return res.json({ success: true, order, customer_notification: {
        owner: 'odoo', status: order.odoo_order_ref ? 'queued' : 'unavailable_no_odoo_reference',
      } });
    } catch (err) {
      const status = err.statusCode || 500;
      console.error(`[A5] confirm_failure error (${err.code || 'ERR'}):`, err.message);
      return res.status(status).json({ error: err.message, code: err.code });
    }
  }

  // ── Path 2: admin triage update (no A6, no Odoo write) ────────────────────
  try {
    const {
      issue_status,
      issue_reason,
      issue_desc,
      order_products_status,
      resolved_by,
    } = req.body;

    const existing = await prisma.orders.findUnique({
      where: { id: orderId },
      select: { issue_status: true, issue_reason: true, issue_reported_at: true },
    });

    const data = {};
    if (issue_status !== undefined) data.issue_status = issue_status;
    if (issue_reason !== undefined) data.issue_reason = issue_reason;
    if (issue_desc   !== undefined) data.issue_desc   = issue_desc;
    data.updated_at = new Date();

    // Reported-failed date — stamp once, the first time issue_reason is set,
    // and never again. Any later update (resolve, reschedule, item edits)
    // must not move this date.
    if (issue_reason && !existing?.issue_reported_at) {
      data.issue_reported_at = new Date();
    }

    // Audit trail — stamp who/when only on the transition INTO resolved,
    // not on every subsequent save of an already-resolved case.
    if (issue_status === 'resolved' && existing?.issue_status !== 'resolved') {
      data.resolved_by = req.reviewAdmin?.id || resolved_by || null;
      data.resolved_at = new Date();
    }

    const order = await prisma.orders.update({
      where: { id: orderId },
      data,
    });

    if (Array.isArray(order_products_status) && order_products_status.length > 0) {
      const allowed = ['pending', 'delivered', 'failed'];
      for (const item of order_products_status) {
        if (!item.id || !allowed.includes(item.item_delivery_status)) continue;
        await prisma.order_products.update({
          where: { id: parseInt(item.id) },
          data:  { item_delivery_status: item.item_delivery_status },
        });
      }
    }

    res.json({ success: true, order });
  } catch (err) {
    console.error('PATCH /api/orders/:id/issue error', err);
    res.status(500).json({ error: 'Failed to update order issue', details: err.message });
  }
});

// DELETE /api/orders/:id/scan-session — A2: admin resets all scan progress for an order
router.delete('/:id/scan-session', async (req, res) => {
  try {
    const order = await prisma.orders.findUnique({
      where:  { id: req.params.id },
      select: { order_status: true, odoo_order_ref: true },
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const lockedStatuses = ['Delivered', 'Failed', 'Cancelled'];
    if (lockedStatuses.includes(order.order_status)) {
      return res.status(400).json({
        error: `Cannot reset scans for an order with status '${order.order_status}'`,
      });
    }

    const { unitsFor, summarizeUnits } = require('../services/orderProductUnits');
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(19761019)`;
      const lines = await tx.order_products.findMany({ where: { order_id: req.params.id } });
      for (const line of lines) {
        const units = unitsFor(line).map(unit => ({ ...unit, handling_status: 'pending',
          loaded_serial: null, loaded_by: null, loaded_at: null,
          unloaded_serial: null, unloaded_by: null, unloaded_at: null }));
        await tx.order_products.update({ where: { id: line.id }, data: summarizeUnits(units) });
      }
      return { count: lines.length };
    });

    console.log(`[A2] Scan session reset for order ${req.params.id} — ${result.count} item(s) cleared`);
    res.json({ success: true, items_reset: result.count });
  } catch (err) {
    console.error('DELETE /api/orders/:id/scan-session error', err);
    res.status(500).json({ error: 'Failed to reset scan session', details: err.message });
  }
});

module.exports = router;
