(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const BT_GYMS = 3;
  /** Deep-search this many fights (high foe-lv first). No wall-clock cap. */
  const TRAIN_FIGHT_TOP = 24;
  /** Best wild chapters kept per open region (besides that region's champion). */
  const WILDS_PER_REG = 2;
  const WIN_THRESHOLD = 0.85;
  /** Below this, a chapter is not a grind spot if any stabler option exists. */
  const WIN_FLOOR = 0.5;
  const SCREEN = 8;
  const FINAL = 36;
  const CAND_TOP = 20;
  const XP_SAMPLES = 16;

  let trainJob = null;

  const yield0 = () => new Promise((r) => setTimeout(r, 0));

  function bossOf(ch) {
    const steps = (PCWR.bridge.ns().STORY.CHAPTERS[ch]?.steps || []).filter(
      (s) => s.kind === 'trainer' || s.kind === 'static',
    );
    return steps.find((s) => s.chapterBoss) || steps.at(-1) || null;
  }

  function gymCap(ch) {
    const N = PCWR.bridge.ns();
    const ST = N.STORY;
    const top = N.CONFIG.MAX_LEVEL || 100;
    try {
      const adv = { ...PCWR.bridge.adv(), unlocked: ch };
      const at =
        ST.nextGymOf(PCWR.bridge.regionOfCh(ch), adv) ?? ch;
      const c = ST.aceOf(at) != null ? +ST.capOf(at) : NaN;
      return Number.isFinite(c) ? Math.min(top, c) : top;
    } catch {
      return top;
    }
  }

  /** Story map title players see in Adventure (e.g. 巨人洞窟), not internal index. */
  function storyPlace(ch) {
    try {
      const n = PCWR.bridge.ns().STORY.CHAPTERS?.[ch]?.name;
      if (n) return PCWR.bridge.t(String(n));
    } catch {}
    return '';
  }

  function isLeagueCh(ch) {
    try {
      return !!PCWR.bridge.ns().STORY.CHAPTERS?.[ch]?.league;
    } catch {
      return false;
    }
  }

  /** Human label: place (+ gym leader / champion), never "Ch.83". */
  function chapterName(ch, f) {
    const place = storyPlace(ch);
    if (f?.routeGrind) {
      return PCWR.place.formatWhere({ ch }) || place || `第 ${ch} 关`;
    }
    let who = '';
    try {
      const gym = f?.gym || PCWR.fights.gymOf(ch);
      if (gym?.leader) who = PCWR.bridge.t(String(gym.leader));
      else if (gym?.name) who = PCWR.bridge.t(String(gym.name));
      else {
        const boss = f?.boss || bossOf(ch);
        if (boss?.name) who = PCWR.bridge.t(String(boss.name));
      }
    } catch {}
    return (
      PCWR.place.formatWhere({
        ch,
        extra: who ? [who] : [],
      }) ||
      place ||
      who ||
      `第 ${ch} 关`
    );
  }

  /** Action after 地图 · 道馆 (hint only). */
  function chapterHint(f) {
    if (f.routeGrind) return '刷这条路上的野外';
    if (f.here || f.next === false) return '就打你现在停的这一关';
    if (f.replay) return '已通关可重打';
    return '推进路线上的下一关';
  }

  function poolAvgLv(pool) {
    let tw = 0;
    let acc = 0;
    for (const e of pool || []) {
      const w = +e.w;
      const p = +e.pct;
      const wt = w > 0 ? w : p > 0 ? p : 0;
      if (!(wt > 0)) continue;
      const lo = +e.min || 1;
      const hi = Math.max(lo, +e.max || lo);
      acc += wt * ((lo + hi) / 2);
      tw += wt;
    }
    return tw > 0 ? acc / tw : 0;
  }

  /** Highest wild-pool average level on this chapter's routes. */
  function chapterWildLv(ch) {
    const N = PCWR.bridge.ns();
    const ST = N.STORY;
    const Adv = N.Adventure;
    const chObj = ST?.CHAPTERS?.[ch];
    if (!chObj || !Adv?.zonePool) return 0;
    const steps = (chObj.steps || []).filter((s) => s && s.kind === 'route');
    let best = 0;
    steps.forEach((step, i) => {
      if (step.wild === 0) return;
      if (!(step.areas?.length || step.species?.length || step.habitat)) return;
      let band = step.lv;
      try {
        if (!band && typeof ST.routeBand === 'function') {
          band = ST.routeBand(ch, i, steps.length);
        }
      } catch {}
      const node = { ...step, lv: band || step.lv };
      let pool;
      try {
        pool = Adv.zonePool(node, ch, true, null, true) || [];
      } catch {
        return;
      }
      const avg = poolAvgLv(pool);
      if (avg > best) best = avg;
    });
    return best;
  }

  function foeScore(f) {
    return Math.max(+f.foeLv || 0, +f.wildLv || 0, +f.cap || 0);
  }

  function regionDone(reg) {
    try {
      return !!PCWR.bridge.ns().Game.regionDone(reg);
    } catch {
      return false;
    }
  }

  /**
   * Grind candidates: each open region's champion (or best gym) plus
   * highest-level wild chapters (巨人洞窟 / 卡洛斯路上等).
   * Cleared regions replay a single chapter, not the whole league path.
   */
  function listGymFights() {
    const adv = PCWR.bridge.adv();
    if (!adv) return [];
    const N = PCWR.bridge.ns();
    const CH = N.STORY.CHAPTERS || [];
    const here = adv.chapter | 0;
    const top = adv.unlocked | 0;
    const byKey = new Map();
    const gymOf = (ch) => CH[ch]?.steps?.find((s) => s.kind === 'gym') || null;
    const league = (ch) => {
      try {
        return N.STORY.leagueOf(ch) || null;
      } catch {
        return null;
      }
    };
    const add = (ch, flags = {}) => {
      if (!Number.isInteger(+ch) || ch < 0 || ch > top) return false;
      const gym = gymOf(ch);
      const boss = gym ? null : bossOf(ch);
      const wildLv =
        flags.wildLv != null ? +flags.wildLv : chapterWildLv(ch);
      const routeGrind = !gym && !boss && wildLv > 0;
      if (!gym && !boss && !(wildLv > 0)) return false;
      const L = league(ch);
      const replay = !!flags.replay;
      const from =
        routeGrind || replay || !L?.length ? ch : L[0];
      const cap = Math.max(gymCap(ch), Math.ceil(wildLv) || 0);
      const foeLv = Math.max(wildLv, gym || boss ? gymCap(ch) : 0);
      const key = routeGrind ? `route:${ch}` : `gym:${ch}`;
      const prev = byKey.get(key);
      const row = {
        kind: 'gym',
        key,
        ch,
        from,
        reg: PCWR.bridge.regionOfCh(ch),
        gym,
        boss: routeGrind ? null : boss,
        routeGrind,
        wildLv,
        foeLv,
        here: ch === here || !!flags.here,
        next: flags.next === true,
        replay,
        cap,
      };
      byKey.set(key, {
        ...(prev || {}),
        ...row,
        here: !!(prev?.here || row.here),
        replay: !!(prev?.replay || row.replay),
        next: !!(prev?.next || row.next) && !(prev?.here || row.here),
        cap: Math.max(prev?.cap || 0, row.cap),
        wildLv: Math.max(prev?.wildLv || 0, row.wildLv),
        foeLv: Math.max(prev?.foeLv || 0, row.foeLv),
        from:
          prev?.replay ||
          row.replay ||
          prev?.routeGrind ||
          row.routeGrind
            ? ch
            : Math.min(prev?.from ?? from, from),
      });
      return true;
    };

    const addWilds = (reg, replay, limit) => {
      const rows = [];
      for (let ch = 0; ch < CH.length; ch++) {
        if (PCWR.bridge.regionOfCh(ch) !== reg) continue;
        if (ch > top) continue;
        if (gymOf(ch)) continue;
        const wildLv = chapterWildLv(ch);
        if (!(wildLv > 0)) continue;
        rows.push({ ch, wildLv });
      }
      rows.sort((a, b) => b.wildLv - a.wildLv);
      for (const row of rows.slice(0, limit)) {
        add(row.ch, { replay, next: !replay, wildLv: row.wildLv });
      }
    };

    // 1) Current chapter (always a candidate, never the only one).
    if (
      here > 0 &&
      PCWR.bridge.regionOpen(PCWR.bridge.regionOfCh(here))
    ) {
      const hereReg = PCWR.bridge.regionOfCh(here);
      add(here, {
        next: false,
        here: true,
        replay: regionDone(hereReg),
      });
    }

    // 2) Active frontier while the current region is still unfinished.
    const frontierReg = PCWR.bridge.regionOfCh(top);
    let lg =
      frontierReg && PCWR.bridge.regionOpen(frontierReg)
        ? league(top)
        : null;
    try {
      if (lg && regionDone(frontierReg)) lg = null;
    } catch {}
    if (lg) {
      for (const ch of lg) add(ch, { next: true });
    } else if (frontierReg && !regionDone(frontierReg)) {
      for (let ch = top, n = 0; ch < CH.length && n < BT_GYMS; ch++) {
        const r = PCWR.bridge.regionOfCh(ch);
        const badge = gymOf(ch)?.badge;
        if (!r || !PCWR.bridge.regionOpen(r)) break;
        if (badge && adv.badges?.includes(badge)) continue;
        if (add(ch, { next: true })) n++;
      }
    }

    // 3) Every open region: champion (replay one chapter) + top wild maps.
    for (const r of N.STORY.REGIONS || []) {
      const reg = r?.key;
      if (!reg || !PCWR.bridge.regionOpen(reg)) continue;
      const done = regionDone(reg);
      let leagueChs = null;
      for (let ch = 0; ch < CH.length; ch++) {
        if (PCWR.bridge.regionOfCh(ch) !== reg) continue;
        const L = league(ch);
        if (L?.length) {
          leagueChs = L;
          break;
        }
      }
      if (leagueChs?.length) {
        const champ = leagueChs[leagueChs.length - 1];
        add(champ, { replay: done, next: !done });
        if (!done) {
          for (const ch of leagueChs) add(ch, { next: true });
        }
      } else {
        let bestCh = null;
        let bestCap = -1;
        for (let ch = 0; ch < CH.length; ch++) {
          if (PCWR.bridge.regionOfCh(ch) !== reg) continue;
          if (ch > top) continue;
          if (!gymOf(ch) && !bossOf(ch)) continue;
          const c = gymCap(ch);
          if (c > bestCap) {
            bestCap = c;
            bestCh = ch;
          }
        }
        if (bestCh != null) add(bestCh, { replay: done, next: !done });
      }
      addWilds(reg, done, WILDS_PER_REG);
    }

    return [...byKey.values()].sort(
      (a, b) =>
        foeScore(b) - foeScore(a) ||
        (b.wildLv || 0) - (a.wildLv || 0) ||
        a.ch - b.ch,
    );
  }

  /**
   * Deep-search mix: current chapter, best wilds, one gym per region.
   * Order by foe/wild level so the time budget hits high-Lv maps first.
   */
  function pickTrainFights(fights, minLv) {
    const ok = fights.filter((f) => foeScore(f) >= minLv);
    const byScore = (a, b) =>
      foeScore(b) - foeScore(a) ||
      (b.wildLv || 0) - (a.wildLv || 0) ||
      a.ch - b.ch;
    if (ok.length <= TRAIN_FIGHT_TOP) return ok.slice().sort(byScore);

    const here = ok.filter((f) => f.here);
    const wilds = ok.filter((f) => f.routeGrind).sort(byScore);
    const gyms = ok.filter((f) => !f.routeGrind).sort(byScore);
    const out = [];
    const seen = new Set();
    const push = (f) => {
      if (!f || seen.has(f.key) || out.length >= TRAIN_FIGHT_TOP) return;
      seen.add(f.key);
      out.push(f);
    };

    here.forEach(push);

    const bestWildByReg = new Map();
    for (const f of wilds) {
      if (!bestWildByReg.has(f.reg)) bestWildByReg.set(f.reg, f);
    }
    const bestGymByReg = new Map();
    for (const f of gyms) {
      if (!bestGymByReg.has(f.reg)) bestGymByReg.set(f.reg, f);
    }
    const wildReg = [...bestWildByReg.values()].sort(byScore);
    const gymReg = [...bestGymByReg.values()].sort(byScore);
    const n = Math.max(wildReg.length, gymReg.length);
    for (let i = 0; i < n; i++) {
      if (wildReg[i]) push(wildReg[i]);
      if (gymReg[i]) push(gymReg[i]);
    }

    wilds.forEach(push);
    gyms.forEach(push);
    return out.sort(byScore);
  }

  function xpBetween([lv, xp], m) {
    const G = PCWR.bridge.ns().Game;
    if (!(m.level > lv || (m.level === lv && m.xp > xp))) return 0;
    let sum = m.xp - xp;
    for (let l = lv; l < m.level; l++) {
      sum += Math.max(0, +G.xpForNext?.(l, m) || 0);
    }
    return Math.max(0, sum);
  }

  function xpNeeded(mon, targetLv) {
    const G = PCWR.bridge.ns().Game;
    const base = withRank(mon);
    const lv = +base.level || 1;
    const cap = Math.min(targetLv, PCWR.bridge.ns().CONFIG.MAX_LEVEL || 100);
    if (lv >= cap) return 0;
    if (typeof G.xpForNext !== 'function') {
      let sum = 0;
      for (let L = lv; L < cap; L++) sum += xpForLevelUp(base, L);
      return Math.max(0, sum - (+base.xp || 0));
    }
    let xp = -(+base.xp || 0);
    try {
      for (let L = lv; L < cap; L++) xp += +G.xpForNext(L, base) || 0;
    } catch {}
    return Math.max(0, xp);
  }

  function trainMon(m, cap, state) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const EV = N.EVOLUTIONS || {};
    const flip = N.CONFIG.FLIP_EVOLUTIONS || {};
    const out = { ...m };
    if ((+out.level || 1) >= cap) return out;
    out.level = cap;
    out.xp = 0;
    delete out.hp;
    delete out.status;
    const others = (state?.mons || []).filter((x) => x && x.uid !== out.uid);
    G.sandbox(
      {
        ...(state || JSON.parse(JSON.stringify(G.S))),
        mons: [...others, out],
        muted: true,
      },
      () => {
        for (let k = 0; k < 3; k++) {
          const ways = (EV[out.id] || []).filter((e) => !flip[e.to]);
          if (ways.length !== 1 || !ways[0].level) break;
          let ev = [];
          try {
            ev = G.levelEvolutions(out) || [];
          } catch {}
          if (ev.length !== 1 || !Number.isInteger(ev[0]?.to)) break;
          out.id = ev[0].to;
        }
      },
    );
    return out;
  }

  function candyShopEntries() {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const C = N.CONFIG;
    const defs = C.EXP_CANDIES || {};
    const out = [];
    for (const e of C.SHOP || []) {
      const d = defs[e.id];
      if (!d) continue;
      const xp = +(d.xp ?? d.exp ?? 0);
      if (xp <= 0) continue;
      let price = 0;
      try {
        price = +G.shopPrice(e) || 0;
      } catch {
        price = +e.price || 0;
      }
      if (price <= 0) continue;
      let ok = true;
      try {
        if (typeof G.shopOpen === 'function') ok = G.shopOpen(e);
      } catch {}
      if (!ok) continue;
      out.push({ id: e.id, xp, price });
    }
    out.sort((a, b) => b.xp - a.xp);
    return out;
  }

  function candyCostForXp(xpTotal) {
    const entries = candyShopEntries();
    if (!entries.length || xpTotal <= 0) {
      return { gold: 0, items: {}, xp: xpTotal };
    }
    let left = xpTotal;
    let gold = 0;
    const items = {};
    const sorted = [...entries].sort((a, b) => b.xp - a.xp);
    while (left > 0) {
      const pick = sorted.find((e) => e.xp <= left) || sorted[sorted.length - 1];
      const n = Math.max(1, Math.ceil(left / pick.xp));
      gold += n * pick.price;
      items[pick.id] = (items[pick.id] || 0) + n;
      left -= n * pick.xp;
    }
    return { gold, items };
  }

  /** Best shop candy by gold per XP (lower is better). */
  function bestCandyRate(entries = candyShopEntries()) {
    if (!entries.length) return null;
    return [...entries].sort(
      (a, b) => a.price / a.xp - b.price / b.xp || b.xp - a.xp,
    )[0];
  }

  /** Keep rank on probes so Game.xpForNext applies RANK_XP. */
  function withRank(mon) {
    const rank = PCWR.team.rankOf?.(mon) || Math.floor(+mon?.rank || 0) || 0;
    return rank > 0 ? { ...mon, rank } : { ...mon };
  }

  /** XP needed for one level-up at exactly `level` (0 progress into the level). */
  function xpForLevelUp(mon, level) {
    const G = PCWR.bridge.ns().Game;
    const maxLv = maxLevel();
    const lv = Math.max(1, Math.min(maxLv - 1, level | 0));
    const base = withRank(mon);
    if (typeof G.xpForNext !== 'function') {
      // Fallback: cubic-ish × RANK_XP^rank when API missing.
      const C = PCWR.bridge.ns().CONFIG?.UNDERGROUND || {};
      const mult = Math.pow(+C.RANK_XP || 1.5, Math.max(0, +base.rank || 0));
      return Math.max(50, Math.round(20 * lv * lv * mult));
    }
    try {
      const probe = {
        ...base,
        level: lv,
        xp: 0,
        hp: undefined,
        status: undefined,
      };
      const n = +G.xpForNext(lv, probe);
      if (Number.isFinite(n) && n > 0) return n;
    } catch {}
    const C = PCWR.bridge.ns().CONFIG?.UNDERGROUND || {};
    const mult = Math.pow(+C.RANK_XP || 1.5, Math.max(0, +base.rank || 0));
    return Math.max(50, Math.round(20 * lv * lv * mult));
  }

  function advSpeed() {
    try {
      return Math.max(1, +PCWR.bridge.adv()?.speed || 1);
    } catch {
      return 1;
    }
  }

  /** Resolve SPEED_PACE for a speed setting (game: missing → fastest offered ≤ set). */
  function speedPace(speedSet) {
    const C = PCWR.bridge.ns().CONFIG || {};
    const speeds = C.SPEEDS || [1];
    const set = Math.max(1, +speedSet || 1);
    const sp = speeds.includes(set)
      ? set
      : Math.max(1, ...speeds.filter((x) => x <= set), 1);
    return { sp, pace: C.SPEED_PACE?.[sp] ?? sp };
  }

  /**
   * Seconds for N Adventure steps.
   * mode: 'online' (ACTION_MS ÷ pace) | 'offline' (OFFLINE_STEP_MS, game closed).
   */
  function runSecs(steps, opts = {}) {
    const C = PCWR.bridge.ns().CONFIG || {};
    if (!(steps > 0)) return NaN;
    if (opts.mode === 'offline') {
      const ms = +C.OFFLINE_STEP_MS || 0;
      return ms > 0 ? (steps * ms) / 1000 : NaN;
    }
    const ms = +C.ACTION_MS;
    if (!(ms > 0)) return NaN;
    const { pace } = speedPace(
      opts.speed != null ? opts.speed : advSpeed(),
    );
    return (steps * ms) / Math.max(0.01, pace) / 1000;
  }

  /**
   * UI label for a speed setting. Game boot marks data-speed="4" as 「×3」.
   * Wall-clock factor is SPEED_PACE[sp] (4 → 2.5), not the label.
   */
  function speedLabel(speedSet) {
    const { sp, pace } = speedPace(speedSet);
    if (sp === 4) return '×3';
    if (sp === 1) return '×1';
    if (pace !== sp && Math.round(pace) !== sp) return `×${Math.round(pace)}`;
    return `×${sp}`;
  }

  function timingMeta() {
    const C = PCWR.bridge.ns().CONFIG || {};
    const speeds = C.SPEEDS || [1];
    const fast = Math.max(1, ...speeds);
    const cur = advSpeed();
    const { sp: curSp, pace: curPace } = speedPace(cur);
    const { sp: fastSp, pace: fastPace } = speedPace(fast);
    const offlineCapH =
      +C.OFFLINE_MAX_MS > 0 ? Math.round(+C.OFFLINE_MAX_MS / 3600000) : null;
    return {
      actionMs: +C.ACTION_MS || 0,
      offlineStepMs: +C.OFFLINE_STEP_MS || 0,
      offlineXpMult: +C.OFFLINE_XP_MULT || 1,
      offlineCapH,
      curSpeed: curSp,
      curPace,
      curLabel: speedLabel(curSp),
      fastSpeed: fastSp,
      fastPace,
      fastLabel: speedLabel(fastSp),
    };
  }

  /** Attach online×1 / online-fast / offline ETAs onto a path result. */
  function withTimingEtas(path) {
    if (!path || !(path.steps > 0)) return path;
    const steps = path.steps;
    const meta = timingMeta();
    const online1 = runSecs(steps, { mode: 'online', speed: 1 });
    const onlineFast = runSecs(steps, {
      mode: 'online',
      speed: meta.fastSpeed,
    });
    const onlineCur = runSecs(steps, {
      mode: 'online',
      speed: meta.curSpeed,
    });
    const offline = runSecs(steps, { mode: 'offline' });
    return {
      ...path,
      secs: Number.isFinite(onlineFast) ? Math.round(onlineFast) : path.secs,
      eta: formatEta(onlineFast),
      etaOnline1x: formatEta(online1),
      etaOnlineFast: formatEta(onlineFast),
      etaOnlineCur: formatEta(onlineCur),
      etaOffline: formatEta(offline),
      secsOnline1x: Number.isFinite(online1) ? Math.round(online1) : null,
      secsOnlineFast: Number.isFinite(onlineFast) ? Math.round(onlineFast) : null,
      secsOffline: Number.isFinite(offline) ? Math.round(offline) : null,
    };
  }

  function formatEta(secs) {
    if (!Number.isFinite(secs) || secs < 0) return null;
    const s = Math.round(secs);
    if (s < 60) return `${s} 秒`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} 分${s % 60 ? ` ${s % 60} 秒` : ''}`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    if (h < 48) return `${h} 小时${rm ? ` ${rm} 分` : ''}`;
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return `${d} 天${rh ? ` ${rh} 小时` : ''}`;
  }

  /** XP to climb from level `fromLv` (0 into-level XP) up to but not including `toLv`. */
  function xpNeededFromLevel(mon, fromLv, toLv) {
    const hi = Math.min(maxLevel(), toLv | 0);
    const lo = Math.max(1, fromLv | 0);
    if (hi <= lo) return 0;
    let sum = 0;
    for (let L = lo; L < hi; L++) sum += xpForLevelUp(mon, L);
    return sum;
  }

  /**
   * Wall-clock ETA: pure grind to target, or grind until candy cut then buy/eat candy.
   * Trainees share chapter XP → bottleneck is the mon needing the most runs.
   */
  function estimateTrainEta(trainees, targetLv, profile = {}, candyFrom = null) {
    const list = (trainees || []).filter(Boolean);
    if (!list.length) return null;
    const xpEff = +profile.xpEff || 0;
    const avgSteps = +profile.avgSteps || 0;
    const avgXp = +profile.avgXp || 0;
    const k = list.length;
    const xpPerMon =
      avgXp > 0 ? avgXp / k : xpEff > 0 && avgSteps > 0 ? (xpEff * avgSteps) / k : 0;
    if (!(xpPerMon > 0) || !(avgSteps > 0)) return null;

    const target = Math.min(maxLevel(), targetLv | 0);
    const cut =
      candyFrom != null && Number.isFinite(+candyFrom)
        ? Math.max(1, Math.min(target, +candyFrom))
        : target;

    const path = (mode) => {
      let maxRuns = 0;
      let grindXpTotal = 0;
      let candyXpTotal = 0;
      const per = [];
      for (const m of list) {
        const cur = +m.level || 1;
        let grindNeed = 0;
        let candyNeed = 0;
        if (mode === 'full') {
          grindNeed = xpNeeded(m, target);
        } else if (cur >= cut) {
          candyNeed = xpNeeded(m, target);
        } else {
          grindNeed = xpNeeded(m, Math.min(cut, target));
          if (cut < target) candyNeed = xpNeededFromLevel(m, cut, target);
        }
        const runs =
          grindNeed > 0 ? Math.ceil(grindNeed / xpPerMon) : 0;
        maxRuns = Math.max(maxRuns, runs);
        grindXpTotal += grindNeed;
        candyXpTotal += candyNeed;
        per.push({
          uid: m.uid,
          name: PCWR.bridge.monName(m.id),
          grindNeed: Math.round(grindNeed),
          candyNeed: Math.round(candyNeed),
          runs,
        });
      }
      const steps = maxRuns * avgSteps;
      const candy = candyCostForXp(candyXpTotal);
      return withTimingEtas({
        mode,
        cut: mode === 'hybrid' ? cut : null,
        runs: maxRuns,
        steps: Math.round(steps),
        grindXp: Math.round(grindXpTotal),
        candyXp: Math.round(candyXpTotal),
        candyGold: candy.gold,
        per,
      });
    };

    const full = path('full');
    const hybrid = cut < target ? path('hybrid') : null;
    const meta = timingMeta();
    const capNote = meta.offlineCapH
      ? `；离线单次最多约 ${meta.offlineCapH} 小时，需多次上线结算`
      : '';

    const line = (p, label) => {
      if (!p) return '';
      const afk = p.etaOnlineFast || '—';
      const off = p.etaOffline || '—';
      const x1 = p.etaOnline1x || '—';
      return `${label}：挂机${meta.fastLabel}约 ${afk} · 离线约 ${off} · 在线×1约 ${x1}（约 ${p.runs} 局）`;
    };

    return {
      speed: meta.curSpeed,
      fastSpeed: meta.fastSpeed,
      fastPace: meta.fastPace,
      fastLabel: meta.fastLabel,
      timing: meta,
      xpPerMon: Math.round(xpPerMon),
      avgSteps: Math.round(avgSteps),
      full,
      hybrid,
      summary: [
        line(full, '纯刷满'),
        hybrid
          ? `${line(hybrid, `甜品(→Lv.${cut})`)} + 糖 ${hybrid.candyGold} 金`
          : '',
        `（挂机按 ACTION_MS÷加速档；离线按 OFFLINE_STEP_MS${capNote}）`,
      ]
        .filter(Boolean)
        .join('；'),
    };
  }

  /**
   * From which level candy is worthwhile vs current grind pace.
   * Model:
   * - Grind time for Lv.L→L+1 ≈ xpForNext(L) / xpEff (steps)
   * - Candy gold for that XP from shop EXP_CANDIES
   * - 「划算」：升 1 级刷章步数 ≥ 一局平均步数（一局刷不满一级）→ 建议买糖/吃糖
   * - 神奇糖果：当升 1 级所需 XP ≥ 当前最大块经验糖 XP 时，+1 级糖更值
   */
  function candyLevelAdvice(mon, profile = {}) {
    const xpEff = +profile.xpEff || 0;
    const avgSteps = +profile.avgSteps || 0;
    const maxLv = maxLevel();
    const from = Math.max(1, Math.min(maxLv - 1, +mon?.level || 1));
    const entries = candyShopEntries();
    const rate = bestCandyRate(entries);
    const biggest = entries.length
      ? [...entries].sort((a, b) => b.xp - a.xp)[0]
      : null;

    let grindHeavyFrom = null;
    let rareCandyFrom = null;
    const sample = [];

    for (let L = from; L < maxLv; L++) {
      const need = xpForLevelUp(mon, L);
      const steps = xpEff > 0 ? need / xpEff : Infinity;
      const gold = candyCostForXp(need).gold;
      if (
        grindHeavyFrom == null &&
        avgSteps > 0 &&
        Number.isFinite(steps) &&
        steps >= avgSteps
      ) {
        grindHeavyFrom = L;
      }
      if (
        rareCandyFrom == null &&
        biggest &&
        need >= biggest.xp
      ) {
        rareCandyFrom = L;
      }
      if (
        L === from ||
        L === grindHeavyFrom ||
        L === rareCandyFrom ||
        L % 10 === 0 ||
        L === maxLv - 1
      ) {
        sample.push({
          level: L,
          xp: Math.round(need),
          steps: Number.isFinite(steps) ? Math.round(steps) : null,
          gold,
        });
      }
    }

    // Deduplicate sample rows by level
    const seen = new Set();
    const bands = [];
    for (const row of sample) {
      if (seen.has(row.level)) continue;
      seen.add(row.level);
      bands.push(row);
    }

    let summary;
    if (!xpEff || !avgSteps) {
      summary = '需要先跑一次练级推荐，才能按当前刷级效率估升级果。';
    } else if (grindHeavyFrom == null) {
      summary = `按当前约 ${Math.round(xpEff * 1000) / 1000} XP/步，刷到 Lv.${maxLv} 前升每一级都比打完一局更快；商店糖可作补进度，不优先。`;
    } else if (grindHeavyFrom <= from) {
      summary = `从现在 Lv.${from} 起，升 1 级的刷章耗时已 ≥ 一局（约 ${Math.round(avgSteps)} 步）；优先用升级果/买糖补这一级更划算。`;
    } else {
      summary = `建议 Lv.${from}–${grindHeavyFrom - 1} 继续刷，从 Lv.${grindHeavyFrom} 起升 1 级耗时 ≥ 一局，改用升级果更划算。`;
    }
    if (rareCandyFrom != null && biggest) {
      summary += ` 神奇糖果：Lv.${rareCandyFrom}+ 时升 1 级 XP（≥${biggest.xp}）已不低于最大块经验糖，留着涨级更值。`;
    }

    return {
      fromLevel: mon?.level || from,
      grindHeavyFrom,
      rareCandyFrom,
      xpEff: xpEff ? Math.round(xpEff * 1000) / 1000 : 0,
      avgSteps: avgSteps ? Math.round(avgSteps) : 0,
      bestCandy: rate
        ? {
            id: rate.id,
            xp: rate.xp,
            price: rate.price,
            goldPerXp: Math.round((rate.price / rate.xp) * 1000) / 1000,
          }
        : null,
      biggestCandy: biggest
        ? { id: biggest.id, xp: biggest.xp, price: biggest.price }
        : null,
      bands,
      summary,
    };
  }

  function fitsInTeam(f, uids) {
    try {
      return !!PCWR.team.fits(f, uids);
    } catch {
      return false;
    }
  }

  /** Read-only chapter foe list for carrier pool heuristics (never calls Game.sandbox). */
  function foesOfChapter(f) {
    const N = PCWR.bridge.ns();
    const ST = N.STORY;
    const C = N.CONFIG || {};
    const maxLv = C.MAX_LEVEL || 100;
    const seen = new Map();
    const fromCh = Math.max(0, Math.floor(+(f.from ?? f.ch ?? 0)));
    const toCh = Math.max(fromCh, Math.floor(+(f.ch ?? fromCh)));
    const add = (id, level, boss = false) => {
      const n = Math.floor(+id || 0);
      if (n > 0 && !seen.has(n)) {
        seen.set(n, { id: n, level: Math.floor(+level || maxLv), boss });
      }
    };
    for (let ch = fromCh; ch <= toCh; ch++) {
      const chapter = ST?.CHAPTERS?.[ch];
      if (!chapter) continue;
      for (const s of chapter.steps || []) {
        if (s.kind === 'gym' && Array.isArray(s.team)) {
          for (const [id, lv] of s.team) add(id, lv, true);
        } else if (s.kind === 'static' && s.id) {
          add(s.id, s.level || maxLv, !!s.chapterBoss);
        } else if (s.kind === 'trainer' && Array.isArray(s.team)) {
          for (const [id, lv] of s.team) add(id, lv, false);
        } else if (s.kind === 'route') {
          if (Array.isArray(s.pool)) {
            for (const p of s.pool) add(p.id, p.max || s.lv?.[1] || maxLv, false);
          } else if (Array.isArray(s.species)) {
            for (const id of s.species) add(id, s.lv?.[1] || maxLv, false);
          } else if (Array.isArray(s.areas)) {
            for (const area of s.areas) {
              for (const row of N.ENCOUNTERS?.[area] || []) {
                add(row[0], s.lv?.[1] || row[2] || maxLv, false);
              }
            }
          }
        }
      }
    }
    return [...seen.values()];
  }

  function baseWithMons(mons) {
    const G = PCWR.bridge.ns().Game;
    const base = JSON.parse(JSON.stringify(G.S));
    base.mons = base.mons || [];
    for (const m of mons) {
      if (!m?.uid) continue;
      if (!base.mons.some((x) => x && x.uid === m.uid)) base.mons.push(m);
    }
    return base;
  }

  function teamInputsFromUids(uids) {
    const G = PCWR.bridge.ns().Game;
    const out = [];
    for (const u of uids) {
      const m = G.getMon(u);
      if (!m) continue;
      const inp = PCWR.wasmAdapter.monToInput(m, { atCap: false });
      if (inp) out.push(inp);
    }
    return out;
  }

  function seq(start, count) {
    return Array.from({ length: count }, (_, i) => start + i);
  }

  async function buildCarrierPool(f, foes, job) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const kindOf = (p) => {
      try {
        if (PCWR.sim.isEliteRules(f) && G.speciesOf) return G.speciesOf(p.mon);
        return G.beingOf(p.mon);
      } catch {
        return p.mon.id;
      }
    };
    const list = PCWR.team.allBoxMons({ availableOnly: true });
    const raw = [];
    let slice = Date.now();
    for (const m of list) {
      if (job.stop) throw new Error('stopped');
      if (!m || !PCWR.team.canFight(f, m)) continue;
      const p = PCWR.sim.parts(m, foes);
      raw.push({
        mon: m,
        uid: m.uid,
        value: +p.value || 0,
      });
      if (Date.now() - slice > 30) {
        await yield0();
        slice = Date.now();
      }
    }
    return PCWR.chance.dedupeByKind(raw, kindOf);
  }

  function fillWithFixed(f, fixedUids, pool) {
    const size = PCWR.team.teamSize(f);
    const out = [...fixedUids];
    for (const p of pool) {
      if (out.length >= size) break;
      if (out.includes(p.uid)) continue;
      const next = [...out, p.uid];
      if (fitsInTeam(f, next) && PCWR.team.canFight(f, p.mon)) {
        out.push(p.uid);
      }
    }
    return out.slice(0, size);
  }

  async function simulateChapter(f, teamUids, runs, job) {
    if (job?.stop) throw new Error('stopped');
    const spec = PCWR.wasmAdapter.fightToSpec(f, { trackXp: false });
    const inputs = teamInputsFromUids(teamUids);
    const resp = await PCWR.wasmHost.runTrials(spec, inputs, seq(1000, runs));
    if (job?.stop) throw new Error('stopped');
    const trials = Array.isArray(resp?.trials) ? resp.trials : [];
    const n = trials.length || Math.max(0, +resp?.n || runs);
    const wins =
      resp?.wins != null ? +resp.wins : trials.filter((t) => t && t.win).length;
    const prog =
      resp?.prog != null
        ? +resp.prog
        : n
          ? trials.reduce((s, t) => s + (+t?.prog || 0), 0) / n
          : 0;
    const steps = trials.length
      ? PCWR.chance.avgWonSteps(trials)
      : resp?.steps_avg != null
        ? +resp.steps_avg
        : 0;
    return {
      uids: [...teamUids],
      wins,
      n,
      rate: n ? wins / n : 0,
      prog,
      steps,
      pct: PCWR.chance.pct(wins, n),
    };
  }

  /**
   * Sandbox oracle helper (kept only for offline parity checks; production
   * training uses `sampleXpProfile` -> Rust WASM `op: "xp_trials"`).
   */
  function measureXpAttempt(f, teamUids, seed) {
    const G = PCWR.bridge.ns().Game;
    const mons = teamUids.map((u) => G.getMon(u)).filter(Boolean);
    const base = baseWithMons(mons);
    const state = JSON.parse(
      JSON.stringify({
        ...base,
        team: [...teamUids],
        muted: true,
        road: null,
        eventTeams: f.team ? { [f.team]: [...teamUids] } : {},
      }),
    );
    let out = { xp: 0, steps: 0, win: false, prog: 0 };
    // One sandbox only: trial() also sandboxes and the game refuses nesting.
    try {
      G.sandbox(state, () => {
        const before = {};
        for (const u of teamUids) {
          const m = G.getMon(u);
          if (m) before[u] = [m.level, m.xp];
        }
        const r = PCWR.sim.trialInSandbox(f, seed);
        let total = 0;
        for (const u of teamUids) {
          const m = G.getMon(u);
          if (m && before[u]) total += xpBetween(before[u], m);
        }
        out = {
          xp: total,
          steps: Math.max(0, +r?.steps || 0),
          win: !!r?.win,
          prog: +r?.prog || 0,
        };
      });
    } catch {
      return out;
    }
    return out;
  }

  /** Expected XP / expected steps over attempts (wins + losses) via Rust WASM `xp_trials`. */
  async function sampleXpProfile(f, teamUids, n = XP_SAMPLES) {
    const spec = PCWR.wasmAdapter.fightToSpec(f, { trackXp: true });
    const inputs = teamInputsFromUids(teamUids);
    const seeds = seq(200, n);
    const resp = await PCWR.wasmHost.xpTrials(spec, inputs, seeds);
    const avgXp = +resp?.avg_xp || 0;
    const avgSteps = +resp?.avg_steps || 1;
    const winRate = +resp?.win_rate || 0;
    const xpOnWin = +resp?.xp_on_win || 0;
    const xpEff = resp?.xp_eff != null ? +resp.xp_eff : avgXp / Math.max(1, avgSteps);
    return {
      n: +resp?.n || n,
      avgXp,
      avgSteps,
      winRate,
      xpOnWin,
      /** Real-time proxy: expected XP per Adventure.step across all attempts. */
      xpEff,
    };
  }

  async function searchTeamForChapter(f, traineeUids, job) {
    const foes = foesOfChapter(f);
    const pool = await buildCarrierPool(f, foes, job);
    let team = fillWithFixed(f, traineeUids, pool);
    if (!team.length) return null;

    const spec = PCWR.wasmAdapter.fightToSpec(f, { trackXp: false });
    const scoreBatch = async (candTeams) => {
      if (!candTeams.length) return [];
      const payload = candTeams.map((uids) => teamInputsFromUids(uids));
      const stats = await PCWR.wasmHost.scoreTeams(spec, payload, 0, SCREEN);
      return candTeams.map((uids, idx) => {
        const st = stats?.[idx] || {};
        return {
          uids,
          s: +st.score || 0,
          steps: +st.steps_avg || 0,
        };
      });
    };

    let [best] = await scoreBatch([team]);
    const top = pool.slice(0, CAND_TOP);
    for (const p of top) {
      if (job.stop) throw new Error('stopped');
      const candidates = [];
      for (let i = 0; i < team.length; i++) {
        if (traineeUids.includes(team[i])) continue;
        const next = team.map((u, j) => (j === i ? p.uid : u));
        if (!fitsInTeam(f, next)) continue;
        candidates.push(next);
      }
      if (!candidates.length) continue;
      const scored = await scoreBatch(candidates);
      if (job.stop) throw new Error('stopped');
      for (const cand of scored) {
        if (cand.s > best.s || (cand.s === best.s && cand.steps < best.steps)) {
          best = cand;
          team = cand.uids;
        }
      }
    }

    return simulateChapter(f, best.uids, FINAL, job);
  }

  function defaultTargetLevel(candidates, trainees) {
    const N = PCWR.bridge.ns();
    const maxLv = N.CONFIG.MAX_LEVEL || 100;
    const minTrainee = Math.min(...trainees.map((m) => +m.level || 1));
    // Full unlock / high-cap grind spots → aim at MAX_LEVEL.
    let cap = maxLv;
    if (candidates.length) {
      cap = Math.max(...candidates.map((c) => c.cap));
    }
    if (cap < maxLv) {
      try {
        const progCap = N.STORY.capOf?.(PCWR.bridge.adv()?.unlocked | 0);
        if (Number.isFinite(progCap)) cap = Math.max(cap, Math.min(maxLv, progCap));
      } catch {}
    }
    return Math.max(minTrainee + 1, Math.min(maxLv, cap));
  }

  function compareGrindVsCandy(trainees, chapter, team, profile) {
    const target = Math.min(chapter.cap, chapter.targetLv);
    const winRate =
      profile?.winRate != null
        ? profile.winRate
        : team?.n
          ? team.wins / team.n
          : 0;
    const perTrainee = [];
    let totalRuns = 0;
    let totalGold = 0;
    const G = PCWR.bridge.ns().Game;
    const money = +(G.S.money ?? G.S.coins ?? 0);

    // Expected XP per attempt (clear = full; wipe = trainers/wild already beaten).
    const xpPerAttempt =
      profile?.avgXp > 0
        ? profile.avgXp
        : Math.max(50, (chapter.cap || 30) * 8) * Math.max(1, trainees.length);
    const xpOnWin =
      profile?.xpOnWin > 0
        ? profile.xpOnWin
        : xpPerAttempt;
    const xpPerRun = xpPerAttempt / Math.max(1, trainees.length);

    const avgSteps =
      profile?.avgSteps > 0 ? +profile.avgSteps : null;
    const meta = timingMeta();

    for (const m of trainees) {
      const need = xpNeeded(m, target);
      const runs =
        xpPerRun > 0
          ? Math.ceil(need / xpPerRun)
          : need > 0
            ? Infinity
            : 0;
      const candy = candyCostForXp(need);
      const rank = PCWR.team.rankOf?.(m) || 0;
      const steps =
        Number.isFinite(runs) && avgSteps != null
          ? Math.round(runs * avgSteps)
          : 0;
      const timed =
        steps > 0 ? withTimingEtas({ runs, steps }) : { runs, steps };
      perTrainee.push({
        uid: m.uid,
        name: PCWR.bridge.monName(m.id),
        level: m.level,
        rank,
        rankLabel: PCWR.team.rankLabel?.(rank) || '',
        target,
        xpNeed: need,
        runs,
        steps: timed.steps || steps,
        candyGold: candy.gold,
        candyItems: candy.items,
        etaOnlineFast: timed.etaOnlineFast || null,
        etaOffline: timed.etaOffline || null,
        etaOnline1x: timed.etaOnline1x || null,
      });
      if (Number.isFinite(runs)) totalRuns = Math.max(totalRuns, runs);
      totalGold += candy.gold;
    }

    let cheaper = 'grind';
    if (totalGold <= 0 && totalRuns === 0) cheaper = 'done';
    else if (!Number.isFinite(totalRuns) || winRate < WIN_THRESHOLD) {
      cheaper = totalGold < Infinity ? 'candy' : 'grind';
    } else if (totalGold > money && money < totalGold * 0.5) {
      cheaper = 'grind';
    } else {
      cheaper = totalGold < totalRuns * 5000 ? 'candy' : 'grind';
    }

    return {
      perTrainee,
      totalRuns,
      totalGold,
      money,
      xpPerRun: Math.round(xpPerRun),
      xpOnWin: Math.round(xpOnWin),
      xpPerAttempt: Math.round(xpPerAttempt),
      avgSteps: avgSteps != null ? Math.round(avgSteps) : null,
      timing: meta,
      cheaper,
      winRate,
    };
  }

  /** Main adventure team from the live save (read-only). */
  function readParty() {
    const G = PCWR.bridge.ns().Game;
    const uids = [...(G.S?.team || [])].filter(Boolean);
    const mons = uids.map((u) => G.getMon(u)).filter(Boolean);
    return {
      uids: mons.map((m) => m.uid),
      mons,
      at: Date.now(),
    };
  }

  function maxLevel() {
    return PCWR.bridge.ns().CONFIG.MAX_LEVEL || 100;
  }

  /**
   * Party members still below target = trainees (weakest first).
   * Lv.max (通常 100) 默认忽略。若无人低于目标，则用未满级成员全体。
   */
  function partyTrainees(partyMons, targetLv) {
    const cap = maxLevel();
    const eligible = partyMons.filter((m) => (+m.level || 1) < cap);
    const below = eligible.filter((m) => (+m.level || 1) < targetLv);
    const list = (below.length ? below : eligible).slice();
    list.sort(
      (a, b) =>
        (+a.level || 0) - (+b.level || 0) || String(a.uid).localeCompare(b.uid),
    );
    return list;
  }

  /**
   * Real-time XP rate proxy: E[XP] / E[steps] over wins and losses.
   * Clear → full steps + full XP; wipe → steps so far + XP from beaten nodes.
   */
  function trainXpEff(profile, compare, k) {
    if (profile?.xpEff > 0) return profile.xpEff;
    const avgXp =
      profile?.avgXp > 0
        ? profile.avgXp
        : compare?.xpPerAttempt > 0
          ? compare.xpPerAttempt
          : (compare?.xpPerRun > 0 ? compare.xpPerRun * k : 0) || 0;
    const avgSteps =
      profile?.avgSteps > 0
        ? profile.avgSteps
        : compare?.avgSteps > 0
          ? compare.avgSteps
          : 80;
    if (avgXp <= 0) return 0;
    return avgXp / Math.max(1, avgSteps);
  }

  function grindViable(row, floor = WIN_FLOOR) {
    return !!row && row.pct >= floor;
  }

  /**
   * Stable clears beat wipe-farming. Among spots you can actually finish,
   * higher XP/step wins; then more trainees; then higher win rate.
   */
  function preferTrainRow(a, b) {
    if (!b) return true;
    if (!a) return false;
    const aOk = grindViable(a);
    const bOk = grindViable(b);
    if (aOk !== bOk) return aOk;
    const aHi = grindViable(a, WIN_THRESHOLD);
    const bHi = grindViable(b, WIN_THRESHOLD);
    if (aHi !== bHi) return aHi;
    if (a.xpEff !== b.xpEff) return a.xpEff > b.xpEff;
    if (a.traineeCount !== b.traineeCount) return a.traineeCount > b.traineeCount;
    return a.pct > b.pct;
  }

  async function searchTrainPlan(opts = {}) {
    const G = PCWR.bridge.ns().Game;
    const party = readParty();
    if (!party.mons.length) {
      return { failed: true, error: '当前队伍为空：请在游戏里组好要练的精灵后再刷新' };
    }

    const fights = listGymFights();
    const targetLv =
      opts.targetLevel != null
        ? +opts.targetLevel
        : defaultTargetLevel(fights, party.mons);

    const skippedMax = party.mons.filter((m) => (+m.level || 1) >= maxLevel());
    const traineePool = partyTrainees(party.mons, targetLv);
    if (!traineePool.length) {
      return {
        failed: true,
        error: skippedMax.length
          ? `队伍成员均已满级（Lv.${maxLevel()}），无需练级`
          : '队伍里没有可练级的宝可梦',
        party,
        skippedMax: skippedMax.map((m) => m.uid),
      };
    }

    const minLv = Math.min(...traineePool.map((m) => +m.level || 1));
    const candidates = pickTrainFights(fights, minLv);
    if (!candidates.length) {
      return { none: true, error: '没有可用的练级章节' };
    }

    const maxK = Math.min(5, traineePool.length);
    const totalSteps = candidates.length * maxK;
    const currentJob = {
      stop: false,
      runs: 0,
      total: totalSteps,
      key: '__train__',
    };
    trainJob = currentJob;
    const onProgress = opts.onProgress || (() => {});
    const startedAt = Date.now();

    const report = (info) => {
      const step = Math.max(0, +info.step || 0);
      const elapsed = Date.now() - startedAt;
      const etaMs =
        step > 0 && elapsed > 800
          ? ((totalSteps - step) * elapsed) / step
          : null;
      onProgress({
        runs: step,
        total: totalSteps,
        pct: totalSteps
          ? Math.min(99, Math.round((step / totalSteps) * 100))
          : 0,
        elapsed,
        etaMs,
        startedAt,
        placeN: candidates.length,
        maxK,
        ...info,
        step,
      });
    };

    try {
      let best = null;
      const byCount = [];
      let step = 0;

      report({
        step: 0,
        placeI: 0,
        k: maxK,
        phase: '准备',
        place: `共 ${candidates.length} 张图，每张试带 ${maxK}→1 只`,
      });

      for (let fi = 0; fi < candidates.length; fi++) {
        const f = candidates[fi];
        if (currentJob.stop) throw new Error('stopped');
        await yield0();
        const chapter = {
          fight: f,
          cap: f.cap,
          targetLv,
          name: chapterName(f.ch, f),
          route: chapterHint(f),
        };

        let fightPick = null;
        for (let k = maxK; k >= 1; k--) {
          if (currentJob.stop) throw new Error('stopped');
          const fixed = traineePool.slice(0, k).map((m) => m.uid);
          const trainees = traineePool.slice(0, k);
          const baseInfo = {
            placeI: fi + 1,
            place: chapter.name,
            route: chapter.route,
            k,
          };
          report({
            ...baseInfo,
            step,
            phase: '找阵容',
          });
          const team = await searchTeamForChapter(f, fixed, currentJob);
          if (!team) {
            step++;
            continue;
          }
          const pct = team.n ? team.wins / team.n : 0;
          report({
            ...baseInfo,
            step,
            phase: '估经验',
          });
          const profile = await sampleXpProfile(chapter.fight, team.uids);
          const compare = compareGrindVsCandy(
            trainees,
            chapter,
            team,
            profile,
          );
          const xpEff = trainXpEff(profile, compare, k);
          const row = {
            chapter,
            team,
            pct,
            xpEff,
            profile,
            traineeCount: k,
            traineeUids: fixed,
            compare,
          };
          if (!byCount[k] || preferTrainRow(row, byCount[k])) byCount[k] = row;
          if (!fightPick || preferTrainRow(row, fightPick)) fightPick = row;
          step++;
          report({
            ...baseInfo,
            step,
            phase: step >= totalSteps ? '收尾' : '找阵容',
          });
        }
        if (fightPick && preferTrainRow(fightPick, best)) best = fightPick;
      }

      if (!best) {
        return { none: true, error: '未能评估练级方案', party };
      }

      const full = byCount[maxK];
      const keepAll =
        best.traineeCount === maxK ||
        (full &&
          grindViable(full) &&
          full.xpEff > 0 &&
          full.xpEff >= best.xpEff * 0.92);

      const picked = keepAll && full ? full : best;
      const suggestCount = keepAll ? maxK : picked.traineeCount;
      let countNote;
      if (keepAll) {
        countNote = `建议全带这 ${maxK} 只：XP/步已接近最优。`;
      } else {
        const ratio =
          full?.xpEff > 0 && picked.xpEff > 0
            ? Math.round((full.xpEff / picked.xpEff) * 100)
            : null;
        countNote =
          `按可通关点的 XP/步，建议带 ${suggestCount} 只（优先最弱）。` +
          (ratio != null
            ? `全带 ${maxK} 只效率约是最优的 ${ratio}%。`
            : `全带 ${maxK} 只更慢或打不过。`);
      }
      if (!grindViable(picked)) {
        countNote +=
          ` 没有找到胜率≥${Math.round(WIN_FLOOR * 100)}% 的刷点，这是目前最高胜率，挂机容易翻车。`;
      } else if (picked.pct < WIN_THRESHOLD) {
        countNote += ` 胜率偏低，挂机可能经常翻车。`;
      }

      const note =
        countNote +
        (picked.compare.cheaper === 'candy'
          ? ' 买糖总花费可能低于刷章（粗算）。'
          : picked.compare.cheaper === 'done'
            ? ' 已接近目标等级。'
            : ' 刷章通常更省（未计背包糖）。');

      const skipNote =
        skippedMax.length > 0
          ? ` 已忽略 ${skippedMax.length} 只满级（Lv.${maxLevel()}）。`
          : '';

      const candyMon =
        traineePool.find((m) => m.uid === picked.traineeUids?.[0]) ||
        traineePool[0] ||
        party.mons[0];
      const profileForEta = {
        xpEff: picked.xpEff,
        avgSteps: picked.profile?.avgSteps || picked.compare?.avgSteps,
        avgXp: picked.profile?.avgXp || picked.compare?.xpPerAttempt,
      };
      const candyAdvice = candyMon
        ? candyLevelAdvice(candyMon, profileForEta)
        : null;
      const etaTrainees = (picked.traineeUids || [])
        .map((u) => traineePool.find((m) => m.uid === u))
        .filter(Boolean);
      const eta = estimateTrainEta(
        etaTrainees,
        targetLv,
        profileForEta,
        candyAdvice?.grindHeavyFrom ?? null,
      );

      return {
        at: Date.now(),
        targetLv,
        party,
        traineePool: traineePool.map((m) => m.uid),
        skippedMax: skippedMax.map((m) => m.uid),
        suggestCount,
        keepAll,
        maxCount: maxK,
        chapter: picked.chapter,
        team: picked.team,
        winPct: PCWR.chance.pct(picked.team.wins, picked.team.n),
        xpEff: Math.round(picked.xpEff * 1000) / 1000,
        compare: picked.compare,
        candyAdvice,
        eta,
        note: note + skipNote,
        belowThreshold: picked.pct < WIN_THRESHOLD,
        byCount: Object.fromEntries(
          Object.entries(byCount)
            .filter(([, v]) => v)
            .map(([k, v]) => [
              k,
              {
                traineeCount: v.traineeCount,
                winPct: PCWR.chance.pct(v.team.wins, v.team.n),
                xpEff: Math.round(v.xpEff * 1000) / 1000,
                chapter: v.chapter.name,
              },
            ]),
        ),
      };
    } finally {
      if (trainJob === currentJob) trainJob = null;
    }
  }

  function stop() {
    if (trainJob) trainJob.stop = true;
    try {
      PCWR.wasmHost?.stop?.();
    } catch {}
  }

  function busy() {
    return !!trainJob;
  }

  PCWR.train = {
    listGymFights,
    pickTrainFights,
    gymCap,
    storyPlace,
    chapterName,
    chapterHint,
    trainMon,
    xpNeeded,
    candyCostForXp,
    candyShopEntries,
    bestCandyRate,
    xpForLevelUp,
    candyLevelAdvice,
    runSecs,
    speedLabel,
    timingMeta,
    formatEta,
    xpNeededFromLevel,
    estimateTrainEta,
    simulateChapter,
    measureXpAttempt,
    sampleXpProfile,
    readParty,
    partyTrainees,
    searchTrainPlan,
    stop,
    busy,
  };
})();