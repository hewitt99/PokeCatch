#!/usr/bin/env node
/**
 * High-floor underground seed parity: Game.Underground.simulate vs Rust WASM.
 *
 * Focus: strong R5 team, start 150, FLOORS=1000 (not the old offline 300 cap),
 * dexMax=493. Compares galleries / flooded themes seed-by-seed.
 *
 *   node scripts/wasm/under-high-parity.mjs
 *   node scripts/wasm/under-high-parity.mjs --theme galleries --seeds 16 --seed-start 1000
 */
import { readFile } from 'node:fs/promises';
import { openEngine } from '../engine/runtime.mjs';

const root = new URL('../../', import.meta.url);

function parseArgs(argv) {
  const opts = {
    theme: 'galleries',
    seeds: 16,
    seedStart: 1000,
    start: 150,
    dexMax: 493,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--theme') opts.theme = argv[++i];
    else if (a === '--seeds') opts.seeds = Number(argv[++i]);
    else if (a === '--seed-start') opts.seedStart = Number(argv[++i]);
    else if (a === '--start') opts.start = Number(argv[++i]);
    else if (a === '--dex-max') opts.dexMax = Number(argv[++i]);
  }
  return opts;
}

async function loadWasm() {
  const mod = await import(new URL('offline/wasm/pokecatch_wasm.js', root).href);
  await mod.default(await readFile(new URL('offline/wasm/pokecatch_wasm_bg.wasm', root)));
  const dataBytes = await readFile(new URL('offline/data/game_data.json', root));
  mod.init_game_data(dataBytes);
  const gameData = JSON.parse(dataBytes.toString('utf8'));
  return { wasm: mod, gameData };
}

