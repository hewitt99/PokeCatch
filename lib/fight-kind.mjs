/** Mega raid (超级团体战) contract — keep in sync with team.js / sim.js. */

export const MEGA_RAID = {
  kind: 'mega',
  startMethod: 'startZone',
  teamSize: 6,
  usesCurrentTeam: true,
  hasTargetLane: false,
};

export function teamSizeFor(kind, config = {}) {
  if (kind === 'raid') return config.RAID?.MINE || 2;
  if (kind === 'wb' || kind === 'mega') {
    return config.WORLDBOSS?.TEAM || config.TEAM_SIZE || 6;
  }
  return config.TEAM_SIZE || 6;
}

export function megaRaidOpensWith(method, teamLen) {
  return method === MEGA_RAID.startMethod && teamLen === MEGA_RAID.teamSize;
}
