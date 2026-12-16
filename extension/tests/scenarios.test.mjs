import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog, loadScenario, prepareScenario } from '../../scripts/engine/scenarios.mjs';

const HOUR = 3600000;
const at = Date.parse('2026-12-15T12:00:00Z'); // Tuesday in Paris.
const first = Date.parse('2026-12-18T17:00:00Z');
const version = { file: 'app.local.js', sha256: 'a'.repeat(64), build: null };
const boss = 73821;

// Contract fixtures, not battle substitutes. No browser, local bundle or BOX required.
function fixture() {
  const original = Object.freeze({ original: true });
  const state = {
    mons: [{ uid: 'a', id: 382 }, { uid: 'b', id: 25 }], team: ['a', 'b'],
    adv: { badges: [], chapter: 0, unlocked: 0, nodes: [] }, eventTeams: { other: ['b'] },
  };
  let clock, forced, weather, source, candy, raid;
  const G = {
    S: original, DEX: { 25: {}, 382: {}, 150: {} },
    sandbox(copy, fn) {
      assert.equal(G.S, original);
      G.S = copy;
      try { return fn(); } finally { G.S = original; }
    },
    time: () => N.Clock.now(), setClock: t => { clock = t; },
    regionDone: reg => G.S.adv.badges.includes(reg),
    getMon: uid => G.S.mons.find(m => m.uid === uid), holdsOne: () => false,
    owns: id => G.S.mons.some(m => m.id === id),
  };
  const chapter = (leader, badge) => ({ league: true, steps: [{ kind: 'heal' }, { kind: 'gym', leader, badge }] });
  const zones = [
    { id: 150, region: 'kanto' }, { id: 386, region: 'kanto', forms: [386, 38601] },
    { id: 493, region: 'kanto', wb: true },
  ];
  const N = {
    Game: G, Clock: { now: () => at },
    CONFIG: {
      TEAM_SIZE: 6, MAX_LEVEL: 100, ELITE: { TIERS: [1, 2, 3, 4, 5] },
      UNDERGROUND: { RANK_MAX: 5, OPEN_BADGE: 'forest' }, WEATHER: { SLOT_MS: HOUR },
      RAID: { MINE: 2, BOTS: 2, ALLIES: 2, BOT_LEVEL: [97, 100], BOT_RANK: [1, 3], UNLOCK: 'kanto' },
      CANDY_RUN: { TEAM: 6, UNLOCK: 'hoenn' },
      WORLDBOSS: { TEAM: 6, PER_DAY: 3, SHIELD_DAYS: 3, CAPTURE_H: 24, BOOST: [[0.5, 2]], UNLOCK: 'kanto' },
    },
    STORY: {
      REGIONS: [{ key: 'kanto' }, { key: 'kalos' }, {}],
      CHAPTERS: [{}, chapter('A'), chapter('B', 'kanto'), chapter('C', 'kalos')],
      chaptersOf: reg => reg === 'kanto' ? [1, 2] : [3],
      leagueOf: ch => ch === 3 ? [3] : [1, 2], firstChapterOf: reg => reg === 'kalos' ? 3 : 0,
    },
    LegendZones: {
      ZONES: zones, ROAM_ZONES: [{ id: 243, region: 'kanto', roam: true }],
      get: id => id === boss ? { mega: true, base: 382, region: 'kalos' } : zones.find(z => z.id === id),
      chromaOn: () => true, shut: () => false, eliteFoe: z => z.id, chromaStage: () => 2,
    },
    MegaRaid: {
      BOSSES: [boss], isLocal: () => true, forced: () => forced, force: id => { forced = id; },
      week: () => ({ boss: forced }), today: () => true, unlocked: () => G.regionDone('kalos'),
      // Mirrors client: base ownership, or STORY.KALOS_PREVIEW for local hypothetical.
      ready: () => !!N.STORY.KALOS_PREVIEW || G.S.mons.some(m => m.id === 382),
      open: () => true,
      nextStep: id => G.S.elite[id].mc ? G.S.elite[id].r.t + 1 : 7,
    },
    WEATHER: { get forced() { return weather; }, force: v => { weather = v; } },
    MegaChapters: {
      RAIDS: [{ key: 'test', mega: 70801, reg: 'kanto', when: 'rain', chapter: 'Test' }],
      chapterOf: () => 1, zoneId: () => 9070801, open: () => true, active: () => weather === 'rain',
      here: () => ({ id: 70801, key: 'test', when: weather, until: at + HOUR }), foe: () => ({ shiny: false }),
    },
    DayFile: { on: () => true, candyDay() {}, raidDays() {} },
    CandyRun: {
      TYPES: ['water', 'fire'], loadDay: async () => { candy = (await N.DayFile.candyDay()).data; },
      today: () => candy, unlocked: () => G.S.adv.badges.includes('hoenn'),
      best() { G.S.candy ??= { total: {} }; return 0; }, starts: () => [1],
    },
    Raids: {
      poolOn: () => [25, 150, 382], teamKey: reg => `raid:${reg}`,
      sync: async () => { raid = (await N.DayFile.raidDays()).data; },
      ready: () => !!raid, bossOn: reg => raid.days[raid.today][reg], formOf: id => id, done: () => false,
      get state() { return G.S.raids ??= {}; }, offers: reg => G.S.raids.bots[reg],
    },
    WorldBoss: {
      fridayFrom: () => first, editionAt: () => 1, startOf: f => f, at18: (f, d) => f + d * 24 * HOUR,
      useSource(v) { source = v; return true; }, state: () => ({ ...source.get().ed, phase: 'capture' }),
      catchable: () => true,
    },
  };
  const list = catalog(N);
  const template = key => structuredClone(list.find(f => f.key === key)?.template);
  const run = async (key, edit = {}, when) => {
    const s = { ...template(key), ...edit };
    const before = structuredClone(s);
    const args = [N, state, key, s, when ?? s.when ?? at, version];
    const undo = await loadScenario(...args);
    try { return prepareScenario(...args); }
    finally {
      undo();
      assert.equal(G.S, original);
      assert.equal(clock, null);
      assert.equal(forced, undefined);
      assert.equal(weather, undefined);
      assert.deepEqual(s, before);
      assert.deepEqual(state.eventTeams.other, ['b']);
    }
  };
  return { N, state, list, template, run };
}