/** Screenshot / user team: White Kyurem, Dialga, shiny Metagross — all R5 Lv.100 */
const STRONG_TEAM = [
  { uid: 'u1', id: 64602, level: 100, rank: 5, shiny: false },
  { uid: 'u2', id: 483, level: 100, rank: 5, shiny: false },
  { uid: 'u3', id: 376, level: 100, rank: 5, shiny: true },
];

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const seeds = Array.from({ length: opts.seeds }, (_, i) => opts.seedStart + i);
  const { wasm, gameData } = await loadWasm();
  const floorsCfg = gameData.config?.UNDERGROUND?.FLOORS || 1000;

  console.log(
    `under-high-parity theme=${opts.theme} start=${opts.start} dexMax=${opts.dexMax} FLOORS=${floorsCfg} seeds=${seeds[0]}..${seeds.at(-1)}`,
  );
  console.log(
    `team: ${STRONG_TEAM.map((m) => `#${m.id} R${m.rank}${m.shiny ? '✨' : ''}`).join(' → ')}`,
  );

  const eng = await openEngine();
  try {
    const page = eng.page;
    await page.evaluate(async () => {
      /* underground-run already injected by openEngine */
    });

    const oracle = await page.evaluate(
      async ({ team, theme, start, seeds }) => {
        const N = window.__pcwrNS;
        const G = N.Game;
        const A = N.Adventure;
        const ST = N.STORY;
        const base = G.freshState();
        base.muted = true;
        base.road = null;
        base.trainer = { name: 'BOX' };
        base.mons = team.map((m) => ({
          uid: m.uid,
          id: m.id,
          level: m.level,
          xp: 0,
          rank: m.rank || 0,
          shiny: !!m.shiny,
          caughtAt: 1,
          reg: G.regionOfDex(m.id),
        }));
        base.team = team.map((m) => m.uid);
        G.sandbox(base, () => {
          A.ensure();
        });
        // regionDone() reads league/story chapter clears — mutate after ensure so nodes stay valid.
        const adv = (base.adv ||= {});
        adv.unlocked = Math.max(99, +(adv.unlocked || 0));
        adv.badges = Array.isArray(adv.badges) ? adv.badges : [];
        adv.chapters = adv.chapters && typeof adv.chapters === 'object' ? adv.chapters : {};
        for (const [ch, meta] of Object.entries(ST.CHAPTERS || {})) {
          adv.chapters[ch] = 99;
          if (meta?.badge && !adv.badges.includes(meta.badge)) adv.badges.push(meta.badge);
        }

        let dexCap = null;
        let regionFlags = null;
        G.sandbox(base, () => {
          regionFlags = Object.fromEntries(
            ['kanto', 'johto', 'hoenn', 'sinnoh', 'unova', 'kalos'].map((r) => [
              r,
              !!G.regionDone(r),
            ]),
          );
          const regs = (ST.REGIONS || []).filter(
            (r) => r.dex && !r.follows && G.regionDone(r.key),
          );
          dexCap = Math.max(151, ...regs.map((r) => r.dex[1]));
        });

        const pf = { kind: 'underground', theme, start, under_start: start };
        const uids = team.map((m) => m.uid);
        const trials = [];
        const t0 = performance.now();
        for (const s of seeds) {
          const st = PCWR.undergroundRun.prepareState(base, uids);
          st.adv = JSON.parse(JSON.stringify(base.adv));
          const r = await PCWR.undergroundRun.trialUnderRun(pf, st, s, uids);
          trials.push({
            seed: s,
            floor: Number(r.floor || 0),
            wipe: !!r.wipe,
            steps: Number(r.steps || 0),
            lost: r.lost || null,
            err: r.err || null,
          });
        }
        return {
          dexCap,
          regionFlags,
          ms: performance.now() - t0,
          trials,
        };
      },
      {
        team: STRONG_TEAM,
        theme: opts.theme,
        start: opts.start,
        seeds,
      },
    );

    // Match oracle Underground Z() dex cap when possible (unova done → 649).
    const dexMax = Math.max(opts.dexMax, oracle.dexCap || 0);
    const fight = {
      key: `underground:${opts.theme}:${opts.start}`,
      kind: 'underground',
      under_theme: opts.theme,
      under_start: opts.start,
      under_best: 179,
      under_dex_max: dexMax,
      under_max_floor: floorsCfg,
      under_force_max_level: true,
      shiny_bonuses: {},
      // Oracle unlocks all chapters → ensure fills badges → `_t()` casino on.
      casino_ok: true,
      trainer_key: ':',
    };

    const t0 = performance.now();
    const wasmDepth = JSON.parse(
      wasm.call_json(
        JSON.stringify({
          op: 'underground_trials',
          fight,
          team: STRONG_TEAM,
          seeds,
        }),
      ),
    );
    const wasmMs = performance.now() - t0;

    let mismatch = 0;
    const pairs = [];
    for (let i = 0; i < seeds.length; i++) {
      const o = oracle.trials[i];
      const w = wasmDepth.trials[i];
      const diff = o.floor !== w.floor || !!o.wipe !== !!w.wipe;
      if (diff) mismatch++;
      pairs.push({
        seed: seeds[i],
        oracle: { floor: o.floor, wipe: o.wipe, lost: o.lost, steps: o.steps, err: o.err },
        wasm: { floor: w.floor, wipe: w.wipe, lost: w.lost, steps: w.steps, error: w.error },
        dFloor: (w.floor || 0) - (o.floor || 0),
      });
    }

    const oFloors = oracle.trials.map((t) => t.floor);
    const wFloors = (wasmDepth.trials || []).map((t) => t.floor);
    const stats = (arr) => {
      const s = [...arr].sort((a, b) => a - b);
      const mean = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
      return {
        mean: +mean.toFixed(1),
        median: s[Math.floor(s.length / 2)],
        min: s[0],
        max: s[s.length - 1],
        ge450: s.filter((f) => f >= 450).length,
        ge400: s.filter((f) => f >= 400).length,
        ge300: s.filter((f) => f >= 300).length,
      };
    };

    console.log(`oracle regionDone:`, oracle.regionFlags);
    console.log(`oracle dexCap=${oracle.dexCap}  wasm under_dex_max=${dexMax}`);
    console.log(
      `oracle ${opts.seeds} seeds in ${oracle.ms.toFixed(0)}ms →`,
      stats(oFloors),
    );
    console.log(
      `wasm   ${opts.seeds} seeds in ${wasmMs.toFixed(0)}ms →`,
      stats(wFloors),
      `summary mean=${wasmDepth.mean_floor} p50=${wasmDepth.p50}`,
    );
    console.log(
      `[${mismatch === 0 ? 'PASS' : 'DIFF'}] seed mismatches: ${mismatch}/${seeds.length}`,
    );

    const shown = pairs.filter((p) => p.dFloor !== 0 || p.oracle.err || p.wasm.error);
    const sample = (shown.length ? shown : pairs).slice(0, 12);
    console.log('sample pairs (up to 12 diffs or first 12):');
    for (const p of sample) {
      console.log(
        `  seed ${p.seed}: oracle F${p.oracle.floor} wipe=${p.oracle.wipe}${p.oracle.lost ? `(${p.oracle.lost})` : ''}  wasm F${p.wasm.floor} wipe=${p.wasm.wipe}  Δ=${p.dFloor}`,
      );
    }

    if (mismatch) process.exitCode = 2;
  } finally {
    await eng.close?.();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
