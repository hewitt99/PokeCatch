import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/chance.js';
import '../src/team.js';
import '../src/recommend.js';

function stubGame({ winnerId, winAtRank = 0 } = {}) {
  const mons = [
    { uid: 'box1', id: 1, rank: 0, level: 50, shiny: false },
    { uid: 'box2', id: 2, rank: 2, level: 80, shiny: false },
  ];
  const original = { mons, team: ['box1', 'box2'], mega: { g: {}, s: {} } };
  const before = structuredClone(original);
  const game = {
    S: original,
    DEX: {
      1: { id: 1 },
      2: { id: 2 },
      3: { id: 3 },
      10: { id: 10 },
      70001: { id: 70001 },
    },
    getMon: (uid) => game.S.mons.find((m) => m.uid === uid),
    isLegend: () => false,
    sandbox(state, fn) {
      game.S = state;
      try {
        return fn();
      } finally {
        game.S = original;
      }
    },
  };
  const ns = {
    Game: game,
    POKEDEX: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 10 }],
    CONFIG: { TEAM_SIZE: 2, MAX_LEVEL: 100, UNDERGROUND: { RANK_MAX: 5 } },
    FORMS: {
      LIST: [{ id: 70001, tag: 'M', mega: true }],
      isMega: (id) => id === 70001,
      baseOf: (id) => (id === 70001 ? 1 : id),
      regionOf: () => null,
      art: { has: () => false },
    },
    Mega: { byMega: { 70001: { key: 'easy' } } },
    MEGA_GEMS: [{ key: 'easy', mega: 70001 }],
    Adventure: { counterTeam: () => [] },
  };
  PCWR.bridge = {
    ns: () => ns,
    monName: (id) => `Mon${id}`,
    spriteUrl: () => '',
    regionOpen: () => true,
  };
  PCWR.team.canFight = () => true;
  PCWR.team.fits = () => true;
  PCWR.team.teamSize = () => 2;
  PCWR.team.allOwnedMons = () => mons;
  PCWR.team.rankOf = (m) => m.rank | 0;
  PCWR.team.rankLabel = (r) => String(r);
  PCWR.team.isMegaId = (id) => id === 70001;

  let job;
  const scoredRanks = [];
  PCWR.sim = {
    _setJob: (x) => {
      job = x;
    },
    _getJob: () => job,
    FINAL_RUNS: 60,
    SCREEN: 24,
    whenOpen: () => null,
    foesOf: () => [],
    isWbShield: () => false,
    isEliteRules: () => false,
    parts: (m) => ({
      value: m.id === winnerId ? 2000 : m.id === 70001 ? 1500 : 1000 - m.id,
    }),
    makePlayer(fight, currentJob, base) {
      return {
        async score(team, _seed, n) {
          const lineup = team.map((u) => base.mons.find((m) => m.uid === u));
          const hit = lineup.some(
            (m) =>
              m &&
              m.id === winnerId &&
              (m.rank | 0) >= winAtRank,
          );
          scoredRanks.push(...lineup.map((m) => m?.rank | 0));
          return { s: hit ? 1 : 0, steps: 10, n };
        },
        async final(uids, n) {
          const lineup = uids.map((u) => base.mons.find((m) => m.uid === u));
          const hit = lineup.some(
            (m) =>
              m &&
              m.id === winnerId &&
              (m.rank | 0) >= winAtRank,
          );
          return {
            uids,
            n,
            wins: hit ? n : 0,
            pct: hit ? 100 : 0,
            steps: 10,
            prog: hit ? 1 : 0.2,
          };
        },
      };
    },
  };

  return { before, original, getJob: () => job, scoredRanks };
}

test('recommend constants stay wide (no accuracy shrink)', () => {
  assert.equal(PCWR.recommend.SCREEN, 24);
  assert.equal(PCWR.recommend.CONFIRM, 48);
  assert.equal(PCWR.recommend.CANDS, 160);
  assert.equal(PCWR.recommend.STABLE_WIN_PCT, 1);
  assert.ok(PCWR.recommend.POOL_CAP >= 800);
});

