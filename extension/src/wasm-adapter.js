/**
 * Live-save <-> Rust WASM JSON ABI adapter (MAIN world).
 *
 * Keeps all translation logic in one replaceable layer:
 * - Game.S / PCWR.fights / PCWR.team -> FightSpec / MonInput / PoolEntry / ExcludeKey
 * - WASM call_json responses -> ui.js / cache.js card payload shapes
 */
(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const VALID_TASTE_STATS = new Set(['atk', 'def', 'spa', 'spd', 'spe']);

  function getNs(opts) {
    return opts?.ns || PCWR.bridge?.ns?.() || null;
  }

  function monName(id, opts) {
    if (opts?.monName) return opts.monName(id);
    try {
      return PCWR.bridge?.monName?.(id) || `#${id}`;
    } catch {
      return `#${id}`;
    }
  }

  function spriteUrl(id, shiny, opts) {
    if (opts?.spriteUrl) return opts.spriteUrl(id, shiny);
    try {
      return PCWR.bridge?.spriteUrl?.(id, !!shiny) || '';
    } catch {
      return '';
    }
  }

  function isMegaId(id, opts) {
    if (opts?.isMegaId) return !!opts.isMegaId(id);
    try {
      return !!PCWR.team?.isMegaId?.(id);
    } catch {
      return false;
    }
  }

  function rankLabel(rank) {
    try {
      if (PCWR.team?.rankLabel) return PCWR.team.rankLabel(rank);
    } catch {}
    const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V'];
    const r = Math.max(0, Math.floor(+rank || 0));
    return ROMAN[r] || (r > 0 ? String(r) : '');
  }

  function baseOfId(id, opts) {
    const N = getNs(opts);
    try {
      const b = N?.FORMS?.baseOf?.(id) ?? N?.Mega?.byMega?.[id]?.base ?? N?.Game?.DEX?.[id]?.base;
      if (Number.isInteger(b) && b > 0) return b;
    } catch {}
    return Number(id) || 0;
  }

  /** Canonical string key for exact (id, shiny) recommend ban. */
  function excludeKey(id, shiny) {
    return `${Math.floor(+id)}:${shiny ? 1 : 0}`;
  }

  /**
   * Normalize exclude inputs into sorted, deduplicated `{ id, shiny }[]`
   * matching `engine-wasm::search::ExcludeKey`.
   */
  function normalizeExclude(raw) {
    if (!raw) return [];
    const out = [];
    const seen = new Set();
    const push = (id, shiny) => {
      const n = Math.floor(Number(id));
      if (!Number.isSafeInteger(n) || n <= 0) return;
      const sh = !!shiny;
      const k = `${n}:${sh ? 1 : 0}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ id: n, shiny: sh });
    };
    const items = raw instanceof Set ? [...raw] : Array.isArray(raw) ? raw : [raw];
    for (const item of items) {
      if (item == null) continue;
      if (typeof item === 'object' && item.id != null) {
        push(item.id, !!item.shiny);
      } else if (typeof item === 'string' && item.includes(':')) {
        const [idPart, sPart] = item.split(':');
        push(idPart, sPart === '1' || sPart === 'true');
      } else {
        push(item, false);
      }
    }
    out.sort((a, b) => a.id - b.id || (a.shiny ? 1 : 0) - (b.shiny ? 1 : 0));
    return out;
  }

  /** Normalize client mon taste/flavor object into WASM `TasteSpec { h, up } | null`. */
  function normalizeTaste(mon) {
    if (!mon || typeof mon !== 'object') return null;
    const raw = mon.taste ?? mon.flavor ?? mon.flav ?? null;
    let h = '';
    const up = {};

    if (raw && typeof raw === 'object') {
      if (typeof raw.h === 'string' && VALID_TASTE_STATS.has(raw.h)) {
        h = raw.h;
      } else if (typeof raw.down === 'string' && VALID_TASTE_STATS.has(raw.down)) {
        h = raw.down;
      }
      if (raw.up && typeof raw.up === 'object') {
        for (const [k, v] of Object.entries(raw.up)) {
          const val = Number(v);
          if (VALID_TASTE_STATS.has(k) && Number.isFinite(val) && val > 0) {
            up[k] = val;
          }
        }
      }
    }

    if (!h && typeof mon.down === 'string' && VALID_TASTE_STATS.has(mon.down)) {
      h = mon.down;
    }
    if (!Object.keys(up).length && typeof mon.up === 'string' && VALID_TASTE_STATS.has(mon.up)) {
      const s = Number(mon.strength ?? mon.tasteStrength ?? 0);
      if (Number.isFinite(s) && s > 0) up[mon.up] = s;
    }

    if (!h && !Object.keys(up).length) return null;
    return { h, up };
  }

  /** Convert a live Game.S mon into WASM `MonInput`. */
  function monToInput(mon, opts = {}) {
    if (!mon) return null;
    const N = getNs(opts);
    const maxLv = opts.maxLevel || N?.CONFIG?.MAX_LEVEL || 100;
    const atCap = opts.atCap !== false;
    const rawLevel = Math.max(1, Math.floor(+mon.level || 1));
    const level = atCap ? maxLv : Math.min(maxLv, rawLevel);
    let rank = Math.max(0, Math.min(5, Math.floor(+mon.rank || 0)));
    if (!opts.skipRankLookup && N?.Game?.rankOf) {
      try {
        // Call Game.rankOf(mon) directly without Game.getMon(uid), which can
        // lazily initialize G.S.raids when looking up away specimens.
        const r = Math.floor(+N.Game.rankOf(mon) || 0);
        if (Number.isFinite(r) && r > 0) rank = Math.min(5, r);
      } catch {}
    }
    const ban = Array.isArray(mon.ban)
      ? mon.ban.map((x) => String(x)).filter(Boolean)
      : [];
    const out = {
      uid: String(mon.uid || ''),
      id: Math.floor(+mon.id || 0),
      level,
      rank,
      shiny: !!mon.shiny,
      taste: normalizeTaste(mon),
      ban,
    };
    if (!atCap && mon.xp != null) {
      out.xp = Math.max(0, Math.floor(+mon.xp || 0));
    }
    return out;
  }

  /** Convert owned live box into WASM `PoolEntry[]` preserving `away`. */
  function boxToPool(opts = {}) {
    const mons = opts.mons || PCWR.team?.allOwnedMons?.() || [];
    const away = opts.awayMap || PCWR.team?.awayMap?.() || new Map();
    const includeAway = opts.includeAway !== false;
    const out = [];
    const seen = new Set();
    for (const m of mons) {
      if (!m || !m.uid || !m.id || seen.has(m.uid)) continue;
      const isAway =
        typeof away?.has === 'function' ? away.has(m.uid) : !!away?.[m.uid];
      if (!includeAway && isAway) continue;
      seen.add(m.uid);
      const input = monToInput(m, opts);
      if (!input || input.id <= 0) continue;
      out.push({
        ...input,
        away: isAway,
      });
    }
    return out;
  }

  /** Collect per-region shiny dex stat bonuses from live Game.shinyDex(reg). */
  function collectShinyBonuses(opts = {}) {
    const N = getNs(opts);
    const out = {};
    if (!N?.Game?.shinyDex) return out;
    const regs = (N.STORY?.REGIONS || []).map((r) => r?.key).filter(Boolean);
    const keys = regs.length
      ? regs
      : ['kanto', 'johto', 'hoenn', 'sinnoh', 'unova', 'kalos'];
    for (const rk of keys) {
      try {
        const info = N.Game.shinyDex(rk);
        const bonus = Number(info?.bonus ?? info);
        if (Number.isFinite(bonus) && bonus > 0) {
          out[rk] = bonus;
        }
      } catch {}
    }
    return out;
  }

  function trainerKeyOf(S) {
    const tr = S?.trainer || {};
    return `${tr.since ?? ''}:${tr.id ?? ''}`;
  }

  /**
   * Exact port of Adventure `_t()`: casino coin roll unlock
   * (chapter region in a CASINO + required badge).
   */
  function casinoOk(N, S) {
    try {
      const casinos = N?.CONFIG?.CASINOS;
      if (!Array.isArray(casinos) || !casinos.length) return false;
      const adv = S?.adv || N?.Game?.S?.adv || {};
      const chapter = adv.chapter ?? 0;
      const reg = N?.STORY?.regionOf?.(chapter)?.key;
      const badges = adv.badges || [];
      return casinos.some(
        (c) =>
          Array.isArray(c.regions) &&
          c.regions.includes(reg) &&
          badges.includes(c.after),
      );
    } catch {
      return false;
    }
  }

  function liveWeather(N, fight, whenMs) {
    if (fight?.weather != null) return fight.weather;
    if (fight?.kind === 'mega' && fight?.when) return fight.when;
    try {
      const w = N?.WEATHER?.at?.(fight?.reg, whenMs) ?? N?.WEATHER?.current?.(fight?.reg);
      if (typeof w === 'string' && w) return w;
      if (w && typeof w.key === 'string') return w.key;
    } catch {}
    return null;
  }

  function liveIsNight(N, whenMs) {
    try {
      const phase = N?.DAYTIME?.phase?.()?.key;
      if (phase === 'night') return true;
      if (phase) return false;
      if (typeof N?.Clock?.isNight === 'function') return !!N.Clock.isNight(whenMs);
      if (typeof N?.Game?.isNight === 'function') return !!N.Game.isNight(whenMs);
    } catch {}
    return false;
  }

  function frontierXpRegion(N, S, fallbackReg) {
    try {
      const adv = N?.Adventure?.ensure?.() || S?.adv;
      let w = Math.max(0, Math.floor(+(adv?.unlocked ?? 0)));
      while (w > 0 && N?.STORY?.regionOf?.(w) && !N.STORY.regionOf(w).open) w--;
      const key = N?.STORY?.regionOf?.(w)?.key;
      if (key) return key;
    } catch {}
    return fallbackReg || 'kanto';
  }

  /** Exact port of `CandyRun.A()`: max dex[1] among completed regions (floor 151). */
  function candyDexMax(N, S, fallback = 493) {
    try {
      const regs = N?.STORY?.REGIONS;
      const done = N?.Game?.regionDone;
      if (Array.isArray(regs) && typeof done === 'function') {
        const vals = regs
          .filter((r) => r?.dex && done(r.key))
          .map((r) => Number(r.dex[1]))
          .filter((n) => Number.isFinite(n) && n > 0);
        return Math.max(151, ...vals);
      }
    } catch {}
    return maxCaughtDex(S, fallback);
  }

  function maxCaughtDex(S, fallback = 493) {
    try {
      const keys = Object.keys(S?.dex || {})
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0 && n < 10000);
      if (keys.length) return Math.max(fallback, ...keys);
    } catch {}
    return fallback;
  }

  /**
   * Convert a live `PCWR.fights` entry + `Game.S` into Rust WASM `FightSpec`.
   * Covers all 9 kinds: zone, elite, gym, league, legmega, mega, wb, raid, candy.
   */
  function fightToSpec(fight, opts = {}) {
    if (!fight || !fight.kind) {
      throw new Error('无效场次对象：缺少 kind');
    }
    const N = getNs(opts);
    const S = opts.state || N?.Game?.S || {};
    const whenMs = opts.whenMs ?? (N?.Game?.now?.() || Date.now());
    const shinyBonuses = opts.shinyBonuses || collectShinyBonuses({ ns: N });
    const weather = opts.weather !== undefined ? opts.weather : liveWeather(N, fight, whenMs);
    const isNight = opts.isNight !== undefined ? !!opts.isNight : liveIsNight(N, whenMs);

    const toInt = (v, fb = 0) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.floor(n) : fb;
    };

    const spec = {
      key: String(fight.key || ''),
      kind: String(fight.kind),
      id: toInt(fight.id, 0),
      foe: toInt(
        typeof fight.foe === 'object' ? fight.foe?.id : fight.foe,
        toInt(typeof fight.boss === 'object' ? fight.boss?.id : fight.boss, toInt(fight.id, 0)),
      ),
      reg: String(fight.reg || ''),
      tier: toInt(fight.tier, 0),
      chroma: toInt(fight.chroma, 0),
      step: toInt(fight.step, 0),
      ch: toInt(fight.ch, 0),
      from: toInt(fight.from, toInt(fight.ch, 0)),
      mch: fight.mch ? String(fight.mch) : null,
      weather: weather || null,
      is_night: isNight,
      shiny: fight.shiny != null ? !!fight.shiny : null,
      phase: fight.phase || fight.st?.phase || null,
      raid_boss: null,
      raid_allies: [],
      candy_type: null,
      candy_day: null,
      candy_start: null,
      candy_max_floor: null,
      candy_dex_max: null,
      wb_boost: null,
      shiny_bonuses: shinyBonuses,
      casino_ok: casinoOk(N, S),
      trainer_key: trainerKeyOf(S),
    };

    if (fight.kind === 'gym' || opts.trackXp) {
      spec.route_grind = !!(fight.routeGrind || opts.routeGrind);
      spec.track_xp = !!opts.trackXp;
      spec.xp_region = opts.xpRegion || frontierXpRegion(N, S, fight.reg);
      let cap = Number(opts.levelCap);
      if (!Number.isFinite(cap) || cap <= 0) {
        try {
          cap = Number(N?.Game?.levelCap?.());
        } catch {}
      }
      spec.xp_level_cap =
        Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : N?.CONFIG?.MAX_LEVEL || 100;
      let buffMult = Number(opts.xpBuffMult);
      if (!Number.isFinite(buffMult) || buffMult <= 0) {
        try {
          buffMult = Number(N?.Game?.buffMult?.('xp'));
        } catch {}
      }
      spec.xp_buff_mult = Number.isFinite(buffMult) && buffMult > 0 ? buffMult : 1.0;
      const rawBuddy = S?.buddy;
      spec.buddy_uid =
        opts.buddyUid !== undefined
          ? opts.buddyUid
          : typeof rawBuddy === 'string'
            ? rawBuddy
            : rawBuddy?.uid || null;
      spec.buddy_ko = Math.max(
        0,
        Math.floor(+(opts.buddyKo ?? rawBuddy?.ko ?? S?.buddyKo ?? 0)),
      );
      const wildN =
        opts.wildCount != null
          ? Number(opts.wildCount)
          : Number.isFinite(S?.wildN)
            ? Number(S.wildN)
            : Number(S?.stats?.battles || 0);
      spec.wild_count = Math.max(0, Math.floor(wildN || 0));
    }

    if (fight.kind === 'raid') {
      spec.raid_boss = Math.floor(+(fight.form ?? fight.boss ?? fight.foe ?? fight.id ?? 0)) || null;
      const allies = opts.raidAllies || PCWR.team?.raidAllies?.(fight) || [];
      spec.raid_allies = allies
        .flatMap((o) => o?.mons || [])
        .map((m, i) => ({
          uid: `ra${i}`,
          id: Math.floor(+m.id || 0),
          level: Math.max(1, Math.floor(+m.level || N?.CONFIG?.MAX_LEVEL || 100)),
          rank: Math.max(0, Math.min(5, Math.floor(+m.rank || 0))),
          shiny: !!m.shiny,
          taste: normalizeTaste(m),
          ban: [],
        }));
    } else if (fight.kind === 'candy') {
      const today = N?.CandyRun?.today?.() || {};
      const candyType = String(fight.type || today.type || '');
      if (!candyType) {
        throw new Error('糖果工厂缺少日属性：请先选择或同步今日敌方属性');
      }
      spec.weather = null;
      spec.is_night = false;
      spec.candy_day = String(fight.day || today.day || '');
      spec.candy_type = candyType;
      spec.candy_start = Math.max(1, Math.floor(+(fight.start ?? 1)));
      spec.candy_max_floor = Math.max(
        1,
        Math.floor(+(fight.maxFloor || N?.CONFIG?.CANDY_RUN?.MAX_FLOOR || 300)),
      );
      spec.candy_dex_max = Math.max(
        151,
        Math.floor(
          +(
            fight.dexMax ||
            N?.CandyRun?.maxDex?.() ||
            N?.CandyRun?.dexMax?.() ||
            candyDexMax(N, S, 493)
          ),
        ),
      );
    } else if (fight.kind === 'underground') {
      spec.weather = null;
      spec.is_night = false;
      spec.under_theme = String(fight.theme || 'volcanic');
      spec.under_start = Math.max(1, Math.floor(+(fight.start ?? 1)));
      spec.under_best = Math.max(0, Math.floor(+(fight.best ?? fight.template?.best ?? 0)));
      // Match game Underground `Z`: max dex among regionDone regions (min 151)
      spec.under_dex_max = Math.max(
        151,
        Math.floor(
          +(
            fight.dexMax ||
            fight.template?.dexMax ||
            candyDexMax(N, S, 151)
          ),
        ),
      );
      spec.under_max_floor = Math.max(
        1,
        Math.floor(+(N?.CONFIG?.UNDERGROUND?.FLOORS || 1000)),
      );
      spec.under_force_max_level = true;
    } else if (fight.kind === 'wb') {
      const phase = fight.st?.phase || fight.phase || 'capture';
      spec.phase = phase;
      if (phase === 'shield') {
        let boost = Number(opts.wbBoost ?? fight.st?.boost);
        if (!Number.isFinite(boost) || boost <= 0) {
          try {
            boost = Number(N?.WorldBoss?.boost?.());
          } catch {
            boost = 1.0;
          }
        }
        spec.wb_boost = Number.isFinite(boost) && boost > 0 ? boost : 1.0;
      }
    }

    return spec;
  }

  function pct1(wins, n) {
    if (!n) return 0;
    return Math.round((wins / n) * 1000) / 10;
  }

  function awayMeta(uids, awayMap) {
    const marks = {};
    let n = 0;
    const map = awayMap || PCWR.team?.awayMap?.() || new Map();
    for (const u of uids || []) {
      const w = typeof map?.get === 'function' ? map.get(u) : map?.[u];
      if (w) {
        marks[u] = w;
        n++;
      }
    }
    return { awayN: n, awayMarks: marks };
  }

  function sameTeamOrderless(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    const sa = [...a].sort().join(',');
    const sb = [...b].sort().join(',');
    return sa === sb;
  }

  function mapStatsTrack(uids, stats, opts = {}) {
    const n = Math.floor(+(stats?.n ?? 0));
    const wins = Math.floor(+(stats?.wins ?? 0));
    const row = {
      uids: [...(uids || [])],
      wins,
      n,
      pct: pct1(wins, n),
      prog: Number(stats?.prog || 0),
      steps: Math.round(Number(stats?.steps_avg ?? stats?.steps ?? 0) * 10) / 10,
      ...awayMeta(uids, opts.awayMap),
    };
    if (opts.held) row.held = [...opts.held];
    if (opts.alliesKeys) row.allies = [...opts.alliesKeys];
    return row;
  }

  function mapCandyRow(uids, summary, opts = {}) {
    if (!summary) return null;
    const n = Math.floor(+(summary.runs ?? summary.n ?? 0));
    const meanFloor = Math.round(Number(summary.mean_floor ?? 0) * 10) / 10;
    const reach = {};
    if (summary.reach_10 != null) reach[10] = Math.round(Number(summary.reach_10) * 100);
    if (summary.reach_20 != null) reach[20] = Math.round(Number(summary.reach_20) * 100);
    if (summary.reach_40 != null) reach[40] = Math.round(Number(summary.reach_40) * 100);
    return {
      depth: true,
      uids: [...(uids || [])],
      meanFloor,
      p50: Math.round(Number(summary.p50 ?? 0)),
      minFloor: Math.round(Number(summary.min_floor ?? 0)),
      maxFloor: Math.round(Number(summary.max_floor ?? 0)),
      n,
      reach,
      ...awayMeta(uids, opts.awayMap),
    };
  }

  function mapWbRow(uids, plan, opts = {}) {
    if (!plan) return null;
    return {
      uids: [...(uids || [])],
      dmg: Math.round(Number(plan.expected ?? 0)),
      lo: Math.round(Number(plan.low ?? 0)),
      hi: Math.round(Number(plan.high ?? 0)),
      secs: Math.round(Number(plan.dur ?? 0)),
      ...awayMeta(uids, opts.awayMap),
    };
  }

  function alliesMapOf(fight) {
    if (fight?.kind !== 'raid') return undefined;
    const map = {};
    for (const o of fight.offers || []) {
      if (o?.key) map[o.key] = o;
    }
    return map;
  }

  /** Map `run_trials` response for `chanceOnly` into `ui.js` result shape. */
  function chanceToUi(fight, teamUids, wasmResp, opts = {}) {
    const trials = wasmResp?.trials || [];
    const n = Math.floor(+(wasmResp?.total ?? trials.length));
    const wins = Math.floor(+(wasmResp?.wins ?? 0));
    const stepSum = trials.reduce((s, r) => s + (+r?.steps || 0), 0);
    const stats = {
      n,
      wins,
      prog: Number(wasmResp?.prog || 0),
      steps_avg: trials.length ? stepSum / trials.length : 0,
    };
    const now = mapStatsTrack(teamUids, stats, {
      held: opts.held || teamUids,
      alliesKeys: opts.alliesKeys,
      awayMap: opts.awayMap,
    });
    const out = { now };
    if (fight?.kind === 'raid') out.allies = alliesMapOf(fight);
    return out;
  }

  /** Map `candy_trials` response for `chanceOnly` (深度) into `ui.js` shape. */
  function candyChanceToUi(fight, teamUids, wasmResp, opts = {}) {
    return {
      now: mapCandyRow(teamUids, wasmResp, { awayMap: opts.awayMap }),
    };
  }

  function mapUnderRow(teamUids, summary, opts = {}) {
    const away = opts.awayMap || new Map();
    const meanFloor = Number(summary?.mean_floor ?? summary?.meanFloor ?? 0);
    const r150 = Number(summary?.reach_150 ?? 0);
    const r200 = Number(summary?.reach_200 ?? 0);
    const row = {
      uids: [...teamUids],
      meanFloor: Math.round(meanFloor * 10) / 10,
      p50: Number(summary?.p50 ?? 0),
      reach: {
        150: Math.round(r150 * 1000) / 10,
        200: Math.round(r200 * 1000) / 10,
      },
      geodeLegend: Math.round(Number(summary?.geode_legend ?? 0) * 100) / 100,
      geodeSupreme: Math.round(Number(summary?.geode_supreme ?? 0) * 1000) / 1000,
      n: Number(summary?.runs ?? 0),
      away: teamUids.map((u) => away.get(u) || null),
      depth: Math.round(meanFloor * 10) / 10,
    };
    if (opts.start != null) row.start = Math.max(1, Math.floor(+opts.start || 1));
    if (opts.startAdvice) row.startAdvice = opts.startAdvice;
    return row;
  }

  function underChanceToUi(fight, teamUids, wasmResp, opts = {}) {
    return {
      now: mapUnderRow(teamUids, wasmResp, {
        awayMap: opts.awayMap,
        start: opts.start,
        startAdvice: opts.startAdvice,
      }),
      startAdvice: opts.startAdvice || null,
      rankTips: wasmResp?.under_rank_tips || opts.rankTips || [],
    };
  }

  /** Map `wb_shield` single-team response for `chanceOnly` (伤害) into `ui.js` shape. */
  function wbChanceToUi(fight, teamUids, wasmResp, opts = {}) {
    return {
      now: mapWbRow(teamUids, wasmResp, { awayMap: opts.awayMap }),
    };
  }

  /** Map `search_box` response into `ui.js` dual-track (`now` / `available` / `owned`) shape. */
  function searchBoxToUi(fight, nowUids, wasmResp, opts = {}) {
    const away = opts.awayMap || PCWR.team?.awayMap?.() || new Map();

    // WB Shield special branch
    if (fight?.kind === 'wb' && (fight.st?.phase === 'shield' || fight.phase === 'shield')) {
      const wb = wasmResp?.wb_shield || wasmResp;
      const teams = wb?.teams || [];
      const bestPlan = teams[0] || null;
      const bestUids = (bestPlan?.team || []).map((m) => m.uid);
      const nowRow = opts.nowPlan ? mapWbRow(nowUids, opts.nowPlan, { awayMap: away }) : null;
      const availRow = bestPlan ? mapWbRow(bestUids, bestPlan, { awayMap: away }) : nowRow;
      const ownedRow = opts.ownedPlan
        ? mapWbRow((opts.ownedPlan.team || []).map((m) => m.uid), opts.ownedPlan, { awayMap: away })
        : availRow;
      const sameAvail = !!(nowRow && availRow && sameTeamOrderless(nowRow.uids, availRow.uids));
      const ownedDiffers = !!(
        availRow &&
        ownedRow &&
        !sameTeamOrderless(availRow.uids, ownedRow.uids) &&
        ownedRow.dmg > availRow.dmg
      );
      return {
        dual: true,
        now: nowRow,
        available: availRow,
        best: availRow,
        owned: ownedRow,
        sameAvail,
        same: sameAvail,
        ownedDiffers,
        total: wb?.total_expected != null ? Math.round(Number(wb.total_expected)) : undefined,
        plans: teams.map((t) => mapWbRow((t.team || []).map((m) => m.uid), t, { awayMap: away })),
      };
    }

    // Underground special branch
    if (fight?.kind === 'underground') {
      const ud = wasmResp?.under_depth || null;
      const availUids = (wasmResp?.available?.team || []).map((e) => (e.mon || e).uid);
      const nowRow = opts.nowUnder
        ? mapUnderRow(nowUids, opts.nowUnder, {
            awayMap: away,
            start: opts.nowStart,
            startAdvice: opts.nowAdvice,
          })
        : null;
      const availRow = availUids.length
        ? mapUnderRow(availUids, ud, {
            awayMap: away,
            start: opts.availStart,
            startAdvice: opts.availAdvice,
          })
        : nowRow;
      const sameAvail = !!(nowRow && availRow && sameTeamOrderless(nowRow.uids, availRow.uids));
      const rankTips = (wasmResp?.under_rank_tips || []).map((t) => ({
        uid: t.uid,
        id: t.id,
        name: PCWR.bridge?.monName?.(t.id) || `#${t.id}`,
        fromRank: t.from_rank,
        toRank: t.to_rank,
        meanFloor: Math.round(Number(t.mean_floor || 0) * 10) / 10,
        deltaFloor: Math.round(Number(t.delta_floor || 0) * 10) / 10,
        geodeLegend: Math.round(Number(t.geode_legend || 0) * 100) / 100,
        geodeSupreme: Math.round(Number(t.geode_supreme || 0) * 1000) / 1000,
      }));
      return {
        dual: true,
        now: nowRow,
        available: availRow,
        best: availRow,
        owned: availRow,
        sameAvail,
        same: sameAvail,
        ownedDiffers: false,
        rankTips,
        startAdvice: opts.availAdvice || opts.nowAdvice || null,
      };
    }

    // Candy Factory special branch
    if (fight?.kind === 'candy') {
      const cd = wasmResp?.candy_depth || null;
      const nowRow = opts.nowCandy
        ? mapCandyRow(nowUids, opts.nowCandy, { awayMap: away })
        : wasmResp?.now?.team
          ? mapCandyRow(
              wasmResp.now.team.map((e) => (e.mon || e).uid),
              cd,
              { awayMap: away },
            )
          : null;
      const availUids = (wasmResp?.available?.team || []).map((e) => (e.mon || e).uid);
      const ownedUids = (wasmResp?.owned?.team || []).map((e) => (e.mon || e).uid);
      const availSummary = opts.availCandy || cd;
      const ownedSummary = opts.ownedCandy || availSummary;
      const availRow = availUids.length
        ? mapCandyRow(availUids, availSummary, { awayMap: away })
        : nowRow;
      const ownedRow = ownedUids.length
        ? mapCandyRow(ownedUids, ownedSummary, { awayMap: away })
        : availRow;
      const sameAvail = !!(nowRow && availRow && sameTeamOrderless(nowRow.uids, availRow.uids));
      const ownedDiffers = !!(
        availRow &&
        ownedRow &&
        !sameTeamOrderless(availRow.uids, ownedRow.uids) &&
        ownedRow.meanFloor > availRow.meanFloor
      );
      return {
        dual: true,
        now: nowRow,
        available: availRow,
        best: availRow,
        owned: ownedRow,
        sameAvail,
        same: sameAvail,
        ownedDiffers,
      };
    }

    // Normal / Elite / Gym / League / LegMega / Mega / WB Capture / Raid
    const toRow = (track, extra = {}) => {
      if (!track?.team?.length) return null;
      const uids = track.team.map((e) => (e.mon || e).uid);
      return mapStatsTrack(uids, track.stats, {
        awayMap: away,
        alliesKeys: opts.alliesKeys,
        ...extra,
      });
    };

    const nowRow = toRow(wasmResp?.now, { held: opts.held || nowUids });
    const availRow = toRow(wasmResp?.available) || nowRow;
    const ownedRow = toRow(wasmResp?.owned) || availRow;
    if (!availRow && !nowRow) {
      return { none: true };
    }
    const sameAvail = !!(
      nowRow &&
      availRow &&
      (sameTeamOrderless(nowRow.uids, availRow.uids) ||
        (availRow.wins === nowRow.wins &&
          Math.abs(availRow.prog - nowRow.prog) <= 1e-6))
    );
    const ownedDiffers = !!(
      availRow &&
      ownedRow &&
      !sameTeamOrderless(availRow.uids, ownedRow.uids) &&
      (ownedRow.wins > availRow.wins ||
        (ownedRow.wins === availRow.wins && ownedRow.prog > availRow.prog + 1e-6))
    );

    const out = {
      dual: true,
      now: nowRow,
      available: availRow,
      best: availRow,
      owned: ownedRow,
      sameAvail,
      same: sameAvail,
      ownedDiffers,
    };
    if (fight?.kind === 'raid') out.allies = alliesMapOf(fight);
    return out;
  }

  function describePoolEntry(entry, opts = {}) {
    const m = entry?.mon || entry;
    const mega = isMegaId(m.id, opts);
    const rank = Math.max(0, Math.floor(+m.rank || 0));
    const tag = entry?.tag || null;
    const need = tag ? tag !== 'owned' : !!opts.need;
    return {
      uid: String(m.uid),
      id: Math.floor(+m.id),
      level: Math.floor(+m.level || 100),
      rank,
      rankLabel: rankLabel(rank),
      shiny: !!m.shiny,
      mega,
      need,
      tag,
      name: monName(m.id, opts),
      sprite: spriteUrl(m.id, !!m.shiny, opts),
    };
  }

  function gapReasonForEntry(entry, ownedMons, opts = {}) {
    const m = entry?.mon || entry;
    const id = Math.floor(+m.id);
    const rank = Math.max(0, Math.floor(+m.rank || 0));
    const shiny = !!m.shiny;
    const mega = isMegaId(id, opts);
    const baseId = baseOfId(id, opts);
    const tag = entry?.tag || null;

    if (tag === 'owned') return null;
    if (tag === 'mega') {
      return { id, name: monName(id, opts), mega: true, reason: shiny ? '异色超级进化' : '超级进化' };
    }
    if (tag && tag.startsWith('mega:r')) {
      const r = tag.slice(6);
      const label = rankLabel(r) || r;
      return {
        id,
        name: monName(id, opts),
        mega: true,
        reason: shiny ? `异色超级进化并升至 ${label} 阶` : `超级进化并升至 ${label} 阶`,
      };
    }
    if (tag && tag.startsWith('rank:')) {
      return { id, name: monName(id, opts), mega, reason: `升至 ${rankLabel(tag.slice(5)) || tag.slice(5)} 阶` };
    }
    if (tag === 'catch_shiny_mega') {
      return { id, name: monName(id, opts), mega: true, reason: '获取异色与超级石' };
    }

    // Recommend or generic hypothetical: compare against owned box specimens.
    const list = ownedMons || [];
    const exact = list.filter(
      (o) => Math.floor(+o.id) === id && (!shiny || !!o.shiny),
    );
    if (exact.some((o) => Math.floor(+o.rank || 0) >= rank)) {
      return null;
    }
    if (exact.length) {
      const bestR = Math.max(...exact.map((o) => Math.floor(+o.rank || 0)));
      return {
        id,
        name: monName(id, opts),
        mega,
        reason: `已有个体升至 ${rankLabel(rank) || `${rank}阶`}（现 ${bestR} 阶）`,
      };
    }
    if (mega && list.some((o) => baseOfId(o.id, opts) === baseId && (!shiny || !!o.shiny))) {
      return {
        id,
        name: monName(id, opts),
        mega: true,
        reason: shiny ? '补异色超级石并超级进化' : '补超级石并超级进化',
      };
    }
    return {
      id,
      name: monName(id, opts),
      mega,
      reason: shiny
        ? mega
          ? '获取异色并超级进化'
          : '获取异色个体'
        : mega
          ? '捕捉基础形态并超级进化'
          : '尚未持有',
    };
  }

  /** Map WASM `search_target` response into `ui.js` 4-lane target shape. */
  function targetToUi(fight, wasmResp, opts = {}) {
    const ownedMons = opts.ownedMons || PCWR.team?.allOwnedMons?.() || [];
    const lanes = (wasmResp?.lanes || []).map((lane) => {
      const entries = lane.team || [];
      const uids = [];
      const byUid = {};
      const gaps = [];
      for (const e of entries) {
        const desc = describePoolEntry(e, opts);
        uids.push(desc.uid);
        byUid[desc.uid] = desc;
        const g = gapReasonForEntry(e, ownedMons, opts);
        if (g) gaps.push(g);
      }
      const stats = lane.stats || {};
      const n = Math.floor(+(stats.n ?? 0));
      const wins = Math.floor(+(stats.wins ?? 0));
      return {
        lane: lane.lane,
        label: lane.label,
        ceiling: lane.lane === 'ceiling',
        ok: n > 0 && wins / n >= 0.9,
        team: {
          uids,
          wins,
          n,
          pct: pct1(wins, n),
          prog: Number(stats.prog || 0),
          steps: Math.round(Number(stats.steps_avg || 0) * 10) / 10,
        },
        byUid,
        gaps,
        totalRuns: lane.total_runs || 0,
      };
    });
    return {
      key: fight?.key || '',
      lanes,
      totalRuns: wasmResp?.total_runs || 0,
    };
  }

  /** Map WASM `search_recommend` response into `ui.js` recommend pane shape. */
  function recommendToUi(fight, wasmResp, opts = {}) {
    const exclude = normalizeExclude(opts.exclude ?? opts.excludeIds ?? []);
    const excludeIds = exclude.map((e) => e.id);
    if (!wasmResp || !wasmResp.team?.length) {
      return {
        key: fight?.key || '',
        none: true,
        reason: '假想个体组不成合法队伍',
        exclude,
        excludeIds,
      };
    }
    const ownedMons = opts.ownedMons || PCWR.team?.allOwnedMons?.() || [];
    const uids = [];
    const byUid = {};
    const gaps = [];
    for (const e of wasmResp.team) {
      const g = gapReasonForEntry(e, ownedMons, opts);
      const desc = describePoolEntry(e, { ...opts, need: !!g });
      desc.need = !!g;
      uids.push(desc.uid);
      byUid[desc.uid] = desc;
      if (g) gaps.push(g);
    }
    const stats = wasmResp.stats || {};
    const n = Math.floor(+(stats.n ?? 0));
    const wins = Math.floor(+(stats.wins ?? 0));
    const stable = !!wasmResp.stable;
    const rank = Math.floor(+(wasmResp.rank ?? 0));
    return {
      key: fight?.key || '',
      rank,
      stable,
      exclude,
      excludeIds,
      subLabel: stable
        ? null
        : `已试探至最高档（${rank} 阶），暂未达到 100% 稳赢，展示当前最高胜率`,
      team: {
        uids,
        wins,
        n,
        pct: pct1(wins, n),
        prog: Number(stats.prog || 0),
        steps: Math.round(Number(stats.steps_avg || 0) * 10) / 10,
      },
      byUid,
      gaps,
      ladder: wasmResp.ladder || [],
      totalRuns: wasmResp.total_runs || 0,
    };
  }

  PCWR.wasmAdapter = {
    excludeKey,
    normalizeExclude,
    normalizeTaste,
    monToInput,
    boxToPool,
    collectShinyBonuses,
    fightToSpec,
    chanceToUi,
    candyChanceToUi,
    underChanceToUi,
    wbChanceToUi,
    searchBoxToUi,
    targetToUi,
    recommendToUi,
  };
})();
