#!/usr/bin/env node
/**
 * Seed-by-seed parity harness: Playwright Game.sandbox (oracle) vs Rust WASM.
 *
 * Usage:
 *   node scripts/wasm/parity.mjs
 *   node scripts/wasm/parity.mjs --fight zone:150 --seeds 60
 *   node scripts/wasm/parity.mjs --fight zone:150 --trace-seed 1000
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openEngine } from '../engine/runtime.mjs';

const root = new URL('../../', import.meta.url);

function parseArgs(argv) {
  const opts = {
    fight: null,
    seeds: 60,
    seedStart: 1000,
    traceSeed: null,
    phase2: false,
    xp: false,
    xpOnly: false,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fight') opts.fight = argv[++i];
    else if (a === '--seeds') opts.seeds = Number(argv[++i]);
    else if (a === '--seed-start') opts.seedStart = Number(argv[++i]);
    else if (a === '--trace-seed') opts.traceSeed = Number(argv[++i]);
    else if (a === '--phase2') opts.phase2 = true;
    else if (a === '--xp') opts.xp = true;
    else if (a === '--xp-only') { opts.xp = true; opts.xpOnly = true; }
    else if (a === '--json-out') opts.jsonOut = argv[++i];
  }
  return opts;
}

async function loadWasmEngine() {
  const wasmJsUrl = new URL('offline/wasm/pokecatch_wasm.js', root);
  const wasmBinUrl = new URL('offline/wasm/pokecatch_wasm_bg.wasm', root);
  const dataUrl = new URL('offline/data/game_data.json', root);

  const mod = await import(wasmJsUrl.href);
  const wasmBytes = await readFile(wasmBinUrl);
  await mod.default(wasmBytes);
  const dataBytes = await readFile(dataUrl);
  mod.init_game_data(dataBytes);
  const gameData = JSON.parse(dataBytes.toString('utf8'));
  return { wasm: mod, gameData };
}

/**
 * Default test cases covering every Phase 1 fight kind.
 * Teams are chosen to produce non-trivial mixed win/loss/multi-turn battles so RNG & formulas are thoroughly stressed!
 */
function buildDefaultCases(gameData) {
  const byKey = new Map(gameData.fights.map(f => [f.key, f]));
  const pick = (pred, fallbackKey) => {
    if (fallbackKey && byKey.has(fallbackKey)) return byKey.get(fallbackKey);
    return gameData.fights.find(pred);
  };

  // Non-trivial 6-mon Lv.100 teams (rank 0 and rank 3)
  const teamBase = [
    { uid: 'p1', id: 248, level: 100, rank: 0, shiny: false }, // Tyranitar
    { uid: 'p2', id: 384, level: 100, rank: 0, shiny: false }, // Rayquaza
    { uid: 'p3', id: 150, level: 100, rank: 0, shiny: false }, // Mewtwo
    { uid: 'p4', id: 445, level: 100, rank: 0, shiny: false }, // Garchomp
    { uid: 'p5', id: 376, level: 100, rank: 0, shiny: false }, // Metagross
    { uid: 'p6', id: 94,  level: 100, rank: 0, shiny: false }, // Gengar
  ];
  const teamRank3 = teamBase.map((m, i) => ({ ...m, uid: `r${i + 1}`, rank: 3, shiny: i % 2 === 0 }));
  const teamLv60 = teamBase.map((m, i) => ({ ...m, uid: `l${i + 1}`, level: 60 }));

  const cases = [];
  const addCase = (label, fight, team) => {
    if (fight) cases.push({ label, fight, team });
  };

  addCase('zone:150 (Mewtwo)', pick(f => f.key === 'zone:150'), teamBase);
  addCase('zone:144 (Articuno)', pick(f => f.key === 'zone:144'), teamLv60);
  addCase('elite:150:1 (Mewtwo Elite I)', pick(f => f.key === 'elite:150:1'), teamRank3);
  addCase('elite:150:c1 (Mewtwo Chroma)', pick(f => f.key === 'elite:150:c1'), teamRank3);
  addCase('legmega (first available)', pick(f => f.kind === 'legmega'), teamRank3);
  addCase('mega (weather MegaChapter)', pick(f => f.kind === 'mega'), teamBase);
  addCase('gym (Kanto League)', pick(f => f.kind === 'gym' && f.reg === 'kanto'), teamLv60);
  addCase('league (Kanto Elite League I)', pick(f => f.kind === 'league' && f.reg === 'kanto' && f.tier === 1), teamRank3);
  addCase('wb (Arceus capture)', pick(f => f.kind === 'wb' && f.phase === 'capture') || pick(f => f.kind === 'wb'), teamBase);

  return cases;
}

