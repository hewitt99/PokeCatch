#!/usr/bin/env node
/**
 * Automated end-to-end verification harness for the Chrome extension WASM integration.
 *
 * Loads offline `dist/app.<hash>.js` via Playwright, injects `extension/src/*`
 * (adapter, host, cache, train, predict/*), connects `PCWR.wasmHost` to the real
 * `extension/wasm/` binary with the exact same BUILD gate as `content/wasm-bridge.js`,
 * and checks:
 *   --gates   : ping/status, BUILD mismatch/missing warn-only, predict/* intact,
 *               cancel recovery, structured debug ring logs (`window.__pcwrWasm`).
 *   --combat  : live Game.S -> FightSpec -> WASM vs Game.sandbox oracle (0-diff on
 *               chanceOnly / wb_shield / candy_trials), search_box dual-track floor,
 *               recommend exact (id, shiny) ban, target 4-lane gaps, Game.S 0-mutation.
 *   --train   : train.js WASM xp_trials 0-diff vs sandbox measureXpAttempt & searchTrainPlan.
 *   --json-out <path> : write machine-readable JSON report.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { openEngine } from '../engine/runtime.mjs';

const root = new URL('../../', import.meta.url);
const EXPECTED_BUILD = '0858e68d80';
const DIAGNOSTIC_OPS = new Set(['catalog', 'pokemon_dict']);

function parseArgs(argv) {
  const opts = { gates: false, combat: false, train: false, jsonOut: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--gates') opts.gates = true;
    else if (a === '--combat') opts.combat = true;
    else if (a === '--train') opts.train = true;
    else if (a === '--json-out') opts.jsonOut = argv[++i];
  }
  if (!opts.gates && !opts.combat && !opts.train) {
    opts.gates = true;
    opts.combat = true;
    opts.train = true;
  }
  return opts;
}

function deriveBuild(meta) {
  if (!meta) return null;
  if (meta.build) return String(meta.build);
  const m = String(meta.file || '').match(/app\.([0-9a-f]+)\.js/i);
  if (m) return m[1];
  if (meta.sha256) return String(meta.sha256).slice(0, 10);
  return null;
}

async function loadExtensionWasm() {
  const wasmJsUrl = new URL('extension/wasm/pokecatch_wasm.js', root);
  const wasmBinUrl = new URL('extension/wasm/pokecatch_wasm_bg.wasm', root);
  const dataUrl = new URL('extension/wasm/game_data.json', root);

  const [wasmBytes, dataBytes] = await Promise.all([
    readFile(wasmBinUrl),
    readFile(dataUrl),
  ]);
  const mod = await import(wasmJsUrl.href);
  await mod.default({ module_or_path: wasmBytes });
  const initInfo = JSON.parse(mod.init_game_data(dataBytes));
  const gameData = JSON.parse(dataBytes.toString('utf8'));
  const dataBuild = deriveBuild(gameData.meta);
  return { wasm: mod, gameData, dataBuild, initInfo };
}

function checkBuildGate(dataBuild, pageBuild, op) {
  if (DIAGNOSTIC_OPS.has(op)) return { ok: true };
  if (!dataBuild) {
    return { ok: false, reason: 'game_data.json 缺少版本标识' };
  }
  if (dataBuild !== EXPECTED_BUILD) {
    return { ok: false, reason: `扩展数据 BUILD(${dataBuild}) ≠ 适配版本(${EXPECTED_BUILD})` };
  }
  if (!pageBuild) {
    return { ok: true, warning: '尚未读到游戏 BUILD；战斗/练级仍可用' };
  }
  if (String(pageBuild) !== dataBuild) {
    return {
      ok: true,
      warning: `游戏页面 BUILD(${pageBuild}) ≠ 引擎数据(${dataBuild})；战斗/练级照常`,
    };
  }
  return { ok: true };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { wasm, gameData, dataBuild, initInfo } = await loadExtensionWasm();
  const engine = await openEngine();
  const report = {
    startedAt: new Date().toISOString(),
    dataBuild,
    initInfo,
    checks: [],
    passed: 0,
    failed: 0,
  };

  const record = (name, ok, detail = {}) => {
    report.checks.push({ name, ok: !!ok, ...detail });
    if (ok) {
      report.passed++;
      console.log(`  PASS  ${name}${detail.summary ? ` — ${detail.summary}` : ''}`);
    } else {
      report.failed++;
      console.error(`  FAIL  ${name}${detail.error ? ` — ${detail.error}` : ''}`);
    }
  };

  let cancelCount = 0;
  let simulateSlowNext = false;

  try {
    const page = engine.page;
    const extraScripts = [
      'extension/src/train.js',
      'extension/src/cache.js',
      'extension/src/wasm-adapter.js',
      'extension/src/wasm-host.js',
      'extension/src/predict/rng.js',
      'extension/src/predict/shiny.js',
    ];
    for (const rel of extraScripts) {
      const src = await readFile(new URL(rel, root), 'utf8');
      await page.evaluate(src);
    }

    await page.exposeFunction('__nodeWasmBridge', async (msg) => {
      const { action, pageBuild, req } = msg || {};
      if (action === 'ping' || action === 'status') {
        const gate = checkBuildGate(dataBuild, pageBuild, 'run_trials');
        return {
          ok: true,
          data: {
            ready: true,
            workerCount: 4,
            expectedBuild: EXPECTED_BUILD,
            dataBuild,
            pageBuild: pageBuild || null,
            gateOk: gate.ok,
            gateReason: gate.ok ? null : gate.reason,
            gateWarning: gate.warning || null,
            initInfo,
          },
        };
      }
      if (action === 'cancel') {
        cancelCount++;
        return { ok: true, data: { ok: true, terminated: 1, cancelCount } };
      }
      if (action === 'call') {
        const op = String(req?.op || '');
        const gate = checkBuildGate(dataBuild, pageBuild, op);
        if (!gate.ok) return { ok: false, error: gate.reason };
        if (simulateSlowNext) {
          simulateSlowNext = false;
          await new Promise((r) => setTimeout(r, 150));
          return { ok: false, error: 'stopped' };
        }
        try {
          const out = JSON.parse(wasm.call_json(JSON.stringify(req)));
          return { ok: true, data: out };
        } catch (err) {
          return { ok: false, error: err?.message || String(err) };
        }
      }
      return { ok: false, error: `未知动作: ${action}` };
    });

    // Wire MAIN-world wasmHost to Node bridge and seed a realistic live save.
    await page.evaluate((build) => {
      window.BUILD = build;
      localStorage.setItem('pcwr-debug', '1');
      PCWR.wasmHost.exposeDebug();
      PCWR.wasmHost._setTransport(async (msg) => {
        const res = await window.__nodeWasmBridge(msg);
        if (!res.ok) throw new Error(res.error || 'bridge error');
        return res.data;
      });

      const N = window.__pcwrNS;
      const G = N.Game;
      const fresh = G.freshState();
      const maxCh = (N.STORY?.CHAPTERS?.length || 1) - 1;
      fresh.trainer = { since: 1700000000, id: 'verify-ext' };
      fresh.wildN = 42;
      const mk = (uid, id, level, rank, shiny, xp = 0) => ({
        uid,
        id,
        level,
        xp,
        rank,
        shiny,
        caughtAt: 1,
        reg: G.regionOfDex(id),
      });
      fresh.mons = [
        mk('m1', 248, 100, 2, false),
        mk('m2', 384, 100, 2, false),
        mk('m3', 150, 100, 2, false),
        mk('m4', 445, 100, 2, false),
        mk('m5', 376, 100, 2, false),
        mk('m6', 94,  100, 2, false),
        mk('m7', 25,  32,  0, false, 500),
        mk('m8', 6,   65,  1, false),
      ];
      // Add a strong away specimen in daycare to verify owned > available tracking
      fresh.pension = {
        mons: [{ mon: mk('away1', 493, 100, 5, true) }],
      };
      fresh.team = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
      fresh.eventTeams = {
        'zone:150': ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
        'league:kanto': ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
        wb: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
        candy: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
      };
      fresh.dex = { 150: { caught: 1 }, 384: { caught: 1 }, 493: { caught: 1 } };
      Object.assign(G.S, fresh);
      N.Adventure.ensure();
      G.S.adv.unlocked = maxCh;
      G.S.adv.chapter = maxCh;
      G.S.adv.badges = (N.STORY?.REGIONS || []).flatMap((r) => r.badges || []);
      if (N.CONFIG?.RAID?.UNLOCK && !G.S.adv.badges.includes(N.CONFIG.RAID.UNLOCK)) {
        G.S.adv.badges.push(N.CONFIG.RAID.UNLOCK);
      }
    }, dataBuild);

    const saveHash = async () => {
      const json = await page.evaluate(() => JSON.stringify(window.__pcwrNS.Game.S));
      return createHash('sha256').update(json).digest('hex');
    };

    // ── GROUP 1: Gates, Cancel, Debug Logs, Predict Isolation ───────────────
    if (opts.gates) {
      console.log('\n[ext:verify] --gates');

      const st = await page.evaluate(() => window.__pcwrWasm.ping());
      record(
        'gates: ping & BUILD match',
        st?.ready && st.gateOk && st.dataBuild === EXPECTED_BUILD,
        { summary: `dataBuild=${st?.dataBuild}, workers=${st?.workerCount}` },
      );

      // Page BUILD mismatch is warn-only: combat still runs; predict/* intact
      const mismatchRes = await page.evaluate(async () => {
        const prev = window.BUILD;
        window.BUILD = 'deadbeef00';
        let blockedErr = null;
        let wins = null;
        try {
          const r = await PCWR.wasmHost.chanceOnly({
            kind: 'zone',
            key: 'zone:150',
            id: 150,
            foe: 150,
            reg: 'kanto',
            team: 'zone:150',
          });
          wins = r?.now?.wins;
        } catch (err) {
          blockedErr = err?.message || String(err);
        }
        const st = await PCWR.wasmHost.status();
        const roll = PCWR.predictRng.fixedRoll(window.__pcwrNS.Game.S, 'wild', 42, 0);
        const shiny = PCWR.predictShiny.predictShiny({ S: window.__pcwrNS.Game.S });
        window.BUILD = prev;
        return {
          blockedErr,
          wins,
          gateOk: st?.gateOk,
          gateWarning: st?.gateWarning || null,
          roll,
          shinyStatus: shiny?.status,
        };
      });
      record(
        'gates: BUILD mismatch warns but does not block combat; predict intact',
        !mismatchRes.blockedErr &&
          mismatchRes.gateOk === true &&
          !!mismatchRes.gateWarning &&
          Number.isInteger(mismatchRes.wins) &&
          Number.isFinite(mismatchRes.roll) &&
          mismatchRes.shinyStatus === 'ready',
        {
          summary: `wins=${mismatchRes.wins}, warn=${!!mismatchRes.gateWarning}, roll=${mismatchRes.roll?.toFixed(4)}`,
          error: mismatchRes.blockedErr || undefined,
        },
      );

      // Missing page BUILD is also warn-only (combat still runs)
      const missingRes = await page.evaluate(async () => {
        const prev = window.BUILD;
        window.BUILD = null;
        let blockedErr = null;
        let wins = null;
        try {
          const r = await PCWR.wasmHost.chanceOnly({
            kind: 'zone',
            key: 'zone:150',
            id: 150,
            foe: 150,
            reg: 'kanto',
            team: 'zone:150',
          });
          wins = r?.now?.wins;
        } catch (err) {
          blockedErr = err?.message || String(err);
        }
        const st = await PCWR.wasmHost.status();
        window.BUILD = prev;
        return { blockedErr, wins, gateOk: st?.gateOk, gateWarning: st?.gateWarning || null };
      });
      record(
        'gates: missing window.BUILD warns but does not block combat',
        !missingRes.blockedErr &&
          missingRes.gateOk === true &&
          !!missingRes.gateWarning &&
          Number.isInteger(missingRes.wins),
        {
          summary: `wins=${missingRes.wins}, warn=${!!missingRes.gateWarning}`,
          error: missingRes.blockedErr || undefined,
        },
      );

      // Stop / cancel mid-call & clean recovery
      simulateSlowNext = true;
      const cancelRes = await page.evaluate(async () => {
        const f = { kind: 'zone', key: 'zone:150', id: 150, foe: 150, reg: 'kanto', team: 'zone:150' };
        let stopErr = null;
        const p = PCWR.wasmHost.chanceOnly(f).catch((e) => {
          stopErr = e?.message || String(e);
        });
        await new Promise((r) => setTimeout(r, 20));
        PCWR.wasmHost.stop();
        await p;
        const busyAfter = PCWR.wasmHost.busy();
        const after = await PCWR.wasmHost.chanceOnly(f);
        return { stopErr, busyAfter, afterN: after?.now?.n || 0 };
      });
      record(
        'gates: stop() cancels cleanly & next job succeeds',
        cancelRes.stopErr === 'stopped' && !cancelRes.busyAfter && cancelRes.afterN === 60 && cancelCount > 0,
        { summary: `stopErr=${cancelRes.stopErr}, recoveryN=${cancelRes.afterN}` },
      );

      // Debug handle dumpReport
      const dbg = await page.evaluate(() => window.__pcwrWasm.dumpReport());
      record(
        'gates: window.__pcwrWasm.dumpReport() captures structured ring logs',
        dbg?.engine === 'pokecatch-rust-wasm' &&
          Array.isArray(dbg.mainLogs) &&
          dbg.mainLogs.length >= 3 &&
          dbg.bridgeStatus?.gateOk === true,
        { summary: `logs=${dbg?.mainLogs?.length}` },
      );
    }

    // ── GROUP 2: Combat Cutover Parity + Search/Recommend/Target + Read-only ─
    if (opts.combat) {
      console.log('\n[ext:verify] --combat');
      const liveCandy = await page.evaluate(() => window.__pcwrNS.CandyRun.today?.() || { day: '2026-12-17', type: 'grass' });
      // Dedicated read-only check wrapping ONLY PCWR.wasmHost calls (no oracle mixed in)
      const wasmBeforeJson = await page.evaluate(() => JSON.stringify(window.__pcwrNS.Game.S));
      const wasmBeforeHash = createHash('sha256').update(wasmBeforeJson).digest('hex');
      await page.evaluate(async (candyF) => {
        const zf = { kind: 'zone', key: 'zone:150', id: 150, foe: 150, reg: 'kanto', team: 'zone:150' };
        await PCWR.wasmHost.chanceOnly(zf);
        await PCWR.wasmHost.chanceOnly(candyF);
        await PCWR.wasmHost.search(zf);
        await PCWR.wasmHost.searchRecommend(zf);
        await PCWR.wasmHost.searchTarget(zf);
      }, {
        kind: 'candy',
        key: `candy:${liveCandy.day}:${liveCandy.type}:1`,
        team: 'candy',
        day: liveCandy.day,
        type: liveCandy.type,
        start: 1,
      });
      const wasmAfterJson = await page.evaluate(() => JSON.stringify(window.__pcwrNS.Game.S));
      const wasmAfterHash = createHash('sha256').update(wasmAfterJson).digest('hex');
      let diffKeys = [];
      if (wasmBeforeHash !== wasmAfterHash) {
        const bo = JSON.parse(wasmBeforeJson);
        const ao = JSON.parse(wasmAfterJson);
        diffKeys = Object.keys({ ...bo, ...ao }).filter(
          (k) => JSON.stringify(bo[k]) !== JSON.stringify(ao[k]),
        );
      }
      record('combat: Game.S read-only invariant on all WASM ops (0 mutation)', wasmBeforeHash === wasmAfterHash, {
        summary: `sha256=${wasmAfterHash.slice(0, 12)}`,
        error: diffKeys.length ? `mutated keys: ${diffKeys.join(', ')}` : undefined,
      });

      const combatCases = [
        { label: 'zone:150', fight: { kind: 'zone', key: 'zone:150', id: 150, foe: 150, reg: 'kanto', team: 'zone:150' } },
        { label: 'elite:150:1', fight: { kind: 'elite', key: 'elite:150:1', id: 150, foe: 150, reg: 'kanto', tier: 1, chroma: 0, team: 'zone:150' } },
        { label: 'league:kanto:1', fight: { kind: 'league', key: 'league:kanto:1', reg: 'kanto', tier: 1, team: 'league:kanto' } },
        {
          label: 'wb:shield',
          fight: {
            kind: 'wb',
            key: 'wb:1:2026-12-17',
            id: 493,
            foe: 493,
            reg: 'sinnoh',
            team: 'wb',
            left: 3,
            used: [],
            st: { phase: 'shield', n: 1, day: '2026-12-17', boost: 1.0 },
          },
        },
        {
          label: `candy:${liveCandy.type}`,
          fight: {
            kind: 'candy',
            key: `candy:${liveCandy.day}:${liveCandy.type}:1`,
            team: 'candy',
            day: liveCandy.day,
            type: liveCandy.type,
            start: 1,
          },
        },
      ];

      // Pick first Kanto story league gym chapter dynamically from gameData
      const kantoGym = gameData.fights.find((f) => f.kind === 'gym' && f.reg === 'kanto');
      if (kantoGym) {
        combatCases.push({
          label: kantoGym.key,
          fight: {
            kind: 'gym',
            key: kantoGym.key,
            ch: kantoGym.ch,
            from: kantoGym.from,
            reg: kantoGym.reg,
            team: null,
          },
        });
      }

      for (const tc of combatCases) {
        const cmp = await page.evaluate(async (f) => {
          const wasmRes = await PCWR.wasmHost.chanceOnly(f);
          let oracleRes;
          if (f.kind === 'wb' && f.st?.phase === 'shield') {
            const N = window.__pcwrNS;
            const team = PCWR.team.teamNow(f).map((u) => {
              const m = N.Game.getMon(u);
              return { ...m, level: N.CONFIG.MAX_LEVEL || 100 };
            });
            const exp = N.WorldBoss.plan(team, 1.0, 0.5);
            const lo = N.WorldBoss.plan(team, 1.0, 0);
            const hi = N.WorldBoss.plan(team, 1.0, 1);
            oracleRes = {
              now: {
                dmg: Math.round(exp.dmg),
                lo: Math.round(lo.dmg),
                hi: Math.round(hi.dmg),
                secs: Math.round(exp.dur),
              },
            };
          } else if (f.kind === 'candy') {
            const N = window.__pcwrNS;
            const G = N.Game;
            const uids = PCWR.team.teamNow(f);
            let sum = 0;
            const floors = [];
            for (let s = 1000; s < 1040; s++) {
              const st = PCWR.candyRun.prepareState(G.S, uids);
              const r = PCWR.candyRun.trialCandyRun(f, st, s, uids);
              floors.push(r.floor);
              sum += r.floor;
            }
            floors.sort((a, b) => a - b);
            oracleRes = {
              now: {
                meanFloor: Math.round((sum / floors.length) * 10) / 10,
                p50: floors[Math.floor(floors.length / 2)],
                n: floors.length,
              },
            };
          } else {
            oracleRes = await PCWR.sim.chanceOnly(f);
          }
          return { wasmNow: wasmRes?.now, oracleNow: oracleRes?.now };
        }, tc.fight);

        let ok = false;
        let summary = '';
        if (tc.fight.kind === 'wb') {
          ok =
            Number.isFinite(cmp.wasmNow?.dmg) &&
            cmp.wasmNow.dmg > 0 &&
            cmp.wasmNow.dmg === cmp.oracleNow?.dmg &&
            cmp.wasmNow.lo === cmp.oracleNow?.lo &&
            cmp.wasmNow.hi === cmp.oracleNow?.hi &&
            cmp.wasmNow.secs === cmp.oracleNow?.secs;
          summary = `wasm=${cmp.wasmNow?.dmg} vs oracle=${cmp.oracleNow?.dmg}`;
        } else if (tc.fight.kind === 'candy') {
          ok =
            Number.isFinite(cmp.wasmNow?.meanFloor) &&
            cmp.wasmNow.meanFloor > 0 &&
            cmp.wasmNow.meanFloor === cmp.oracleNow?.meanFloor &&
            cmp.wasmNow.p50 === cmp.oracleNow?.p50 &&
            cmp.wasmNow.n === 40;
          summary = `wasm=${cmp.wasmNow?.meanFloor} (p50=${cmp.wasmNow?.p50}) vs oracle=${cmp.oracleNow?.meanFloor}`;
        } else {
          ok =
            Number.isInteger(cmp.wasmNow?.wins) &&
            cmp.wasmNow.n === 60 &&
            cmp.wasmNow.wins === cmp.oracleNow?.wins &&
            cmp.wasmNow.n === cmp.oracleNow?.n &&
            Math.abs((cmp.wasmNow?.prog || 0) - (cmp.oracleNow?.prog || 0)) < 1e-6;
          summary = `wasm=${cmp.wasmNow?.wins}/${cmp.wasmNow?.n} vs oracle=${cmp.oracleNow?.wins}/${cmp.oracleNow?.n}`;
        }
        record(`combat: chanceOnly 0-diff [${tc.label}]`, ok, {
          summary,
          error: ok ? undefined : JSON.stringify(cmp),
        });
      }

      // search_box dual-track + floor invariant
      const searchRes = await page.evaluate(async () => {
        const f = { kind: 'zone', key: 'zone:150', id: 150, foe: 150, reg: 'kanto', team: 'zone:150' };
        return PCWR.wasmHost.search(f);
      });
      const searchOk =
        searchRes?.dual === true &&
        searchRes.now?.n === 60 &&
        searchRes.available?.n === 60 &&
        searchRes.owned?.n === 60 &&
        searchRes.available.wins >= searchRes.now.wins &&
        searchRes.owned.wins >= searchRes.available.wins;
      record('combat: search_box dual-track floor (owned >= avail >= now)', searchOk, {
        summary: `now=${searchRes?.now?.wins}/60, avail=${searchRes?.available?.wins}/60, owned=${searchRes?.owned?.wins}/60`,
      });

      // recommend + exact (id, shiny) ban
      const recCheck = await page.evaluate(async () => {
        const f = { kind: 'zone', key: 'zone:150', id: 150, foe: 150, reg: 'kanto', team: 'zone:150' };
        const first = await PCWR.wasmHost.searchRecommend(f);
        const firstUid = first?.team?.uids?.[0];
        const firstMon = firstUid ? first.byUid?.[firstUid] : null;
        if (!firstMon) return { ok: false, reason: 'no first mon' };
        const ban = [{ id: firstMon.id, shiny: !!firstMon.shiny }];
        const second = await PCWR.wasmHost.searchRecommend(f, { exclude: ban });
        const secondMons = (second?.team?.uids || []).map((u) => second.byUid?.[u]).filter(Boolean);
        const bannedStillPresent = secondMons.some(
          (m) => m.id === firstMon.id && !!m.shiny === !!firstMon.shiny,
        );
        return {
          ok: !bannedStillPresent && second?.team?.n === 60,
          banned: `${firstMon.id}:${firstMon.shiny ? 1 : 0}`,
          firstWins: first.team?.wins,
          secondWins: second.team?.wins,
        };
      });
      record('combat: searchRecommend exact (id, shiny) ban respected', recCheck.ok, {
        summary: `banned=${recCheck.banned}, wins=${recCheck.firstWins}->${recCheck.secondWins}/60`,
      });

      // target 4 lanes
      const tgtRes = await page.evaluate(async () => {
        const f = { kind: 'zone', key: 'zone:150', id: 150, foe: 150, reg: 'kanto', team: 'zone:150' };
        return PCWR.wasmHost.searchTarget(f);
      });
      const laneKeys = (tgtRes?.lanes || []).map((l) => l.lane);
      record(
        'combat: searchTarget returns 4 lanes with structured byUid & gaps',
        laneKeys.join(',') === 'easy,mid,hard,ceiling' &&
          tgtRes.lanes.every((l) => l.team?.n === 60 && l.byUid && Array.isArray(l.gaps)),
        { summary: `lanes=${laneKeys.join(',')}` },
      );
    }

    // ── GROUP 3: Training / XP (Phase 3) ────────────────────────────────────
    if (opts.train) {
      console.log('\n[ext:verify] --train');
      const trainCheck = await page.evaluate(async () => {
        const N = window.__pcwrNS;
        const G = N.Game;
        const A = N.Adventure;
        const prevTeam = [...G.S.team];
        const prevMons = G.S.mons;
        // Add a real-level trainee + carry copy (restore in finally)
        const trainee = {
          uid: 'tr1',
          id: 25,
          level: 30,
          xp: 0,
          rank: 0,
          shiny: false,
          caughtAt: 1,
          reg: 'kanto',
        };
        G.S.mons = [...prevMons, trainee];
        G.S.team = ['tr1', 'm1', 'm2'];
        const adv = A.ensure();
        const prevTownAt = adv.townAt;
        const prevTownAny = adv.townAny;
        adv.townAt = G.time();
        adv.townAny = G.now();
        try {
          const gymFights = PCWR.train.listGymFights();
          const leagueFight = gymFights.find((x) => !x.routeGrind && x.ch >= 9) || gymFights.find((x) => !x.routeGrind);
          const wildFight = gymFights.find((x) => x.routeGrind) || {
            key: 'route:20',
            kind: 'gym',
            ch: 20,
            from: 20,
            reg: 'johto',
            gym: false,
            routeGrind: true,
          };
          const testTargets = [leagueFight, wildFight].filter(Boolean);
          const xpChecks = [];
          for (const f of testTargets) {
            // 1) Oracle via sandbox measureXpAttempt
            let xpSum = 0;
            let stepSum = 0;
            let wins = 0;
            for (let i = 0; i < 8; i++) {
              const r = PCWR.train.measureXpAttempt(f, ['tr1', 'm1'], 200 + i);
              xpSum += r.xp;
              stepSum += Math.max(1, r.steps || 1);
              if (r.win) wins++;
            }
            const oracleAvgXp = xpSum / 8;
            const oracleAvgSteps = stepSum / 8;

            // 2) Production sampleXpProfile with Game.sandbox HARD-BLOCKED + read-only check
            const snapBeforeXp = JSON.stringify(G.S);
            const origSandbox = G.sandbox;
            G.sandbox = () => {
              throw new Error('FORBIDDEN: Game.sandbox called during WASM sampleXpProfile');
            };
            let wasmProfile;
            try {
              wasmProfile = await PCWR.train.sampleXpProfile(f, ['tr1', 'm1'], 8);
            } finally {
              G.sandbox = origSandbox;
            }
            const xpMutated = JSON.stringify(G.S) !== snapBeforeXp;
            xpChecks.push({
              key: f.key,
              routeGrind: !!f.routeGrind,
              wasmAvgXp: wasmProfile.avgXp,
              oracleAvgXp,
              wasmAvgSteps: wasmProfile.avgSteps,
              oracleAvgSteps,
              winRate: wasmProfile.winRate,
              oracleWinRate: wins / 8,
              xpMutated,
              ok:
                !xpMutated &&
                Math.abs(wasmProfile.avgXp - oracleAvgXp) < 1e-6 &&
                Math.abs(wasmProfile.avgSteps - oracleAvgSteps) < 1e-6 &&
                Math.abs(wasmProfile.winRate - wins / 8) < 1e-9,
            });
          }

          // 3) Full searchTrainPlan with Game.sandbox HARD-BLOCKED + Game.S read-only check
          const snapBeforePlan = JSON.stringify(G.S);
          const origSandbox = G.sandbox;
          let sandboxCalled = false;
          G.sandbox = () => {
            sandboxCalled = true;
            throw new Error('FORBIDDEN: Game.sandbox called during WASM searchTrainPlan');
          };
          let plan;
          try {
            plan = await PCWR.train.searchTrainPlan({});
          } finally {
            G.sandbox = origSandbox;
          }
          const planAfter = JSON.stringify(G.S);
          const planMutated = planAfter !== snapBeforePlan;
          let mutatedKeys = [];
          if (planMutated) {
            const a = JSON.parse(snapBeforePlan);
            const b = JSON.parse(planAfter);
            for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
              if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) mutatedKeys.push(k);
            }
          }

          const recentLogs = PCWR.wasmHost.logs(50);
          const opsSeen = [...new Set(recentLogs.map((l) => l.op))];
          const predictRoll1 = PCWR.predictRng?.fixedRoll?.(G.S, 'wild', 0, 0);
          const predictRoll2 = PCWR.predictRng?.fixedRoll?.(G.S, 'wild', 0, 0);

          return {
            xpChecks,
            planOk: !sandboxCalled && !!plan && !plan.failed && !plan.none && !!plan.chapter?.name && plan.team?.n === 36 && plan.xpEff > 0,
            planMutated,
            mutatedKeys,
            sandboxCalled,
            bestPlace: plan?.chapter?.name || null,
            winPct: plan?.winPct ?? null,
            xpEff: plan?.xpEff ?? null,
            opsSeen,
            predictOk: Number.isFinite(predictRoll1) && predictRoll1 === predictRoll2 && predictRoll1 >= 0 && predictRoll1 < 1,
          };
        } finally {
          G.S.team = prevTeam;
          G.S.mons = prevMons;
          adv.townAt = prevTownAt;
          adv.townAny = prevTownAny;
        }
      });

      for (const xc of trainCheck.xpChecks || []) {
        record(`train: sampleXpProfile 0-diff vs oracle [${xc.key}]`, xc.ok, {
          summary: `avgXp=${xc.wasmAvgXp} vs ${xc.oracleAvgXp}, steps=${xc.wasmAvgSteps} vs ${xc.oracleAvgSteps}`,
          error: xc.ok ? undefined : JSON.stringify(xc),
        });
      }
      record('train: searchTrainPlan end-to-end via WASM (0 Game.sandbox calls)', trainCheck.planOk, {
        summary: `best=${trainCheck.bestPlace}, winPct=${trainCheck.winPct}%, xpEff=${trainCheck.xpEff}, ops=${(trainCheck.opsSeen || []).join(',')}`,
        error: trainCheck.planOk ? undefined : JSON.stringify(trainCheck),
      });
      record('predict: fixedRoll deterministic and untouched by WASM migration', trainCheck.predictOk, {
        summary: trainCheck.predictOk ? 'fixedRoll ok' : 'predict check failed',
      });
      record('train: Game.S read-only invariant (0 mutation)', !trainCheck.planMutated && (trainCheck.xpChecks || []).every((x) => !x.xpMutated), {
        summary: trainCheck.planMutated ? `mutated keys: ${trainCheck.mutatedKeys.join(',')}` : '0 bytes mutated',
      });
    }
  } finally {
    await engine.close();
  }

  report.finishedAt = new Date().toISOString();
  if (opts.jsonOut) {
    await writeFile(opts.jsonOut, JSON.stringify(report, null, 2));
    console.log(`\n[ext:verify] JSON report written to ${opts.jsonOut}`);
  }
  console.log(`\n[ext:verify] Summary: ${report.passed} passed, ${report.failed} failed`);
  if (report.failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`[ext:verify] FATAL: ${err.stack || err.message || err}`);
  process.exit(1);
});