test('catalogue separates forms, roamers, world boss, league routes and all timed modes', async () => {
  const { list, run, state, N } = fixture();
  const keys = new Set(list.map(f => f.key));
  assert.equal(keys.size, list.length);
  assert.deepEqual(new Set(list.map(f => f.kind)), new Set(['zone','elite','gym','league','legmega','mega','raid','wb','candy']));
  assert.ok(!keys.has('zone:493') && !keys.has('zone:243') && keys.has('elite:243:c1'));
  const form = (await run('zone:386:38601')).fight;
  assert.equal(form.foe, 38601);
  assert.equal(form.team, 'zone:386');
  const gym = (await run('gym:2')).fight;
  assert.deepEqual([gym.from, gym.ch, gym.gym.leader, gym.team], [1, 2, 'B', null]);
  assert.equal((await run('league:kanto:3')).fight.team, 'league:kanto');
  assert.equal((await run('elite:150:c2')).fight.tier, 6);
  assert.ok(!state.adv.badges.includes('kalos'));
  await assert.rejects(run('league:kanto:9'), /无此场次/);
  await assert.rejects(run('zone:150', { foe: 386 }), /形态/);
  N.LegendZones.shut = () => true;
  await assert.rejects(run('elite:150:1'), /未开放/);
  assert.throws(() => prepareScenario(N, N.Game.S, 'zone:150'), /独立/);
});

