(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const DEPTH_RUNS = 40;
  const DEPTH_SCREEN = 12;
  const KEEP = 3;
  const SCREEN = 4;
  const CONFIRM = 24;
  const CANDS = 10;
  const ROUNDS = 4;
  const CAP_MS = 45000;

  const yield0 = () =>
    PCWR.host?.offline
      ? Promise.resolve()
      : new Promise((r) => setTimeout(r, 0));

  function isCandy(f) {
    return f?.kind === 'candy';
  }

  function probeFloor(f) {
    const best = Math.max(0, +f?.best || 0);
    let p = Math.max(20, Math.min(80, best + 10));
    // Reward / camp floors (multiples of 5) have no trainer fight.
    if (p % 5 === 0) p = Math.max(1, p - 1);
    return p;
  }

  function prepareState(base, teamUids) {
    const state = JSON.parse(JSON.stringify(base));
    state.muted = true;
    state.road = null;
    state.eventTeams = { ...(state.eventTeams || {}), candy: [...teamUids] };
    // Depth / 阵容 calc at MAX_LEVEL; panel still shows real box levels.
    try {
      const cap = PCWR.bridge.ns().CONFIG?.MAX_LEVEL || 100;
      const want = new Set(teamUids || []);
      for (const m of state.mons || []) {
        if (!m || !want.has(m.uid)) continue;
        m.level = cap;
        m.xp = 0;
      }
    } catch {}
    if (state.candy) {
      state.candy = {
        ...state.candy,
        played: null,
        run: null,
        ignoreLock: true,
      };
    } else {
      state.candy = { v: 3, played: null, best: 0, total: {}, run: null, last: null, ignoreLock: true };
    }
    if (state.adv) {
      // Adventure.ensure() does `d.nodes.length` — never leave nodes null.
      const nodes = Array.isArray(state.adv.nodes) ? state.adv.nodes : [];
      state.adv = {
        ...state.adv,
        tower: null,
        event: null,
        zone: null,
        league: null,
        battle: null,
        pending: null,
        nodes,
        node: 0,
      };
    }
    return state;
  }

  function hasEv(ev, type) {
    return (ev || []).some((e) => e?.type === type);
  }

  /**
   * One full Candy Factory run until wipe or end.
   * Must be called with a prepared sandboxed clone (prepareState).
   */
  function trialCandyRun(f, state, seed, teamUids) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const A = N.Adventure;
    const CR = N.CandyRun;
    let r = { floor: 0, wipe: true, steps: 0, err: false };
    if (!CR || !A?.startTower) return { ...r, off: true };

    G.sandbox(state, () => {
      G.setDice(G.awayDice(`pcwr|candy|${f.key}|${seed}`));
      try {
        const S = G.S;
        S.eventTeams = { ...(S.eventTeams || {}), candy: [...teamUids] };
        if (S.candy) {
          S.candy.played = null;
          S.candy.run = null;
          S.candy.ignoreLock = true;
        }
        if (S.adv && !Array.isArray(S.adv.nodes)) S.adv.nodes = [];
        const adv = A.ensure();
        Object.assign(adv, {
          event: null,
          tower: null,
          league: null,
          zone: null,
          battle: null,
          pending: null,
        });
        const start = Math.max(1, +f.start || 1);
        if (!A.startTower(true, 'candy', start)) {
          r = { floor: 0, wipe: true, steps: 0, off: true };
          return;
        }
        let maxFloor = CR.run()?.floor || start;
        for (let i = 0; i < 80000; i++) {
          const run = CR.run();
          if (!run || !adv.tower) {
            r = { floor: Math.max(0, maxFloor - (r.wipe ? 0 : 0)), wipe: false, steps: i };
            // If run cleared via finish, last floor is best effort from maxFloor.
            r.floor = maxFloor;
            r.wipe = false;
            return;
          }
          maxFloor = Math.max(maxFloor, +run.floor || 0);
          if (adv.battle) {
            adv.battle.rate = 0;
            for (const e of adv.battle.enemies || []) e.nocatch = true;
          }
          let ev = [];
          try {
            ev = A.step() || [];
          } catch {
            r = { floor: maxFloor, wipe: true, steps: i, err: true };
            return;
          }
          if (hasEv(ev, 'defeat')) {
            r = { floor: +run.floor || maxFloor, wipe: true, steps: i };
            return;
          }
          if (
            hasEv(ev, 'towerEnd') ||
            ev.some((e) => e?.type === 'towerFloor' && e.record === false && !CR.run())
          ) {
            const fl = ev.find((e) => e?.type === 'towerFloor');
            r = {
              floor: fl?.floor != null ? +fl.floor : maxFloor,
              wipe: false,
              steps: i,
            };
            return;
          }
          // Track cleared floors from towerFloor events.
          for (const e of ev) {
            if (e?.type === 'towerFloor' && e.floor != null) {
              maxFloor = Math.max(maxFloor, +e.floor);
            }
          }
        }
        r = { floor: maxFloor, wipe: true, steps: 80000, err: true };
      } finally {
        G.setDice(null);
      }
    });
    return r;
  }

  /**
   * Single-floor trainer fight at probe (for search screening).
   * Jumps run.floor + rebuilds nodes inside sandbox.
   */
  function trialCandyFloor(f, state, seed, teamUids, floor) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const A = N.Adventure;
    const CR = N.CandyRun;
    let r = { win: false, prog: 0, steps: 0 };
    if (!CR || !A?.startTower) return { ...r, off: true };

    const probe = Math.max(1, +floor || probeFloor(f));
    G.sandbox(state, () => {
      G.setDice(G.awayDice(`pcwr|candy-f|${f.key}|${probe}|${seed}`));
      try {
        const S = G.S;
        S.eventTeams = { ...(S.eventTeams || {}), candy: [...teamUids] };
        if (S.candy) {
          S.candy.played = null;
          S.candy.run = null;
          S.candy.ignoreLock = true;
        }
        if (S.adv && !Array.isArray(S.adv.nodes)) S.adv.nodes = [];
        const adv = A.ensure();
        Object.assign(adv, {
          event: null,
          tower: null,
          league: null,
          zone: null,
          battle: null,
          pending: null,
        });
        const start = Math.max(1, +f.start || 1);
        if (!A.startTower(true, 'candy', start)) {
          r = { win: false, prog: 0, off: true };
          return;
        }
        const run = CR.run();
        if (!run) {
          r = { win: false, prog: 0, off: true };
          return;
        }
        run.floor = probe;
        const node = CR.floorNode(probe);
        if (!node || node.type === 'candy') {
          // Non-combat floor → treat as auto-clear for screening.
          r = { win: true, prog: 1, steps: 0, skip: true };
          return;
        }
        Object.assign(adv, {
          nodes: [node],
          node: 0,
          battle: null,
          pending: null,
        });
        const nodes = adv.nodes;
        for (let i = 0; i < 20000; i++) {
          if (adv.battle) {
            adv.battle.rate = 0;
            for (const e of adv.battle.enemies || []) e.nocatch = true;
          }
          let ev = [];
          try {
            ev = A.step() || [];
          } catch {
            r = { win: false, prog: 0, steps: i, err: true };
            return;
          }
          if (hasEv(ev, 'victory')) {
            r = { win: true, prog: 1, steps: i };
            return;
          }
          if (hasEv(ev, 'defeat') || hasEv(ev, 'fled') || adv.nodes !== nodes) {
            const b = adv.battle;
            const foes = b?.enemies || [];
            const all = foes.reduce((s, e) => s + (+G.maxHp(e) || 0), 0);
            const left = foes.reduce((s, e) => s + Math.max(0, +e.hp || 0), 0);
            r = {
              win: false,
              prog: all ? Math.min(1, Math.max(0, 1 - left / all)) : 0,
              steps: i,
            };
            return;
          }
        }
        r = { win: false, prog: 0, steps: 20000, err: true };
      } finally {
        G.setDice(null);
      }
    });
    return r;
  }

  function summarizeDepth(floors, n) {
    const list = [...floors].sort((a, b) => a - b);
    const sum = list.reduce((s, x) => s + x, 0);
    const meanFloor = list.length ? Math.round((sum / list.length) * 10) / 10 : 0;
    const mid = list.length
      ? list.length % 2
        ? list[(list.length - 1) >> 1]
        : (list[list.length / 2 - 1] + list[list.length / 2]) / 2
      : 0;
    const p50 = Math.round(mid * 10) / 10;
    const rateAt = (th) =>
      list.length
        ? Math.round((1000 * list.filter((x) => x >= th).length) / list.length) / 10
        : 0;
    const marks = [10, 20, 40];
    const reach = {};
    for (const m of marks) reach[m] = rateAt(m);
    return {
      meanFloor,
      p50,
      reach,
      n: n || list.length,
      // Encode depth as wins for chance.beats / UI fallbacks (tenths of a floor).
      wins: Math.round(meanFloor * 10),
      steps: Math.round(100000 / Math.max(1, meanFloor)),
      prog: Math.min(1, meanFloor / 100),
      depth: true,
    };
  }

  function beatsDepth(a, b) {
    if (!a) return false;
    if (!b) return true;
    const am = +a.meanFloor || 0;
    const bm = +b.meanFloor || 0;
    if (am > bm + 0.05) return true;
    if (Math.abs(am - bm) <= 0.05 && (+a.p50 || 0) > (+b.p50 || 0) + 0.05)
      return true;
    return false;
  }

  async function runDepthTrials(f, teamUids, base, runs, job, onTick) {
    const floors = [];
    for (let i = 0; i < runs; i++) {
      if (job?.stop) break;
      const state = prepareState(base, teamUids);
      const tr = trialCandyRun(f, state, i + 1, teamUids);
      floors.push(Math.max(0, +tr.floor || 0));
      if (job) job.runs = (job.runs || 0) + 1;
      onTick?.();
      if (i % 2 === 1) await yield0();
    }
    const stats = summarizeDepth(floors, floors.length);
    stats.uids = [...teamUids];
    return stats;
  }

  async function runFloorTrials(f, teamUids, base, floor, runs, job) {
    const { chance } = PCWR;
    const results = [];
    for (let i = 0; i < runs; i++) {
      if (job?.stop) break;
      const state = prepareState(base, teamUids);
      results.push(trialCandyFloor(f, state, i + 1, teamUids, floor));
      if (job) job.runs = (job.runs || 0) + 1;
    }
    const wins = chance.countWins(results);
    return {
      wins,
      n: results.length,
      pct: chance.pct(wins, results.length),
      steps: chance.avgWonSteps(results),
      prog: chance.avgProg(results),
      uids: [...teamUids],
      probe: floor,
    };
  }

  async function depthCandy(f, opts = {}) {
    const G = PCWR.bridge.ns().Game;
    if (f.locked || f.off) return { off: true, at: Date.now() };
    const currentJob = {
      stop: false,
      runs: 0,
      total: DEPTH_RUNS,
      key: f.key,
    };
    PCWR.sim._setJob(currentJob);
    const onProgress = opts.onProgress || (() => {});
    const tick = (label) =>
      onProgress({
        runs: currentJob.runs,
        total: currentJob.total,
        pct: currentJob.total
          ? Math.min(99, Math.round((100 * currentJob.runs) / currentJob.total))
          : 0,
        label,
      });
    try {
      const nowUids = PCWR.team.teamNow(f);
      if (!nowUids.length) return { empty: true, at: Date.now() };
      const base = JSON.parse(JSON.stringify(G.S));
      tick('深度');
      const now = await runDepthTrials(
        f,
        nowUids,
        base,
        DEPTH_RUNS,
        currentJob,
        () => tick('深度'),
      );
      now.held = PCWR.team.heldUids(f);
      onProgress({ runs: DEPTH_RUNS, total: DEPTH_RUNS, pct: 100 });
      return { now, best: now, same: true, depth: true, at: Date.now() };
    } finally {
      if (PCWR.sim._getJob() === currentJob) PCWR.sim._setJob(null);
    }
  }

  async function scoreFloorTeam(f, uids, base, floor, _from, n, job) {
    return runFloorTrials(f, uids, base, floor, n, job);
  }

  function beforeFloor(a, b) {
    return PCWR.chance.beats(a, b, 0.97);
  }

  async function findBestFloorTeam(f, pool, seedUids, base, floor, job, tick) {
    const size = PCWR.team.teamSize(f);
    let best = {
      team: fillCandyTeam(f, seedUids, pool, base),
    };
    if (!best.team.length) return null;

    const t0 = Date.now();
    for (let round = 0; round < ROUNDS; round++) {
      if (job.stop || Date.now() - t0 > CAP_MS) break;
      const scored = [];
      // Seed candidates: top pool uids by parts if available.
      const cands = [];
      const seed = new Set(best.team);
      for (const p of pool) {
        if (cands.length >= CANDS) break;
        if (seed.has(p.uid)) continue;
        cands.push(p.uid);
      }
      const next = [best.team];
      for (const uid of cands) {
        for (let slot = 0; slot < size; slot++) {
          const trial = [...best.team];
          if (trial.includes(uid)) continue;
          trial[slot] = uid;
          const filled = fillCandyTeam(f, trial, pool, base);
          if (filled.length === size) next.push(filled);
        }
      }
      // Deduplicate
      const seen = new Set();
      const unique = [];
      for (const t of next) {
        const k = t.join(',');
        if (seen.has(k)) continue;
        seen.add(k);
        unique.push(t);
      }
      for (const team of unique.slice(0, 40)) {
        if (job.stop) break;
        const s = await scoreFloorTeam(f, team, base, floor, 0, SCREEN, job);
        scored.push({ team, ...s });
        tick?.();
        await yield0();
      }
      scored.sort((a, b) => (beforeFloor(a, b) ? -1 : beforeFloor(b, a) ? 1 : 0));
      let lead = null;
      for (const x of scored.slice(0, KEEP)) {
        if (job.stop) break;
        const s = await scoreFloorTeam(f, x.team, base, floor, 0, CONFIRM, job);
        if (!lead || beforeFloor(s, lead)) lead = { team: x.team, ...s };
        tick?.();
      }
      const curScore = await scoreFloorTeam(
        f,
        best.team,
        base,
        floor,
        0,
        CONFIRM,
        job,
      );
      tick?.();
      if (!lead || !beforeFloor(lead, curScore)) break;
      best = { team: lead.team };
    }
    return best.team;
  }

  function fillCandyTeam(f, uids, pool, base) {
    const size = PCWR.team.teamSize(f);
    const out = [...uids].filter(Boolean);
    const fits = (list) => {
      let ok = false;
      try {
        PCWR.bridge.ns().Game.sandbox({ ...base, muted: true, road: null }, () => {
          ok = PCWR.team.fits(f, list);
        });
      } catch {
        ok = false;
      }
      return ok;
    };
    for (const p of pool) {
      if (out.length >= size) break;
      if (out.includes(p.uid)) continue;
      const next = [...out, p.uid];
      if (fits(next) && PCWR.team.canFight(f, p.mon)) out.push(p.uid);
    }
    return out.slice(0, size);
  }

  async function searchCandy(f, opts = {}) {
    const G = PCWR.bridge.ns().Game;
    if (f.locked || f.off) return { off: true, at: Date.now() };

    const currentJob = {
      stop: false,
      runs: 0,
      total: DEPTH_RUNS * 4,
      key: f.key,
    };
    PCWR.sim._setJob(currentJob);
    const onProgress = opts.onProgress || (() => {});
    const tick = (label) =>
      onProgress({
        runs: currentJob.runs,
        total: currentJob.total,
        pct: currentJob.total
          ? Math.min(99, Math.round((100 * currentJob.runs) / currentJob.total))
          : 0,
        label,
      });

    try {
      const nowUids = PCWR.team.teamNow(f);
      const held = PCWR.team.heldUids(f);
      const base = JSON.parse(JSON.stringify(G.S));
      const probe = probeFloor(f);

      // Inject probe foes into fight for pool ranking via Adventure.counterParts.
      const probeFight = { ...f, probe };
      const foes = candyFoes(f, probe);
      tick('当前');

      let cur = null;
      if (nowUids.length && !opts.skipCurrent) {
        cur = await runDepthTrials(
          f,
          nowUids,
          base,
          DEPTH_RUNS,
          currentJob,
          () => tick('当前'),
        );
        cur.held = held;
        cur.uids = [...nowUids];
      }

      tick('可用最优');
      const poolHome = await PCWR.sim.buildPool(probeFight, foes, currentJob, {
        includeAway: false,
      });
      if (!poolHome.length && !nowUids.length) {
        return { none: true, at: Date.now() };
      }

      const homeBase = PCWR.sim.baseWithPool(poolHome);
      let availTeam = await findBestFloorTeam(
        f,
        poolHome,
        nowUids,
        homeBase,
        probe,
        currentJob,
        () => tick('可用最优'),
      );
      let available = null;
      if (availTeam?.length) {
        available = await runDepthTrials(
          f,
          availTeam,
          homeBase,
          DEPTH_SCREEN,
          currentJob,
          () => tick('可用最优'),
        );
        available.uids = [...availTeam];
        if (cur && !beatsDepth(available, cur)) {
          available = { ...cur, uids: [...(cur.uids || nowUids)] };
        } else {
          available = await runDepthTrials(
            f,
            availTeam,
            homeBase,
            DEPTH_RUNS,
            currentJob,
            () => tick('可用最优'),
          );
          available.uids = [...availTeam];
          if (cur && !beatsDepth(available, cur)) {
            available = { ...cur, uids: [...(cur.uids || nowUids)] };
          }
        }
      } else if (cur) {
        available = { ...cur };
      }

      tick('已有最优');
      const ownedPool = await PCWR.sim.buildPool(probeFight, foes, currentJob, {
        includeAway: true,
      });
      const ownedBase = PCWR.sim.baseWithPool(ownedPool);
      let ownedTeam = await findBestFloorTeam(
        f,
        ownedPool,
        nowUids,
        ownedBase,
        probe,
        currentJob,
        () => tick('已有最优'),
      );
      let owned = null;
      if (ownedTeam?.length) {
        owned = await runDepthTrials(
          f,
          ownedTeam,
          ownedBase,
          DEPTH_SCREEN,
          currentJob,
          () => tick('已有最优'),
        );
        owned.uids = [...ownedTeam];
        if (available && !beatsDepth(owned, available)) {
          owned = { ...available };
        } else {
          owned = await runDepthTrials(
            f,
            ownedTeam,
            ownedBase,
            DEPTH_RUNS,
            currentJob,
            () => tick('已有最优'),
          );
          owned.uids = [...ownedTeam];
          if (available && !beatsDepth(owned, available)) owned = { ...available };
        }
      } else {
        owned = available ? { ...available } : null;
      }

      const sameAs = (a, b) =>
        a &&
        b &&
        (a.uids || a.held || []).length === (b.held || b.uids || []).length &&
        (a.uids || a.held || []).every(
          (u, i) => u === (b.held || b.uids || [])[i],
        );

      const sameAvail = sameAs(available, cur);
      const sameOwned = sameAs(owned, cur);
      const ownedDiffers =
        owned &&
        available &&
        ((owned.uids || []).length !== (available.uids || []).length ||
          (owned.uids || []).some((u, i) => u !== (available.uids || [])[i]));

      if (owned?.uids) owned = PCWR.sim.annotateAway(owned);

      onProgress({ runs: currentJob.total, total: currentJob.total, pct: 100 });
      return {
        now: cur,
        available,
        owned,
        best: available,
        same: !!sameAvail,
        sameAvail: !!sameAvail,
        sameOwned: !!sameOwned,
        ownedDiffers: !!ownedDiffers,
        dual: true,
        depth: true,
        probe,
        pool: poolHome.length,
        poolOwned: ownedPool.length,
        at: Date.now(),
      };
    } finally {
      if (PCWR.sim._getJob() === currentJob) PCWR.sim._setJob(null);
    }
  }

  function candyFoes(f, floor) {
    const N = PCWR.bridge.ns();
    const CR = N.CandyRun;
    const probe = floor || probeFloor(f);
    try {
      const node = CR.floorNode?.(probe);
      const team = node?.team || CR.floorOf?.(probe)?.team || [];
      const rank = CR.rankOf?.(probe) || 0;
      const statMult = CR.statMultOf?.(probe) || 1;
      return (team || []).map(([id, level]) => ({
        id,
        level: level || N.CONFIG?.MAX_LEVEL || 100,
        boss: false,
        rank,
        statMult,
      }));
    } catch {
      return [{ id: 1, level: 100, boss: false }];
    }
  }

  PCWR.candyRun = {
    DEPTH_RUNS,
    isCandy,
    probeFloor,
    trialCandyRun,
    trialCandyFloor,
    depthCandy,
    searchCandy,
    beatsDepth,
    candyFoes,
    prepareState,
  };
})();