async function runOracleTrials(page, fight, team, seeds) {
  return page.evaluate(
    async ({ fight, team, seeds }) => {
      const N = window.__pcwrNS;
      const G = N.Game;
      const A = N.Adventure;
      const { loadScenario, prepareScenario, catalog } = await import('/scenarios.mjs');
      const catEntry = catalog(N).find(x => x.key === fight.key);
      const snap = catEntry?.template ? { ...catEntry.template } : null;
      const base = G.freshState();
      base.muted = true;
      base.road = null;
      base.trainer = { name: 'BOX' };
      base.mons = team.map(m => ({
        uid: m.uid,
        id: m.id,
        level: m.level,
        xp: 0,
        rank: m.rank || 0,
        shiny: !!m.shiny,
        caughtAt: 1,
        reg: G.regionOfDex(m.id),
        ...(m.taste ? { taste: m.taste } : {}),
        ...(m.ban?.length ? { ban: m.ban } : {}),
      }));
      base.team = team.map(m => m.uid);
      G.sandbox(base, () => {
        A.ensure();
      });

      const cleanup = await loadScenario(N, base, fight.key, snap, snap?.when ?? null, null);
      try {
      const prep = prepareScenario(N, base, fight.key, snap, snap?.when ?? null, null);
      const pf = prep.fight;
      const when = prep.when;

      // Compute exact weather & is_night INSIDE sandbox at `when`
      let activeWeather = null;
      let activeNight = false;
      G.sandbox(JSON.parse(JSON.stringify(base)), () => {
        if (when != null) G.setClock(when);
        const adv = A.ensure();
        let nodeForWeather = null;
        if (pf.kind === 'mega') {
          const mc = N.MegaChapters.RAIDS.find(r => r.key === pf.mch);
          nodeForWeather = { bg: N.STORY.CHAPTERS[pf.ch]?.steps?.[0]?.bg || 'lake', ch: pf.ch, weather: mc?.when };
        }
        activeWeather = N.WEATHER?.current?.(nodeForWeather)?.key || (typeof N.WEATHER?.current?.(nodeForWeather) === 'string' ? N.WEATHER.current(nodeForWeather) : null);
        activeNight = N.DAYTIME?.phase?.()?.key === 'night';
        if (when != null) G.setClock(null);
      });

      const trials = [];
      const tStart = performance.now();
      for (const seed of seeds) {
        const clone = JSON.parse(JSON.stringify(base));
        let res = null;
        G.sandbox(clone, () => {
          res = PCWR.sim.trialInSandbox(pf, seed, when);
        });
        trials.push({
          seed,
          win: !!res.win,
          prog: Number(res.prog || 0),
          steps: Number(res.steps || 0),
          error: res.error || null,
        });
      }
      const elapsedMs = performance.now() - tStart;
      return { trials, activeWeather, activeNight, pfKey: pf.key, pfShiny: typeof pf.shiny === 'boolean' ? pf.shiny : null, elapsedMs };
      } finally {
        cleanup();
      }
    },
    { fight, team, seeds },
  );
}