test('Tuesday capture, I–V and shiny set independent progression without requiring a base specimen', async () => {
  for (const step of [7, 1, 2, 3, 4, 5, 6]) {
    const { run, state } = fixture();
    const { fight: f, warnings } = await run(`legmega:${boss}:${step}`);
    assert.equal(f.team, `zone:${boss}`);
    assert.equal(f.tier, step === 7 ? 1 : step);
    assert.equal(f.chroma, step === 6 ? 2 : 0);
    assert.equal(!!state.elite[boss].mc, step !== 7);
    assert.match(warnings.join(' '), /假想/);
    if (step >= 6) assert.match(warnings.join(' '), /击倒/);
  }
  const { run, state, N } = fixture();
  const key = `legmega:${boss}:7`;
  await assert.rejects(run(key, { boss: 382 }), /首领/);
  await assert.rejects(run(key, { when: at + 24 * HOUR }), /周二/);
  N.MegaRaid.nextStep = () => 0;
  await assert.rejects(run(key), /拒绝周二阶段/);
  N.MegaRaid.nextStep = id => N.Game.S.elite[id].mc ? N.Game.S.elite[id].r.t + 1 : 7;
  // Empty BOX: offline skips the base-ownership unlock gate.
  state.mons = [];
  const empty = await run(key);
  assert.match(empty.warnings.join(' '), /基础形态/);
});

test('real snapshots bind key, Paris timestamp, half-open validity and exact local version', async () => {
  const { run } = fixture();
  const key = `legmega:${boss}:6`;
  const real = { source: 'snapshot', key, version, validFrom: at, validUntil: at + HOUR };
  assert.equal((await run(key, real)).fight.source, 'snapshot');
  await assert.rejects(run(key, { ...real, validUntil: at }), /有效期/);
  await assert.rejects(run(key, { ...real, timezone: 'UTC' }), /时区/);
  await assert.rejects(run(key, { ...real, version: { ...version, sha256: 'bad' } }), /摘要/);
  await assert.rejects(run(key, { ...real, version: { ...version, build: 'guessed' } }), /build/);
  await assert.rejects(run(key, { ...real, key: 'zone:382' }), /场次/);
  await assert.rejects(run(key, real, at + 1), /指定模拟时间/);
});

test('weather windows use the adventure team and must match the native window', async () => {
  const { run } = fixture();
  const { fight } = await run('mega:test');
  assert.equal(fight.team, null);
  assert.equal(fight.id, 9070801);
  assert.equal(fight.key, `mega:test:${at + HOUR}`);
  await assert.rejects(run('mega:test', { weather: 'sun' }), /天气/);
  await assert.rejects(run('mega:test', { validUntil: at + 2 * HOUR }), /天气窗/);
  await assert.rejects(run('mega:test', { when: at + HOUR }), /有效期/);
});

test('raid validates the actual boss, mine and distinct ally slots before play', async () => {
  const { run, state } = fixture();
  const key = 'raid:kanto';
  const { fight } = await run(key);
  assert.equal(fight.size, 2);
  assert.equal(fight.key, 'raid:kanto:2026-12-15');
  assert.deepEqual(state.raids.pick.kanto, ['bot0', 'bot1']);
  await assert.rejects(run(key, { boss: 9999 }), /首领/);
  await assert.rejects(run(key, { offers: [] }), /助战/);
  await assert.rejects(run(key, { pick: ['bot0', 'bot0'] }), /助战/);
  state.team = ['a'];
  await assert.rejects(run(key), /己方/);
});

test('world boss shield accounts for spent specimens; capture is a different zone team', async () => {
  const { run, state } = fixture();
  state.team = ['b'];
  const { fight } = await run('wb:shield', { used: ['a'], left: 2, boost: 2 });
  assert.equal(fight.st.boost, 2);
  assert.deepEqual(fight.used, ['a']);
  assert.equal(state.wb.n, 1);
  await assert.rejects(run('wb:shield', { left: 0 }), /耗尽/);
  await assert.rejects(run('wb:shield', { left: 2, used: ['b'] }), /已用/);
  await assert.rejects(run('wb:shield', { boost: -1 }), /增益/);
  assert.equal((await run('wb:capture')).fight.team, 'zone:493');
  await assert.rejects(run('wb:capture', { fallAt: first }), /捕获窗口/);
});

test('candy requires a matching daily type and an unlocked starting floor, preserving reward totals', async () => {
  const { run, state } = fixture();
  assert.equal((await run('candy')).fight.key, 'candy:2026-12-15:water:1');
  assert.deepEqual(state.candy.total, {});
  await assert.rejects(run('candy', { type: null }), /属性/);
  await assert.rejects(run('candy', { start: 8 }), /起始层/);
  await assert.rejects(run('candy', { day: '2026-12-14' }), /日期/);
});
