// client/src/utils/assignTimeslot.js
//
// Labels and choices for Manage Orders › Assign to Timeslot. Reads the body of
// GET /api/time-slots/assignable (server/services/assignableSlotsSpec.js):
//   { today, cap, dates: [{ date, sessions: [{ session, start, end, booked, left,
//     available, reason, auto: { slot_id, truck_id, plate_no }, trucks: [...] }] }] }

export const AUTO_TRUCK = 'auto';

export const SESSION_LABELS = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' };

const SESSION_REASON = {
  ended: 'Ended',
  closed: 'Closed',
  no_trucks: 'No trucks free',
  full: 'Full',
};

const TRUCK_REASON = {
  departed: 'already left',
  public_holiday: 'off · public holiday',
  event: 'off · event',
  leave: 'off · leave',
  mc: 'off · MC',
  maintenance: 'off · maintenance',
  off_day: 'off day',
  other: 'off',
  blocked: 'off',
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const isDateKey = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '');

function addDays(dateKey, days) {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 'Wed 23 Dec' (withYear: 'Wed 23 Dec 2026'). Date keys are KL calendar days. */
export function formatDay(dateKey, { withYear = false } = {}) {
  if (!isDateKey(dateKey)) return dateKey || '';
  const d = new Date(`${dateKey}T00:00:00Z`);
  const base = `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return withYear ? `${base} ${d.getUTCFullYear()}` : base;
}

export const sessionLabel = (session) => SESSION_LABELS[session] || session || '';

/** The order's Odoo request as { date, session } when both are usable, else null. */
export function requestedPick(order) {
  const date = order?.requested_appointment_date;
  const session = order?.requested_appointment_session;
  if (!isDateKey(date) || !SESSION_LABELS[session]) return null;
  return { date, session };
}

const hasOpenSession = (day) => day.sessions.some(s => s.available);

const DAY_REASON = {
  ended: 'ended',
  closed: 'closed',
  no_trucks: 'no trucks free',
  full: 'full',
};
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Tags after a date: Today / Tomorrow, Requested. */
export function dateTags(dateKey, { today, requested } = {}) {
  const tags = [];
  if (dateKey === today) tags.push('Today');
  else if (today && dateKey === addDays(today, 1)) tags.push('Tomorrow');
  if (requested && dateKey === requested.date) tags.push('Requested');
  return tags;
}

/**
 * How a calendar day looks: open (pickable), tone of its dot (good, or low when
 * 3 or fewer spots are left across its open sessions) and, when closed, why.
 * A date outside the dates listed is { open: false, reason: null }.
 */
export function dayState(day) {
  if (!day) return { open: false, tone: null, reason: null };
  const open = day.sessions.filter(s => s.available);
  if (!open.length) {
    const reasons = [...new Set(day.sessions.map(s => s.reason))];
    return { open: false, tone: null, reason: reasons.length === 1 ? (DAY_REASON[reasons[0]] || 'unavailable') : 'nothing open' };
  }
  const capped = open.every(s => s.left !== null && s.left !== undefined);
  const left = open.reduce((sum, s) => sum + (s.left ?? 0), 0);
  return { open: true, tone: capped && left <= 3 ? 'low' : 'good', reason: null };
}

/** 'December 2026' for 'YYYY-MM'. */
export function monthLabel(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

/** 'YYYY-MM' of every month from the first to the last date listed. */
export function monthsInView(view) {
  const dates = view?.dates || [];
  if (!dates.length) return [];
  const months = [];
  let [y, m] = dates[0].date.split('-').map(Number);
  const last = dates[dates.length - 1].date.slice(0, 7);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    months.push(key);
    if (key >= last) break;
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return months;
}

/**
 * Date keys of only the Monday-first weeks a month touches: 4 or 5 weeks, or 6
 * when a 30/31-day month starts late in the week (e.g. August 2026).
 */
export function monthGrid(monthKey) {
  const first = new Date(`${monthKey}-01T00:00:00Z`);
  const lead = (first.getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const start = addDays(`${monthKey}-01`, -lead);
  return Array.from({ length: Math.ceil((lead + daysInMonth) / 7) * 7 }, (_, i) => addDays(start, i));
}

/**
 * Date the picker opens on: the requested date when it still has an open
 * session, else the first date with one, else the first date listed.
 */
export function defaultDate(view, requested) {
  const dates = view?.dates || [];
  const req = requested && dates.find(d => d.date === requested.date);
  if (req && hasOpenSession(req)) return req.date;
  return (dates.find(hasOpenSession) || dates[0])?.date ?? null;
}

/** Session the picker preselects on `date`: the requested one when it is open. */
export function defaultSession(day, requested) {
  if (!day || !requested || requested.date !== day.date) return null;
  const s = day.sessions.find(x => x.session === requested.session);
  return s?.available ? s.session : null;
}

/** Line under a session card's time: spots left, or why it is unavailable. */
export function sessionStatus(session) {
  if (!session.available) return { text: SESSION_REASON[session.reason] || 'Unavailable', tone: 'muted' };
  if (session.left === null || session.left === undefined) return { text: 'Open', tone: 'good' };
  return { text: `${session.left} ${session.left === 1 ? 'spot' : 'spots'} left`, tone: session.left <= 3 ? 'low' : 'good' };
}

/** Option text for one truck in the truck dropdown. */
export function truckOptionLabel(truck) {
  const parts = [truck.plate_no];
  if (truck.driver_name) parts.push(truck.driver_name);
  if (!truck.available) parts.push(TRUCK_REASON[truck.reason] || 'off');
  else if (!truck.orders) parts.push('no orders yet');
  else parts.push(`${truck.orders} ${truck.orders === 1 ? 'order' : 'orders'} this session`);
  return parts.join(' · ');
}

/** Hint under the truck dropdown. */
export function truckHint(session, truckValue) {
  if (!session) return 'Pick a session first. The truck is assigned automatically unless you choose one.';
  if (truckValue && truckValue !== AUTO_TRUCK) {
    const truck = session.trucks.find(t => t.id === truckValue);
    return truck ? `You chose ${truck.plate_no}. Switch back to automatic at any time.` : '';
  }
  return session.auto?.plate_no
    ? `Will go to ${session.auto.plate_no}, the least busy truck in this session.`
    : 'A free truck is picked when you assign.';
}

/** Footer line: what Assign will do. */
export function selectionSummary(dateKey, session, truckValue) {
  if (!dateKey || !session) return 'Pick a date and session';
  const parts = [formatDay(dateKey), sessionLabel(session.session)];
  if (truckValue && truckValue !== AUTO_TRUCK) {
    parts.push(session.trucks.find(t => t.id === truckValue)?.plate_no || 'chosen truck');
  } else {
    parts.push(session.auto?.plate_no ? `${session.auto.plate_no} (auto)` : 'truck auto');
  }
  return parts.join(' · ');
}

/** PATCH /api/orders/:id body for a pick. */
export function assignPayload(dateKey, sessionKey, truckValue) {
  return { date: dateKey, session: sessionKey, truck_id: truckValue && truckValue !== AUTO_TRUCK ? truckValue : null };
}
