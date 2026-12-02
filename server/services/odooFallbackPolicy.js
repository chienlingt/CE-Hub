// No scheduled-date-only fallback: GCA/TBM must approve the rule (preferred date = target day, confirmed date empty).
const fieldName = value => typeof value === 'string' && /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(value);
const policyError = message => Object.assign(new Error(message), { code: 'FALLBACK_POLICY_NOT_CONFIGURED' });

function validateDate(date) {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw policyError('Fallback date must be a valid YYYY-MM-DD date.');
  return date;
}

function tomorrowMalaysia(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now.getTime() + 86400000));
}

function loadFallbackPolicy(env = process.env) {
  if (env.ODOO_FALLBACK_POLICY_APPROVED !== 'true') throw policyError('5 PM fallback is blocked until GCA/TBM eligibility mapping is approved and configured.');
  // The rule: a DO whose PREFERRED date is the target day and whose CONFIRMED date is still empty, i.e. CE Hub has not
  // confirmed a booking for it (the safety net for DOs that never reached CE Hub). Nothing here is a "confirmed" status.
  const dateField = env.ODOO_FALLBACK_DATE_FIELD;                         // preferred date, e.g. preferred_date
  const dateType = env.ODOO_FALLBACK_DATE_TYPE;
  const confirmedDateField = env.ODOO_FALLBACK_CONFIRMED_DATE_FIELD;      // must be empty, e.g. x_confirmed_date
  const sessionField = env.ODOO_FALLBACK_SESSION_FIELD;                   // preferred session
  const referenceField = env.ODOO_FALLBACK_APPOINTMENT_REFERENCE_FIELD || null;   // optional: CE Hub computes it when unset
  const cancelledField = env.ODOO_ORDER_CANCELLED_FIELD || null;          // DOs cancelled through CE Hub are left out
  const directField = value => typeof value === 'string' && /^[A-Za-z_]\w*$/.test(value);
  if (![dateField, sessionField, confirmedDateField].every(directField) || (referenceField && !directField(referenceField))) throw policyError('GCA must confirm the direct preferred date, preferred session and confirmed date fields for fallback imports.');
  if (cancelledField && !directField(cancelledField)) throw policyError('ODOO_ORDER_CANCELLED_FIELD must be a direct stock.picking field name.');
  if (!fieldName(dateField) || !['date', 'datetime'].includes(dateType)) throw policyError('Configure the approved fallback preferred-date field and date type.');
  let extraDomain;
  try {
    extraDomain = JSON.parse(env.ODOO_FALLBACK_EXTRA_DOMAIN || '[]');
  } catch { throw policyError('Fallback eligibility domain must be valid JSON.'); }
  if (!Array.isArray(extraDomain) || extraDomain.some(term => !['|', '&', '!'].includes(term) && !(Array.isArray(term) && term.length === 3 && fieldName(term[0]) && typeof term[1] === 'string'))) throw policyError('Invalid extra fallback eligibility domain.');
  const pageSize = Number(env.ODOO_FALLBACK_PAGE_SIZE || 200);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw policyError('Fallback page size must be between 1 and 1000.');
  let sessionValues;
  try { sessionValues = JSON.parse(env.ODOO_FALLBACK_SESSION_VALUES || '{"morning":"morning","afternoon":"afternoon","evening":"evening"}'); }
  catch { throw policyError('Fallback session mapping must be valid JSON.'); }
  if (!sessionValues || typeof sessionValues !== 'object' || Array.isArray(sessionValues) || !Object.keys(sessionValues).length
    || Object.values(sessionValues).some(value => !['morning', 'afternoon', 'evening'].includes(value))) throw policyError('Invalid fallback session mapping.');
  return { dateField, dateType, confirmedDateField, cancelledField, extraDomain, pageSize, sessionField, referenceField, sessionValues };
}

function fallbackDomain(date, policy) {
  validateDate(date);
  const dates = policy.dateType === 'date' ? [[policy.dateField, '=', date]] : [
    [policy.dateField, '>=', new Date(`${date}T00:00:00+08:00`).toISOString().replace('T', ' ').slice(0, 19)],
    [policy.dateField, '<', new Date(new Date(`${date}T00:00:00+08:00`).getTime() + 86400000).toISOString().replace('T', ' ').slice(0, 19)],
  ];
  return [['picking_type_code', '=', 'outgoing'], ['state', 'not in', ['done', 'cancel']],
    [policy.confirmedDateField, '=', false],
    ...(policy.cancelledField ? [[policy.cancelledField, '!=', true]] : []),
    ...dates, ...policy.extraDomain];
}

module.exports = { loadFallbackPolicy, fallbackDomain, validateDate, tomorrowMalaysia };
