(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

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
    return PCWR.place?.zhName?.(raw, ch) || String(raw || '');
  }

  /** 【地图】·【道馆】·路线 — 道馆=徽章 / 宝可梦联盟 / 打败联盟后. */
  function formatWildPlace(ch, routeName) {
    const meta = PCWR.place?.chapterMeta?.(ch) || {
      reg: PCWR.bridge.regionOfCh?.(ch) || '',
      gym: '',
      name: '',
      kind: 'main',
    };
    const regName = meta.reg ? PCWR.bridge.regionName(meta.reg) : '';
    const gym = meta.gym || '';
    const route = zhPlace(routeName, ch);
    const extra = [];
    if (meta.kind === 'post' && meta.name && meta.name !== gym && meta.name !== route) {
      extra.push(meta.name);
    }
    if (route && route !== gym) extra.push(route);
    return {
      reg: meta.reg,
      regName,
      chapter: gym,
      chapterKind: meta.kind,
      chapterTag: extra,
      route,
      gym,
    };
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

  function foughtId(id, level, chapter) {
    const stages = stageIds(id, level, chapter);
    return stages[stages.length - 1] || +id;
  }

  function poolHitsFam(pool, famSet, chapter) {
    let pct = 0;
    let min = Infinity;
    let max = 0;
    for (const e of pool || []) {
      const p = +e.pct || 0;
      if (!(p > 0) && !(+e.w > 0)) continue;
      const lo = +e.min || 1;
      const hi = Math.max(lo, +e.max || lo);
      const hit =
        famSet.has(+e.id) ||
        famSet.has(foughtId(+e.id, lo, chapter)) ||
        famSet.has(foughtId(+e.id, hi, chapter));
      if (!hit) continue;
      pct += p;
      min = Math.min(min, lo);
      max = Math.max(max, hi);
    }
    if (!(pct > 0)) return null;
    return {
      pct,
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

  function parseAt(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const m = s.match(/^([a-z]+):(.+)$/i);
    if (m) return { reg: m[1].toLowerCase(), place: m[2].trim() };
    return { reg: null, place: s };
  }

  function stepMatchesAt(stepName, ch, atList) {
    if (!atList?.length) return true;
    const reg = PCWR.bridge.regionOfCh?.(ch) || '';
    return atList.some((raw) => {
      const p = parseAt(raw);
      if (!p?.place) return false;
      if (stepName !== p.place) return false;
      if (p.reg && reg && p.reg !== reg) return false;
      return true;
    });
  }

  function listFamSpots(famIds, limit = SPOT_LIMIT, atList) {
    const famSet = new Set((famIds || []).map((n) => +n).filter((n) => n > 0));
    if (!famSet.size) return [];
    const N = PCWR.bridge.ns();
    const ST = N.STORY;
    const Adv = N.Adventure;
    const CH = ST?.CHAPTERS || [];
    if (!Adv?.zonePool) return [];
    const unlocked = N.Game?.S?.adv?.unlocked | 0;
    const spots = [];
    const onlyAt = Array.isArray(atList) && atList.length ? atList : null;
    CH.forEach((chObj, ch) => {
      if (!chObj) return;
      const steps = (chObj.steps || []).filter((s) => s.kind === 'route');
      steps.forEach((step, i) => {
        if (step.wild === 0) return;
        if (!(step.areas?.length || step.species?.length || step.habitat)) {
          return;
        }
        if (onlyAt && !stepMatchesAt(step.name, ch, onlyAt)) return;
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
        const hit = poolHitsFam(pool, famSet, ch);
        if (!hit) return;
        const place = formatWildPlace(ch, step.name);
        spots.push({
          ch,
          routeKey: step.name,
          lock: ch > unlocked,
          pool,
          poolLv: poolAvgLv(pool),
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
    return spots.slice(0, limit);
  }

  function remainingFamAtPool(S, pool, famSet, chapter, cursor, need) {
    const want = Math.max(1, need | 0);
    let got = 0;
    let last = null;
    for (let index = cursor; index < cursor + WILD_SCAN; index++) {
      const rng = wildspRng(S, index);
      const hit = pickWildEntry(pool, rng);
      if (!hit) continue;
      const foe = foughtId(hit.id, hit.level, chapter);
      if (!famSet.has(+foe) && !famSet.has(+hit.id)) continue;
      got += 1;
      last = {
        remaining: index - cursor + 1,
        level: hit.level,
        baseId: hit.id,
        foe,
        got,
        exact: got >= want,
      };
      if (got >= want) return last;
    }
    return last;
  }

  function spotLine(s, remainTxt) {
    const lv =
      s.min === s.max ? `Lv.${s.min}` : `Lv.${s.min}–${s.max}`;
    return PCWR.place.formatWhere({
      ch: s.ch,
      reg: s.reg,
      gym: s.chapter || s.gym,
      extra: [...(s.chapterTag || []), lv, remainTxt],
    });
  }

  /**
   * Wilds-until-N family KOs on each story route (shared wildN).
   * need = stone next.remaining (effective KOs still required).
   */
  function predictFamGrind(famIds, need, opts = {}) {
    const fam = (famIds || []).map((n) => +n).filter((n) => n > 0);
    const famSet = new Set(fam);
    const want = Math.max(1, need | 0);
    if (!famSet.size) return { status: 'none', spots: [] };
    const S = opts.state || PCWR.predictRng.saveState();
    if (!S) return { status: 'unknown', spots: [] };
    const atList = opts.at
      ? Array.isArray(opts.at)
        ? opts.at
        : [opts.at]
      : null;
    const spots = listFamSpots(fam, opts.limit || 8, atList);
    if (!spots.length) return { status: 'absent', spots: [] };
    const cursor = PCWR.predictRng.wildCursor(S);
    const rows = spots.map((s) => {
      const next = remainingFamAtPool(S, s.pool, famSet, s.ch, cursor, want);
      const remain =
        next?.exact
          ? `差 ${next.remaining} 次野外`
          : next?.got
            ? `扫到 ${next.got}/${want}，暂未凑满`
            : '暂未扫到';
      const poolLv = s.poolLv || (s.min + s.max) / 2 || 1;
      const fights = next?.exact
        ? next.remaining
        : s.pct > 0
          ? want / s.pct
          : null;
      const score =
        fights != null && poolLv > 0 ? fights * poolLv : Number.POSITIVE_INFINITY;
      return {
        ch: s.ch,
        reg: s.reg,
        regName: s.regName,
        chapter: s.chapter,
        route: s.route,
        routeKey: s.routeKey,
        lock: s.lock,
        pct: s.pct,
        min: s.min,
        max: s.max,
        poolLv,
        remaining: next?.exact ? next.remaining : null,
        score,
        got: next?.got ?? 0,
        need: want,
        place: PCWR.place.formatWhere({
          ch: s.ch,
          reg: s.reg,
          gym: s.chapter || s.gym,
          extra: s.chapterTag || [],
        }),
        line: spotLine(s, remain),
      };
    });
    rows.sort(
      (a, b) =>
        (a.lock ? 1 : 0) - (b.lock ? 1 : 0) ||
        (a.score ?? 1e18) - (b.score ?? 1e18) ||
        (a.remaining ?? 1e9) - (b.remaining ?? 1e9) ||
        b.pct - a.pct,
    );
    return { status: 'ready', cursor, need: want, spots: rows };
  }

  PCWR.predictCapture = {
    predictFamGrind,
  };
})();
