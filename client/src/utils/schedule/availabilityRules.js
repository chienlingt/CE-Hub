// B.1 responsibility: "Check team and truck availability".
//
// Two sources of unavailability:
//   1. Weekly off days — employees.off_day, per staff member (e.g. "Wednesday").
//      A delivery team is off the road on its driver's off day; an assistant's
//      off day only leaves it short-staffed (teamShortStaffOn). trucks.off_day
//      is no longer read.
//   2. Block-offs — public holidays, leave, MC, events and maintenance, set
//      under Information › Fleet Availability and stored in resource_blockoffs
//      (GET /api/scheduler/blockoffs). The gateway puts them on config.blockoffs.
//      A row can cover the whole fleet, a truck type, one truck, one team or one
//      staff member (leave/MC: a team is out when its driver, or every
//      installer, is), for one or more sessions; matching is shared with
//      utils/fleet/fleetRules.js.

import { truckBlock, teamBlock, teamShortStaff, teamMembersOut, memberOut, reasonLabel } from '../fleet/fleetRules';

const REASON_LABELS = {
  public_holiday: 'Public holiday', leave: 'Leave', mc: 'MC', event: 'Event', maintenance: 'Maintenance', other: 'Blocked',
  off_day: 'Off day',
};

/**
 * Block-off covering this truck or team on this date, if any.
 * With `session` (morning | afternoon | evening) a row blocking that session
 * counts; without it only a full-day row does. `tone` lets a truck match
 * truck-type rows.
 */
export function blockoffFor(resourceType, resourceId, dateKey, blockoffs = [], { tone = null, session } = {}) {
  if (!Array.isArray(blockoffs) || !resourceId) return null;
  if (resourceType === 'truck') return truckBlock({ id: resourceId, tone }, dateKey, session, blockoffs);
  if (resourceType === 'team') return teamBlock(resourceId, dateKey, session, blockoffs);
  return null;
}

function blockoffReason(b) {
  const label = REASON_LABELS[b.reason] ?? 'Blocked';
  return b.note ? `${label}: ${b.note}` : label;
}

/**
 * @returns {{available: boolean, reason: string|null}}
 */
export function truckAvailableOn(truck, dateKey, config = {}, session) {
  if (!truck) return { available: true, reason: null };

  const blocked = blockoffFor('truck', truck.id, dateKey, config.blockoffs, { tone: truck.tone ?? null, session });
  if (blocked) return { available: false, reason: blockoffReason(blocked) };
  return { available: true, reason: null };
}

/** "Driver Zaidi", or the role alone when the name is unknown. */
const staffLabel = staff => [staff.role && staff.role !== 'Member' ? staff.role : null, staff.name].filter(Boolean).join(' ') || 'Staff';

/** [{ member, row }] → "Off day (Driver Afizi, Assistant Fendy) · MC (Helper Ali)", one group per reason. */
function crewOutReason(out) {
  const groups = new Map();
  out.forEach(({ member, row }) => {
    const label = blockoffReason({ ...row, note: null });
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(staffLabel(member));
  });
  return [...groups.entries()].map(([label, names]) => `${label} (${names.join(', ')})`).join(' · ');
}

/**
 * Dated MC/leave comes from block-offs and the weekly off day from each
 * member's offDay; `available_flag` is the standing switch.
 * @returns {{available: boolean, reason: string|null}}
 */
export function teamAvailableOn(team, dateKey, config = {}, session) {
  if (!team) return { available: true, reason: null };

  const rows = config.blockoffs ?? [];
  const blocked = team.id ? teamBlock(team, dateKey, session, rows) : null;
  if (blocked?.staff) {
    // Name everyone on the crew who is out, not just the one who took the team
    // out: "Off day (Driver Afizi, Assistant Fendy) · MC (Helper Ali)".
    return { available: false, reason: crewOutReason(teamMembersOut(team, dateKey, session, rows)) };
  }
  if (blocked) return { available: false, reason: blockoffReason(blocked) };
  if (team.availableFlag === false) {
    return { available: false, reason: 'Marked unavailable' };
  }
  return { available: true, reason: null };
}

/**
 * Crew out on dateKey (leave, MC, weekly off day) while the team still runs:
 * [{ id, name, role, reason, label }], label like "Off day" or "MC".
 */
export function teamShortStaffOn(team, dateKey, config = {}, session) {
  if (!team?.id) return [];
  return teamShortStaff(team, dateKey, session, config.blockoffs ?? [])
    .map(({ member, row }) => ({ id: member.id, name: member.name, role: member.role, reason: row.reason, label: reasonLabel(row.reason) }));
}

/** Why one staff member ({ id, offDay }) is out on dateKey: "Off day", "MC", "Leave" — or null. */
export function staffOutLabel(employee, dateKey, config = {}, session) {
  const row = memberOut(employee, dateKey, session, config.blockoffs ?? []);
  return row ? reasonLabel(row.reason) : null;
}
