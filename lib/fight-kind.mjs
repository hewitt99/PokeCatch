/** Fight-kind contracts — keep in sync with team.js / sim.js / candy-run.js. */

/** Weather-window mega chapters (超级团体战 / MegaChapters). */
export const MEGA_RAID = {
  kind: 'mega',
  startMethod: 'startZone',
  teamSize: 6,
  usesCurrentTeam: true,
  hasTargetLane: true,
};

/**
 * Tuesday Legendary Mega Raid (传说超级团体战 / a.MegaRaid).
 * Uses zone: event team + elite rules — not the weather mega path.
 */
export const LEG_MEGA_RAID = {
  kind: 'legmega',
  startMethod: 'startZone',
  teamSize: 6,
  eventTeamKeyPrefix: 'zone:',
  usesCurrentTeam: false,
  hasTargetLane: true,
};

/** Candy Factory (Fabrique de Bonbons) — tower-family daily run. */
export const CANDY_FACTORY = {
  kind: 'candy',
  startMethod: 'startTower',
  teamSize: 6,
  eventTeamKey: 'candy',
  usesCurrentTeam: false,
  hasTargetLane: false,
};

export function teamSizeFor(kind, config = {}) {
  if (kind === 'raid') return config.RAID?.MINE || 2;
  if (kind === 'wb' || kind === 'mega') {
    return config.WORLDBOSS?.TEAM || config.TEAM_SIZE || 6;
  }
  if (kind === 'candy') {
    return config.CANDY_RUN?.TEAM || CANDY_FACTORY.teamSize;
  }
  if (kind === 'legmega') {
    return config.TEAM_SIZE || LEG_MEGA_RAID.teamSize;
  }
  return config.TEAM_SIZE || 6;
}

export function megaRaidOpensWith(method, teamLen) {
  return method === MEGA_RAID.startMethod && teamLen === MEGA_RAID.teamSize;
}

export function legMegaRaidOpensWith(method, teamLen) {
  return (
    method === LEG_MEGA_RAID.startMethod && teamLen === LEG_MEGA_RAID.teamSize
  );
}

export function candyFactoryOpensWith(method, teamLen) {
  return (
    method === CANDY_FACTORY.startMethod && teamLen === CANDY_FACTORY.teamSize
  );
}
