(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});
  const BERRIES = [
    { key: 'none', label: '无果', multiplier: 1 },
    { key: 'razz-berry', label: '蔓莓果', multiplier: 1.25 },
    { key: 'golden-razz-berry', label: '金色蔓莓果', multiplier: 1.5 },
  ];
  const TARGET_KEY = 'pcwr-predict-targetSpeciesId';

  function catchRolls(S, index) {
    const rng = PCWR.predictRng;
    return Array.from({ length: 4 }, (_, draw) =>
      rng.fixedRoll(S, 'wildcatch', index, draw),
    );
  }

  function catches(rolls, probability) {
    const shake = Math.pow(probability, 0.25);
    return rolls.every((roll) => roll < shake);
  }

  function speciesCaptureProbability(id) {
    const N = PCWR.bridge.ns();
    const d = N.Game.DEX?.[id];
    if (!d) return null;
    if (d.legendary || d.mythical) return Math.min(0.6, 3 / 255);
    const rate = +d.captureRate;
    if (!Number.isFinite(rate)) return null;
    return Math.min(0.6, (rate * 0.6) / 255);
  }

  function captureThresholds(S, index) {
    const rolls = catchRolls(S, index);
    const rollThreshold = Math.max(...rolls) ** 4;
    return BERRIES.map((berry) => {
      const baseThreshold = rollThreshold / berry.multiplier;
      const possible = catches(rolls, 0.6 * berry.multiplier);
      let minimumRate = possible
        ? Math.floor((baseThreshold * 255) / 0.6) + 1
        : null;
      if (possible) {
        while (
          minimumRate > 1 &&
          catches(rolls, ((0.6 * (minimumRate - 1)) / 255) * berry.multiplier)
        )
          minimumRate--;
        while (
          minimumRate <= 255 &&
          !catches(rolls, ((0.6 * minimumRate) / 255) * berry.multiplier)
        )
          minimumRate++;
      }
      return { ...berry, baseThreshold, minimumRate, possible };
    });
  }

  function getTargetId() {
    try {
      const v = localStorage.getItem(TARGET_KEY);
      return v ? +v : null;
    } catch {
      return null;
    }
  }

  function setTargetId(id) {
    try {
      if (id == null) localStorage.removeItem(TARGET_KEY);
      else localStorage.setItem(TARGET_KEY, String(id));
    } catch {}
  }

  function searchDex(query, limit = 40) {
    const N = PCWR.bridge.ns();
    const q = String(query || '')
      .trim()
      .toLowerCase();
    if (!q) return [];
    const out = [];
    const DEX = N.Game.DEX || {};
    for (const id of Object.keys(DEX)) {
      const n = +id;
      if (!Number.isFinite(n) || n <= 0) continue;
      const d = DEX[n];
      if (!d || d.mega) continue;
      const name = PCWR.bridge.monName(n);
      if (
        String(n) === q ||
        name.toLowerCase().includes(q) ||
        String(d.name || '')
          .toLowerCase()
          .includes(q)
      ) {
        out.push({
          id: n,
          name,
          captureRate: d.captureRate,
          baseP: speciesCaptureProbability(n),
          sprite: PCWR.bridge.spriteUrl(n, false),
        });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  const WILD_SCAN = 24000;
  const SPOT_LIMIT = 16;

  function wildspRng(S, index) {
    let draw = 0;
    return () => PCWR.predictRng.fixedRoll(S, 'wildsp', index, draw++);
  }

  /** Level-evo chain like Adventure D(id, level, chapter) (no item evos). */
  function stageIds(id, level, chapter) {
    const N = PCWR.bridge.ns();
    const out = [+id];
    let cur = +id;
    const ok = (evo) => {
      if (!evo?.to) return false;
      if (evo.level != null) return +evo.level <= level;
      return false;
    };
    for (let n = 0; n < 3; n++) {
      const next = (N.EVOLUTIONS?.[cur] || []).find(ok);
      if (!next) break;
      cur = +next.to;
      out.push(cur);
    }
    return out;
  }

  function pickWildEntry(pool, rng) {
    const list = (pool || []).filter((e) => e && +e.w > 0);
    if (!list.length) return null;
    const sum = list.reduce((a, e) => a + +e.w, 0);
    if (!(sum > 0)) return null;
    let r = rng() * sum;
    for (const e of list) {
      r -= +e.w;
      if (r <= 0) {
        const min = +e.min || 1;
        const max = Math.max(min, +e.max || min);
        const level = min + Math.floor(rng() * (max - min + 1));
        return { id: +e.id, level, w: +e.w };
      }
    }
    const e = list[0];
    return { id: +e.id, level: +e.min || 1, w: +e.w };
  }

  function zhPlace(raw, ch) {
    const src = String(raw || '');
    if (!src) return '';
    let name = '';
    try {
      name = PCWR.bridge.ns().STORY.placeName?.({ name: src, ch }) || '';
    } catch {}
    if (!name || name === src) {
      try {
        name = PCWR.bridge.t(src) || src;
      } catch {
        name = src;
      }
    }
    if (/^Route\s+/i.test(name)) return name.replace(/^Route\s+/i, '') + '号道路';
    if (/^Routes\s+/i.test(name)) return name.replace(/^Routes\s+/i, '') + '号道路';
    return name;
  }

  function chapterTitle(ch) {
    try {
      const raw = PCWR.bridge.ns().STORY.CHAPTERS?.[ch]?.name;
      if (raw) return zhPlace(raw, ch);
    } catch {}
    return '';
  }

  /** 图鉴同款：主线第NN章 / 联盟 · 名 / 接下来 · 名（该区最后一个联盟章之后）. */
  function chapterMeta(ch) {
    const N = PCWR.bridge.ns();
    const CH = N.STORY?.CHAPTERS || [];
    const reg = PCWR.bridge.regionOfCh?.(ch) || '';
    const idxs = [];
    for (let i = 0; i < CH.length; i++) {
      if ((PCWR.bridge.regionOfCh(i) || '') === reg) idxs.push(i);
    }
    const pos = idxs.indexOf(ch);
    let lastLeague = -1;
    idxs.forEach((c, i) => {
      if (CH[c]?.league) lastLeague = i;
    });
    const league = !!CH[ch]?.league;
    const post = !league && lastLeague >= 0 && pos > lastLeague;
    const kind = league ? 'league' : post ? 'post' : 'main';
    const name = chapterTitle(ch);
    let tag = [];
    if (kind === 'post') tag = ['接下来', name].filter(Boolean);
    else if (kind === 'league') tag = ['联盟', name].filter(Boolean);
    else {
      const n = String(Math.max(1, pos + 1)).padStart(2, '0');
      tag = [`第${n}章`];
    }
    return { reg, kind, local: pos + 1, name, tag };
  }

  /** Same grain as 图鉴 / 超级石：地区 · 路线 · 第NN章|接下来 · 章节. */
  function formatWildPlace(ch, routeName) {
    const meta = chapterMeta(ch);
    const regName = meta.reg ? PCWR.bridge.regionName(meta.reg) : '';
    const route = zhPlace(routeName, ch);
    return {
      reg: meta.reg,
      regName,
      chapter: meta.name,
      chapterKind: meta.kind,
      chapterTag: meta.tag,
      route,
    };
  }

  function poolHitsTarget(pool, targetId, chapter) {
    let pct = 0;
    let min = Infinity;
    let max = 0;
    let onPct = 0;
    for (const e of pool || []) {
      const p = +e.pct || 0;
      if (!(p > 0) && !(+e.w > 0)) continue;
      const lo = +e.min || 1;
      const hi = Math.max(lo, +e.max || lo);
      const hit =
        +e.id === +targetId ||
        stageIds(+e.id, hi, chapter).includes(+targetId);
      if (!hit) continue;
      pct += p;
      min = Math.min(min, lo);
      max = Math.max(max, hi);
      if (e.on !== false) onPct += p;
    }
    if (!(pct > 0)) return null;
    return {
      pct,
      onPct,
      min: Number.isFinite(min) ? min : 1,
      max: max || 1,
    };
  }

  function routeBand(ST, ch, index, n) {
    try {
      if (typeof ST.routeBand === 'function') return ST.routeBand(ch, index, n);
    } catch {}
    return null;
  }

  /** Pokédex-style: every story route, not the live battle node. */
  function listWildSpots(targetId) {
    const N = PCWR.bridge.ns();
    const ST = N.STORY;
    const Adv = N.Adventure;
    const CH = ST?.CHAPTERS || [];
    if (!Adv?.zonePool) return [];
    const unlocked = N.Game?.S?.adv?.unlocked | 0;
    const spots = [];
    CH.forEach((chObj, ch) => {
      if (!chObj) return;
      const steps = (chObj.steps || []).filter((s) => s.kind === 'route');
      steps.forEach((step, i) => {
        if (step.wild === 0) return;
        if (!(step.areas?.length || step.species?.length || step.habitat)) {
          return;
        }
        const node = {
          ...step,
          lv: step.lv || routeBand(ST, ch, i, steps.length),
        };
        let pool;
        try {
          pool = Adv.zonePool(node, ch, true, null, true) || [];
        } catch {
          return;
        }
        const hit = poolHitsTarget(pool, targetId, ch);
        if (!hit) return;
        const place = formatWildPlace(ch, step.name);
        spots.push({
          ch,
          routeKey: step.name,
          lock: ch > unlocked,
          pool,
          ...hit,
          ...place,
        });
      });
    });
    spots.sort(
      (a, b) =>
        (a.lock ? 1 : 0) - (b.lock ? 1 : 0) ||
        b.pct - a.pct ||
        a.ch - b.ch,
    );
    return spots.slice(0, SPOT_LIMIT);
  }

  function remainingAtPool(S, pool, targetId, chapter, cursor) {
    for (let index = cursor; index < cursor + WILD_SCAN; index++) {
      const rng = wildspRng(S, index);
      const hit = pickWildEntry(pool, rng);
      if (!hit) continue;
      if (!stageIds(hit.id, hit.level, chapter).includes(+targetId)) continue;
      return {
        remaining: index - cursor + 1,
        level: hit.level,
        baseId: hit.id,
        exact: hit.id === +targetId,
      };
    }
    return null;
  }

  /**
   * Next ordinary wild of targetId, per story chapter/route (Pokédex map).
   * Remaining uses the shared wildN stream: grind that route only.
   */
  function predictWildEncounter(targetId, opts = {}) {
    const id = +targetId;
    if (!Number.isFinite(id) || id <= 0) {
      return { status: 'none', reason: '未选目标' };
    }
    const S = opts.state || PCWR.predictRng.saveState();
    if (!S) return { status: 'unknown', reason: '无存档' };
    const spots = listWildSpots(id);
    if (!spots.length) {
      return {
        status: 'absent',
        reason: '图鉴路线里没有它的野外遭遇（蛋/礼物/传说区另算）',
        spots: [],
      };
    }
    const cursor = PCWR.predictRng.wildCursor(S);
    const rows = spots.map((s) => {
      const next = remainingAtPool(S, s.pool, id, s.ch, cursor);
      const lv =
        s.min === s.max ? `Lv.${s.min}` : `Lv.${s.min}–${s.max}`;
      const remain =
        next?.remaining != null ? `差 ${next.remaining} 次` : '暂未扫到下一场';
      const line = [s.regName, s.route, ...(s.chapterTag || []), lv, remain]
        .filter(Boolean)
        .join(' · ');
      return {
        ch: s.ch,
        reg: s.reg,
        regName: s.regName,
        chapter: s.chapter,
        chapterKind: s.chapterKind,
        route: s.route,
        lock: s.lock,
        pct: s.pct,
        min: s.min,
        max: s.max,
        lv,
        remaining: next?.remaining ?? null,
        exact: next?.exact ?? null,
        line,
      };
    });
    rows.sort(
      (a, b) =>
        (a.lock ? 1 : 0) - (b.lock ? 1 : 0) ||
        (a.remaining ?? 1e9) - (b.remaining ?? 1e9) ||
        b.pct - a.pct,
    );
    return {
      status: 'ready',
      id,
      name: PCWR.bridge.monName(id),
      cursor,
      spots: rows,
      note: '按图鉴章节/路线（不是当前战斗格）。差几次=只在该路线刷野外时还要约多少场。',
    };
  }

  function predictCapture(opts = {}) {
    const S = opts.state || PCWR.predictRng.saveState();
    const targetId = opts.targetId != null ? +opts.targetId : getTargetId();
    const shiny = PCWR.predictShiny.predictShiny({ state: S });
    const next = shiny.nextNatural || shiny.nextBoosted;
    const wild = targetId ? predictWildEncounter(targetId, { state: S }) : null;
    let target = null;
    if (targetId && next) {
      const baseP = speciesCaptureProbability(targetId);
      const thresholds = captureThresholds(S, next.index);
      const rolls = catchRolls(S, next.index);
      target = {
        id: targetId,
        name: PCWR.bridge.monName(targetId),
        sprite: PCWR.bridge.spriteUrl(targetId, false),
        baseP,
        shinyIndex: next.index,
        remaining: next.remaining,
        scenarios: BERRIES.map((berry) => {
          const probability = baseP != null ? baseP * berry.multiplier : null;
          return {
            ...berry,
            probability,
            success:
              probability != null ? catches(rolls, probability) : null,
            threshold: thresholds.find((t) => t.key === berry.key),
          };
        }),
      };
    } else if (targetId) {
      target = {
        id: targetId,
        name: PCWR.bridge.monName(targetId),
        sprite: PCWR.bridge.spriteUrl(targetId, false),
        baseP: speciesCaptureProbability(targetId),
        shinyIndex: null,
        remaining: null,
        scenarios: [],
      };
    }
    return {
      status: shiny.status === 'ready' || wild?.status === 'ready' ? 'ready' : shiny.status,
      shiny,
      wild,
      targetId,
      target,
      berries: BERRIES,
      reason: shiny.reason,
    };
  }

  PCWR.predictCapture = {
    BERRIES,
    getTargetId,
    setTargetId,
    searchDex,
    predictCapture,
    predictWildEncounter,
    speciesCaptureProbability,
  };
})();
