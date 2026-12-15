import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickFloor } from '../../lib/chance.mjs';
import {
  CANDY_FACTORY,
  LEG_MEGA_RAID,
  MEGA_RAID,
  candyFactoryOpensWith,
  legMegaRaidOpensWith,
  megaRaidOpensWith,
  teamSizeFor,
} from '../../lib/fight-kind.mjs';

describe('mega raid contract', () => {
  it('opens with startZone and the current 6-mon team', () => {
    assert.equal(MEGA_RAID.startMethod, 'startZone');
    assert.equal(MEGA_RAID.teamSize, 6);
    assert.equal(MEGA_RAID.usesCurrentTeam, true);
    assert.equal(MEGA_RAID.hasTargetLane, true);
    assert.equal(teamSizeFor('mega', {}), 6);
    assert.equal(teamSizeFor('mega', { WORLDBOSS: { TEAM: 6 } }), 6);
    assert.equal(megaRaidOpensWith('startZone', 6), true);
    assert.equal(megaRaidOpensWith('startRaid', 6), false);
    assert.equal(megaRaidOpensWith('startZone', 2), false);
  });
});

describe('tuesday legend mega raid contract', () => {
  it('opens with startZone and a 6-mon zone event team', () => {
    assert.equal(LEG_MEGA_RAID.kind, 'legmega');
    assert.equal(LEG_MEGA_RAID.startMethod, 'startZone');
    assert.equal(LEG_MEGA_RAID.teamSize, 6);
    assert.equal(LEG_MEGA_RAID.eventTeamKeyPrefix, 'zone:');
    assert.equal(LEG_MEGA_RAID.usesCurrentTeam, false);
    assert.equal(LEG_MEGA_RAID.hasTargetLane, true);
    assert.equal(teamSizeFor('legmega', {}), 6);
    assert.equal(teamSizeFor('legmega', { TEAM_SIZE: 6 }), 6);
    assert.equal(legMegaRaidOpensWith('startZone', 6), true);
    assert.equal(legMegaRaidOpensWith('startRaid', 6), false);
    assert.equal(legMegaRaidOpensWith('startZone', 2), false);
  });
});

describe('candy factory contract', () => {
  it('opens with startTower and a 6-mon event team', () => {
    assert.equal(CANDY_FACTORY.startMethod, 'startTower');
    assert.equal(CANDY_FACTORY.teamSize, 6);
    assert.equal(CANDY_FACTORY.eventTeamKey, 'candy');
    assert.equal(CANDY_FACTORY.hasTargetLane, false);
    assert.equal(teamSizeFor('candy', {}), 6);
    assert.equal(teamSizeFor('candy', { CANDY_RUN: { TEAM: 6 } }), 6);
    assert.equal(candyFactoryOpensWith('startTower', 6), true);
    assert.equal(candyFactoryOpensWith('startZone', 6), false);
    assert.equal(candyFactoryOpensWith('startTower', 3), false);
  });
});

describe('target search floor', () => {
  it('keeps the current-team result when it beats search', () => {
    const search = { wins: 40, steps: 100, prog: 1 };
    const live = { wins: 51, steps: 90, prog: 1 };
    assert.equal(pickFloor(search, live), live);
  });

  it('keeps search when current team is weaker', () => {
    const search = { wins: 51, steps: 90, prog: 1 };
    const live = { wins: 40, steps: 80, prog: 1 };
    assert.equal(pickFloor(search, live), search);
  });

  it('keeps a faster current team at the same win count', () => {
    const search = { wins: 60, steps: 100, prog: 1 };
    const live = { wins: 60, steps: 90, prog: 1 };
    assert.equal(pickFloor(search, live, 0.97), live);
  });
});
