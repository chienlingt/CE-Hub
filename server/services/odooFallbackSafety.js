const DAY = 86400000;
const { APPOINTMENT_SESSIONS } = require('./odooAppointmentSessions');
function error(code, message, statusCode = 409) { return Object.assign(new Error(message), { code, statusCode, status: statusCode }); }
const malaysiaDate = (now = new Date()) => new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10);
// Time of day (Malaysia time) the daily fallback runs. Default 17:00 (5 PM). To test at another time set
// ODOO_FALLBACK_TIME=HH:MM (e.g. 11:40); ODOO_FALLBACK_HOUR=12 still works for a whole hour.
function fallbackTime(env = process.env) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(env.ODOO_FALLBACK_TIME ?? '').trim());
  if (match && Number(match[1]) <= 23 && Number(match[2]) <= 59) return { hour: Number(match[1]), minute: Number(match[2]) };
  const hour = Number(env.ODOO_FALLBACK_HOUR ?? 17);
  return { hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 17, minute: 0 };
}
const fallbackClock = ({ hour, minute }) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
function latestSchedule(now = new Date()) {
  let day = malaysiaDate(now);
  let scheduled = new Date(`${day}T${fallbackClock(fallbackTime())}+08:00`);
  if (scheduled > now) { scheduled = new Date(scheduled.getTime() - DAY); day = malaysiaDate(scheduled); }
  return { scheduled, date: malaysiaDate(new Date(scheduled.getTime() + DAY)) };
}
function deadline(row) { return new Date(row.report?.deadline_at || new Date(row.created_at).getTime() + DAY); }
function assertDeadline(row, now = new Date()) {
  if (!Number.isFinite(deadline(row).getTime()) || now >= deadline(row)) throw error('RECOVERY_DEADLINE_EXPIRED', 'The original 24-hour recovery deadline has expired or is invalid; operational review is required.');
  if (row.target_date < malaysiaDate(now)) throw error('APPOINTMENT_DATE_EXPIRED', 'The original delivery date has passed; operational review is required.');
}
function appointmentMetadata(detail, targetDate, policy, now = new Date()) {
  const values = detail.fallback_appointment;
  // No preferred time in Odoo means no session. The DO is still imported, and an admin chooses the session by giving it a
  // timeslot. A value that is present but not in the mapping is still refused.
  const noSession = !values?.session;
  const session = noSession ? null : policy.sessionValues[values.session];
  // Same string Odoo builds for its own request (GCA-APPT-{picking id}-{picking name}), so a later Send to CE Hub
  // from Odoo is recognised as a retry of this request instead of a conflicting second one.
  const reference = typeof values?.reference === 'string' && values.reference.trim() ? values.reference : `GCA-APPT-${detail.id}-${detail.name}`;
  if ((!noSession && !APPOINTMENT_SESSIONS[session]) || typeof reference !== 'string' || !reference.trim() || reference.length > 100) {
    throw error('INVALID_FALLBACK_APPOINTMENT', 'Odoo preferred session is missing or invalid, or the appointment reference is too long. Correct the DO or approved mapping.', 400);
  }
  let date;
  if (policy.dateType === 'date') date = values?.date;
  else {
    const raw = values?.date;
    const iso = typeof raw === 'string' ? raw.replace(' ', 'T') : '';
    const instant = new Date(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`);
    if (Number.isFinite(instant.getTime())) date = malaysiaDate(instant);
  }
  if (date !== targetDate) throw error('APPOINTMENT_DATE_MISMATCH', 'Odoo appointment does not match the original target delivery date.', 400);
  const start = session ? new Date(`${date}T${APPOINTMENT_SESSIONS[session][0]}:00+08:00`) : null;
  if (start && now >= start) throw error('APPOINTMENT_WINDOW_EXPIRED', 'Appointment session has started or expired. Do not silently schedule late work.');
  // Imported as a pending REQUEST with the preferred date (and session, when Odoo has one). The booking is confirmed only when a CE Hub admin
  // approves the slot (POST /orders/:id/approve), which is what writes the confirmed date back to Odoo.
  return { appointment_status: 'requested', appointment_request_ref: reference.trim(),
    requested_appointment_date: date, requested_appointment_session: session,
    preferred_timeslot: start,
    appointment_requirements: { source: 'odoo_fallback', preferred_date: date, preferred_session: session, source_appointment_reference: reference.trim() } };
}
module.exports = { fallbackTime, fallbackClock, DAY, error, malaysiaDate, latestSchedule, deadline, assertDeadline, appointmentMetadata };