async function runPhase2Parity(page, wasm, gameData, seeds) {
  let totalChecks = 0;
  let totalMismatch = 0;

  // 1. WorldBoss Shield (`WorldBoss.plan` exact damage/duration)
  const wbTeam = [
    { uid: 'w1', id: 150, level: 100, rank: 3, shiny: true },
    { uid: 'w2', id: 384, level: 100, rank: 2, shiny: false },
    { uid: 'w3', id: 445, level: 100, rank: 1, shiny: true },
    { uid: 'w4', id: 248, level: 100, rank: 0, shiny: false },
    { uid: 'w5', id: 376, level: 100, rank: 4, shiny: false },
    { uid: 'w6', id: 149, level: 100, rank: 0, shiny: true },
  ];
  for (const boost of [1.0, 1.5, 2.0]) {
    const oracleWb = await page.evaluate(({ team, boost }) => {
      const WB = window.__pcwrNS.WorldBoss;
      const exp = WB.plan(team, boost, 0.5);
      const lo = WB.plan(team, boost, 0);
      const hi = WB.plan(team, boost, 1);
      return { dur: exp.dur, expected: exp.dmg, low: lo.dmg, high: hi.dmg };
    }, { team: wbTeam, boost });

    const wasmWb = JSON.parse(
      wasm.call_json(JSON.stringify({ op: 'wb_shield', team: wbTeam, boost })),
    );
    const ok =
      Math.abs(oracleWb.dur - wasmWb.dur) < 1e-9 &&
      oracleWb.expected === wasmWb.expected &&
      oracleWb.low === wasmWb.low &&
      oracleWb.high === wasmWb.high;
    totalChecks++;
    if (!ok) totalMismatch++;
    console.log(
      `[${ok ? 'PASS' : 'DIFF'}] wb:shield (boost=${boost})`.padEnd(42) +
        `oracle=${oracleWb.expected} (${oracleWb.low}..${oracleWb.high})  wasm=${wasmWb.expected} (${wasmWb.low}..${wasmWb.high})`,
    );
  }

  // 2. Today Shiny Raid (2+2 allies)
  const raidFight = gameData.fights.find(f => f.kind === 'raid');
  if (raidFight) {
    const myTwo = [
      { uid: 'rm1', id: 248, level: 100, rank: 0, shiny: false },
      { uid: 'rm2', id: 445, level: 100, rank: 0, shiny: false },
    ];
    const oracleRaid = await page.evaluate(
      async ({ fight, myTwo, seeds }) => {
        const N = window.__pcwrNS;
        const G = N.Game;
        const A = N.Adventure;
        const { loadScenario, prepareScenario, catalog } = await import('/scenarios.mjs');
        const catEntry = catalog(N).find(x => x.key === fight.key);
        const snap = catEntry?.template ? { ...catEntry.template } : null;
        const base = G.freshState();
        base.muted = true;
        base.road = null;
        base.trainer = { name: 'BOX' };
        base.mons = myTwo.map(m => ({
          uid: m.uid, id: m.id, level: m.level, xp: 0, rank: m.rank || 0, shiny: !!m.shiny,
          caughtAt: 1, reg: G.regionOfDex(m.id),
        }));
        base.team = myTwo.map(m => m.uid);
        G.sandbox(base, () => { A.ensure(); });
        const cleanup = await loadScenario(N, base, fight.key, snap, snap?.when ?? null, null);
        try {
          const prep = prepareScenario(N, base, fight.key, snap, snap?.when ?? null, null);
          const pf = prep.fight;
          const when = prep.when;
          const reg = pf.reg || 'kanto';
          const tKey = N.Raids.teamKey ? N.Raids.teamKey(reg) : ('raid:' + reg);
          base.eventTeams = { ...(base.eventTeams || {}), [tKey]: myTwo.map(m => m.uid) };
          let raidBoss = null;
          let raidAllies = [];
          let raidWeather = null;
          let raidNight = false;
          let raidShiny = true;
          G.sandbox(JSON.parse(JSON.stringify(base)), () => {
            if (when != null) G.setClock(when);
            if (A.startRaid(reg)) {
              const bNode = (A.ensure().nodes || []).find(n => n?.raid || n?.type === 'static');
              raidBoss = bNode?.id || pf.foe || fight.foe;
              raidWeather = bNode?.weather || null;
              raidShiny = bNode?.shiny !== false;
              raidNight = N.DAYTIME?.phase?.()?.key === 'night';
              const fullTeam = N.Raids.team?.() || [];
              const mineUids = new Set(myTwo.map(m => m.uid));
              raidAllies = fullTeam
                .filter(u => !mineUids.has(u))
                .map(u => N.Raids.allyMon?.(u) || G.monByUid?.(u))
                .filter(Boolean)
                .map((m, idx) => ({
                  uid: m.uid || `ra${idx}`,
                  id: m.id,
                  level: m.level || 100,
                  rank: m.rank || 0,
                  shiny: !!m.shiny,
                }));
            }
            if (when != null) G.setClock(null);
          });

          const t0 = performance.now();
          const trials = [];
          for (const seed of seeds) {
            const clone = JSON.parse(JSON.stringify(base));
            const res = PCWR.sim.raidTrial(pf, clone, seed);
            trials.push({
              seed,
              win: !!res?.win,
              prog: Number(res?.prog || 0),
              steps: Number(res?.steps || 0),
              error: res ? null : 'raid would not start',
            });
          }
          return {
            trials,
            pfKey: pf.key,
            raidBoss,
            raidAllies,
            raidWeather,
            raidNight,
            raidShiny,
            elapsedMs: performance.now() - t0,
          };
        } finally {
          cleanup();
        }
      },
      { fight: raidFight, myTwo, seeds },
    );

    const t0 = performance.now();
    const wasmRaid = JSON.parse(
      wasm.call_json(
        JSON.stringify({
          op: 'run_trials',
          fight: {
            ...raidFight,
            key: oracleRaid.pfKey || raidFight.key,
            raid_boss: oracleRaid.raidBoss,
            raid_allies: oracleRaid.raidAllies,
            weather: oracleRaid.raidWeather,
            is_night: oracleRaid.raidNight,
            shiny: oracleRaid.raidShiny,
          },
          team: myTwo,
          seeds,
        }),
      ),
    );
    const wasmMs = performance.now() - t0;
    let mm = 0;
    let firstDiff = null;
    for (let i = 0; i < seeds.length; i++) {
      const o = oracleRaid.trials[i];
      const w = wasmRaid.trials[i];
      if (o.win !== w.win || Math.abs(o.prog - w.prog) >= 1e-9 || o.error || w.error) {
        mm++;
        if (!firstDiff) firstDiff = { seed: seeds[i], oracle: o, wasm: w };
      }
    }
    totalChecks += seeds.length;
    totalMismatch += mm;
    const oW = oracleRaid.trials.filter(t => t.win).length;
    const wW = wasmRaid.trials.filter(t => t.win).length;
    const sp = wasmMs > 0 ? (oracleRaid.elapsedMs / wasmMs).toFixed(1) : 'inf';
    console.log(
      `[${mm === 0 ? 'PASS' : 'DIFF'}] ${'raid (Today Shiny Raid 2+2)'.padEnd(34)} oracle=${oW}/${seeds.length} (${oracleRaid.elapsedMs.toFixed(1)}ms)  wasm=${wW}/${seeds.length} (${wasmMs.toFixed(2)}ms, ${sp}x)  mismatch=${mm}`,
    );
    if (firstDiff) console.log('   first diff:', JSON.stringify(firstDiff));
  }

  // 3. Candy Factory (`candy` probe floor + full depth run)
  const candyFight = gameData.fights.find(f => f.kind === 'candy');
  if (candyFight) {
    const candyTeam = [
      { uid: 'c1', id: 248, level: 100, rank: 0, shiny: false },
      { uid: 'c2', id: 384, level: 100, rank: 0, shiny: false },
      { uid: 'c3', id: 150, level: 100, rank: 0, shiny: false },
      { uid: 'c4', id: 445, level: 100, rank: 0, shiny: false },
      { uid: 'c5', id: 376, level: 100, rank: 0, shiny: false },
      { uid: 'c6', id: 149, level: 100, rank: 0, shiny: false },
    ];
    const candySeeds = seeds.slice(0, 12);
    const probeFloor = 24;

    const oracleCandy = await page.evaluate(
      async ({ fight, team, candySeeds, probeFloor }) => {
        const N = window.__pcwrNS;
        const G = N.Game;
        const A = N.Adventure;
        const { loadScenario, prepareScenario, catalog } = await import('/scenarios.mjs');
        const catEntry = catalog(N).find(x => x.key === fight.key);
        const snap = catEntry?.template ? { ...catEntry.template } : null;
        const base = G.freshState();
        base.muted = true;
        base.road = null;
        base.trainer = { name: 'BOX' };
        base.mons = team.map(m => ({
          uid: m.uid, id: m.id, level: m.level, xp: 0, rank: m.rank || 0, shiny: !!m.shiny,
          caughtAt: 1, reg: G.regionOfDex(m.id),
        }));
        base.team = team.map(m => m.uid);
        G.sandbox(base, () => { A.ensure(); });
        const cleanup = await loadScenario(N, base, fight.key, snap, snap?.when ?? null, null);
        try {
          const prep = prepareScenario(N, base, fight.key, snap, snap?.when ?? null, null);
          const pf = prep.fight;
          let day = null, ctype = null, dexMax = 151;
          G.sandbox(JSON.parse(JSON.stringify(base)), () => {
            const td = N.CandyRun.today?.();
            day = td?.day || snap?.day || '2026-01-01';
            ctype = td?.type || snap?.type || 'normal';
            dexMax = N.CandyRun.maxDex?.() || 151;
          });

          const uids = team.map(m => m.uid);
          const t0 = performance.now();
          const floorTrials = candySeeds.map(s => {
            const st = PCWR.candyRun.prepareState(base, uids);
            const r = PCWR.candyRun.trialCandyFloor(pf, st, s, uids, probeFloor);
            return { seed: s, win: !!r.win, prog: Number(r.prog || 0), steps: Number(r.steps || 0) };
          });
          const floorMs = performance.now() - t0;

          const t1 = performance.now();
          const depthSeeds = candySeeds.slice(0, 6);
          const depthTrials = depthSeeds.map(s => {
            const st = PCWR.candyRun.prepareState(base, uids);
            const r = PCWR.candyRun.trialCandyRun(pf, st, s, uids);
            return { seed: s, floor: Number(r.floor || 0), wipe: !!r.wipe, steps: Number(r.steps || 0) };
          });
          const depthMs = performance.now() - t1;

          return { pfKey: pf.key, day, ctype, dexMax, floorTrials, floorMs, depthTrials, depthMs, depthSeeds };
        } finally {
          cleanup();
        }
      },
      { fight: candyFight, team: candyTeam, candySeeds, probeFloor },
    );

    const candySpec = {
      ...candyFight,
      key: oracleCandy.pfKey || candyFight.key,
      candy_day: oracleCandy.day,
      candy_type: oracleCandy.ctype,
      candy_start: 1,
      candy_dex_max: oracleCandy.dexMax,
      candy_max_floor: 300,
    };

    const tf0 = performance.now();
    const wasmFloor = JSON.parse(
      wasm.call_json(
        JSON.stringify({
          op: 'candy_floor_trials',
          fight: candySpec,
          team: candyTeam,
          floor: probeFloor,
          seeds: candySeeds,
        }),
      ),
    );
    const wfMs = performance.now() - tf0;
    let fmm = 0;
    let fDiff = null;
    for (let i = 0; i < candySeeds.length; i++) {
      const o = oracleCandy.floorTrials[i];
      const w = wasmFloor.trials[i];
      if (o.win !== w.win || Math.abs(o.prog - w.prog) >= 1e-9) {
        fmm++;
        if (!fDiff) fDiff = { seed: candySeeds[i], oracle: o, wasm: w };
      }
    }
    totalChecks += candySeeds.length;
    totalMismatch += fmm;
    const fSp = wfMs > 0 ? (oracleCandy.floorMs / wfMs).toFixed(1) : 'inf';
    console.log(
      `[${fmm === 0 ? 'PASS' : 'DIFF'}] ${'candy:probe (floor 24)'.padEnd(34)} oracle=${oracleCandy.floorTrials.filter(t => t.win).length}/${candySeeds.length} (${oracleCandy.floorMs.toFixed(1)}ms)  wasm=${wasmFloor.wins}/${candySeeds.length} (${wfMs.toFixed(2)}ms, ${fSp}x)  mismatch=${fmm}`,
    );
    if (fDiff) console.log('   first diff:', JSON.stringify(fDiff));

    const td0 = performance.now();
    const wasmDepth = JSON.parse(
      wasm.call_json(
        JSON.stringify({
          op: 'candy_trials',
          fight: candySpec,
          team: candyTeam,
          seeds: oracleCandy.depthSeeds,
        }),
      ),
    );
    const wdMs = performance.now() - td0;
    let dmm = 0;
    let dDiff = null;
    for (let i = 0; i < oracleCandy.depthSeeds.length; i++) {
      const o = oracleCandy.depthTrials[i];
      const w = wasmDepth.trials[i];
      if (o.floor !== w.floor || o.wipe !== w.wipe) {
        dmm++;
        if (!dDiff) dDiff = { seed: oracleCandy.depthSeeds[i], oracle: o, wasm: w };
      }
    }
    totalChecks += oracleCandy.depthSeeds.length;
    totalMismatch += dmm;
    const dSp = wdMs > 0 ? (oracleCandy.depthMs / wdMs).toFixed(1) : 'inf';
    const oMean = (oracleCandy.depthTrials.reduce((s, t) => s + t.floor, 0) / oracleCandy.depthTrials.length).toFixed(1);
    console.log(
      `[${dmm === 0 ? 'PASS' : 'DIFF'}] ${'candy:depth (full run)'.padEnd(34)} oracle=F${oMean} (${oracleCandy.depthMs.toFixed(1)}ms)  wasm=F${wasmDepth.mean_floor.toFixed(1)} (${wdMs.toFixed(2)}ms, ${dSp}x)  mismatch=${dmm}`,
    );
    if (dDiff) {
      console.log('   candy depth pairs:');
      for (let i = 0; i < oracleCandy.depthSeeds.length; i++) {
        console.log('    ', oracleCandy.depthSeeds[i], 'oracle=', oracleCandy.depthTrials[i], 'wasm=', wasmDepth.trials[i]);
      }
    }
  }

  // 4. Underground expedition (probe reach + depth floors)
  const underFight =
    gameData.fights.find((f) => f.kind === 'underground' && f.key?.includes('volcanic')) ||
    gameData.fights.find((f) => f.kind === 'underground');
  if (underFight) {
    const underTeam = [
      { uid: 'u1', id: 130, level: 100, rank: 2, shiny: true },
      { uid: 'u2', id: 248, level: 100, rank: 2, shiny: true },
      { uid: 'u3', id: 483, level: 100, rank: 3, shiny: false },
    ];
    const underSeeds = seeds.slice(0, 6);
    const probeFloor = 160;

    const oracleUnder = await page.evaluate(
      async ({ fight, team, underSeeds, probeFloor }) => {
        const N = window.__pcwrNS;
        const G = N.Game;
        const A = N.Adventure;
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

        const pf = {
          ...fight,
          theme: fight.theme || fight.key?.split(':')[1] || 'volcanic',
          start: fight.template?.start || 150,
          under_start: fight.template?.start || 150,
        };
        const uids = team.map((m) => m.uid);
        const t0 = performance.now();
        const floorTrials = [];
        for (const s of underSeeds) {
          const st = PCWR.undergroundRun.prepareState(base, uids);
          const r = await PCWR.undergroundRun.trialUnderFloor(pf, st, s, uids, probeFloor);
          floorTrials.push({
            seed: s,
            win: !!r.win,
            prog: Number(r.prog || 0),
            steps: Number(r.steps || 0),
            floor: Number(r.floor || 0),
          });
        }
        const floorMs = performance.now() - t0;

        const depthSeeds = underSeeds.slice(0, 4);
        const t1 = performance.now();
        const depthTrials = [];
        for (const s of depthSeeds) {
          const st = PCWR.undergroundRun.prepareState(base, uids);
          const r = await PCWR.undergroundRun.trialUnderRun(pf, st, s, uids);
          depthTrials.push({
            seed: s,
            floor: Number(r.floor || 0),
            wipe: !!r.wipe,
            steps: Number(r.steps || 0),
          });
        }
        const depthMs = performance.now() - t1;
        return {
          pf,
          floorTrials,
          floorMs,
          depthTrials,
          depthMs,
          depthSeeds,
        };
      },
      { fight: underFight, team: underTeam, underSeeds, probeFloor },
    );

    // freshState has no regionDone → game pool cap is 151 (matches Underground `Z`)
    const underSpec = {
      key: underFight.key,
      kind: 'underground',
      under_theme: oracleUnder.pf.theme,
      under_start: oracleUnder.pf.start || 150,
      under_best: 179,
      under_dex_max: 151,
      // Match CONFIG.UNDERGROUND.FLOORS (was wrongly 300 and capped strong teams).
      under_max_floor: gameData.config?.UNDERGROUND?.FLOORS || 1000,
      under_force_max_level: true,
      // freshState oracle has no gym badges → Adventure `_t()` casino off.
      casino_ok: false,
      trainer_key: ':',
    };

    const tf0 = performance.now();
    const wasmFloor = JSON.parse(
      wasm.call_json(
        JSON.stringify({
          op: 'underground_floor_trials',
          fight: underSpec,
          team: underTeam,
          floor: probeFloor,
          seeds: underSeeds,
        }),
      ),
    );
    const wfMs = performance.now() - tf0;
    let fmm = 0;
    let fDiff = null;
    for (let i = 0; i < underSeeds.length; i++) {
      const o = oracleUnder.floorTrials[i];
      const w = wasmFloor.trials[i];
      if (o.win !== w.win) {
        fmm++;
        if (!fDiff) fDiff = { seed: underSeeds[i], oracle: o, wasm: w };
      }
    }
    totalChecks += underSeeds.length;
    totalMismatch += fmm;
    console.log(
      `[${fmm === 0 ? 'PASS' : 'DIFF'}] ${'under:probe (floor 160)'.padEnd(34)} oracle=${oracleUnder.floorTrials.filter((t) => t.win).length}/${underSeeds.length} (${oracleUnder.floorMs.toFixed(1)}ms)  wasm=${wasmFloor.wins}/${underSeeds.length} (${wfMs.toFixed(2)}ms)  mismatch=${fmm}`,
    );
    if (fDiff) console.log('   first diff:', JSON.stringify(fDiff));

    const td0 = performance.now();
    const wasmDepth = JSON.parse(
      wasm.call_json(
        JSON.stringify({
          op: 'underground_trials',
          fight: underSpec,
          team: underTeam,
          seeds: oracleUnder.depthSeeds,
        }),
      ),
    );
    const wdMs = performance.now() - td0;
    let dmm = 0;
    let dDiff = null;
    for (let i = 0; i < oracleUnder.depthSeeds.length; i++) {
      const o = oracleUnder.depthTrials[i];
      const w = wasmDepth.trials[i];
      if (o.floor !== w.floor) {
        dmm++;
        if (!dDiff) dDiff = { seed: oracleUnder.depthSeeds[i], oracle: o, wasm: w };
      }
    }
    totalChecks += oracleUnder.depthSeeds.length;
    totalMismatch += dmm;
    const oMean = (
      oracleUnder.depthTrials.reduce((s, t) => s + t.floor, 0) / oracleUnder.depthTrials.length
    ).toFixed(1);
    console.log(
      `[${dmm === 0 ? 'PASS' : 'DIFF'}] ${'under:depth'.padEnd(34)} oracle=F${oMean} (${oracleUnder.depthMs.toFixed(1)}ms)  wasm=F${wasmDepth.mean_floor.toFixed(1)} (${wdMs.toFixed(2)}ms)  mismatch=${dmm}`,
    );
    if (dDiff) {
      console.log('   under depth pairs:');
      for (let i = 0; i < oracleUnder.depthSeeds.length; i++) {
        console.log(
          '    ',
          oracleUnder.depthSeeds[i],
          'oracle=',
          oracleUnder.depthTrials[i],
          'wasm=',
          wasmDepth.trials[i],
        );
      }
    }
  }

  return { totalChecks, totalMismatch };
}