test('rank ladder is 0..cap and stops at first stable win', async () => {
  const { before, original, getJob } = stubGame({
    winnerId: 3,
    winAtRank: 2,
  });
  const fight = { kind: 'zone', id: 150, key: 'zone:150', tier: 5 };
  assert.deepEqual(PCWR.recommend.rankLadder(fight), [0, 1, 2, 3, 4, 5]);

  const row = await PCWR.recommend.searchRecommend(fight);
  assert.deepEqual(original, before);
  assert.equal(getJob(), null);
  assert.ok(row?.team);
  assert.equal(row.team.n, 60);
  assert.equal(row.team.wins, 60);
  assert.equal(row.rank, 2);
  assert.ok(row.team.uids.some((u) => row.byUid[u]?.id === 3));
});

test('pool includes Mega and shiny Mega at requested rank; gaps mark missing', async () => {
  stubGame({ winnerId: 70001, winAtRank: 0 });
  const fight = { kind: 'zone', id: 150, key: 'zone:150', tier: 3 };
  const job = { stop: false, runs: 0, total: 0 };
  const { pool, byUid } = await PCWR.recommend.buildRecommendPoolAtRank(
    fight,
    [],
    1,
    job,
  );
  assert.ok(pool.length > 0);
  assert.ok(pool.every((p) => (p.mon.rank | 0) === 1));
  assert.ok(pool.some((p) => p.mega && !p.shiny));
  assert.ok(pool.some((p) => p.mega && p.shiny));
  assert.ok(pool.every((p) => p.hypo));
  assert.ok(!pool.some((p) => p.mon.taste));

  const row = await PCWR.recommend.searchRecommend(fight);
  assert.ok(row?.team);
  const megaUid = row.team.uids.find((u) => row.byUid[u]?.id === 70001);
  assert.ok(megaUid);
  assert.equal(row.byUid[megaUid].need, true);
  assert.ok(row.gaps.some((g) => g.id === 70001));
  assert.ok(byUid.has(megaUid) || [...byUid.values()].some((m) => m.id === 70001));
});

test('candy and shield skip recommend', async () => {
  stubGame();
  const candy = await PCWR.recommend.searchRecommend({
    kind: 'candy',
    key: 'candy',
  });
  assert.equal(candy.skip, true);
  PCWR.sim.isWbShield = () => true;
  const shield = await PCWR.recommend.searchRecommend({
    kind: 'wb',
    key: 'wb:1',
  });
  assert.equal(shield.skip, true);
});

test('excludeIds drops species and same-base Mega; empty matches prior pool', async () => {
  stubGame({ winnerId: 2, winAtRank: 0 });
  const fight = { kind: 'zone', id: 150, key: 'zone:150', tier: 3 };
  const job = { stop: false, runs: 0, total: 0 };
  const full = await PCWR.recommend.buildRecommendPoolAtRank(
    fight,
    [],
    0,
    job,
  );
  const empty = await PCWR.recommend.buildRecommendPoolAtRank(
    fight,
    [],
    0,
    job,
    [],
  );
  assert.equal(full.pool.length, empty.pool.length);
  assert.ok(full.pool.some((p) => p.mon.id === 1));
  assert.ok(full.pool.some((p) => p.mon.id === 70001));

  const bannedBase = await PCWR.recommend.buildRecommendPoolAtRank(
    fight,
    [],
    0,
    job,
    [1],
  );
  assert.ok(!bannedBase.pool.some((p) => p.mon.id === 1));
  assert.ok(!bannedBase.pool.some((p) => p.mon.id === 70001));
  assert.ok(bannedBase.pool.some((p) => p.mon.id === 2));

  const bannedMega = await PCWR.recommend.buildRecommendPoolAtRank(
    fight,
    [],
    0,
    job,
    [70001],
  );
  assert.ok(!bannedMega.pool.some((p) => p.mon.id === 1));
  assert.ok(!bannedMega.pool.some((p) => p.mon.id === 70001));

  const multi = await PCWR.recommend.buildRecommendPoolAtRank(
    fight,
    [],
    0,
    job,
    [2, 3],
  );
  assert.ok(!multi.pool.some((p) => p.mon.id === 2 || p.mon.id === 3));

  const row = await PCWR.recommend.searchRecommend(fight, {
    excludeIds: [1, 70001],
  });
  assert.deepEqual(row.excludeIds, [1, 70001]);
  if (row.team) {
    assert.ok(!row.team.uids.some((u) => {
      const id = row.byUid[u]?.id;
      return id === 1 || id === 70001;
    }));
  }
});
