import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickFloor } from '../../lib/chance.mjs';
import {
  MEGA_RAID,
  megaRaidOpensWith,
  teamSizeFor,
} from '../../lib/fight-kind.mjs';

describe('mega raid contract', () => {
  it('opens with startZone and the current 6-mon team', () => {
    assert.equal(MEGA_RAID.startMethod, 'startZone');
    assert.equal(MEGA_RAID.teamSize, 6);
    assert.equal(MEGA_RAID.usesCurrentTeam, true);
    assert.equal(MEGA_RAID.hasTargetLane, false);
    assert.equal(teamSizeFor('mega', {}), 6);
    assert.equal(teamSizeFor('mega', { WORLDBOSS: { TEAM: 6 } }), 6);
    assert.equal(megaRaidOpensWith('startZone', 6), true);
    assert.equal(megaRaidOpensWith('startRaid', 6), false);
    assert.equal(megaRaidOpensWith('startZone', 2), false);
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
