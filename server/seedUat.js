// server/seedUat.js
//
// UAT rehearsal dataset: one purpose-built row set for every test case in
// "User Acceptance Test Results - CE Hub Cycle 1&2" (UAT - Admin and
// UAT - Driver sheets). Every DO reference says which test it serves; the
// printed summary at the end maps test IDs to DOs, logins and serials.
// docs/UAT-DATA.md explains how to use it.
//
// The DOs look like Odoo imports (stock.picking id, stock.move line ids,
// DOO Ready, assigned serials, confirmed appointments) so the screens behave
// as they will with real Odoo data.
//
// SAFETY: writes only to UAT_DATABASE_URL, and only when that URL is a
// localhost database whose name contains "uat". It wipes every table in that
// database first (except _prisma_migrations), so never point it at a shared DB.
//
// Usage:  cd server
//         UAT_DATABASE_URL=postgres://user:pass@localhost:5432/tbm_uat npm run seed:uat
//         UAT_DATE=2026-12-18 pins "today" (default: today in Asia/Kuala_Lumpur)
//         UAT_PHONE_1 / UAT_PHONE_2 put testers' phone numbers on the first two
//         customers of Razif's trip (A3-ADM-002).

const target = process.env.UAT_DATABASE_URL || '';
function assertUatDatabase(url) {
  let parsed;
  try { parsed = new URL(url); } catch { parsed = null; }
  const dbName = parsed ? parsed.pathname.replace(/^\//, '') : '';
  const local = parsed && ['localhost', '127.0.0.1'].includes(parsed.hostname);
  if (!local || !/uat/i.test(dbName)) {
    console.error('[seedUat] Refusing to run: UAT_DATABASE_URL must be a localhost database whose name contains "uat".');
    console.error('  Got: ' + (url ? url.replace(/:[^:@/]+@/, ':***@') : '(not set)'));
    process.exit(1);
  }
}
assertUatDatabase(target);

// Point every module (prismaClient.js included) at the UAT database before any
// of them load. dotenv never overrides a variable that is already set.
process.env.DATABASE_URL = target;
// Keep the seed offline and deterministic: B.2 uses its straight-line fallback,
// and nothing is queued towards a real Odoo.
process.env.GOOGLE_MAPS_SERVER_KEY = '';
process.env.ODOO_URL = '';

const bcrypt = require('bcryptjs');
const dayjs = require('dayjs');
const crypto = require('crypto');
const prisma = require('./prismaClient');
const { summarizeUnits } = require('./services/orderProductUnits');
const { awardOrder } = require('./services/incentiveService');
const { optimizeScheduledSlot } = require('./services/intelligentRouteOptimizationService');

const PASSWORD = 'Demo@1234';

const today = (process.env.UAT_DATE || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' })).trim();
if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || !dayjs(today).isValid()) throw new Error(`Invalid UAT_DATE "${today}"`);
const day = offset => dayjs(today).add(offset, 'day').format('YYYY-MM-DD');
const at = (date, hhmm) => new Date(`${date}T${hhmm}:00+08:00`);
const D = { yesterday: day(-1), today, d1: day(1), d2: day(2), d3: day(3), d4: day(4), d5: day(5) };

const SESSIONS = { morning: ['10:00', '13:00'], afternoon: ['14:00', '17:00'], evening: ['17:00', '19:00'] };
// Each scheduled order's window is its service time from the session start,
// as the planning run writes it, not the whole session: the route optimiser
// reads scheduled_end - scheduled_start as the time spent at the stop.
const SERVICE_MINUTES = 15;

const WAREHOUSE = {
  address: 'Lot 33, Jalan Delima 1/3, Subang Hi-Tech Industrial Park, 40000 Shah Alam, Selangor',
  postal: '40000', lat: 3.0436, lon: 101.5650,
};

// ── Catalogue: Odoo product names, item types and points ─────────────────────
const PRODUCTS = {
  sofa:     { name: 'NOVA 3-Seater Fabric Sofa',        sku: 'SOF', type: 'Sofa',       dims: [210, 90, 85] },
  fan:      { name: 'KDK 56in Ceiling Fan K15',         sku: 'FAN', type: 'Fan',        dims: [120, 30, 25] },
  fridge:   { name: 'Samsung 380L Top Freezer Fridge',  sku: 'FRG', type: 'Fridge',     dims: [70, 70, 170] },
  washer:   { name: 'LG 9kg Front Load Washer',         sku: 'WSH', type: 'Washer',     dims: [60, 60, 85] },
  mattress: { name: 'Restonic Comfort Queen Mattress',  sku: 'MTR', type: 'Mattress',   dims: [203, 152, 30] },
  dining:   { name: 'NOVA 6-Seater Dining Set',         sku: 'DIN', type: 'Dining Set', dims: [180, 90, 75] },
  tv:       { name: 'NOVA TV Console 1.8m',             sku: 'TVC', type: 'TV Console', dims: [180, 40, 45] },
};
// Sofa = 5 and Fan = 2 make Sofa x2 + Fan x1 worth 12 points (UAT-B4-DRI-001).
const ITEM_TYPES = [
  { name: 'Sofa',       keywords: ['sofa'],       points: 5 },
  { name: 'Fan',        keywords: ['fan'],        points: 2 },
  { name: 'Fridge',     keywords: ['fridge'],     points: 3 },
  { name: 'Washer',     keywords: ['washer'],     points: 3 },
  { name: 'Mattress',   keywords: ['mattress'],   points: 2 },
  { name: 'Dining Set', keywords: ['dining'],     points: 4 },
  { name: 'TV Console', keywords: ['tv console'], points: 2 },
];

// ── Addresses (Klang Valley) with coordinates for the geocode cache ───────────
// 1-8 sit within 10 km of SS2, Petaling Jaya (the "nearby DOs" for Find a slot).
const PLACES = [
  /*  1 */ ['Lim Wei Jie',           'No. 18, Jalan SS 2/55',                              'Petaling Jaya',  '47300', 'Selangor',            3.1185, 101.6195, 'Landed'],
  /*  2 */ ['Wong Kar Fai',          'B-12-3, Menara Suria, Jalan SS 2/24',                'Petaling Jaya',  '47300', 'Selangor',            3.1172, 101.6240, 'Condominium', '09:00', '18:00'],
  /*  3 */ ['Nurul Huda binti Azmi', '22, Jalan SS 21/37, Damansara Utama',                'Petaling Jaya',  '47400', 'Selangor',            3.1365, 101.6195, 'Landed'],
  /*  4 */ ['Kavitha a/p Raman',     'A-8-2, Kelana Parkview, Jalan SS 6/2',               'Petaling Jaya',  '47301', 'Selangor',            3.1000, 101.6010, 'Condominium'],
  /*  5 */ ['Tan Mei Ling',          '7, Jalan SS 15/4C',                                  'Subang Jaya',    '47500', 'Selangor',            3.0775, 101.5865, 'Landed'],
  /*  6 */ ['Farid bin Kamal',       'C-10-5, Bangsar South, Jalan Kerinchi',              'Kuala Lumpur',   '59200', 'Wilayah Persekutuan', 3.1110, 101.6655, 'Condominium'],
  /*  7 */ ['Chong Siew Lan',        '15, Jalan 17/29, Seksyen 17',                        'Petaling Jaya',  '46400', 'Selangor',            3.1215, 101.6420, 'Landed'],
  /*  8 */ ['Hafizah binti Rosli',   '33, Jalan PJU 1/3, Taman Mayang',                    'Petaling Jaya',  '47301', 'Selangor',            3.1105, 101.6050, 'Landed'],
  /*  9 */ ['Lee Chong Ming',        '12, Jalan Cerdas, Taman Connaught',                  'Cheras',         '56000', 'Wilayah Persekutuan', 3.0790, 101.7400, 'Landed'],
  /* 10 */ ['Siti Aminah binti Yusof', 'B-10-05, Aliran Damai Apartment, Jalan Damai Perdana 5/2', 'Cheras', '56000', 'Wilayah Persekutuan', 3.0592, 101.7440, 'Apartment'],
  /* 11 */ ['Ganesh a/l Muniandy',   '5, Jalan Midah 8, Taman Midah',                      'Cheras',         '56000', 'Wilayah Persekutuan', 3.0985, 101.7320, 'Landed'],
  /* 12 */ ['Ooi Bee Leng',          'A-08-01, Mandarina Court, Jalan 10/142',             'Cheras',         '56000', 'Wilayah Persekutuan', 3.0618, 101.7461, 'Condominium'],
  /* 13 */ ['Priya a/p Segaran',     '12-4, Sri Impian Condo, Jalan Ang Seng, Brickfields','Kuala Lumpur',   '50470', 'Wilayah Persekutuan', 3.1288, 101.6852, 'Condominium'],
  /* 14 */ ['Lembaga Getah (Facilities)', 'Aras 13, Bangunan Getah Asli, 148 Jalan Ampang', 'Kuala Lumpur', '50450', 'Wilayah Persekutuan', 3.1577, 101.7121, 'Commercial', '14:00', '15:00'],
  /* 15 */ ['Azman bin Hashim',      '21, Jalan Genting Kelang, Setapak',                  'Kuala Lumpur',   '53300', 'Wilayah Persekutuan', 3.1985, 101.7190, 'Landed'],
  /* 16 */ ['Teoh Kah Wai',          '8, Jalan Metro Perdana Barat 1, Kepong',             'Kuala Lumpur',   '52100', 'Wilayah Persekutuan', 3.2120, 101.6360, 'Shoplot'],
  /* 17 */ ['Melissa Fernandez',     'A-15-3, Arcoris Residences, Jalan Kiara',            'Kuala Lumpur',   '50480', 'Wilayah Persekutuan', 3.1720, 101.6510, 'Condominium'],
  /* 18 */ ['Rajesh a/l Pillai',     'C-13-13, Parkhill Residence, Lebuhraya Bukit Jalil', 'Kuala Lumpur',   '57000', 'Wilayah Persekutuan', 3.0550, 101.6860, 'Condominium'],
  /* 19 */ ['Ng Hui Min',            '9, Jalan Kenari 7, Bandar Puchong Jaya',             'Puchong',        '47100', 'Selangor',            3.0350, 101.6200, 'Landed'],
  /* 20 */ ['Amirul Hakim bin Zain', 'A-22-19, One Equine, Jalan Equine 10',               'Seri Kembangan', '43300', 'Selangor',            3.0015, 101.6793, 'Condominium'],
  /* 21 */ ['Zulaikha binti Omar',   'A-3-3, Aura Residensi, Presint 8',                   'Putrajaya',      '62250', 'Putrajaya',           2.9289, 101.6813, 'Apartment'],
  /* 22 */ ['Khoo Boon Keat',        '14, Jalan Plumbum 7/102, Seksyen 7',                 'Shah Alam',      '40000', 'Selangor',            3.0750, 101.4930, 'Landed'],
  /* 23 */ ['Muthu a/l Samy',        '23, Jalan Meru 2, Bandar Baru Klang',                'Klang',          '41050', 'Selangor',            3.0587, 101.4498, 'Shoplot'],
  /* 24 */ ['Faridah binti Ismail',  '6, Persiaran Rimau, Bukit Rimau',                    'Shah Alam',      '40460', 'Selangor',            3.0389, 101.5309, 'Landed (Gated)', '10:00', '19:00'],
  /* 25 */ ['Jason Yap',             'B-19-1, Residensi Alira, Tropicana Metropark',       'Subang Jaya',    '47500', 'Selangor',            3.0769, 101.5568, 'Condominium'],
  /* 26 */ ['Aisyah binti Rahman',   '11, Jalan USJ 9/5Q',                                 'Subang Jaya',    '47620', 'Selangor',            3.0460, 101.5880, 'Landed'],
].map(([name, street, city, postcode, state, lat, lon, housing, open = null, close = null], index) => ({
  no: index + 1, name, street, city, postcode, state, lat, lon, housing, open, close,
}));

const fullAddress = (street, place) => [street, place.city, place.postcode, place.state].join(', ');
const normalizeAddress = address => String(address || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const addressKey = address => crypto.createHash('sha256').update(normalizeAddress(address)).digest('hex');

// ── Wipe ──────────────────────────────────────────────────────────────────────
async function truncateAll() {
  const rows = await prisma.$queryRawUnsafe(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'");
  if (!rows.length) return;
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${rows.map(r => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

// ── Builders ──────────────────────────────────────────────────────────────────
let pickingId = 990000;
let moveId = 880000;
const ctx = {};

async function cacheCoords(address, lat, lon) {
  const expires = dayjs().add(28, 'day').toDate();
  await prisma.route_geocode_cache.upsert({
    where: { address_key: addressKey(address) },
    update: { latitude: lat, longitude: lon, expires_at: expires, next_retry_at: expires, attempts: 0, last_error: null },
    create: { address_key: addressKey(address), address, latitude: lat, longitude: lon, expires_at: expires, next_retry_at: expires },
  });
}

/**
 * One order line in the shape odooOrderIngestService writes.
 * state: 'not_ready' (no serials yet) | 'pending' | 'loaded' | 'delivered' | 'failed'
 */
function lineData(ref, productKey, quantity, state, lineIndex, { loadedBy, loadedAt, unloadedAt } = {}) {
  const product = PRODUCTS[productKey];
  const ready = state !== 'not_ready';
  const serials = ready
    ? Array.from({ length: quantity }, (_, i) => `${ref}-${product.sku}${lineIndex}${String.fromCharCode(65 + i)}`)
    : [];
  const units = Array.from({ length: quantity }, (_, i) => {
    const serial = serials[i] || null;
    const loaded = ['loaded', 'delivered', 'failed'].includes(state);
    const unloaded = state === 'delivered';
    return {
      handling_status: unloaded ? 'unloaded' : loaded ? 'loaded' : 'pending',
      assigned_serial: serial,
      loaded_serial: loaded ? serial : null,
      loaded_at: loaded ? (loadedAt || new Date()).toISOString() : null,
      loaded_by: loaded ? loadedBy || null : null,
      unloaded_serial: unloaded ? serial : null,
      unloaded_at: unloaded ? (unloadedAt || new Date()).toISOString() : null,
      unloaded_by: unloaded ? loadedBy || null : null,
    };
  });
  return {
    odoo_line_id: ++moveId,
    odoo_line_model: 'stock.move',
    odoo_product_name: product.name,
    quantity,
    prepared_quantity: ready ? quantity : null,
    serial_tracking: 'serial',
    assigned_serials: serials,
    service_type: 'delivery',
    dismantle_required: false,
    item_delivery_status: state === 'delivered' ? 'delivered' : state === 'failed' ? 'failed' : 'pending',
    delivered_quantity: state === 'delivered' ? quantity : state === 'failed' ? 0 : null,
    ...summarizeUnits(units),
  };
}

/**
 * Create one Odoo-shaped DO.
 * opts: ref, place (PLACES no), lines [[productKey, qty]], date, session,
 *       appointment ('confirmed' | 'requested'), slot, seq, lineState, order (overrides)
 */
async function createOrder(opts) {
  const place = PLACES[opts.place - 1];
  const street = opts.street || place.street;
  const id = ++pickingId;
  const lineState = opts.lineState || 'not_ready';
  const ready = lineState !== 'not_ready';
  const slot = opts.slot || null;
  const [start, end] = SESSIONS[opts.session];
  const appointmentStatus = opts.appointment || 'confirmed';
  const lines = opts.lines.map(([key, qty, state], index) => lineData(opts.ref, key, qty, state || lineState, index + 1, opts.scan || {}));

  const order = await prisma.orders.create({ data: {
    odoo_order_ref: opts.ref,
    odoo_sales_ref: `S-${opts.ref.replace(/^UAT-/, 'UAT')}`,
    odoo_picking_id: id,
    doo_ready: ready,
    customer_id: ctx.customers[place.no].id,
    building_id: ctx.buildings[place.no].id,
    order_status: slot ? 'Scheduled' : 'Pending',
    assignment_status: slot ? 'approved' : 'unassigned',
    employee_id: slot ? slot.driverId : null,
    time_slot_id: slot ? slot.id : null,
    truck_loading_sequence: opts.seq ?? null,
    scheduled_start_date_time: slot ? at(opts.date, slot.start) : null,
    scheduled_end_date_time: slot ? dayjs(at(opts.date, slot.start)).add(SERVICE_MINUTES, 'minute').toDate() : null,
    delivery_address: street,
    original_delivery_address: place.street,
    delivery_city: place.city,
    delivery_postcode: place.postcode,
    delivery_state: place.state,
    preferred_timeslot: at(opts.date, start),
    salesperson_name: 'Grace Tan',
    salesperson_phone: '0171112222',
    dispatched_by: slot ? ctx.admin.id : null,
    number_of_attempts: 0,
    appointment_request_ref: `GCA-APPT-${id}-${opts.ref}`,
    requested_appointment_date: opts.date,
    requested_appointment_session: opts.session,
    appointment_status: appointmentStatus,
    appointment_confirmed_at: appointmentStatus === 'confirmed' ? at(day(-2), '15:00') : null,
    appointment_message: appointmentStatus === 'requested' ? 'Waiting for an admin: the requested session failed a check.' : null,
    delivery_document_requirement: 'none',
    notified_pending: true,
    notified_scheduled: Boolean(slot),
    delivery_notes: opts.note ? `UAT: ${opts.note}` : null,
    created_at: at(day(-3), '11:00'),
    updated_at: at(day(-1), '17:00'),
    ...(opts.order || {}),
    order_products: { create: lines },
  }});
  await cacheCoords(fullAddress(street, place), place.lat, place.lon);
  return order;
}

async function createSlot({ date, session, team, status = 'scheduled', window }) {
  const [start, end] = window || SESSIONS[session];
  const slot = await prisma.time_slots.create({ data: {
    date, time_window_start: start, time_window_end: end,
    delivery_team_id: team.id, truck_id: team.truck_id,
    available_flag: false, slot_status: status, created_at: at(day(-2), '18:00'),
  }});
  return { ...slot, start, end, driverId: team.primary_driver_id };
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`\n=== CE Hub UAT seed → ${target.replace(/:[^:@/]+@/, ':***@')} ===`);
  console.log(`[seedUat] Today is ${today} (yesterday ${D.yesterday}, tomorrow ${D.d1})`);
  await truncateAll();

  // Roles: the permission keys of client/src/components/admin/access/accessControl.js.
  const roleAdmin = await prisma.roles.create({ data: { name: 'Admin', permissions: [
    'order', 'dashboard', 'schedule', 'schedule_edit', 'info', 'cases', 'access', 'scanning', 'driver', 'delivery', 'customer'] } });
  const roleCrew = await prisma.roles.create({ data: { name: 'Delivery Team', permissions: ['driver', 'scanning', 'my_performance'] } });
  const outlet = await prisma.outlets.create({ data: { outlet_code: 'KL-01', name: 'TBM Cheras Outlet' } });

  // Staff: same logins as the UAT sheet (admin@ / razif.driver@demo.tbm.local).
  const pwd = await bcrypt.hash(PASSWORD, 10);
  const staff = {};
  for (const [key, name, display, email, phone, role] of [
    ['admin',      'Aiman Zulkifli',        'Aiman',   'admin@demo.tbm.local',        '0121234567', roleAdmin],
    ['admin2',     'Nadia Hassan',          'Nadia',   'dispatcher@demo.tbm.local',   '0129876543', roleAdmin],
    ['razif',      'Razif bin Ahmad',       'Razif',   'razif.driver@demo.tbm.local', '0111234567', roleCrew],
    ['hafiz',      'Hafiz bin Osman',       'Hafiz',   'hafiz.assist@demo.tbm.local', '0111234568', roleCrew],
    ['suresh',     'Suresh a/l Kumar',      'Suresh',  'suresh.driver@demo.tbm.local','0122345678', roleCrew],
    ['nurul',      'Nurul Ain binti Kamal', 'Nurul',   'nurul.assist@demo.tbm.local', '0122345679', roleCrew],
    ['daniel',     'Daniel Lim',            'Daniel',  'daniel.driver@demo.tbm.local','0133456789', roleCrew],
    ['ahseng',     'Tan Ah Seng',           'Ah Seng', 'ahseng.assist@demo.tbm.local','0133456790', roleCrew],
  ]) {
    staff[key] = await prisma.employees.create({ data: {
      name, display_name: display, email, contact_number: phone, password: pwd,
      role_id: role.id, outlet_id: outlet.id, active_flag: true,
    }});
  }
  ctx.admin = staff.admin;

  // Fleet: three crewed trucks plus spares of both sizes (B3 truck-type blocks).
  const dims = { 3: { length_cm: 427, width_cm: 213, height_cm: 219 }, 1: { length_cm: 274, width_cm: 152, height_cm: 152 } };
  const zone = await prisma.zones.create({ data: { zone_name: 'Klang Valley' } });
  const trucks = {};
  for (const [plate, tone, driver, assistant] of [
    ['WXX 1234', 3, staff.razif, staff.hafiz],
    ['WYY 5678', 1, staff.suresh, staff.nurul],
    ['WKL 3201', 3, staff.daniel, staff.ahseng],
    ['WKM 3403', 3], ['WPA 1101', 1], ['WPB 1303', 1],
  ]) {
    trucks[plate] = await prisma.trucks.create({ data: {
      plate_no: plate, tone, ...dims[tone], driver_id: driver?.id ?? null, assistant_id: assistant?.id ?? null,
    }});
    await prisma.truck_zones.create({ data: { truck_id: trucks[plate].id, zone_id: zone.id, is_primary_zone: true } });
  }
  const teams = {};
  for (const [key, label, plate, driver, assistant] of [
    ['A', 'Delivery Team A', 'WXX 1234', staff.razif, staff.hafiz],
    ['B', 'Delivery Team B', 'WYY 5678', staff.suresh, staff.nurul],
    ['C', 'Delivery Team C', 'WKL 3201', staff.daniel, staff.ahseng],
  ]) {
    teams[key] = await prisma.teams.create({ data: {
      team_type: label, available_flag: true, primary_driver_id: driver.id, assistant_driver_id: assistant.id, truck_id: trucks[plate].id,
    }});
    await prisma.employee_team_assignments.createMany({ data: [
      { employee_id: driver.id, team_id: teams[key].id, assigned_at: at(day(-30), '09:00') },
      { employee_id: assistant.id, team_id: teams[key].id, assigned_at: at(day(-30), '09:00') },
    ]});
  }

  // Customers and buildings, one each per address.
  ctx.customers = {};
  ctx.buildings = {};
  const phones = { 1: process.env.UAT_PHONE_1, 4: process.env.UAT_PHONE_2 };
  for (const place of PLACES) {
    ctx.customers[place.no] = await prisma.customers.create({ data: {
      full_name: place.name,
      email: `uat.customer${String(place.no).padStart(2, '0')}@demo.tbm.local`,
      phone: phones[place.no] || `01230000${String(place.no).padStart(2, '0')}`,
      address: place.street, city: place.city, postcode: place.postcode, state: place.state,
      notifications_enabled: true, created_at: at(day(-10), '10:00'),
    }});
    ctx.buildings[place.no] = await prisma.buildings.create({ data: {
      building_name: place.street.split(',').slice(0, 2).join(',').trim(), housing_type: place.housing, zone_id: zone.id,
      postal_code: place.postcode, address: place.street, latitude: place.lat, longitude: place.lon,
      lift_available: !/landed|shoplot/i.test(place.housing), loading_bay_available: /commercial|condo/i.test(place.housing),
      access_time_window_start: place.open || '08:00', access_time_window_end: place.close || '20:00',
    }});
  }

  // Settings. Max 5 DOs per slot keeps the busy date (D+2) over capacity.
  // The daily 18:00 run is off so it cannot plan tomorrow before the tester
  // clicks Plan (B1-ADM-002); a server started after 18:00 would otherwise catch up.
  await prisma.scheduler_config.create({ data: {
    warehouse_address: WAREHOUSE.address, warehouse_postal: WAREHOUSE.postal,
    warehouse_latitude: WAREHOUSE.lat, warehouse_longitude: WAREHOUSE.lon,
    cron_expression: '0 18 * * *', enabled: false,
    max_dos_per_slot: 5, planning_cutoff: '17:00', planning_run_offset_minutes: 60, nearby_km: 10,
    base_delivery_minutes: SERVICE_MINUTES, fallback_install_minutes: 0, updated_by: staff.admin.id,
  }});
  await prisma.system_settings.createMany({ data: [
    { setting_key: 'failure_require_photo', setting_value: 'true', description: 'Require at least one evidence photo when confirming a delivery failure' },
    { setting_key: 'failure_require_remark', setting_value: 'true', description: 'Require a written remark when confirming a delivery failure' },
  ]});

  // Incentives (B4): one rule, item types, and the points of every catalogue item.
  await prisma.incentive_rules.create({ data: {
    points_per_item: 1, bonus_points_per_order: 0, rm_per_point: 0.5, active: true,
    effective_from: at(day(-30), '00:00'), created_by: staff.admin.id,
  }});
  const types = {};
  for (const type of ITEM_TYPES) {
    types[type.name] = await prisma.item_types.create({ data: {
      name: type.name, keywords: type.keywords, default_points: type.points, install_minutes: 0, requires_installer: false,
      updated_by: staff.admin.id,
    }});
  }
  for (const product of Object.values(PRODUCTS)) {
    const [l, w, h] = product.dims;
    await prisma.products.create({ data: {
      product_name: product.name, package_length_cm: l, package_width_cm: w, package_height_cm: h, available_flag: true,
    }});
    const itemType = ITEM_TYPES.find(t => t.name === product.type);
    await prisma.item_point_rates.create({ data: {
      item_key: product.name.trim().replace(/\s+/g, ' ').toLowerCase(), item_name: product.name,
      points_per_item: itemType.points, item_type_id: types[product.type].id, classification_source: 'admin',
      updated_by: staff.admin.id,
    }});
  }

  // ── A2 / A3 / A4 / A5 / B4-DRI: Razif's trip today, afternoon ───────────────
  // Four fresh stops, DOO Ready, nothing scanned yet. Stops 1 and 2 carry
  // UAT_PHONE_1 / UAT_PHONE_2 (A3-ADM-002).
  const razifSlot = await createSlot({ date: today, session: 'afternoon', team: teams.A });
  const razifTrip = [
    { ref: 'UAT-RZ-01', place: 1,  lines: [['sofa', 2], ['fan', 1]], note: 'Deliver. Sofa x2 + Fan x1 = 12 points (B4-DRI-001)' },
    { ref: 'UAT-RZ-02', place: 4,  lines: [['fridge', 1]],           note: 'Try Mark as Delivered with no photo first (A4-DRI-003), then deliver' },
    { ref: 'UAT-RZ-03', place: 5,  lines: [['washer', 1]],           note: 'Report as FAILED with a reason and photo (A5-DRI-001, A6)' },
    { ref: 'UAT-RZ-04', place: 25, lines: [['mattress', 1], ['dining', 1]], note: 'Deliver last: closes the trip (A4-DRI-002)' },
  ];
  for (const [index, spec] of razifTrip.entries()) {
    await createOrder({ ...spec, date: today, session: 'afternoon', slot: razifSlot, seq: razifTrip.length - index, lineState: 'pending' });
  }

  // ── A2-ADM-001 + a second driver tester: Suresh's trip today, evening ───────
  // One fridge unit is already scanned so the admin can cancel that scan.
  const sureshSlot = await createSlot({ date: today, session: 'evening', team: teams.B });
  await createOrder({ ref: 'UAT-SR-01', place: 9, lines: [['tv', 1]], date: today, session: 'evening', slot: sureshSlot, seq: 3,
    lineState: 'pending', note: 'Second driver tester: same flow as Razif' });
  await createOrder({ ref: 'UAT-SR-02', place: 11, lines: [['fridge', 1]], date: today, session: 'evening', slot: sureshSlot, seq: 2,
    lineState: 'loaded', scan: { loadedBy: staff.nurul.id, loadedAt: at(today, '12:30') },
    note: 'Already scanned: admin cancels this scan (A2-ADM-001)' });
  await createOrder({ ref: 'UAT-SR-03', place: 12, lines: [['sofa', 1]], date: today, session: 'evening', slot: sureshSlot, seq: 1,
    lineState: 'pending' });

  // ── B2: Team C trip today, afternoon, five KL stops (one tight window) ──────
  const routeSlot = await createSlot({ date: today, session: 'afternoon', team: teams.C });
  for (const [index, [ref, place, product]] of [
    ['UAT-RT-01', 16, 'washer'], ['UAT-RT-02', 13, 'tv'], ['UAT-RT-03', 14, 'fridge'],
    ['UAT-RT-04', 17, 'mattress'], ['UAT-RT-05', 15, 'dining'],
  ].entries()) {
    await createOrder({ ref, place, lines: [[product, 1]], date: today, session: 'afternoon', slot: routeSlot, seq: 5 - index,
      lineState: 'pending', note: place === 14 ? 'Building only accepts deliveries 14:00-15:00 (B2-ADM-002)' : 'Route stop (B2)' });
  }

  // ── A4-ADM-001, A5-ADM-002, A6, B4-ADM-002: yesterday's finished trip ──────
  const pastSlot = await createSlot({ date: D.yesterday, session: 'afternoon', team: teams.A, status: 'completed' });
  await prisma.time_slots.update({ where: { id: pastSlot.id }, data: {
    loading_start_date_time: at(D.yesterday, '12:30'), loading_end_date_time: at(D.yesterday, '13:40'),
    departed_at: at(D.yesterday, '14:00'), started_by: staff.razif.id, ended_at: at(D.yesterday, '17:20'), ended_by: staff.razif.id,
  }});
  await prisma.lorry_trips.create({ data: {
    time_slot_id: pastSlot.id, truck_id: teams.A.truck_id, delivery_team_id: teams.A.id,
    driver_id: staff.razif.id, assistant_id: staff.hafiz.id, status: 'completed',
    started_at: at(D.yesterday, '14:00'), started_by: staff.razif.id, ended_at: at(D.yesterday, '17:20'), ended_by: staff.razif.id,
    created_at: at(D.yesterday, '14:00'), updated_at: at(D.yesterday, '17:20'),
  }});
  const scanned = { loadedBy: staff.hafiz.id, loadedAt: at(D.yesterday, '13:00'), unloadedAt: at(D.yesterday, '15:00') };
  const departed = (arrive, end) => ({
    order_status: 'Delivered', number_of_attempts: 1, delivered_by: staff.razif.id,
    actual_start_date_time: at(D.yesterday, '14:00'), actual_arrival_date_time: at(D.yesterday, arrive),
    delivery_start_date_time: at(D.yesterday, arrive), delivery_end_date_time: at(D.yesterday, end), actual_end_date_time: at(D.yesterday, end),
    notified_on_the_way_at: at(D.yesterday, '14:00'), updated_at: at(D.yesterday, end),
  });
  const dl1 = await createOrder({ ref: 'UAT-DL-01', place: 2, lines: [['sofa', 1], ['fan', 2]], date: D.yesterday, session: 'afternoon',
    slot: pastSlot, seq: 3, lineState: 'delivered', scan: scanned, order: {
      ...departed('14:35', '14:55'), proof_of_delivery_url: '/uploads/demo/pod-demo-1006.jpg',
      delivery_evidence: ['/uploads/demo/pod-demo-1006.jpg', '/uploads/demo/signature-demo-1006.png'],
      delivered_latitude: 3.1172, delivered_longitude: 101.6240,
    }, note: 'Delivered with photo + signature; Odoo sync done' });
  const dl2 = await createOrder({ ref: 'UAT-DL-02', place: 7, lines: [['fridge', 1]], date: D.yesterday, session: 'afternoon',
    slot: pastSlot, seq: 2, lineState: 'delivered', scan: scanned, order: {
      ...departed('15:20', '15:35'), proof_of_delivery_url: '/uploads/demo/pod-demo-1007.jpg',
      delivery_evidence: ['/uploads/demo/pod-demo-1007.jpg'],
    }, note: 'Delivered; Odoo sync failed (red badge)' });
  for (const [order, status, error] of [[dl1, 'processed', null], [dl2, 'dead', 'Odoo rejected the write: x_delivery_status is read-only (UAT sample)']]) {
    await prisma.integration_outbox.create({ data: {
      event_type: 'SLOT_STATUS_CHANGED', target: 'odoo', idempotency_key: `order:${order.id}:a1:odoo:Delivered`,
      payload: { order_id: order.id, status: 'Delivered' }, status, attempts: status === 'dead' ? 5 : 1, last_error: error,
      processed_at: status === 'processed' ? at(D.yesterday, '15:01') : null, created_at: order.delivery_end_date_time,
    }});
  }

  const failed = [
    { ref: 'UAT-FL-01', place: 3, product: 'washer', time: '16:05', reason: 'Customer Unreachable',
      desc: 'No answer at the door and the phone went to voicemail after a 20-minute wait.', photo: '/uploads/demo/issue-1008-doorbell.jpg' },
    { ref: 'UAT-FL-02', place: 6, product: 'dining', time: '16:40', reason: 'Access Blocked',
      desc: 'Guardhouse refused entry: the delivery was not pre-registered with management.', photo: '/uploads/demo/issue-1009-dent1.jpg' },
  ];
  const failedOrders = [];
  for (const f of failed) {
    const order = await createOrder({ ref: f.ref, place: f.place, lines: [[f.product, 1]], date: D.yesterday, session: 'afternoon',
      slot: pastSlot, seq: 1, lineState: 'failed', scan: scanned, order: {
        order_status: 'Failed', number_of_attempts: 1, actual_start_date_time: at(D.yesterday, '14:00'),
        actual_arrival_date_time: at(D.yesterday, f.time), issue_status: 'open', issue_priority_level: 'Medium',
        issue_reason: f.reason, issue_desc: f.desc, issue_evidence: [f.photo], issue_reported_at: at(D.yesterday, f.time),
        updated_at: at(D.yesterday, f.time),
      }, note: 'Failed delivery case (A5-ADM-002, A6-ADM-003)' });
    await prisma.delivery_failure_events.create({ data: {
      order_id: order.id, failure_reason: f.reason, failure_desc: f.desc, evidence_urls: [f.photo],
      confirmed_by: staff.razif.id, attempt_no: 1, odoo_sync_status: 'synced', created_at: at(D.yesterday, f.time),
    }});
    failedOrders.push({ order, ...f });
  }
  // A6: the same in-app alert notificationService writes, for both admins.
  for (const [index, f] of failedOrders.entries()) {
    const place = PLACES[f.place - 1];
    const message = `Delivery failed · ${place.name} · ${place.street} · ${f.reason} · #${f.ref}`;
    for (const admin of [staff.admin, staff.admin2]) {
      await prisma.notifications.create({ data: {
        user_id: admin.id, order_id: f.order.id, type: 'error', message,
        is_read: admin === staff.admin && index === 0, created_at: at(D.yesterday, f.time),
      }});
    }
  }

  // Driver escalation + system report: fills the other Exceptions tabs (A6-ADM-003).
  await createOrder({ ref: 'UAT-ESC-01', place: 8, lines: [['tv', 1]], date: D.yesterday, session: 'afternoon', slot: pastSlot, seq: 4,
    lineState: 'loaded', scan: scanned, order: {
      order_status: 'Issue', issue_status: 'open', issue_priority_level: 'High', issue_reason: 'Driver Escalation',
      issue_desc: 'Customer asked to move the delivery to next week; driver needs an admin decision.',
      issue_reported_at: at(D.yesterday, '16:50'), is_escalation_acknowledged: false,
    }, note: 'Driver escalation (Exceptions > Driver Escalations)' });
  await prisma.reports.create({ data: {
    employee_id: staff.suresh.id, status: 'pending', created_at: at(D.yesterday, '18:00'),
    content: 'Scanner at loading bay 2 keeps disconnecting from Wi-Fi.',
  }});

  // Points for yesterday's deliveries, written by the real incentive service.
  for (const order of [dl1, dl2]) await awardOrder(order.id, prisma);

  // ── B1-ADM-002: tomorrow, confirmed but not planned yet ─────────────────────
  // TM-05/06 sit near SS2, so Find a slot's first option reads "2 DOs within 10 km" (B1-ADM-001).
  for (const [ref, place, session, product] of [
    ['UAT-TM-01', 18, 'morning', 'sofa'], ['UAT-TM-02', 19, 'morning', 'fridge'], ['UAT-TM-03', 20, 'morning', 'washer'],
    ['UAT-TM-04', 21, 'morning', 'mattress'], ['UAT-TM-05', 3, 'afternoon', 'dining'], ['UAT-TM-06', 7, 'afternoon', 'tv'],
    ['UAT-TM-07', 24, 'afternoon', 'fan'], ['UAT-TM-08', 10, 'evening', 'washer'], ['UAT-TM-09', 11, 'evening', 'fridge'],
  ]) {
    await createOrder({ ref, place, lines: [[product, 1]], date: D.d1, session, note: 'Confirmed for tomorrow; click Plan (B1-ADM-002)' });
  }
  await createOrder({ ref: 'UAT-TM-10', place: 26, lines: [['sofa', 1]], date: D.d1, session: 'morning', appointment: 'requested',
    note: 'Not confirmed: the plan lists it as left out (B1-ADM-003)' });

  // ── B1-ADM-003: busy date, 18 morning DOs for 3 crews x 5 DOs ───────────────
  const busyPlaces = [1, 2, 3, 4, 5, 6, 7, 8, 13, 17, 16, 15, 9, 12, 25, 26, 22, 19];
  const busyProducts = ['sofa', 'fridge', 'washer', 'mattress', 'dining', 'tv'];
  for (const [index, place] of busyPlaces.entries()) {
    await createOrder({ ref: `UAT-BZ-${String(index + 1).padStart(2, '0')}`, place, lines: [[busyProducts[index % busyProducts.length], 1]],
      date: D.d2, session: 'morning', note: 'Busy date: more DOs than the crews can take (B1-ADM-003)' });
  }

  // ── B1-ADM-001/005/006, B3-ADM-006: a planned board on D+3 ──────────────────
  // Team A's morning DOs sit around SS2, PJ: Find a slot for an SS2 address says "x DOs within 10 km".
  const boardSlots = {
    aMorning: await createSlot({ date: D.d3, session: 'morning', team: teams.A }),
    aAfternoon: await createSlot({ date: D.d3, session: 'afternoon', team: teams.A }),
    bMorning: await createSlot({ date: D.d3, session: 'morning', team: teams.B }),
    cAfternoon: await createSlot({ date: D.d3, session: 'afternoon', team: teams.C }),
  };
  for (const [ref, place, slotKey, session, product] of [
    ['UAT-D3-01', 1, 'aMorning', 'morning', 'sofa'], ['UAT-D3-02', 3, 'aMorning', 'morning', 'fridge'],
    ['UAT-D3-03', 7, 'aMorning', 'morning', 'washer'], ['UAT-D3-04', 5, 'aAfternoon', 'afternoon', 'mattress'],
    ['UAT-D3-05', 25, 'aAfternoon', 'afternoon', 'dining'], ['UAT-D3-06', 9, 'bMorning', 'morning', 'fan'],
    ['UAT-D3-07', 12, 'bMorning', 'morning', 'tv'], ['UAT-D3-08', 13, 'cAfternoon', 'afternoon', 'fridge'],
    ['UAT-D3-09', 17, 'cAfternoon', 'afternoon', 'sofa'],
  ]) {
    const slot = boardSlots[slotKey];
    await createOrder({ ref, place, lines: [[product, 1]], date: D.d3, session, slot, note: 'Planned board (B1-ADM-005/006, B3-ADM-006)' });
  }

  // ── B1-ADM-004: WYY 5678 is in the workshop on D+4 and has two DOs ──────────
  const blockedSlot = await createSlot({ date: D.d4, session: 'morning', team: teams.B });
  await createOrder({ ref: 'UAT-FB-01', place: 10, lines: [['washer', 1]], date: D.d4, session: 'morning', slot: blockedSlot,
    note: 'Truck blocked: reschedule to a free lorry (B1-ADM-004)' });
  await createOrder({ ref: 'UAT-FB-02', place: 11, lines: [['sofa', 1]], date: D.d4, session: 'morning', slot: blockedSlot,
    note: 'Truck blocked: reschedule to a free lorry (B1-ADM-004)' });
  await prisma.resource_blockoffs.create({ data: {
    resource_type: 'truck', resource_id: trucks['WYY 5678'].id, sessions: ['morning', 'afternoon', 'evening'],
    start_date: new Date(`${D.d4}T00:00:00Z`), end_date: new Date(`${D.d4}T00:00:00Z`),
    reason: 'maintenance', note: 'Gearbox repair at the workshop (UAT)', created_by: staff.admin.id,
  }});

  // ── A1-ADM-003: remarks already parsed into a different address and contact ─
  const remarkPlace = PLACES[14];
  const remarkAddress = 'No. 3, Jalan 1/27A, Seksyen 1, Wangsa Maju';
  await createOrder({ ref: 'UAT-RM-01', place: 15, lines: [['sofa', 1], ['tv', 1]], date: D.d5, session: 'morning', order: {
    delivery_remarks: `Please deliver to my sister's house instead: ${remarkAddress}, 53300 Kuala Lumpur. `
      + 'Contact Puan Rohana 012-778 2233 before arrival. Lorry cannot enter the lane after 5pm.',
    remarks_delivery_address: remarkAddress,
    remarks_contact_name: 'Puan Rohana',
    remarks_contact_phone: '0127782233',
    remarks_driver_notes: 'Call before arrival. Lorry cannot enter the lane after 5pm.',
  }, note: 'Remarks parsed: correct the address or contact and Apply (A1-ADM-003)' });
  await cacheCoords([remarkAddress, remarkPlace.city, remarkPlace.postcode, remarkPlace.state].join(', '), 3.2040, 101.7360);
  // The pre-cached address an admin types into Find a slot (B1-ADM-001).
  await cacheCoords('20, Jalan SS 2/72, 47300 Petaling Jaya, Selangor', 3.1195, 101.6215);

  // ── Routes: B.2 sequences today's and D+3/D+4 trips (straight-line fallback) ─
  const toRoute = [razifSlot, sureshSlot, routeSlot, ...Object.values(boardSlots), blockedSlot];
  for (const slot of toRoute) {
    try {
      await optimizeScheduledSlot(slot.id, {
        warehouseAddress: WAREHOUSE.address, warehouseCoords: { lat: WAREHOUSE.lat, lon: WAREHOUSE.lon },
        reason: 'uat_seed',
      });
    } catch (error) {
      console.warn(`[seedUat] Route for slot ${slot.date} ${slot.start} not computed: ${error.message}`);
    }
  }
  // B.2 may reverse the stop order; print the loading order it settled on.
  const loadingOrder = async slot => (await prisma.orders.findMany({
    where: { time_slot_id: slot.id }, orderBy: { truck_loading_sequence: 'asc' },
    select: { odoo_order_ref: true, truck_loading_sequence: true },
  })).map(o => `#${o.truck_loading_sequence} ${o.odoo_order_ref}`).join(' → ');

  // ── Summary ─────────────────────────────────────────────────────────────────
  const serials = await prisma.order_products.findMany({
    where: { orders: { time_slot_id: { in: [razifSlot.id, sureshSlot.id] } } },
    select: { assigned_serials: true, odoo_product_name: true, orders: { select: { odoo_order_ref: true } } },
    orderBy: [{ orders: { odoo_order_ref: 'asc' } }, { id: 'asc' }],
  });
  const serialList = serials.map(s => `    ${s.orders.odoo_order_ref}  ${s.odoo_product_name}: ${s.assigned_serials.join(', ')}`).join('\n');

  console.log(`
=== UAT seed complete (${today}) ===

Logins (password ${PASSWORD}):
  Admin         admin@demo.tbm.local          (second admin for A6-ADM-002: dispatcher@demo.tbm.local)
  Driver        razif.driver@demo.tbm.local   Team A, WXX 1234, today afternoon
  Driver 2      suresh.driver@demo.tbm.local  Team B, WYY 5678, today evening
  Assistants    hafiz.assist@ / nurul.assist@ / daniel.driver@ / ahseng.assist@demo.tbm.local

Razif loading order:   ${await loadingOrder(razifSlot)}
Suresh loading order:  ${await loadingOrder(sureshSlot)}
Serials to scan:
${serialList}

Dates: today ${today} | tomorrow ${D.d1} (Plan) | busy ${D.d2} | board ${D.d3} | WYY 5678 blocked ${D.d4} | remarks DO ${D.d5}
Find a slot test address: 20, Jalan SS 2/72, 47300 Petaling Jaya, Selangor
`);
}

main()
  .catch(error => { console.error('[seedUat] Failed:', error); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
