/**
 * 对标实战推荐：全图鉴假想搜队。
 * 口径：满级 + Mega + 异色 Mega；不计口味。
 * 等阶由低到高试探，找到稳赢（定稿 60/60）的最低档即停。
 */
(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const SCREEN = 24;
  const CONFIRM = 48;
  const CANDS = 160;
  const SWAP_ROUNDS = 10;
  const SWAP_BATCH = 240;
  const CAP_MS = 360000;
  const POOL_CAP = 900;
  const FASTER = 0.97;
  const STABLE_WIN_PCT = 1;

  const yield0 = () => new Promise((r) => setTimeout(r, 0));

  function N() {
    return PCWR.bridge.ns();
  }

  function maxLv() {
    return N().CONFIG?.MAX_LEVEL || 100;
  }

  function isMegaId(id) {
    return PCWR.team.isMegaId?.(id) || !!N().FORMS?.isMega?.(id);
  }

  function isArtForm(id) {
    try {
      return !!N().FORMS?.art?.has?.(id);
    } catch {
      return false;
    }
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

  function regionOk(id) {
    try {
      const reg =
        N().FORMS?.regionOf?.(id) ||
        N().FORMS?.regionOf?.(baseOf(id)) ||
        N().Game.DEX?.[id]?.region;
      if (!reg) return true;
      return PCWR.bridge.regionOpen(reg);
    } catch {
      return true;
    }
  }

  function rankCapFor(f) {
    const t = Number(f?.tier);
    if (Number.isFinite(t) && t > 0) {
      return Math.min(5, Math.max(0, t === 6 ? 5 : t));
    }
    return 5;
  }

  function rankLadder(f) {
    const cap = rankCapFor(f);
    return Array.from({ length: cap + 1 }, (_, i) => i);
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
      for (const form of N().FORMS?.LIST || []) {
        if (form?.id && (form.mega || form.tag === 'M' || form.tag === 'P')) {
          out.push(form.id);
        }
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

  let hypoSeq = 0;

  function hypoMon(id, rank, shiny, fallbackReg) {
    hypoSeq += 1;
    let reg = fallbackReg || undefined;
    try {
      reg =
        N().FORMS?.regionOf?.(id) ||
        N().FORMS?.regionOf?.(baseOf(id)) ||
        N().Game.DEX?.[id]?.region ||
        fallbackReg ||
        undefined;
    } catch {}
    return {
      uid: `pcwrrec${hypoSeq}`,
      id,
      ...(reg ? { reg } : {}),
      level: maxLv(),
      xp: 0,
      rank: Math.min(5, Math.max(0, +rank || 0)),
      shiny: !!shiny,
      caughtAt: Date.now(),
      hypo: true,
    };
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

  function ownedById() {
    const map = new Map();
    for (const m of PCWR.team.allOwnedMons()) {
      if (!m?.id) continue;
      const cur = map.get(m.id);
      if (!cur || (+m.level || 0) > (+cur.level || 0)) map.set(m.id, m);
    }
    return map;
  }

  /** Positive species ids, capped; used to ban result mons and re-search. */
  function normalizeExcludeIds(raw) {
    const out = [];
    const seen = new Set();
    for (const x of raw || []) {
      const n = Math.floor(+x);
      if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
      seen.add(n);
      out.push(n);
      if (out.length >= 64) break;
    }
    return out;
  }

  /** Ban id and its base so Mega / formes of a banned species stay out. */
  function excludeBannedSet(excludeIds) {
    const banned = new Set();
    for (const id of normalizeExcludeIds(excludeIds)) {
      banned.add(id);
      banned.add(baseOf(id));
    }
    return banned;
  }

  function isExcludedId(id, banned) {
    if (!banned?.size || id == null) return false;
    return banned.has(id) || banned.has(baseOf(id));
  }

  async function buildRecommendPoolAtRank(f, foes, rank, currentJob, excludeIds) {
    const banned = excludeBannedSet(excludeIds);
    const seen = new Set();
    const pool = [];
    let slice = Date.now();

    const push = (mon) => {
      if (!mon || seen.has(mon.uid)) return;
      if (isExcludedId(mon.id, banned)) return;
      if (!PCWR.team.canFight(f, mon)) return;
      const p = PCWR.sim.parts(mon, foes);
      pool.push({
        mon,
        uid: mon.uid,
        value: +p.value || 0,
        hypo: true,
        owned: false,
        legend: isLegendId(mon.id),
        mega: isMegaId(mon.id),
        shiny: !!mon.shiny,
      });
      seen.add(mon.uid);
    };

    for (const d of pokeList()) {
      if (currentJob.stop) throw new Error('stopped');
      const id = d.id;
      if (id == null || isArtForm(id) || d.mega || isMegaId(id)) continue;
      if (isExcludedId(id, banned)) continue;
      if (!regionOk(id)) continue;
      push(hypoMon(id, rank, false, f.reg));
      if (Date.now() - slice > 30) {
        await yield0();
        slice = Date.now();
      }
    }

    for (const mid of megaIds()) {
      if (currentJob.stop) throw new Error('stopped');
      if (isExcludedId(mid, banned)) continue;
      if (!regionOk(baseOf(mid))) continue;
      push(hypoMon(mid, rank, false, f.reg));
      push(hypoMon(mid, rank, true, f.reg));
      if (Date.now() - slice > 30) {
        await yield0();
        slice = Date.now();
      }
    }

    pool.sort(
      (a, b) =>
        b.value - a.value ||
        (b.mega ? 1 : 0) - (a.mega ? 1 : 0) ||
        (b.legend ? 1 : 0) - (a.legend ? 1 : 0),
    );
    const sliced = pool.slice(0, POOL_CAP);
    return {
      pool: sliced,
      byUid: new Map(sliced.map((p) => [p.uid, p.mon])),
      rank,
      poolSize: sliced.length,
    };
  }

  function fitsOk(f, uids, base) {
    let ok = false;
    try {
      N().Game.sandbox({ ...base, muted: true, road: null }, () => {
        ok = PCWR.team.fits(f, uids);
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

  function cappedCands(pool, n) {
    const cap = Math.min(pool.length, n);
    if (!cap) return [];
    if (pool.length <= n) return pool.map((p) => p.uid);
    const picks = new Set(
      PCWR.chance.pickCandidates(pool, Math.ceil(n / 2), (p) => p.value || 0),
    );
    for (const p of pool) {
      if (picks.size >= cap) break;
      if (p.mega) picks.add(p.uid);
    }
    return [...picks].slice(0, cap);
  }

  function analyzeGaps(uids, byUid) {
    const ownedIds = ownedById();
    const gaps = [];
    const marks = {};
    for (const u of uids || []) {
      const m = byUid.get(u);
      if (!m) continue;
      if (ownedIds.has(m.id)) {
        const have = ownedIds.get(m.id);
        const needRank = PCWR.team.rankOf(m);
        const haveRank = PCWR.team.rankOf(have);
        if (m.shiny && !have.shiny) {
          marks[u] = 'need';
          gaps.push({
            id: m.id,
            name: PCWR.bridge.monName(m.id),
            mega: isMegaId(m.id),
            shiny: true,
            reason: isMegaId(m.id)
              ? '需异色超级进化（或缺异色石）'
              : '需异色个体',
          });
        } else if (haveRank < needRank) {
          marks[u] = 'need';
          gaps.push({
            id: m.id,
            name: PCWR.bridge.monName(m.id),
            mega: isMegaId(m.id),
            reason: `升至 ${needRank} 阶（当前 ${haveRank} 阶）`,
          });
        } else {
          marks[u] = 'have';
        }
        continue;
      }
      marks[u] = 'need';
      const mega = isMegaId(m.id);
      const baseId = baseOf(m.id);
      if (mega) {
        gaps.push({
          id: m.id,
          name: PCWR.bridge.monName(m.id),
          mega: true,
          shiny: !!m.shiny,
          reason: ownedIds.has(baseId)
            ? m.shiny
              ? '需异色超级石并超级进化'
              : '需超级石并超级进化'
            : m.shiny
              ? '未拥有基础形态 + 异色超级进化'
              : '未拥有基础形态 + 超级进化',
        });
      } else {
        gaps.push({
          id: m.id,
          name: PCWR.bridge.monName(m.id),
          mega: false,
          reason: '未拥有',
        });
      }
    }
    return { gaps, marks };
  }

  function packResult(top, byUid, extra = {}) {
    const gap = analyzeGaps(top.uids, byUid);
    const rank = extra.rank ?? 0;
    return {
      recommend: true,
      label: '推荐阵容',
      subLabel: `满级·${rank}阶起稳·含Mega/异色Mega·不计口味`,
      team: top,
      gaps: gap.gaps,
      marks: gap.marks,
      byUid: Object.fromEntries(
        (top.uids || []).map((u) => {
          const m = byUid.get(u);
          const r = m ? PCWR.team.rankOf?.(m) || 0 : 0;
          return [
            u,
            m && {
              uid: u,
              id: m.id,
              level: m.level,
              rank: r,
              rankLabel: PCWR.team.rankLabel?.(r) || '',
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

  function isStableWin(top) {
    if (!top || !(top.n > 0)) return false;
    return top.wins / top.n >= STABLE_WIN_PCT - 1e-9;
  }

  async function searchAtRank(f, rank, currentJob, tick, when, excludeIds) {
    const sim = PCWR.sim;
    const foes = sim.foesOf(f);
    tick(`${rank}阶·建池`);
    const { pool, byUid, poolSize } = await buildRecommendPoolAtRank(
      f,
      foes,
      rank,
      currentJob,
      excludeIds,
    );
    if (!pool.length) return null;

    const G = N().Game;
    const base = JSON.parse(JSON.stringify(G.S));
    base.mons = base.mons || [];
    for (const p of pool) {
      if (!p?.mon) continue;
      const i = base.mons.findIndex((m) => m && m.uid === p.uid);
      if (i >= 0) base.mons[i] = p.mon;
      else base.mons.push(p.mon);
    }
    grantStonesForPool(base, pool);

    const player = sim.makePlayer(f, currentJob, base, when);
    const size = PCWR.team.teamSize(f);
    const fill = (start) => fillTeamOk(f, start, pool, base);
    const cands = cappedCands(pool, CANDS);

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
            legend: !!p.legend,
          })),
          size,
          legendCap,
        ) || [];
    } catch {}

    const megaSeed = pool.find((p) => p.mega && !p.shiny);
    const shinyMegaSeed = pool.find((p) => p.mega && p.shiny);
    const starts = [
      opt.length ? opt : null,
      megaSeed ? fill([megaSeed.uid]) : null,
      shinyMegaSeed ? fill([shinyMegaSeed.uid]) : null,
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
    if (!unique.length) return null;

    const FINAL = sim.FINAL_RUNS;
    currentJob.total =
      currentJob.runs + unique.length * (SCREEN + CONFIRM) + FINAL + 40;
    tick(`${rank}阶·初筛`);

    const before = (a, b) =>
      a.s > b.s || (a.s === b.s && a.s > 0 && a.steps < b.steps * FASTER);
    const few = [];
    for (const team of unique) {
      if (currentJob.stop) throw new Error('stopped');
      few.push({ team, ...(await player.score(team, 0, SCREEN)) });
      tick(`${rank}阶·初筛`);
    }
    few.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0)).splice(3);
    for (let i = 0; i < few.length; i++) {
      few[i] = {
        team: few[i].team,
        ...(await player.score(few[i].team, 100, CONFIRM)),
      };
      tick(`${rank}阶·确认`);
    }
    few.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
    let best = { team: few[0]?.team || unique[0] };

    const t0 = Date.now();
    for (let r = 0; r < SWAP_ROUNDS && Date.now() - t0 < CAP_MS; r++) {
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
      for (const team of next.slice(0, SWAP_BATCH)) {
        scored.push({ team, ...(await player.score(team, 0, SCREEN)) });
        tick(`${rank}阶·换人`);
      }
      scored.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
      let lead = null;
      for (const x of scored.slice(0, 5)) {
        const s = await player.score(x.team, 100, CONFIRM);
        if (!lead || before(s, lead)) lead = { team: x.team, ...s };
        tick(`${rank}阶·确认`);
      }
      const cur = await player.score(best.team, 100, CONFIRM);
      tick(`${rank}阶·确认`);
      if (!lead || !before(lead, cur)) break;
      best = { team: lead.team };
      if (lead.s >= STABLE_WIN_PCT - 1e-9) break;
    }

    currentJob.total = currentJob.runs + FINAL;
    const top = await player.final(best.team, FINAL);
    tick(`${rank}阶·定稿`);
    return packResult(top, byUid, {
      poolSize,
      rank,
      at: Date.now(),
      excludeIds: normalizeExcludeIds(excludeIds),
    });
  }

  async function searchRecommend(f, opts = {}) {
    const sim = PCWR.sim;
    const excludeIds = normalizeExcludeIds(opts.excludeIds);
    if (sim.isWbShield?.(f)) {
      return { skip: true, reason: '护盾阶段不跑推荐', at: Date.now(), excludeIds };
    }
    if (f.kind === 'candy') {
      return { skip: true, reason: '糖果工厂不跑推荐', at: Date.now(), excludeIds };
    }
    if (f.kind === 'raid' && (!f.ready || !f.drawn || f.done)) {
      return { off: true, reason: '团体战未开放或已完成', at: Date.now(), excludeIds };
    }

    const when = sim.whenOpen(f);
    if (Number.isNaN(when)) return { shut: true, at: Date.now(), excludeIds };

    const currentJob = {
      stop: false,
      runs: 0,
      total: 0,
      key: f.key,
    };
    sim._setJob(currentJob);
    const onProgress = opts.onProgress || (() => {});
    const tick = (label) =>
      onProgress({
        runs: currentJob.runs,
        total: currentJob.total,
        label: label || '推荐',
      });

    try {
      const ladder = rankLadder(f);
      let bestSoFar = null;
      for (const rank of ladder) {
        if (currentJob.stop) throw new Error('stopped');
        const row = await searchAtRank(
          f,
          rank,
          currentJob,
          tick,
          when,
          excludeIds,
        );
        if (!row?.team) continue;
        if (
          !bestSoFar ||
          row.team.wins > bestSoFar.team.wins ||
          (row.team.wins === bestSoFar.team.wins &&
            (+row.team.prog || 0) > (+bestSoFar.team.prog || 0))
        ) {
          bestSoFar = row;
        }
        if (isStableWin(row.team)) {
          bestSoFar = row;
          break;
        }
      }
      if (!bestSoFar) {
        return {
          none: true,
          reason: excludeIds.length
            ? '禁用后无合法候选'
            : '假想个体组不成合法队伍',
          at: Date.now(),
          excludeIds,
        };
      }
      return { ...bestSoFar, excludeIds };
    } finally {
      if (sim._getJob() === currentJob) sim._setJob(null);
    }
  }

  PCWR.recommend = {
    SCREEN,
    CONFIRM,
    CANDS,
    SWAP_ROUNDS,
    SWAP_BATCH,
    CAP_MS,
    POOL_CAP,
    STABLE_WIN_PCT,
    searchRecommend,
    buildRecommendPoolAtRank,
    normalizeExcludeIds,
    excludeBannedSet,
    isExcludedId,
    rankCapFor,
    rankLadder,
  };
})();
