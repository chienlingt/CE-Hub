import {
  AUTO_TRUCK, assignPayload, dateTags, dayState, defaultDate, defaultSession, formatDay, monthGrid, monthLabel, monthsInView,
  requestedPick, selectionSummary, sessionStatus, truckHint, truckOptionLabel,
} from '../assignTimeslot';

const truck = (id, plate, extra = {}) => ({ id, plate_no: plate, driver_name: null, orders: 0, available: true, reason: null, slot_id: null, ...extra });
const session = (name, extra = {}) => ({
  session: name, start: '10:00', end: '13:00', booked: 0, left: 20, available: true, reason: null,
  auto: { slot_id: 's', truck_id: null, plate_no: null }, trucks: [truck('t1', 'WAA 1')], ...extra,
});
const day = (date, sessions) => ({ date, sessions });
const closedDay = (date) => day(date, ['morning', 'afternoon', 'evening'].map(n => session(n, { available: false, reason: 'no_trucks' })));
const openDay = (date) => day(date, ['morning', 'afternoon', 'evening'].map(n => session(n)));

test('formatDay reads date keys as calendar days', () => {
  expect(formatDay('2026-12-28')).toBe('Mon 28 Dec');
  expect(formatDay('2027-01-02', { withYear: true })).toBe('Sat 2 Jan 2027');
});

test('requestedPick needs a date and a known session', () => {
  expect(requestedPick({ requested_appointment_date: '2026-12-28', requested_appointment_session: 'morning' })).toEqual({ date: '2026-12-28', session: 'morning' });
  expect(requestedPick({ requested_appointment_date: '2026-12-28', requested_appointment_session: 'night' })).toBeNull();
  expect(requestedPick({})).toBeNull();
});

test('date tags: today or tomorrow, and requested', () => {
  const requested = { date: '2026-12-24', session: 'morning' };
  expect(dateTags('2026-12-22', { today: '2026-12-22', requested })).toEqual(['Today']);
  expect(dateTags('2026-12-23', { today: '2026-12-22', requested })).toEqual(['Tomorrow']);
  expect(dateTags('2026-12-24', { today: '2026-12-22', requested })).toEqual(['Requested']);
  expect(dateTags('2026-12-23', { today: '2026-12-22', requested: { date: '2026-12-23', session: 'evening' } })).toEqual(['Tomorrow', 'Requested']);
  expect(dateTags('2026-12-28', { today: '2026-12-22', requested })).toEqual([]);
});

test('day state: open with a good or low dot, or closed with one reason', () => {
  expect(dayState(openDay('2026-12-23'))).toEqual({ open: true, tone: 'good', reason: null });
  const low = day('2026-12-24', [session('morning', { left: 2 }), session('afternoon', { left: 1 }), session('evening', { available: false, reason: 'full', left: 0 })]);
  expect(dayState(low)).toEqual({ open: true, tone: 'low', reason: null });
  expect(dayState(day('d', [session('morning', { left: null })])).tone).toBe('good');
  expect(dayState(closedDay('2026-12-25'))).toEqual({ open: false, tone: null, reason: 'no trucks free' });
  const mixed = day('d', [session('morning', { available: false, reason: 'ended' }), session('evening', { available: false, reason: 'full' })]);
  expect(dayState(mixed).reason).toBe('nothing open');
  expect(dayState(undefined)).toEqual({ open: false, tone: null, reason: null });
});

test('months in view span the first to the last date, across a year end', () => {
  expect(monthsInView({ dates: [openDay('2026-12-23'), openDay('2027-01-05')] })).toEqual(['2026-12', '2027-01']);
  expect(monthsInView({ dates: [openDay('2026-12-23')] })).toEqual(['2026-12']);
  expect(monthsInView({ dates: [] })).toEqual([]);
  expect(monthLabel('2027-01')).toBe('January 2027');
});

test('month grid shows only the weeks the month touches', () => {
  const dec = monthGrid('2026-12');
  expect(dec[0]).toBe('2026-11-30');
  expect(dec).toHaveLength(35);
  expect(dec.at(-1)).toBe('2027-01-03');
  expect(monthGrid('2027-01')).toHaveLength(35);
  const feb = monthGrid('2027-02');
  expect(feb[0]).toBe('2027-02-01');
  expect(feb).toHaveLength(28);
  expect(monthGrid('2026-08')).toHaveLength(42);
});

