// Mock gateway. Disposable — this file and src/mocks/schedule/ are the only
// two things the demo throws away.
//
// It keeps a mutable in-memory copy so drags survive switching views, adds real
// latency so loading states are exercised rather than theoretical, and rejects
// occasionally so the error path is demoable.

import { buildMockSnapshot, DEFAULT_SCENARIO } from '../../mocks/schedule';
import { DEFAULT_SCHEDULE_CONFIG } from '../../utils/schedule/gracePeriod';
import { SLOT_WINDOWS } from '../../utils/schedule/slotWindows';
import { recommendSlots, RECOMMEND_HORIZON_DAYS, DEFAULT_INSTALL_MINUTES } from '../../utils/schedule/recommendSlots';
import { todayLocalDateKey, toLocalDateKey } from '../../utils/dateKey';

/** Item lines -> installer need and volume, from the mock products by name. */
function mockJob(items, products) {
  const byName = new Map(products.allIds.map(id => [products.byId[id].name.toLowerCase(), products.byId[id]]));
  let volumeCm3 = 0;
  let requiresInstaller = false;
  for (const item of items) {
    const p = byName.get(String(item.name).toLowerCase());
    if (p?.installerRequired) requiresInstaller = true;
    const dims = [p?.packageLengthCm, p?.packageWidthCm, p?.packageHeightCm];
    if (volumeCm3 !== null && dims.every(n => Number.isFinite(n) && n > 0)) {
      volumeCm3 += dims[0] * dims[1] * dims[2] * (item.quantity || 1);
    } else {
      volumeCm3 = null;
    }
  }
  return { requiresInstaller, volumeCm3 };
}

const LATENCY_MIN_MS = 180;
const LATENCY_MAX_MS = 480;

/** Deterministic-ish rejection: every 9th committed order, so it is reproducible. */
const REJECT_EVERY = 9;

// Mock/demo only; the live path keeps settings on the server.
const CONFIG_STORAGE_KEY = 'ce.schedule.mockConfig';

let state = null;        // { snapshot, scenario }
let commitCounter = 0;

const delay = () => new Promise(resolve => {
  const ms = LATENCY_MIN_MS + Math.random() * (LATENCY_MAX_MS - LATENCY_MIN_MS);
  setTimeout(resolve, ms);
});

function ensureState(scenario, anchorDateKey) {
  const wanted = scenario ?? DEFAULT_SCENARIO;
  if (!state || state.scenario !== wanted || state.anchorDateKey !== anchorDateKey) {
    state = {
      scenario: wanted,
      anchorDateKey,
      snapshot: buildMockSnapshot({ scenario: wanted, anchorDateKey }),
    };
  }
  return state;
}

function addDaysToDateKey(dateKey, days) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return toLocalDateKey(new Date(y, m - 1, d + days));
}

function readStoredConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;   // private browsing, or blocked site data
  }
}

function writeStoredConfig(config) {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Non-fatal: the demo just won't remember the setting across a reload.
  }
}

/** Shallow-clone the entity maps we mutate, so React sees new references. */
function cloneOrders(entities) {
  return {
    ...entities,
    orders: { ...entities.orders, byId: { ...entities.orders.byId } },
  };
}

// Runs recorded by planDate, per date (planStatus shape).
let mockPlanStatus = {};

