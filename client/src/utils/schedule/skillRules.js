// B.1 responsibility: "Check installation, crew, and skill requirements".
//
// There is no separate installer: any driver can install, but large items are
// better handled by a skilled one (employees.skilled_flag, Information >
// Employee). Which items need one is set on Information > Item. Same rule as
// server/services/crewSpec.js: a team is skilled when its driver or assistant is
// skilled and working. A mismatch is a warning, never a block.

import { orderServiceMinutes } from './serviceDuration';
import { staffOutLabel } from './availabilityRules';

/**
 * Does this order need a skilled driver? A line's own setting from Information >
 * Item wins; without one, the linked product's flag is used.
 */
export function requiresInstaller(order, productsById = {}) {
  const items = Array.isArray(order?.items) ? order.items : [];
  return items.some(item => item.skilledRequired
    ?? orderServiceMinutes({ items: [item] }, productsById).requiresInstaller);
}

/** Members of a team, resolved through the team's memberIds. */
export function teamMembers(team, employeesById = {}) {
  const ids = Array.isArray(team?.memberIds) ? team.memberIds : [];
  return ids.map(id => employeesById[id]).filter(Boolean);
}

/**
 * Is the team's driver or assistant skilled? With a dateKey, someone on leave,
 * MC or their off day that day (and session) does not count.
 */
export function teamHasSkilledDriver(team, employeesById = {}, { dateKey = null, session, config = {} } = {}) {
  return [team?.primaryDriverId, team?.assistantDriverId]
    .map(id => employeesById[id])
    .some(e => e?.skilled && !(dateKey && staffOutLabel(e, dateKey, config, session)));
}

/**
 * Can this crew serve this order?
 * @returns {{ok: boolean, reason: 'NO_SKILLED_DRIVER'|null}}
 */
export function teamCanServe(team, order, { productsById = {}, employeesById = {}, ...when } = {}) {
  if (!team) return { ok: true, reason: null };   // unassigned crew is a separate issue
  if (!requiresInstaller(order, productsById)) return { ok: true, reason: null };
  return teamHasSkilledDriver(team, employeesById, when)
    ? { ok: true, reason: null }
    : { ok: false, reason: 'NO_SKILLED_DRIVER' };
}

/** Summary for the crew line on a slot header. */
export function teamCapabilitySummary(team, employeesById = {}) {
  const members = teamMembers(team, employeesById);
  return {
    memberCount: members.length,
    names: members.map(m => m?.name).filter(Boolean),
  };
}
