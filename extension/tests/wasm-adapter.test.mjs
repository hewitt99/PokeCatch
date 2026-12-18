import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const adapterSrc = await readFile(new URL('../src/wasm-adapter.js', import.meta.url), 'utf8');
const cacheSrc = await readFile(new URL('../src/cache.js', import.meta.url), 'utf8');

function bootContext(overrides = {}) {
  const store = new Map();
  const sandbox = {
    globalThis: null,
    window: { BUILD: '0858e68d80' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    PCWR: {
      bridge: {
        ns: () => overrides.ns || null,
        monName: (id) => `宝可梦#${id}`,
        spriteUrl: (id, shiny) => `sprite/${id}${shiny ? 's' : ''}.png`,
        buildInfo: () => ({ actual: '0858e68d80' }),
      },
      team: {
        rankOf: (m) => Math.max(0, Math.min(5, Math.floor(+m?.rank || 0))),
        rankLabel: (r) => ['', 'I', 'II', 'III', 'IV', 'V'][r] || '',
        isMegaId: (id) => id >= 70000,
        awayMap: () => overrides.awayMap || new Map(),
        allOwnedMons: () => overrides.ownedMons || [],
        raidAllies: (f) => overrides.raidAllies || f?.offers?.slice(0, 2) || [],
        heldUids: () => ['u1', 'u2'],
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(adapterSrc, sandbox);
  vm.runInNewContext(cacheSrc, sandbox);
  return sandbox.PCWR;
}

const plain = (v) => JSON.parse(JSON.stringify(v));

test('normalizeExclude preserves exact (id, shiny) pairs without base expansion', () => {
  const PCWR = bootContext();
  const res = PCWR.wasmAdapter.normalizeExclude([
    { id: 70601, shiny: true },
    { id: 70601, shiny: false },
    '70601:1',
    150,
    -3,
    'bad',
  ]);
  assert.deepEqual(plain(res), [
    { id: 150, shiny: false },
    { id: 70601, shiny: false },
    { id: 70601, shiny: true },
  ]);
});

test('cache fpRecommend distinguishes normal vs shiny ban on same species id', () => {
  const PCWR = bootContext();
  const fight = { key: 'zone:150', kind: 'zone' };
  const fpNormal = PCWR.cache.fingerprint('recommend', fight, {
    exclude: [{ id: 70601, shiny: false }],
  });
  const fpShiny = PCWR.cache.fingerprint('recommend', fight, {
    exclude: [{ id: 70601, shiny: true }],
  });
  const fpBoth = PCWR.cache.fingerprint('recommend', fight, {
    exclude: [
      { id: 70601, shiny: true },
      { id: 70601, shiny: false },
    ],
  });
  assert.notEqual(fpNormal, fpShiny);
  assert.notEqual(fpShiny, fpBoth);
  assert.match(fpShiny, /\|x:70601:1$/);
});

test('normalizeTaste and monToInput handle taste shapes, real vs cap levels, and bans', () => {
  const PCWR = bootContext();
  const mon = {
    uid: 'm1',
    id: 150,
    level: 47,
    xp: 1234,
    rank: 3,
    shiny: true,
    taste: { h: 'atk', up: { spa: 25, invalid: 10, spe: 0 } },
    ban: ['splash'],
  };
  const capped = PCWR.wasmAdapter.monToInput(mon, { atCap: true, maxLevel: 100 });
  assert.deepEqual(plain(capped), {
    uid: 'm1',
    id: 150,
    level: 100,
    rank: 3,
    shiny: true,
    taste: { h: 'atk', up: { spa: 25 } },
    ban: ['splash'],
  });
  const real = PCWR.wasmAdapter.monToInput(mon, { atCap: false, maxLevel: 100 });
  assert.equal(real.level, 47);
  assert.equal(real.xp, 1234);

  const plainMon = PCWR.wasmAdapter.monToInput({ uid: 'm2', id: 25, level: 20, rank: 0 });
  assert.equal(plainMon.taste, null);
});

test('boxToPool preserves away flag and deduplicates uids', () => {
  const awayMap = new Map([['u2', 'daycare']]);
  const ownedMons = [
    { uid: 'u1', id: 150, level: 80, rank: 2, shiny: false },
    { uid: 'u2', id: 384, level: 90, rank: 4, shiny: true },
    { uid: 'u2', id: 384, level: 90, rank: 4, shiny: true },
  ];
  const PCWR = bootContext({ awayMap, ownedMons });
  const all = PCWR.wasmAdapter.boxToPool({ includeAway: true });
  assert.equal(all.length, 2);
  assert.equal(all[0].away, false);
  assert.equal(all[1].away, true);
  const avail = PCWR.wasmAdapter.boxToPool({ includeAway: false });
  assert.equal(avail.length, 1);
  assert.equal(avail[0].uid, 'u1');
});

test('fightToSpec maps all 9 fight kinds with live context fields', () => {
  const ns = {
    CONFIG: { MAX_LEVEL: 100, CANDY_RUN: { MAX_FLOOR: 300 } },
    STORY: { REGIONS: [{ key: 'kanto' }, { key: 'hoenn' }] },
    Game: {
      S: { trainer: { since: 1700, id: 'abc' }, dex: { 150: { caught: 1 }, 649: { caught: 1 } } },
      shinyDex: (reg) => (reg === 'kanto' ? { bonus: 0.08 } : { bonus: 0 }),
      now: () => 1765792800000,
    },
    Clock: { isNight: () => true },
    WEATHER: { current: () => 'rain' },
    CandyRun: { today: () => ({ day: '2026-12-17', type: 'fire' }) },
    WorldBoss: { boost: () => 1.5 },
  };
  const PCWR = bootContext({ ns });

  const cases = [
    { kind: 'zone', key: 'zone:150', id: 150, foe: 150, reg: 'kanto' },
    { kind: 'elite', key: 'elite:150:2', id: 150, foe: 150, reg: 'kanto', tier: 2, chroma: 0 },
    { kind: 'gym', key: 'gym:12', ch: 12, from: 8, reg: 'kanto' },
    { kind: 'league', key: 'league:kanto:1', reg: 'kanto', tier: 1 },
    { kind: 'legmega', key: 'legmega:73821:7', id: 73821, foe: 73821, reg: 'hoenn', step: 7, tier: 1, chroma: 0 },
    { kind: 'mega', key: 'mega:charizard_x:123', id: 9001, mch: 'charizard_x', foe: 70601, reg: 'kanto', when: 'sun', shiny: true },
    { kind: 'wb', key: 'wb:1:2026-12-17', id: 493, foe: 493, reg: 'sinnoh', st: { phase: 'shield' } },
    {
      kind: 'raid',
      key: 'raid:kanto:2026-12-17',
      reg: 'kanto',
      boss: 150,
      form: 150,
      offers: [{ key: 'o1', mons: [{ id: 6, level: 100, rank: 2, shiny: true }] }],
    },
    { kind: 'candy', key: 'candy:2026-12-17:fire:1', day: '2026-12-17', type: 'fire', start: 1 },
  ];

  for (const f of cases) {
    const spec = PCWR.wasmAdapter.fightToSpec(f);
    assert.equal(spec.kind, f.kind);
    assert.equal(spec.key, f.key);
    assert.equal(spec.trainer_key, '1700:abc');
    assert.deepEqual(plain(spec.shiny_bonuses), { kanto: 0.08 });
    assert.equal(spec.is_night, f.kind === 'candy' ? false : true);
    if (f.kind === 'candy') {
      assert.equal(spec.weather, null);
    }
    if (f.kind === 'mega') {
      assert.equal(spec.weather, 'sun');
      assert.equal(spec.mch, 'charizard_x');
      assert.equal(spec.shiny, true);
    }
    if (f.kind === 'wb') {
      assert.equal(spec.phase, 'shield');
      assert.equal(spec.wb_boost, 1.5);
    }
    if (f.kind === 'raid') {
      assert.equal(spec.raid_boss, 150);
      assert.equal(spec.raid_allies.length, 1);
      assert.equal(spec.raid_allies[0].id, 6);
    }
    if (f.kind === 'candy') {
      assert.equal(spec.candy_type, 'fire');
      assert.equal(spec.candy_day, '2026-12-17');
      assert.equal(spec.candy_dex_max, 649);
    }
  }

  const noType = bootContext({
    ns: {
      ...ns,
      CandyRun: { today: () => null },
    },
  });
  assert.throws(
    () =>
      noType.wasmAdapter.fightToSpec({
        kind: 'candy',
        key: 'candy:need-type',
        day: '2026-12-17',
        start: 1,
      }),
    /缺少日属性/,
  );
});

test('resultToUi maps searchBox, target, and recommend responses cleanly', () => {
  const awayMap = new Map([['u2', 'under']]);
  const ownedMons = [{ uid: 'u1', id: 150, level: 100, rank: 1, shiny: false }];
  const PCWR = bootContext({ awayMap, ownedMons });
  const fight = { kind: 'zone', key: 'zone:150' };

  const sb = PCWR.wasmAdapter.searchBoxToUi(fight, ['u1'], {
    now: { team: [{ uid: 'u1', id: 150 }], stats: { n: 60, wins: 30, prog: 0.6, steps_avg: 120 } },
    available: { team: [{ uid: 'u1', id: 150 }], stats: { n: 60, wins: 30, prog: 0.6, steps_avg: 120 } },
    owned: { team: [{ uid: 'u2', id: 384 }], stats: { n: 60, wins: 54, prog: 0.9, steps_avg: 95 } },
  });
  assert.equal(sb.dual, true);
  assert.equal(sb.sameAvail, true);
  assert.equal(sb.ownedDiffers, true);
  assert.equal(sb.owned.awayN, 1);
  assert.equal(sb.owned.awayMarks.u2, 'under');

  const tgt = PCWR.wasmAdapter.targetToUi(fight, {
    lanes: [
      {
        lane: 'mid',
        label: '进阶目标',
        team: [
          { uid: 'u1', id: 150, level: 100, rank: 1, shiny: false, tag: 'owned' },
          { uid: 'up:u1:mega', id: 70601, level: 100, rank: 5, shiny: false, tag: 'mega' },
        ],
        stats: { n: 60, wins: 56, prog: 0.95, steps_avg: 80 },
        gaps: ['超级进化 喷火龙X'],
        total_runs: 180,
      },
    ],
    total_runs: 180,
  });
  assert.equal(tgt.lanes[0].ok, true);
  assert.equal(tgt.lanes[0].gaps.length, 1);
  assert.equal(tgt.lanes[0].gaps[0].mega, true);

  const rec = PCWR.wasmAdapter.recommendToUi(
    fight,
    {
      rank: 2,
      stable: true,
      team: [
        { uid: 'rec:150:r2:n', id: 150, level: 100, rank: 2, shiny: false },
        { uid: 'rec:70601:r2:s', id: 70601, level: 100, rank: 2, shiny: true },
      ],
      stats: { n: 60, wins: 60, prog: 1, steps_avg: 70 },
      ladder: [],
      total_runs: 240,
    },
    { exclude: [{ id: 384, shiny: true }] },
  );
  assert.equal(rec.stable, true);
  assert.deepEqual(plain(rec.exclude), [{ id: 384, shiny: true }]);
  assert.equal(rec.gaps.length, 2);
  assert.match(rec.gaps[0].reason, /升至/);
  assert.equal(rec.byUid['rec:70601:r2:s'].shiny, true);
});

test('fightToSpec populates training XP fields and monToInput preserves xp at real level', () => {
  const ns = {
    CONFIG: { MAX_LEVEL: 100 },
    STORY: {
      REGIONS: [{ key: 'kanto' }, { key: 'johto' }],
      regionOf: () => ({ key: 'johto', open: true }),
    },
    Game: {
      S: { trainer: { since: 1, id: 2 }, wildN: 42, buddy: { uid: 'u1', ko: 7 } },
      levelCap: () => 100,
      buffMult: (k) => (k === 'xp' ? 1.5 : 1),
      shinyDex: () => ({ bonus: 0 }),
    },
    Adventure: { ensure: () => ({ unlocked: 13 }) },
    DAYTIME: { phase: () => ({ key: 'night' }) },
  };
  const PCWR = bootContext({ ns });

  const spec = PCWR.wasmAdapter.fightToSpec(
    { key: 'route:20', kind: 'gym', ch: 20, from: 20, reg: 'johto', routeGrind: true },
    { trackXp: true },
  );
  assert.equal(spec.route_grind, true);
  assert.equal(spec.track_xp, true);
  assert.equal(spec.xp_region, 'johto');
  assert.equal(spec.xp_level_cap, 100);
  assert.equal(spec.xp_buff_mult, 1.5);
  assert.equal(spec.buddy_uid, 'u1');
  assert.equal(spec.buddy_ko, 7);
  assert.equal(spec.wild_count, 42);
  assert.equal(spec.is_night, true);

  const m = PCWR.wasmAdapter.monToInput(
    { uid: 't1', id: 25, level: 34, xp: 1234, rank: 1, shiny: false },
    { atCap: false },
  );
  assert.equal(m.level, 34);
  assert.equal(m.xp, 1234);
  assert.equal(m.rank, 1);
});