async function runXpParity(page, wasm, opts) {
  const xpSeeds =
    opts.traceSeed != null
      ? [opts.traceSeed]
      : Array.from({ length: 16 }, (_, i) => 200 + i);

  // 5 cases covering league full-clear, mid-battle level-up, partial wipe XP,
  // non-league story gym (wild + random trainers + XP_LOW), and wild routeGrind.
  const xpCases = [
    {
      label: 'xp:gym:9 (Lorelei full clear)',
      fight: { key: 'gym:9', kind: 'gym', ch: 9, from: 9, reg: 'kanto', gym: true, routeGrind: false },
      unlocked: 13,
      team: [
        { uid: 'x1', id: 150, level: 100, xp: 0, rank: 0, shiny: false },
        { uid: 'x2', id: 25, level: 60, xp: 100, rank: 0, shiny: false },
      ],
    },
    {
      label: 'xp:gym:9 (mid-battle level-up)',
      fight: { key: 'gym:9', kind: 'gym', ch: 9, from: 9, reg: 'kanto', gym: true, routeGrind: false },
      unlocked: 13,
      team: [
        { uid: 'x1', id: 150, level: 100, xp: 0, rank: 0, shiny: false },
        { uid: 'x2', id: 25, level: 12, xp: 0, rank: 1, shiny: false },
      ],
    },
    {
      label: 'xp:gym:13 (Champ partial/close)',
      fight: { key: 'gym:13', kind: 'gym', ch: 13, from: 13, reg: 'kanto', gym: true, routeGrind: false },
      unlocked: 13,
      team: [
        { uid: 'x1', id: 6, level: 88, xp: 0, rank: 0, shiny: false },
        { uid: 'x2', id: 9, level: 86, xp: 0, rank: 0, shiny: false },
        { uid: 'x3', id: 3, level: 85, xp: 0, rank: 0, shiny: false },
      ],
    },
    {
      label: 'xp:gym:0 (Pewter wild+trainers)',
      fight: { key: 'gym:0', kind: 'gym', ch: 0, from: 0, reg: 'kanto', gym: true, routeGrind: false },
      unlocked: 13,
      team: [
        { uid: 'x1', id: 1, level: 20, xp: 0, rank: 0, shiny: false },
        { uid: 'x2', id: 25, level: 8, xp: 0, rank: 0, shiny: false },
      ],
    },
    {
      label: 'xp:route:20 (Johto wild grind)',
      fight: { key: 'route:20', kind: 'gym', ch: 20, from: 20, reg: 'johto', gym: false, routeGrind: true },
      unlocked: 30,
      team: [
        { uid: 'x1', id: 160, level: 65, xp: 0, rank: 0, shiny: false },
        { uid: 'x2', id: 172, level: 30, xp: 0, rank: 0, shiny: false },
      ],
    },
  ];

  let totalChecks = 0;
  let totalMismatch = 0;
  const rows = [];

  for (const c of xpCases) {
    const oracle = await page.evaluate(({ fight, unlocked, team, seeds }) => {
      const N = window.__pcwrNS;
      const G = N.Game;
      const A = N.Adventure;
      const base = G.freshState();
      base.muted = true;
      base.road = null;
      base.trainer = { name: 'BOX' };
      base.wildCount = 0;
      base.mons = team.map(m => ({
        uid: m.uid,
        id: m.id,
        level: m.level,
        xp: m.xp || 0,
        rank: m.rank || 0,
        shiny: !!m.shiny,
        caughtAt: 1,
        reg: G.regionOfDex(m.id),
      }));
      base.team = team.map(m => m.uid);
      // Ensure adventure state & unlocked progress match
      G.sandbox(base, () => {
        const adv = A.ensure();
        adv.unlocked = unlocked;
        adv.chapter = fight.ch;
        // Mark townAt fresh so non-league buildChapter does not inject random town events
        adv.townAt = G.time();
        adv.townAny = G.now();
        // Match completed save gifts for route items if none
        adv.gifts = adv.gifts || {};
      });

      // Extract exact frontier xpRegion & levelCap inside sandbox
      let xpRegion = fight.reg;
      let levelCap = N.CONFIG.MAX_LEVEL || 100;
      let isNight = false;
      let trainerKey = ':';
      G.sandbox(JSON.parse(JSON.stringify(base)), () => {
        const adv = A.ensure();
        let w = adv.unlocked || 0;
        while (w > 0 && !N.STORY.regionOf(w).open) w--;
        xpRegion = N.STORY.regionOf(w)?.key || fight.reg;
        levelCap = G.levelCap ? G.levelCap() : (N.CONFIG.MAX_LEVEL || 100);
        isNight = N.DAYTIME?.phase?.()?.key === 'night';
        trainerKey = `${G.S.trainer?.since ?? ''}:${G.S.trainer?.id ?? ''}`;
      });

      const t0 = performance.now();
      const trials = [];
      for (const seed of seeds) {
        const clone = JSON.parse(JSON.stringify(base));
        let res = { xp: 0, steps: 0, win: false, prog: 0 };
        G.sandbox(clone, () => {
          const before = {};
          for (const m of team) {
            const cur = G.getMon(m.uid);
            if (cur) before[m.uid] = [cur.level, cur.xp];
          }
          const r = PCWR.sim.trialInSandbox(fight, seed);
          let totalXp = 0;
          for (const m of team) {
            const cur = G.getMon(m.uid);
            if (cur && before[m.uid]) {
              const [lv0, xp0] = before[m.uid];
              if (cur.level > lv0 || (cur.level === lv0 && cur.xp > xp0)) {
                let sum = cur.xp - xp0;
                for (let l = lv0; l < cur.level; l++) {
                  sum += Math.max(0, +G.xpForNext(l, cur) || 0);
                }
                totalXp += Math.max(0, sum);
              }
            }
          }
          res = {
            seed,
            xp: totalXp,
            steps: Math.max(0, +r?.steps || 0),
            win: !!r?.win,
            prog: Number(r?.prog || 0),
          };
        });
        trials.push(res);
      }
      return {
        trials,
        xpRegion,
        levelCap,
        isNight,
        trainerKey,
        elapsedMs: performance.now() - t0,
      };
    }, { fight: c.fight, unlocked: c.unlocked, team: c.team, seeds: xpSeeds });

    const wasmFight = {
      key: c.fight.key,
      kind: 'gym',
      ch: c.fight.ch,
      from: c.fight.from,
      reg: c.fight.reg,
      route_grind: !!c.fight.routeGrind,
      track_xp: true,
      is_night: oracle.isNight,
      xp_region: oracle.xpRegion,
      xp_level_cap: oracle.levelCap,
      xp_buff_mult: 1.0,
      wild_count: 0,
      trainer_key: oracle.trainerKey,
    };

    const t0 = performance.now();
    const wasmResp = JSON.parse(
      wasm.call_json(
        JSON.stringify({
          op: 'xp_trials',
          fight: wasmFight,
          team: c.team,
          seeds: xpSeeds,
          trace: opts.traceSeed != null,
        }),
      ),
    );
    const wasmMs = performance.now() - t0;

    let mm = 0;
    let firstDiff = null;
    for (let i = 0; i < xpSeeds.length; i++) {
      const o = oracle.trials[i];
      const w = wasmResp.trials[i];
      const ok =
        o.xp === w.xp &&
        o.steps === w.steps &&
        o.win === w.win &&
        Math.abs(o.prog - w.prog) < 1e-9 &&
        !w.error;
      if (!ok) {
        mm++;
        if (!firstDiff) firstDiff = { seed: xpSeeds[i], oracle: o, wasm: w };
      }
    }
    totalChecks += xpSeeds.length;
    totalMismatch += mm;
    const oAvgXp = (oracle.trials.reduce((s, r) => s + r.xp, 0) / oracle.trials.length).toFixed(0);
    const wAvgXp = Number(wasmResp.avg_xp || 0).toFixed(0);
    const sp = wasmMs > 0 ? (oracle.elapsedMs / wasmMs).toFixed(1) : 'inf';
    console.log(
      `[${mm === 0 ? 'PASS' : 'DIFF'}] ${c.label.padEnd(34)} oracle=xp:${oAvgXp} (${oracle.elapsedMs.toFixed(1)}ms)  wasm=xp:${wAvgXp} (${wasmMs.toFixed(2)}ms, ${sp}x)  mismatch=${mm}`,
    );
    if (firstDiff) {
      console.log('   first diff:', JSON.stringify({
        seed: firstDiff.seed,
        oracle: firstDiff.oracle,
        wasm: { ...firstDiff.wasm, trace: undefined },
      }));
      if (firstDiff.wasm.trace?.length) {
        console.log('   wasm trace (first 30 lines):');
        for (const line of firstDiff.wasm.trace.slice(0, 30)) console.log('     ', line);
      }
    }
    rows.push({
      label: c.label,
      seeds: xpSeeds.length,
      mismatch: mm,
      oracleAvgXp: Number(oAvgXp),
      wasmAvgXp: Number(wAvgXp),
      firstDiff: firstDiff ? { seed: firstDiff.seed, oracle: firstDiff.oracle, wasm: { ...firstDiff.wasm, trace: undefined } } : null,
    });
  }

  return { totalChecks, totalMismatch, rows };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { wasm, gameData } = await loadWasmEngine();
  const engine = await openEngine();

  try {
    const report = {
      build: gameData.meta?.build || null,
      file: gameData.meta?.file || null,
      ranAt: new Date().toISOString(),
      combat: [],
      xp: [],
    };
    let cases = opts.xpOnly ? [] : buildDefaultCases(gameData);
    if (opts.fight) {
      const f = gameData.fights.find(x => x.key === opts.fight);
      if (!f) throw new Error(`Fight not found: ${opts.fight}`);
      cases = [
        {
          label: f.key,
          fight: f,
          team: buildDefaultCases(gameData)[0].team,
        },
      ];
    }

    const seeds =
      opts.traceSeed != null
        ? [opts.traceSeed]
        : Array.from({ length: opts.seeds }, (_, i) => opts.seedStart + i);

    let totalSeeds = 0;
    let totalMismatch = 0;

    for (const c of cases) {
      const oracle = await runOracleTrials(engine.page, c.fight, c.team, seeds);

      const fightSpec = {
        ...c.fight,
        key: oracle.pfKey || c.fight.key,
        weather: c.fight.weather || oracle.activeWeather,
        is_night: oracle.activeNight,
        ...(oracle.pfShiny != null ? { shiny: oracle.pfShiny } : {}),
      };
      const t0 = performance.now();
      const wasmResp = JSON.parse(
        wasm.call_json(
          JSON.stringify({
            op: 'run_trials',
            fight: fightSpec,
            team: c.team,
            seeds,
            trace: opts.traceSeed != null,
          }),
        ),
      );
      const wasmMs = performance.now() - t0;

      let mismatch = 0;
      let firstDiff = null;
      for (let i = 0; i < seeds.length; i++) {
        const o = oracle.trials[i];
        const w = wasmResp.trials[i];
        const winSame = o.win === w.win;
        const stepsSame = o.steps === w.steps;
        const progDiff = Math.abs(o.prog - w.prog);
        const ok = winSame && stepsSame && progDiff < 1e-9 && !o.error && !w.error;
        if (!ok) {
          mismatch++;
          if (!firstDiff) firstDiff = { seed: seeds[i], oracle: o, wasm: w };
        }
      }
      totalSeeds += seeds.length;
      totalMismatch += mismatch;

      const oWins = oracle.trials.filter(t => t.win).length;
      const wWins = wasmResp.trials.filter(t => t.win).length;
      const status = mismatch === 0 ? 'PASS' : 'DIFF';
      const speedup = wasmMs > 0 ? (oracle.elapsedMs / wasmMs).toFixed(1) : 'inf';
      console.log(
        `[${status}] ${c.label.padEnd(34)} oracle=${oWins}/${seeds.length} (${oracle.elapsedMs.toFixed(1)}ms)  wasm=${wWins}/${seeds.length} (${wasmMs.toFixed(2)}ms, ${speedup}x)  mismatch=${mismatch}`,
      );
      if (firstDiff) {
        console.log('   first diff:', JSON.stringify({
          seed: firstDiff.seed,
          oracle: firstDiff.oracle,
          wasm: { ...firstDiff.wasm, trace: undefined },
        }));
        if (firstDiff.wasm.trace?.length) {
          console.log('   wasm trace (first 30 lines):');
          for (const line of firstDiff.wasm.trace.slice(0, 30)) console.log('     ', line);
        }
      }
      report.combat.push({
        label: c.label,
        seeds: seeds.length,
        mismatch,
        oracleWins: oWins,
        wasmWins: wWins,
        firstDiff: firstDiff ? { seed: firstDiff.seed, oracle: firstDiff.oracle, wasm: { ...firstDiff.wasm, trace: undefined } } : null,
      });
    }

    if (opts.phase2 && !opts.xpOnly) {
      console.log('\n--- Phase 2 Activity Parity (wb:shield, raid, candy) ---');
      const p2 = await runPhase2Parity(engine.page, wasm, gameData, seeds);
      totalSeeds += p2.totalChecks;
      totalMismatch += p2.totalMismatch;
    }

    if (opts.xp || opts.phase2) {
      console.log('\n--- Phase 3 Training XP Parity (league, mid-battle level-up, wipe, wild grind) ---');
      const xpRes = await runXpParity(engine.page, wasm, opts);
      totalSeeds += xpRes.totalChecks;
      totalMismatch += xpRes.totalMismatch;
      report.xp = xpRes.rows;
    }

    report.totalSeeds = totalSeeds;
    report.totalMismatch = totalMismatch;
    report.ok = totalMismatch === 0;
    if (opts.jsonOut) {
      await writeFile(opts.jsonOut, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    console.log(`\nSummary: ${totalSeeds - totalMismatch}/${totalSeeds} seeds exact match (${totalMismatch} mismatches).`);
    if (totalMismatch > 0) process.exitCode = 1;
  } finally {
    await engine.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
