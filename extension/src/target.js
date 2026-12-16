(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const TARGET_PCT = 0.9;
  const POOL_CAP = 200;
  const CEILING_POOL_CAP = 400;
  const UPGRADE_RESERVE = 80;
  const CEILING_UPGRADE_RESERVE = 120;
  const TARGET_CAP_MS = 180000;
  const CEILING_CAP_MS = 360000;
  const CANDS_NORMAL = 80;
  const CANDS_CEILING = 80;
  const SCREEN_N = 12;
  const CONFIRM_N = 36;
  const SWAP_ROUNDS = 8;
  const SWAP_BATCH = 160;
  /** 三档成型（均可含 Mega，按超级石难度）+ 单独天花板。 */
  const LANES = [
    { id: 'easy', label: '易成型', stoneMax: 1 },
    { id: 'mid', label: '中等', stoneMax: 2 },
    { id: 'hard', label: '较难', stoneMax: 3 },
    { id: 'ceiling', label: '天花板', stoneMax: 99 },
  ];
  const STONE_TIER_LABEL = { 0: '已有石', 1: '易刷石', 2: '中等石', 3: '难刷石' };

  let hypoSeq = 0;

  const yield0 = () =>
    PCWR.host?.offline
      ? Promise.resolve()
      : new Promise((r) => setTimeout(r, 0));

  function N() {
    return PCWR.bridge.ns();
  }

  function maxLv() {
    return N().CONFIG?.MAX_LEVEL || 100;
  }

  function isMegaId(id) {
    return PCWR.team.isMegaId?.(id) || !!N().FORMS?.isMega?.(id);
  }

  function isLegendId(id) {
    const G = N().Game;
    try {
      if (G.isLegend?.(id)) return true;
    } catch {}
    const d = G.DEX?.[id];
    return !!(d?.legendary || d?.mythical);
  }

  function baseOf(id) {
    try {
      return N().FORMS?.baseOf?.(id) ?? id;
    } catch {
      return id;
    }
  }

  function speciesRegion(id) {
    try {
      const r = N().FORMS?.regionOf?.(id);
      if (r) return r;
    } catch {}
    try {
      return N().Game.DEX?.[id]?.region || null;
    } catch {
      return null;
    }
  }

  function regionOk(id) {
    const reg = speciesRegion(id);
    if (!reg) return true;
    try {
      return PCWR.bridge.regionOpen(reg);
    } catch {
      return true;
    }
  }

  /**
   * Full-level hypothetical mon for target search.
   * Shape matches the game's planner hypos: no `moves` field so battles use
   * the species learnset by level. makeMon often stores an empty moves array,
   * which makes every trial deal 0 damage and look like a hard 0%.
   * Uid stays panel-local (never collides with save uids).
   */
  /** @param {number} id @param {string} [fallbackReg] fight region if species has none */
  function hypoMon(id, fallbackReg) {
    const lv = maxLv();
    hypoSeq += 1;
    const reg =
      speciesRegion(id) ||
      speciesRegion(baseOf(id)) ||
      fallbackReg ||
      undefined;
    return {
      uid: `pcwrhypo${hypoSeq}`,
      id,
      ...(reg ? { reg } : {}),
      level: lv,
      xp: 0,
      caughtAt: Date.now(),
      shiny: false,
      hypo: true,
    };
  }

  function pokeList() {
    const ns = N();
    if (Array.isArray(ns.POKEDEX) && ns.POKEDEX.length) return ns.POKEDEX;
    const dex = ns.Game?.DEX || {};
    return Object.keys(dex)
      .map((k) => dex[k])
      .filter((d) => d && d.id != null);
  }

  function megaIds() {
    const out = [];
    try {
      for (const f of N().FORMS?.LIST || []) {
        // Primals use tag "P"; classic megas use mega:true / tag "M".
        if (f?.id && (f.mega || f.tag === 'M' || f.tag === 'P')) out.push(f.id);
      }
    } catch {}
    try {
      for (const g of N().MEGA_GEMS || []) {
        if (g?.mega) out.push(g.mega);
      }
    } catch {}
    try {
      for (const id of Object.keys(N().Mega?.byMega || {})) {
        const n = +id;
        if (n) out.push(n);
      }
    } catch {}
    return [...new Set(out)];
  }

  /** Stance / pattern / cosmetic forms (Zen Mode, Aegislash Blade, …). */
  function isArtForm(id) {
    try {
      return !!N().FORMS?.art?.has?.(id);
    } catch {
      return false;
    }
  }

  /** Sandbox must hold a stone for each Mega/Primal hypo or the game reverts them. */
  function grantStonesForPool(base, pool) {
    const mega =
      base.mega && typeof base.mega === 'object'
        ? JSON.parse(JSON.stringify(base.mega))
        : { g: {}, s: {} };
    mega.g ||= {};
    mega.s ||= {};
    for (const p of pool || []) {
      const id = p?.mon?.id;
      if (id == null || !isMegaId(id)) continue;
      const key = megaGemKey(id);
      if (!key) continue;
      const stones = p.mon.shiny ? mega.s : mega.g;
      const cur = stones[key];
      const n = Array.isArray(cur) ? (+cur[0] || 0) + (+cur[1] || 0) : 0;
      if (n < 1) stones[key] = [1, 0];
    }
    base.mega = mega;
    return base;
  }

  function megaGemKey(megaId) {
    try {
      const k = N().Mega?.byMega?.[megaId]?.key;
      if (k) return k;
    } catch {}
    try {
      return (N().MEGA_GEMS || []).find((g) => g.mega === megaId)?.key || null;
    } catch {
      return null;
    }
  }

  function isRaidCapture(id) {
    return !megaGemKey(id) && N().MegaRaid?.BOSSES?.includes(id);
  }

  function gemHeld(gemKey, shiny) {
    if (!gemKey) return false;
    try {
      const rec = N().Game.S?.mega || {};
      const sum = (r) =>
        Array.isArray(r)
          ? Math.max(0, +r[0] || 0) + Math.max(0, +r[1] || 0)
          : 0;
      return sum((shiny ? rec.s : rec.g)?.[gemKey]) > 0;
    } catch {
      return false;
    }
  }

  /**
   * Mega 成型难度（超级石）：0 已有石，1 剧情/掉落/物品点，2 超级团体战，
   * 3 地下/对战塔/培育/推币/传说 Mega。读表，不调用会写存档的 Mega.found。
   */
  function megaStoneTier(megaId, shiny = false) {
    const gem = megaGemKey(megaId);
    if (gem && gemHeld(gem, shiny)) return 0;
    // Prefer easiest known source (min). Unknown megas default mid.
    let best = Infinity;
    const note = (t) => {
      best = Math.min(best, t);
    };
    try {
      const M = N().Mega || {};
      if (gem) {
        for (const c of N().STORY?.CHAPTERS || []) {
          for (const s of c?.steps || []) {
            const items = [
              ...(s.gift?.items || []),
              ...(s.reward?.items || []),
            ];
            if (items.includes(gem)) note(1);
          }
        }
        for (const d of M.DROPS || []) {
          if ([].concat(d.gem).includes(gem)) note(1);
        }
        for (const s of M.SPOTS || []) {
          if ([].concat(s.gem).includes(gem)) note(1);
        }
        for (const ch of N().MegaChapters?.LIST || []) {
          if (ch?.gem === gem || ch?.mega === megaId) note(2);
        }
        for (const r of M.RANK_GEMS || []) {
          if ([].concat(r.gem).includes(gem)) note(3);
        }
        if (
          M.TOWER_GEM === gem ||
          (Array.isArray(M.TOWER_GEM) && M.TOWER_GEM.includes(gem))
        ) {
          note(3);
        }
        for (const n of [].concat(M.NURSE || M.NURSE_GEMS || [])) {
          if (n === gem || n?.gem === gem) note(3);
        }
      }
      try {
        if (N().MegaRaid?.BOSSES?.includes?.(megaId)) note(3);
      } catch {}
    } catch {}
    return Number.isFinite(best) ? best : 2;
  }

  function laneDef(laneId) {
    return LANES.find((l) => l.id === laneId) || LANES[0];
  }

  function laneAllowsId(lane, id, shiny = false) {
    const mega = isMegaId(id);
    const legend = isLegendId(id) && !mega;
    if (lane === 'ceiling') return true;
    // 成型三档不含传说/幻兽（天花板才开）；均允许超级进化，按超级石难度截断。
    if (legend) return false;
    if (mega) {
      const max = laneDef(lane).stoneMax ?? 1;
      return megaStoneTier(id, shiny) <= max && regionOk(baseOf(id));
    }
    return regionOk(baseOf(id));
  }

  function ownedById() {
    const map = new Map();
    // Count daycare / Underground / trade as owned for gap marks.
    for (const m of PCWR.team.allOwnedMons()) {
      if (!m?.id) continue;
      const cur = map.get(m.id);
      if (!cur || (+m.level || 0) > (+cur.level || 0)) map.set(m.id, m);
    }
    return map;
  }

  /** Distinct owned builds (kind + rank + shiny + taste), highest level kept. */
  function ownedSpecimens() {
    const G = N().Game;
    const map = new Map();
    for (const m of PCWR.team.allOwnedMons()) {
      if (!m?.id) continue;
      let kind = m.id;
      try {
        kind = G.speciesOf?.(m) || G.beingOf?.(m) || m.id;
      } catch {}
      const key = PCWR.team.specimenKey(m, kind);
      const cur = map.get(key);
      if (!cur || (+m.level || 0) > (+cur.level || 0)) map.set(key, m);
    }
    return [...map.values()];
  }

  function cappedCands(pool, n, statOf) {
    const cap = Math.min(pool.length, n);
    if (!cap) return [];
    if (pool.length <= n) {
      return pool.map((p) => p.uid || p.mon?.uid).filter(Boolean);
    }
    const picks = new Set(PCWR.chance.pickCandidates(pool, Math.ceil(n / 2), statOf));
    // The two top lists often overlap. Use free slots for upgrades, not duplicates.
    for (const p of pool) {
      if (picks.size >= cap) break;
      if (p.hypo && (p.mega || p.mon.sourceUid)) picks.add(p.uid);
    }
    return [...picks].slice(0, cap);
  }

  function diagFor(top) {
    if (!top || !(top.n > 0)) return null;
    const prog = Math.round((+top.prog || 0) * 1000) / 10;
    const steps = Number.isFinite(+top.stepMean) ? Math.round(+top.stepMean) : null;
    const errN = +top.errN || 0;
    const error = top.error || '';
    if (top.wins > 0 && !errN && !error) return null;
    let hint = error;
    if (!hint && top.empty) hint = '队伍为空，沙箱没开打';
    else if (!hint && top.off) hint = '战斗未开始';
    else if (!hint && prog < 2) hint = '试算几乎没推进（可能未真正开打）';
    else if (!hint) hint = '有推进但本队未赢下';
    return { prog, steps, errN, error, empty: !!top.empty, hint };
  }

  function laneMiss(lane, reason) {
    return { none: true, lane: lane.id, label: lane.label, reason };
  }

  /** fits() needs Game.getMon; hypos only exist on the search base. */
  function fitsOk(f, uids, base) {
    let ok = false;
    try {
      const G = N().Game;
      G.sandbox({ ...base, muted: true, road: null }, () => {
        // A specimen and its hypothetical upgrade cannot occupy two slots.
        const sources = uids.map(u => G.getMon(u)?.sourceUid ?? u);
        ok = new Set(sources).size === uids.length && PCWR.team.fits(f, uids);
      });
    } catch {
      ok = false;
    }
    return ok;
  }

  function fillTeamOk(f, start, pool, base) {
    const size = PCWR.team.teamSize(f);
    const out = [...start];
    for (const p of pool) {
      if (out.length >= size) break;
      if (out.includes(p.uid)) continue;
      const next = [...out, p.uid];
      if (fitsOk(f, next, base) && PCWR.team.canFight(f, p.mon)) out.push(p.uid);
    }
    return out.slice(0, size);
  }

  function poolCapFor(lane) {
    return lane === 'ceiling' ? CEILING_POOL_CAP : POOL_CAP;
  }

  function candsFor(lane) {
    return lane === 'ceiling' ? CANDS_CEILING : CANDS_NORMAL;
  }

  function timeCapFor(lane) {
    return lane === 'ceiling' ? CEILING_CAP_MS : TARGET_CAP_MS;
  }

  /**
   * Ceiling ranks power pets first so legends/megas are not truncated by niche counters.
   * All lanes mildly prefer owned specimens so hypo Mega/legends don't displace a strong box.
   */
  function rankValue(lane, id, matchupValue, owned) {
    let v = +matchupValue || 0;
    if (owned) v += 8;
    if (lane !== 'ceiling') return v;
    if (isLegendId(id)) v += 50;
    if (isMegaId(id)) v += 35;
    return v;
  }

  /** Owned mon at max level for target search; keep real uid so 当前/一键队可直接作种子. */
  function ownedMonForSearch(have) {
    const mon = JSON.parse(JSON.stringify(have));
    // Same as 胜率/阵容: battle calc at MAX_LEVEL; UI shows real box level.
    mon.level = maxLv();
    mon.xp = 0;
    // Empty moves[] would deal 0 damage; fall back to learnset by level.
    if (Array.isArray(mon.moves) && mon.moves.length === 0) delete mon.moves;
    return mon;
  }

  /** Map live party uids onto pool entries (exact uid, else same species). */
  function mapLiveTeamToPool(f, pool) {
    const live = PCWR.team.teamNow(f) || [];
    if (!live.length || !pool.length) return [];
    const byUid = new Map(pool.map((p) => [p.uid, p]));
    const byId = new Map();
    for (const p of pool) {
      if (!p.owned) continue;
      const id = p.mon?.id;
      if (id == null) continue;
      if (!byId.has(id)) byId.set(id, p);
    }
    const G = N().Game;
    const out = [];
    for (const u of live) {
      if (byUid.has(u)) {
        out.push(u);
        continue;
      }
      let m = null;
      try {
        m = G.getMon?.(u);
      } catch {}
      if (m?.id != null && byId.has(m.id)) out.push(byId.get(m.id).uid);
    }
    return out;
  }

  function monIsLegend(monOrId) {
    const id = typeof monOrId === 'object' ? monOrId?.id : monOrId;
    if (id == null) return false;
    try {
      const G = N().Game;
      if (typeof monOrId === 'object' && G.isLegend?.(monOrId)) return true;
      if (G.isLegend?.(id)) return true;
    } catch {}
    return isLegendId(id);
  }

  function poolRow(lane, mon, foes, owned) {
    const id = mon.id;
    const p = PCWR.sim.parts(mon, foes);
    return {
      mon,
      uid: mon.uid,
      value: rankValue(lane, id, p.value, owned),
      matchup: +p.value || 0,
      hypo: !owned,
      owned,
      ownedId: id,
      legend: monIsLegend(mon),
      mega: isMegaId(id),
    };
  }

  // Work from max-level copies, never the live BOX. Keep the original build
  // (including shiny/taste) and a separate identity for each potential change.
  function* upgradeMons(f, lane, ownedRows, ownedIds) {
    const maxRank = N().CONFIG?.UNDERGROUND?.RANK_MAX ?? 5;
    const maxed = new Set();
    const bases = new Map();
    for (const { mon } of ownedRows) {
      if (PCWR.team.rankOf(mon) >= maxRank) maxed.add(PCWR.team.specimenKey(mon));
      if (!bases.has(mon.id)) bases.set(mon.id, []);
      bases.get(mon.id).push(mon);
    }
    for (const id of megaIds()) {
      if (ownedIds.has(id)) continue;
      const base = baseOf(id);
      const sources = bases.get(base);
      // A Tuesday capture is a new individual, not a stone evolution. The
      // required base does not pass its rank, shiny status or taste to it.
      if (isRaidCapture(id)) {
        if (laneAllowsId(lane, id) && (ownedIds.has(base) || lane === 'ceiling')) {
          yield hypoMon(id, f.reg);
        }
        continue;
      }
      if (!sources) {
        if (laneAllowsId(lane, id) && (lane === 'ceiling' || !isLegendId(base))) {
          yield hypoMon(id, f.reg);
        }
        continue;
      }
      for (const mon of sources) {
        if (!laneAllowsId(lane, id, mon.shiny)) continue;
        yield { ...mon, id, uid: `pcwrhypo${++hypoSeq}`, hypo: true, sourceUid: mon.uid };
      }
    }
    for (const { mon } of ownedRows) {
      const fromRank = PCWR.team.rankOf(mon);
      if (fromRank >= maxRank) continue;
      const upgraded = { ...mon, uid: `pcwrhypo${++hypoSeq}`, hypo: true,
        sourceUid: mon.uid, fromRank, rank: maxRank };
      if (!maxed.has(PCWR.team.specimenKey(upgraded))) yield upgraded;
    }
  }

  function selectUpgrades(rows, limit) {
    // Score distinct owned builds before choosing one projection per target ID.
    rows.sort((a, b) => b.value - a.value ||
      Number(!!b.mon.sourceUid) - Number(!!a.mon.sourceUid) ||
      (b.mon.fromRank ?? 0) - (a.mon.fromRank ?? 0));
    const picks = new Map();
    const mega = rows.find(p => isNewMega(p) && p.mon.sourceUid) || rows.find(isNewMega);
    const rank = rows.find(p => p.mon.fromRank != null);
    // Neither category should get crowded out by the other.
    for (const row of [mega, rank, ...rows]) {
      if (picks.size >= limit) break;
      if (row && !picks.has(row.mon.id)) picks.set(row.mon.id, row);
    }
    return [...picks.values()].sort((a, b) => b.value - a.value);
  }

  function isNewMega(p) {
    return p.hypo && p.mega && p.mon.fromRank == null;
  }

  async function buildTargetPool(f, lane, foes, currentJob) {
    const ownedIds = ownedById();
    const cap = poolCapFor(lane);
    const reserve = lane === 'ceiling' ? CEILING_UPGRADE_RESERVE : UPGRADE_RESERVE;
    let slice = Date.now();
    const ownedRows = [];
    for (const have of ownedSpecimens()) {
      if (currentJob.stop) throw new Error('stopped');
      const mon = ownedMonForSearch(have);
      if (!PCWR.team.canFight(f, mon)) continue;
      ownedRows.push(poolRow(lane, mon, foes, true));
      if (Date.now() - slice > 30) {
        await yield0();
        slice = Date.now();
      }
    }
    ownedRows.sort(
      (a, b) =>
        b.value - a.value ||
        (b.legend ? 1 : 0) - (a.legend ? 1 : 0) ||
        (b.mega ? 1 : 0) - (a.mega ? 1 : 0),
    );
    // Keep the legal live baseline within the owned budget, in matchup order.
    const live = new Set(mapLiveTeamToPool(f, ownedRows));
    const pool = [];
    let remaining = cap - reserve - live.size;
    for (const row of ownedRows) {
      if (!live.has(row.uid)) {
        if (remaining <= 0) continue;
        remaining--;
      }
      pool.push(row);
    }
    const upgrades = [];
    for (const mon of upgradeMons(f, lane, ownedRows, ownedIds)) {
      if (currentJob.stop) throw new Error('stopped');
      if (PCWR.team.canFight(f, mon)) upgrades.push(poolRow(lane, mon, foes, false));
      if (Date.now() - slice > 30) {
        await yield0();
        slice = Date.now();
      }
    }
    pool.push(...selectUpgrades(upgrades, cap - pool.length));
    const seen = new Set(ownedIds.keys());
    for (const p of pool) seen.add(p.mon.id);
    let scanned = ownedRows.length + upgrades.length;
    for (const d of pokeList()) {
      if (pool.length >= cap) break;
      if (currentJob.stop) throw new Error('stopped');
      const id = d.id;
      if (id == null || seen.has(id) || d.mega || isArtForm(id) || !laneAllowsId(lane, id)) continue;
      seen.add(id);
      const mon = hypoMon(id, f.reg);
      scanned++;
      if (!PCWR.team.canFight(f, mon)) continue;
      pool.push(poolRow(lane, mon, foes, false));
      if (Date.now() - slice > 30) {
        await yield0();
        slice = Date.now();
      }
    }

    const byUid = new Map(pool.map((p) => [p.uid, p.mon]));
    return {
      pool,
      byUid,
      poolSize: pool.length,
      scanned,
    };
  }

  function analyzeGaps(uids, byUid) {
    const ownedIds = new Set(ownedById().keys());
    const ownedBases = new Set([...ownedIds].map(baseOf));
    const gaps = [];
    const marks = {};
    let stoneHardest = 0;
    for (const u of uids || []) {
      const m = byUid.get(u);
      if (!m) continue;
      if (m.hypo && m.fromRank != null && m.rank > m.fromRank) {
        marks[u] = 'need';
        gaps.push({
          id: m.id, name: PCWR.bridge.monName(m.id), mega: isMegaId(m.id),
          sourceUid: m.sourceUid, fromRank: m.fromRank, rank: m.rank,
          reason: `升至 ${m.rank} 阶（当前 ${m.fromRank} 阶）`,
        });
        continue;
      }
      if (ownedIds.has(m.id)) {
        marks[u] = 'have';
        continue;
      }
      marks[u] = 'need';
      const mega = isMegaId(m.id);
      const base = baseOf(m.id);
      if (mega) {
        const st = megaStoneTier(m.id, m.shiny);
        if (isRaidCapture(m.id)) {
          gaps.push({ id: m.id, name: PCWR.bridge.monName(m.id), mega: true,
            reason: `${ownedIds.has(base) ? '' : '需先获得基础形态，再'}在周二传说超级团体战中捕捉` });
          continue;
        }
        stoneHardest = Math.max(stoneHardest, st);
        const stoneName = STONE_TIER_LABEL[st] || '超级石';
        if (ownedIds.has(base) || ownedBases.has(base)) {
          gaps.push({
            id: m.id,
            name: PCWR.bridge.monName(m.id),
            mega: true,
            stoneTier: st,
            reason:
              st === 0
                ? '需超级进化（石已有）'
                : `需刷超级石（${stoneName}）后超级进化`,
          });
        } else {
          gaps.push({
            id: m.id,
            name: PCWR.bridge.monName(m.id),
            mega: true,
            stoneTier: st,
            reason: `未拥有形态 + ${stoneName}`,
          });
        }
      } else {
        gaps.push({
          id: m.id,
          name: PCWR.bridge.monName(m.id),
          mega: false,
          reason: '未拥有',
        });
      }
    }
    return { gaps, marks, stoneHardest };
  }

  function hitTarget(row) {
    return row && row.n > 0 && row.wins / row.n >= TARGET_PCT;
  }

  function packLane(lane, top, byUid, extra = {}) {
    const gap = analyzeGaps(top.uids, byUid);
    return {
      lane: lane.id,
      label: lane.label,
      team: top,
      ok: hitTarget(top),
      gaps: gap.gaps,
      marks: gap.marks,
      stoneHardest: gap.stoneHardest || 0,
      stoneHint: gap.stoneHardest
        ? STONE_TIER_LABEL[gap.stoneHardest]
        : null,
      byUid: Object.fromEntries(
        top.uids.map((u) => {
          const m = byUid.get(u);
          const rank = m ? PCWR.team.rankOf?.(m) || 0 : 0;
          return [
            u,
            m && {
              uid: u,
              id: m.id,
              level: m.level,
              rank,
              rankLabel: PCWR.team.rankLabel?.(rank) || '',
              shiny: !!m.shiny,
              mega: isMegaId(m.id),
              name: PCWR.bridge.monName(m.id),
              sprite: PCWR.bridge.spriteUrl(m.id, !!m.shiny),
              need: gap.marks[u] === 'need',
            },
          ];
        }),
      ),
      ...extra,
    };
  }

  async function searchLaneNormal(f, lane, opts) {
    const { chance } = PCWR;
    const G = N().Game;
    const sim = PCWR.sim;
    const currentJob = opts.job;
    const onProgress = opts.onProgress || (() => {});
    const tick = () =>
      onProgress({
        runs: currentJob.runs,
        total: currentJob.total,
        label: lane.label,
        lane: lane.id,
      });

    const when = sim.whenOpen(f);
    if (Number.isNaN(when)) {
      return {
        shut: true,
        lane: lane.id,
        label: lane.label,
        reason: '区域当前关闭',
      };
    }

    const foes = sim.foesOf(f);
    const { pool, byUid } = await buildTargetPool(f, lane.id, foes, currentJob);
    const size = PCWR.team.teamSize(f);
    if (!pool.length) {
      return laneMiss(lane, '盒子里没有能上场的宝可梦');
    }

    const base = JSON.parse(JSON.stringify(G.S));
    // Upsert pool mons: owned get max-level clone; hypos are new uids.
    for (const p of pool) {
      if (!p?.mon) continue;
      const i = (base.mons || []).findIndex((m) => m && m.uid === p.uid);
      if (i >= 0) base.mons[i] = p.mon;
      else base.mons.push(p.mon);
    }
    // Ceiling/Mega hypos need stones in the copy or Adventure reverts them.
    grantStonesForPool(base, pool);

    const player = sim.makePlayer(f, currentJob, base, when);
    const cands = cappedCands(pool, candsFor(lane.id), (p) => p.value || 0);

    let opt = [];
    try {
      const legendCap = sim.isEliteRules(f)
        ? N().CONFIG?.ELITE?.LEGENDS ?? 1
        : Infinity;
      opt =
        N().Adventure.counterTeam(
          pool.map((p) => ({
            uid: p.uid,
            value: p.value,
            legend: monIsLegend(p.mon),
          })),
          size,
          legendCap,
        ) || [];
    } catch {}

    const fill = (start) => fillTeamOk(f, start, pool, base);
    // Live 一键/当前队: never let hypo search settle below a legal box team.
    const liveMapped = mapLiveTeamToPool(f, pool);
    const liveFilled = liveMapped.length ? fill(liveMapped) : [];
    // Seed a legal Mega instead of relying on an owned-heavy shortlist.
    const powerSeed = [];
    if (lane.id !== 'easy') {
      const powers = pool.filter((p) => p.legend || p.mega).slice(0, size);
      const start = powers.map(p => p.uid);
      if (start.length && fitsOk(f, start, base)) powerSeed.push(fill(start));
    }
    if (!powerSeed.length) {
      const mega = pool.find(p => isNewMega(p) && fitsOk(f, [p.uid], base));
      if (mega) powerSeed.push(fill([mega.uid]));
    }
    const starts = [
      liveFilled.length ? liveFilled : null,
      opt.length ? opt : null,
      ...powerSeed,
      fill([]),
      pool.slice(0, 1).map((p) => p.uid),
    ].filter((t) => t && t.length && fitsOk(f, t, base));

    const unique = [];
    const seen = new Set();
    for (const t of starts) {
      const k = t.join();
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push(t);
    }
    if (!unique.length) {
      return laneMiss(lane, '能上场的个体组不成合法队伍（fits 未通过）');
    }

    const FINAL = sim.FINAL_RUNS;
    const SCREEN = SCREEN_N;
    const CONFIRM = CONFIRM_N;
    const FASTER = 0.97;
    const swapRounds = SWAP_ROUNDS;
    const swapBatch = SWAP_BATCH;
    const liveFinalExtra =
      liveFilled.length && fitsOk(f, liveFilled, base) ? FINAL : 0;
    currentJob.total =
      unique.length * (SCREEN + CONFIRM) + FINAL + liveFinalExtra + 40;
    tick();

    const before = (a, b) =>
      a.s > b.s || (a.s === b.s && a.s > 0 && a.steps < b.steps * FASTER);
    const few = [];
    for (const team of unique) {
      if (currentJob.stop) throw new Error('stopped');
      few.push({ team, ...(await player.score(team, 0, SCREEN)) });
      tick();
    }
    few.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0)).splice(3);
    for (let i = 0; i < few.length; i++) {
      few[i] = {
        team: few[i].team,
        ...(await player.score(few[i].team, 100, CONFIRM)),
      };
      tick();
    }
    few.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
    let best = { team: few[0]?.team || unique[0] };

    const t0 = Date.now();
    const timeCap = timeCapFor(lane.id);
    for (let r = 0; r < swapRounds && Date.now() - t0 < timeCap; r++) {
      if (currentJob.stop) throw new Error('stopped');
      const next = [];
      for (let i = 0; i < best.team.length; i++) {
        for (const u of cands) {
          if (best.team.includes(u)) continue;
          const team = best.team.map((x, j) => (j === i ? u : x));
          if (fitsOk(f, team, base)) next.push(team);
        }
      }
      currentJob.total = currentJob.runs + next.length * SCREEN + FINAL;
      const scored = [];
      for (const team of next.slice(0, swapBatch)) {
        scored.push({ team, ...(await player.score(team, 0, SCREEN)) });
        tick();
      }
      scored.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
      let lead = null;
      for (const x of scored.slice(0, lane.id === 'ceiling' ? 5 : 3)) {
        const s = await player.score(x.team, 100, CONFIRM);
        if (!lead || before(s, lead)) lead = { team: x.team, ...s };
        tick();
      }
      const cur = await player.score(best.team, 100, CONFIRM);
      tick();
      if (!lead || !before(lead, cur)) break;
      best = { team: lead.team };
      if (lead.s >= TARGET_PCT) break;
    }

    currentJob.total = currentJob.runs + FINAL + liveFinalExtra;
    let top = await player.final(best.team, FINAL);
    tick();
    // Floor: if 当前/一键队 maps into this lane pool and beats search, keep it.
    if (liveFilled.length && fitsOk(f, liveFilled, base)) {
      const asIs = await player.final(liveFilled, FINAL);
      tick();
      top = chance.pickFloor(top, asIs, FASTER);
    }
    return packLane(lane, top, byUid, {
      poolSize: pool.length,
      ceiling: lane.id === 'ceiling',
      diag: diagFor(top),
    });
  }

  async function searchLaneRaid(f, lane, opts) {
    const { chance } = PCWR;
    const G = N().Game;
    const C = N().CONFIG.RAID;
    const sim = PCWR.sim;
    const currentJob = opts.job;
    const onProgress = opts.onProgress || (() => {});
    const tick = () =>
      onProgress({
        runs: currentJob.runs,
        total: currentJob.total,
        label: lane.label,
        lane: lane.id,
      });

    if (!f.ready || !f.drawn || f.done) {
      return {
        off: true,
        lane: lane.id,
        label: lane.label,
        reason: '团体战未开放或已完成',
      };
    }
    const mineN = C?.MINE || 2;
    const allyN = C?.ALLIES || 2;
    const foes = sim.foesOf(f);
    const { pool, byUid } = await buildTargetPool(f, lane.id, foes, currentJob);
    const offers = f.offers || [];
    if (!pool.length) return laneMiss(lane, '盒子里没有能上场的宝可梦');
    if (pool.length < mineN || offers.length < allyN) {
      return laneMiss(
        lane,
        pool.length < mineN
          ? `候选 ${pool.length} 只，不够 ${mineN} 人上场`
          : '可选同伴不足',
      );
    }

    const ov = new Map(
      offers.map((o) => [
        o.key,
        o.mons.reduce((s, m) => {
          try {
            return s + (+N().Adventure.counterParts(m, foes[0]).value || 0);
          } catch {
            return s;
          }
        }, 0),
      ]),
    );
    const allies = [...offers]
      .sort(
        (a, b) =>
          ov.get(b.key) - ov.get(a.key) || (b.friend ? 1 : 0) - (a.friend ? 1 : 0),
      )
      .map((o) => o.key)
      .slice(0, allyN);
    const picked = [...new Set(G.S.raids?.pick?.[f.reg] || [])].filter((k) =>
      ov.has(k),
    );
    const useAllies =
      picked.length === allyN ? picked : allies.length === allyN ? allies : null;
    if (!useAllies) return { none: true, lane: lane.id, label: lane.label };

    const base = JSON.parse(JSON.stringify(G.S));
    for (const p of pool) {
      if (!p?.mon) continue;
      const i = (base.mons || []).findIndex((m) => m && m.uid === p.uid);
      if (i >= 0) base.mons[i] = p.mon;
      else base.mons.push(p.mon);
    }
    grantStonesForPool(base, pool);
    const mons = new Map(
      [...(base.mons || [])].filter(Boolean).map((m) => [m.uid, m]),
    );

    const fillMine = (start) => fillTeamOk(f, start, pool, base);
    const liveMapped = mapLiveTeamToPool(f, pool);
    const liveMine = liveMapped.length ? fillMine(liveMapped) : [];

    const runs = new Map();
    let slice = Date.now();
    const play = async (mine, from, n) => {
      const key = mine.join();
      const rs = runs.get(key) || runs.set(key, []).get(key);
      let state = null;
      for (let i = from; i < from + n; i++) {
        if (rs[i]) continue;
        if (currentJob.stop) throw new Error('stopped');
        state ||= JSON.stringify({
          ...base,
          mons: sim.teamMons(base, mons, mine),
          team: [...mine],
          road: null,
          muted: true,
          eventTeams: { [f.team]: [...mine] },
          raids: {
            ...base.raids,
            pick: { ...base.raids?.pick, [f.reg]: [...useAllies] },
          },
        });
        rs[i] = sim.raidTrial(f, JSON.parse(state), i);
        if (!rs[i]) throw new Error('raid would not start');
        currentJob.runs++;
        if (Date.now() - slice > 30) {
          await yield0();
          slice = Date.now();
        }
      }
      return rs.slice(from, from + n);
    };

    const score = async (mine, from, n) => {
      const rs = await play(mine, from, n);
      return {
        s: rs.reduce((s, r) => s + (r.win ? 1 : r.prog / 2), 0) / n,
        steps: 0,
      };
    };

    const FINAL = sim.FINAL_RUNS;
    const SCREEN = SCREEN_N;
    const CONFIRM = CONFIRM_N;
    const cands = cappedCands(pool, candsFor(lane.id), (p) => p.value || 0);
    const seedTeam =
      liveMine.length >= mineN ? liveMine : fillMine([]);
    let best = { team: seedTeam };
    if (best.team.length < mineN) {
      return laneMiss(lane, '能上场的个体组不成合法队伍（fits 未通过）');
    }

    currentJob.total = SCREEN + CONFIRM + FINAL * 2 + 30;
    tick();
    let lead = { team: best.team, ...(await score(best.team, 0, SCREEN)) };
    tick();

    const t0 = Date.now();
    for (let r = 0; r < SWAP_ROUNDS && Date.now() - t0 < timeCapFor(lane.id); r++) {
      if (currentJob.stop) throw new Error('stopped');
      const next = [];
      for (let i = 0; i < lead.team.length; i++) {
        for (const u of cands) {
          if (lead.team.includes(u)) continue;
          const team = lead.team.map((x, j) => (j === i ? u : x));
          if (fitsOk(f, team, base)) next.push(team);
        }
      }
      currentJob.total = currentJob.runs + next.length * SCREEN + FINAL;
      let better = null;
      for (const team of next.slice(0, SWAP_BATCH)) {
        const s = await score(team, 0, SCREEN);
        if (!better || s.s > better.s) better = { team, ...s };
        tick();
      }
      if (!better || better.s <= lead.s) break;
      const conf = await score(better.team, 100, CONFIRM);
      tick();
      if (conf.s <= lead.s) break;
      lead = { team: better.team, ...conf };
      if (lead.s >= TARGET_PCT) break;
    }

    currentJob.total = currentJob.runs + FINAL * 2;
    let rs = await play(lead.team, 1000, FINAL);
    tick();
    let topTeam = lead.team;
    // Floor against live mine team when it fits the lane pool.
    if (
      liveMine.length >= mineN &&
      liveMine.join() !== lead.team.join() &&
      fitsOk(f, liveMine, base)
    ) {
      const liveRs = await play(liveMine, 1000, FINAL);
      tick();
      const liveTop = scoredRaid(liveMine, liveRs, useAllies);
      const searchTop = scoredRaid(lead.team, rs, useAllies);
      const top = chance.pickFloor(searchTop, liveTop);
      return packLane(lane, top, byUid, { diag: diagFor(top) });
    }
    const top = scoredRaid(topTeam, rs, useAllies);
    return packLane(lane, top, byUid, { diag: diagFor(top) });
  }

  function scoredRaid(uids, rs, allies) {
    const wins = (rs || []).filter((r) => r.win).length;
    const n = (rs || []).length;
    return {
      uids,
      allies,
      wins,
      n,
      pct: PCWR.chance.pct(wins, n),
      prog: PCWR.chance.avgProg(rs),
      ...PCWR.sim.trialMeta(rs),
    };
  }

  async function searchTarget(f, opts = {}) {
    const sim = PCWR.sim;
    if (sim.isWbShield(f)) {
      return {
        skip: true,
        reason: '护盾阶段看伤害估算，目标阵容仅用于可对战胜率的挑战（捕获阶段可用）',
        at: Date.now(),
      };
    }
    if (f.kind === 'wb' && !sim.isWbCapture(f)) {
      return {
        off: true,
        key: f.key,
        reason: '世界首领当前阶段不能打胜率',
        at: Date.now(),
      };
    }
    if (f.kind === 'raid' && (!f.ready || !f.drawn || f.done)) {
      return {
        off: true,
        key: f.key,
        reason: '团体战未开放或已完成',
        at: Date.now(),
      };
    }
    if (f.kind === 'candy') {
      return {
        skip: true,
        reason: '糖果工厂看期望层数与找阵容；不设成型目标档。',
        at: Date.now(),
      };
    }

    const currentJob = {
      stop: false,
      runs: 0,
      total: 0,
      key: f.key,
    };
    sim._setJob(currentJob);
    const onProgress = opts.onProgress || (() => {});

    try {
      const lanes = [];
      for (const lane of LANES) {
        if (currentJob.stop) throw new Error('stopped');
        currentJob.runs = 0;
        currentJob.total = sim.FINAL_RUNS;
        onProgress({
          runs: 0,
          total: sim.FINAL_RUNS,
          label: lane.label,
          lane: lane.id,
        });
        let row;
        try {
          row =
            f.kind === 'raid'
              ? await searchLaneRaid(f, lane, { job: currentJob, onProgress })
              : await searchLaneNormal(f, lane, { job: currentJob, onProgress });
        } catch (err) {
          if (String(err?.message) === 'stopped') throw err;
          const msg = String(err?.message || err);
          row = {
            failed: true,
            lane: lane.id,
            label: lane.label,
            reason: msg,
            error: msg,
          };
        }
        lanes.push(row);
      }
      return {
        target: true,
        targetPct: Math.round(TARGET_PCT * 100),
        lanes,
        at: Date.now(),
      };
    } finally {
      if (sim._getJob() === currentJob) sim._setJob(null);
    }
  }

  PCWR.target = {
    TARGET_PCT,
    LANES,
    searchTarget,
    analyzeGaps,
    hypoMon,
  };
})();