test('opens on the requested date when it has an open session, else the first open date', () => {
  const view = { dates: [closedDay('2026-12-22'), openDay('2026-12-23'), closedDay('2026-12-24'), openDay('2026-12-25')] };
  expect(defaultDate(view, { date: '2026-12-25', session: 'morning' })).toBe('2026-12-25');
  expect(defaultDate(view, { date: '2026-12-24', session: 'morning' })).toBe('2026-12-23');
  expect(defaultDate(view, null)).toBe('2026-12-23');
  expect(defaultDate({ dates: [closedDay('2026-12-22')] }, null)).toBe('2026-12-22');
  expect(defaultDate({ dates: [] }, null)).toBeNull();
});

test('preselects the requested session only on its date and only when open', () => {
  const d = day('2026-12-24', [session('morning', { available: false, reason: 'full' }), session('evening')]);
  expect(defaultSession(d, { date: '2026-12-24', session: 'evening' })).toBe('evening');
  expect(defaultSession(d, { date: '2026-12-24', session: 'morning' })).toBeNull();
  expect(defaultSession(d, { date: '2026-12-25', session: 'evening' })).toBeNull();
});

test('session status: spots left, low, open with no cap, or the reason', () => {
  expect(sessionStatus(session('morning', { left: 12 }))).toEqual({ text: '12 spots left', tone: 'good' });
  expect(sessionStatus(session('morning', { left: 1 }))).toEqual({ text: '1 spot left', tone: 'low' });
  expect(sessionStatus(session('morning', { left: null }))).toEqual({ text: 'Open', tone: 'good' });
  expect(sessionStatus(session('morning', { available: false, reason: 'full' })).text).toBe('Full');
  expect(sessionStatus(session('morning', { available: false, reason: 'no_trucks' })).text).toBe('No trucks free');
});

test('truck options show plate, driver and load or why it is off', () => {
  expect(truckOptionLabel(truck('t', 'WAA 1', { driver_name: 'Ali', orders: 2 }))).toBe('WAA 1 · Ali · 2 orders this session');
  expect(truckOptionLabel(truck('t', 'WAA 1', { orders: 1 }))).toBe('WAA 1 · 1 order this session');
  expect(truckOptionLabel(truck('t', 'WAA 1'))).toBe('WAA 1 · no orders yet');
  expect(truckOptionLabel(truck('t', 'WAA 1', { available: false, reason: 'maintenance' }))).toBe('WAA 1 · off · maintenance');
  expect(truckOptionLabel(truck('t', 'WAA 1', { available: false, reason: 'departed' }))).toBe('WAA 1 · already left');
});

test('truck hint follows the session and the choice', () => {
  expect(truckHint(null, AUTO_TRUCK)).toMatch(/Pick a session first/);
  expect(truckHint(session('morning'), AUTO_TRUCK)).toBe('A free truck is picked when you assign.');
  expect(truckHint(session('morning', { auto: { slot_id: 's', truck_id: 't1', plate_no: 'WAA 1' } }), AUTO_TRUCK)).toMatch(/Will go to WAA 1/);
  expect(truckHint(session('morning'), 't1')).toMatch(/You chose WAA 1/);
});

test('footer summary and payload', () => {
  const s = session('morning', { auto: { slot_id: 's', truck_id: 't1', plate_no: 'WAA 1' } });
  expect(selectionSummary('2026-12-28', s, AUTO_TRUCK)).toBe('Mon 28 Dec · Morning · WAA 1 (auto)');
  expect(selectionSummary('2026-12-28', session('morning'), AUTO_TRUCK)).toBe('Mon 28 Dec · Morning · truck auto');
  expect(selectionSummary('2026-12-28', s, 't1')).toBe('Mon 28 Dec · Morning · WAA 1');
  expect(selectionSummary('2026-12-28', null, AUTO_TRUCK)).toBe('Pick a date and session');
  expect(assignPayload('2026-12-28', 'morning', AUTO_TRUCK)).toEqual({ date: '2026-12-28', session: 'morning', truck_id: null });
  expect(assignPayload('2026-12-28', 'morning', 't1')).toEqual({ date: '2026-12-28', session: 'morning', truck_id: 't1' });
});
