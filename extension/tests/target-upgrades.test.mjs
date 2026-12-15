import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/chance.js';
import '../src/team.js';
import '../src/target.js';

// Exercise the public four-lane search, with deterministic scores so we can
// distinguish a candidate in the sandbox from one that actually gets tried.
async function search(winner) {
  const mons = Array.from({ length: 450 }, (_, i) => ({
    uid: `box${i + 1}`, id: i + 1, rank: 0, level: 70, shiny: false,
  }));
  Object.assign(mons[0], { rank: 1, shiny: true, taste: { up: { atk: 8 } } });
  mons[2].rank = 5;
  mons.push({ ...mons[2], uid: 'low3', rank: 0 });
  const original = { mons, team: ['box450', 'box2'], mega: { g: {}, s: {} } };
  const before = structuredClone(original);
  const game = {
    S: original, getMon: uid => game.S.mons.find(m => m.uid === uid),
    rankOf: m => m.rank, can: m => m.id === 4 ? '禁止' : null,
    holdsOne: () => false, // Even if the game allows it, one UID cannot evolve twice.
    sandbox(state, fn) {
      game.S = state;
      try { return fn(); } finally { game.S = original; }
    },
  };
  const ns = {
    Game: game, CONFIG: { TEAM_SIZE: 2, MAX_LEVEL: 100, UNDERGROUND: { RANK_MAX: 5 } },
    FORMS: {
      LIST: [{ id: 73821, tag: 'P', mega: true }], isMega: id => id === 73821,
      baseOf: id => ({ 70001: 2, 70002: 3, 73821: 1 })[id] ?? id,
    },
    MegaRaid: { BOSSES: [73821] },
    Mega: { byMega: { 70001: { key: 'easy' }, 70002: { key: 'hard' } },
      DROPS: [{ gem: 'easy' }], RANK_GEMS: [{ gem: 'hard' }] },
    Adventure: { counterTeam: () => [] },
  };
  PCWR.bridge = { ns: () => ns, monName: String, spriteUrl: () => '', regionOpen: () => true };
  const trials = [];
  let job;
  PCWR.sim = {
    _setJob: x => { job = x; }, _getJob: () => job, FINAL_RUNS: 60,
    whenOpen: () => null, foesOf: () => [], isWbShield: () => false, isEliteRules: () => false,
    // Even a Mega ranked below every owned mon must reach the easy-lane seed.
    parts: m => ({ value: m.id === 73821 ? 1500 : m.id > 450 ? 0 : 1000 - m.id }),
    makePlayer(fight, currentJob, base) {
      const pool = base.mons.filter(m => m.level === 100);
      const tried = new Set();
      trials.push({ pool, tried });
      const score = team => {
        const lineup = team.map(u => pool.find(m => m.uid === u));
        assert.equal(new Set(lineup.map(m => m.sourceUid || m.uid)).size, team.length);
        for (const m of lineup) tried.add(m.uid);
        return lineup.some(m => m.hypo && m.id === winner) ? 1 : 0;
      };
      return {
        score: team => ({ s: score(team), steps: 10 }),
        final: (uids, n) => ({ uids, n, wins: score(uids) * n, steps: 10 }),
      };
    },
  };
  const { lanes } = await PCWR.target.searchTarget({ kind: 'zone', id: 150, key: 'zone:150' });
  assert.deepEqual(original, before);
  assert.equal(job, null);
  for (const lane of lanes) assert.ok(lane.team, lane.reason);
  return { lanes, trials };
}

test('large BOX reserves upgrade slots in every lane and screens legal full-rank copies', async () => {
  const { lanes, trials } = await search(1);
  assert.equal(lanes.length, 4);
  for (const [i, lane] of lanes.entries()) {
    const { pool, tried } = trials[i];
    const hypos = pool.filter(m => m.hypo);
    assert.equal(pool.length, i === 3 ? 400 : 200);
    assert.equal(hypos.length, i === 3 ? 120 : 80);
    assert.equal(new Set(hypos.map(m => m.id)).size, hypos.length);
    assert.ok(pool.some(m => m.uid === 'box450'), 'keep the live baseline');
    assert.ok(!pool.some(m => m.id === 4), 'respect eligibility even at ceiling');
    assert.ok(!hypos.some(m => m.id === 3), 'already owns an equivalent max rank');
    assert.ok(hypos.some(m => m.id === 70001));
    if (i < 2) assert.ok(!hypos.some(m => m.id === 70002));
    const rank = hypos.find(m => m.id === 1);
    assert.equal(rank.sourceUid, 'box1');
    assert.equal(rank.shiny, true);
    assert.deepEqual(rank.taste, { up: { atk: 8 } });
    assert.equal(rank.rank, 5);
    assert.ok(tried.has(rank.uid));
    assert.equal(lane.team.n, 60);
    assert.equal(lane.byUid[rank.uid].need, true);
    assert.match(lane.gaps.find(g => g.id === 1).reason, /升至 5 阶/);
  }
});

test('easy Mega seed is actually scored and reports the missing stone', async () => {
  const { lanes: [easy], trials: [first] } = await search(70001);
  const mega = first.pool.find(m => m.id === 70001);
  assert.ok(first.tried.has(mega.uid));
  assert.equal(easy.byUid[mega.uid].need, true);
  assert.match(easy.gaps.find(g => g.id === 70001).reason, /易刷石/);
  assert.ok(!easy.team.uids.includes(mega.sourceUid));
});

test('Tuesday primal captures respect lane limits and do not inherit the required base build', async () => {
  const { lanes, trials } = await search(73821);
  for (const [i, { pool }] of trials.entries()) {
    const primal = pool.find(m => m.id === 73821);
    assert.equal(!!primal, i >= 2);
    if (i < 2) continue;
    assert.equal(primal.rank ?? 0, 0);
    assert.equal(primal.shiny, false);
    assert.equal(primal.taste, undefined);
    assert.match(lanes[i].gaps.find(g => g.id === 73821).reason, /周二.*捕捉/);
  }
});