export const mockScheduleGateway = {
  async loadSnapshot({ startDateKey, scenario } = {}) {
    await delay();
    const { snapshot } = ensureState(scenario, startDateKey);
    return {
      ...snapshot,
      // Fresh timestamp each load, so the "as of" indicator means something.
      asOf: new Date().toISOString(),
    };
  },

  async loadConfig() {
    await delay();
    return {
      ...DEFAULT_SCHEDULE_CONFIG,
      ...(readStoredConfig() ?? {}),
      slotWindows: SLOT_WINDOWS.map(w => ({ id: w.id, label: w.longLabel, start: w.start, end: w.end })),
      configScope: 'mock',
    };
  },

  async saveConfig(patch) {
    await delay();
    const next = { ...DEFAULT_SCHEDULE_CONFIG, ...(readStoredConfig() ?? {}), ...patch };
    writeStoredConfig(next);
    return { ...next, configScope: 'mock' };
  },

  async commitMoves(moves = []) {
    await delay();
    if (!state) return { applied: [], rejected: [] };

    const applied = [];
    const rejected = [];
    let entities = cloneOrders(state.snapshot.entities);

    for (const move of moves) {
      commitCounter += 1;

      // A realistic server-side refusal, so the recovery path is demoable.
      if (commitCounter % REJECT_EVERY === 0) {
        rejected.push({
          orderId: move.orderId,
          code: 'TRUCK_UPGRADE_REQUIRED',
          message: 'Truck space not enough for this assignment.',
          recovery: { recommendedTone: 3 },
        });
        continue;
      }

      const order = entities.orders.byId[move.orderId];
      if (!order) {
        rejected.push({ orderId: move.orderId, code: 'NOT_FOUND', message: 'Order no longer exists.' });
        continue;
      }

      entities.orders.byId[move.orderId] = {
        ...order,
        slotId: move.toSlotId ?? null,
        status: move.toSlotId ? (order.status === 'Pending' ? 'Scheduled' : order.status) : 'Pending',
        assignmentStatus: move.toSlotId ? 'assigned' : 'unassigned',
      };
      applied.push(move.orderId);
    }

    state.snapshot = { ...state.snapshot, entities };
    return { applied, rejected };
  },

  async createSlot({ dateKey, start, end, truckId, teamId = null }) {
    await delay();
    if (!state) throw new Error('Nothing loaded.');
    const slot = {
      id: `s-${dateKey}-${start}-${truckId}-new`,
      dateKey, start, end,
      status: 'scheduled', availableFlag: true,
      truckId, teamId, departedAt: null,
      routePlan: null, routePolyline: null, routeDistanceM: null, routeDurationS: null,
      routeVersion: 0, routeLastReason: null, routeComputedAt: null,
    };
    const { slots } = state.snapshot.entities;
    state.snapshot = {
      ...state.snapshot,
      entities: {
        ...state.snapshot.entities,
        slots: { byId: { ...slots.byId, [slot.id]: slot }, allIds: [...slots.allIds, slot.id] },
      },
    };
    return slot;
  },

  // Mock: suggest the mock buildings whose name matches; no Google check.
  async searchAddresses(query) {
    await delay();
    if (!state) return [];
    const { buildings } = state.snapshot.entities;
    const q = query.toLowerCase();
    return buildings.allIds.map(id => buildings.byId[id])
      .filter(b => b.name && b.name.toLowerCase().includes(q))
      .slice(0, 8)
      .map(b => ({
        key: `building:${b.id}`, kind: 'building', text: b.name, mainText: b.name,
        secondaryText: b.postalCode ?? '', buildingId: b.id, location: null,
      }));
  },

  async checkAddress() {
    await delay();
    throw new Error('Address check uses Google and is only available on live data.');
  },

  async listRecommendItems() {
    await delay();
    if (!state) return [];
    const { products } = state.snapshot.entities;
    const byName = new Map();
    for (const id of products.allIds) {
      const p = products.byId[id];
      if (!byName.has(p.name)) byName.set(p.name, { name: p.name, itemType: null, requiresInstaller: p.installerRequired });
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  },

  async recommendSlots(input) {
    await delay();
    if (!state) throw new Error('Nothing loaded.');
    const todayKey = todayLocalDateKey();
    const sources = [{ entities: state.snapshot.entities, dateKeys: state.snapshot.range.dateKeys }];
    // The loaded snapshot is one week; the horizon is two. Build the next week
    // from the same scenario so the answer reaches the whole horizon.
    const lastKey = sources[0].dateKeys[sources[0].dateKeys.length - 1];
    if (RECOMMEND_HORIZON_DAYS > sources[0].dateKeys.length && lastKey) {
      const next = buildMockSnapshot({
        scenario: state.scenario, anchorDateKey: addDaysToDateKey(lastKey, 1),
      });
      sources.push({ entities: next.entities, dateKeys: next.range.dateKeys });
    }
    const now = new Date();
    const config = { ...DEFAULT_SCHEDULE_CONFIG, ...(readStoredConfig() ?? {}) };
    const job = input.items ? mockJob(input.items, state.snapshot.entities.products) : null;
    const result = recommendSlots({
      input: job ? { ...input, installation: job.requiresInstaller, volumeCm3: job.volumeCm3 } : input,
      sources, config, todayKey, nowMinutes: now.getHours() * 60 + now.getMinutes(),
    });
    if (!job) return result;
    return {
      ...result,
      job: { serviceMinutes: config.duration.baseDeliveryMinutes + (job.requiresInstaller ? DEFAULT_INSTALL_MINUTES : 0), requiresInstaller: job.requiresInstaller },
      notes: [
        'Mock data: the live engine reads item types from Information > Item.',
        ...(job.volumeCm3 === null ? ['Some item sizes are unknown, so truck space was not checked.'] : []),
      ],
    };
  },

  // Stands in for the server's planning run: records the run so the Board's
  // run line and panel have something to show. Places nothing itself.
  async planDate(dateKey) {
    await delay();
    const deferred = state
      ? state.snapshot.entities.orders.allIds.filter(id => !state.snapshot.entities.orders.byId[id].slotId).length
      : 0;
    mockPlanStatus[dateKey] = {
      lastRun: { trigger: 'manual', finishedAt: new Date().toISOString(), placed: 0, deferred, notConfirmed: 0, notes: [] },
      deferrals: {},
    };
    return { dateKey, placed: 0, deferred, notConfirmed: 0, notes: ['Mock data: the planning run happens on the server.'] };
  },

  async planStatus(from, to) {
    await delay();
    return Object.fromEntries(Object.entries(mockPlanStatus).filter(([d]) => d >= from && d <= to));
  },

  async confirmAppointment(orderId) {
    await delay();
    const order = state?.snapshot.entities.orders.byId[orderId];
    if (!order) throw new Error('Order no longer exists.');
    if (order.appointmentStatus !== 'requested') throw new Error('Only a requested appointment can be confirmed.');
    const entities = cloneOrders(state.snapshot.entities);
    entities.orders.byId[orderId] = { ...order, appointmentStatus: 'confirmed' };
    state.snapshot = { ...state.snapshot, entities };
    return entities.orders.byId[orderId];
  },

  async approveOrders(orderIds = []) {
    await delay();
    return setAssignmentStatus(orderIds, 'approved');
  },

  async rejectOrders(orderIds = [], reason = '') {
    await delay();
    return setAssignmentStatus(orderIds, 'rejected', reason);
  },

  async unapproveOrders(orderIds = []) {
    await delay();
    return setAssignmentStatus(orderIds, 'assigned');
  },

  /** Test/demo helper — forget the mutable copy so the scenario rebuilds. */
  __reset() {
    state = null;
    mockPlanStatus = {};
    commitCounter = 0;
  },
};

function setAssignmentStatus(orderIds, assignmentStatus, rejectReason = null) {
  if (!state) return { applied: [], rejected: [] };
  const entities = cloneOrders(state.snapshot.entities);
  const applied = [];
  const rejected = [];

  for (const id of orderIds) {
    const order = entities.orders.byId[id];
    if (!order) {
      rejected.push({ orderId: id, code: 'NOT_FOUND', message: 'Order no longer exists.' });
      continue;
    }
    // Mirrors the real endpoint: server/routes/orders.js:1641 refuses to
    // approve an order that has no timeslot assigned yet.
    if (assignmentStatus === 'approved' && !order.slotId) {
      rejected.push({
        orderId: id, code: 'NO_TIMESLOT',
        message: 'Cannot approve — order has no timeslot assigned yet.',
      });
      continue;
    }
    entities.orders.byId[id] = assignmentStatus === 'rejected'
      // Rejection returns the DO to the unassigned pool, reason attached.
      ? { ...order, assignmentStatus, rejectReason, slotId: null, status: 'Pending' }
      : { ...order, assignmentStatus, rejectReason };
    applied.push(id);
  }

  state.snapshot = { ...state.snapshot, entities };
  return { applied, rejected };
}

export default mockScheduleGateway;
