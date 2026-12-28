// server/services/crewSpec.js
//
// Which delivery crews can work a date + session, and whether they carry a
// skilled driver. Pure: shared by the planning run (planningSpec.js) and the
// slot recommender (slotRecommendSpec.js).
//
// Decided 2026-12-28: there is no separate installer. Any driver can install;
// large items are better handled by a skilled one (employees.skilled_flag, set
// on Information > Employee). A team is skilled when its driver or assistant is
// skilled and works that session. It is a preference, never a hard rule: with
// no skilled team free the DO still goes out, with a warning.
// Each delivery team keeps its own truck (teams.truck_id).

const { truckBlock, teamBlock, memberOut } = require('./fleetAvailabilitySpec');

const SKILL_ROLES = new Set(['Driver', 'Assistant']);

/**
 * Crew status for one session.
 * @param {object} team  loadTeams() shape: { id, kind, available_flag, truck, members: [{ id, role, skilled }] }
 * @returns {{ usable: boolean, has_skilled: boolean, reason: string|null }}
 *   reason: TEAM_INACTIVE | NO_TRUCK | TEAM_BLOCKED | TRUCK_BLOCKED
 */
function crewStatus(team, dateKey, session, blockoffs = []) {
  if (team.available_flag === false) return { usable: false, has_skilled: false, reason: 'TEAM_INACTIVE' };
  if (!team.truck) return { usable: false, has_skilled: false, reason: 'NO_TRUCK' };
  if (teamBlock(team, dateKey, session, blockoffs)) return { usable: false, has_skilled: false, reason: 'TEAM_BLOCKED' };
  if (truckBlock(team.truck, dateKey, session, blockoffs)) return { usable: false, has_skilled: false, reason: 'TRUCK_BLOCKED' };
  const hasSkilled = (team.members ?? []).some(m => m.skilled && SKILL_ROLES.has(m.role)
    && !memberOut(m, dateKey, session, blockoffs));
  return { usable: true, has_skilled: hasSkilled, reason: null };
}

/** Delivery teams usable in this session, each with has_skilled. */
function crewsForSession(teams, dateKey, session, blockoffs = []) {
  return teams
    .filter(t => t.kind !== 'installer')
    .map(t => ({ team: t, ...crewStatus(t, dateKey, session, blockoffs) }))
    .filter(c => c.usable)
    .map(({ team, has_skilled }) => ({ ...team, has_skilled }));
}

module.exports = { crewStatus, crewsForSession };
