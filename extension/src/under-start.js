(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const START_CHOICES = [1, 25, 50, 75, 100, 150];
  const GRADIENT_CAP = 500;

  function liveCfg() {
    try {
      return PCWR.bridge?.ns?.()?.CONFIG?.UNDERGROUND || null;
    } catch {
      return null;
    }
  }

  function cfgOf(cfg) {
    return cfg || liveCfg() || null;
  }

  function num(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function lootOf(cfg) {
    return cfg?.LOOT || {};
  }

  function bandsOf(cfg) {
    const bands = lootOf(cfg).BANDS;
    return Array.isArray(bands) && bands.length ? bands.map((x) => Math.floor(+x || 0)) : [1, 25, 50, 75, 100, 150, 200];
  }

  function bandOf(floor, cfg) {
    const bands = bandsOf(cfg);
    let i = 0;
    for (let n = 0; n < bands.length; n++) if (floor >= bands[n]) i = n;
    return i;
  }

  function startBonus(start, cfg) {
    const bonus = cfg?.START_BONUS || {};
    return num(bonus[start] ?? bonus[String(start)], 1);
  }

  function lootMult(start, cfg) {
    const C = cfgOf(cfg);
    return startBonus(start, C) * num(C?.LOOT_MULT, 1.2);
  }

  function geodeWorthTable(cfg) {
    const price = cfg?.GEM_PRICE || [100, 170, 340, 1000, 5000];
    const up = cfg?.GEODE_UP || [0.1, 0.06, 0.03];
    return [0, 1, 2, 3, 4].map((tier) => {
      if (tier > 3) return num(price[4], 5000);
      let reach = 1;
      let gems = 0;
      for (let k = tier; k <= 3; k++) {
        const stay = k < 3 ? 1 - num(up[k], 0) : 1;
        gems += reach * stay * num(price[k], 0);
        reach *= 1 - stay;
      }
      return gems;
    });
  }

  function itemPool(band, guard, cfg) {
    const items = lootOf(cfg).ITEMS || [];
    return items.filter((x) => num(x?.w?.[band], 0) > 0 && (!guard || x.guard));
  }

  function weightSum(list, band) {
    return list.reduce((s, x) => s + num(x?.w?.[band], 0), 0);
  }

  const prefixCache = new WeakMap();

  function floorYield(start, floor, cfg) {
    const L = lootOf(cfg);
    const mult = lootMult(start, cfg);
    const worth = geodeWorthTable(cfg);
    const wallRolls = Math.max(0, Math.floor(num(L.WALL_ROLLS, 2)));
    const guardRolls = Math.max(0, Math.floor(num(L.GUARD_ROLLS, 2)));
    const guardEvery = Math.max(0, Math.floor(num(cfg.GUARD_EVERY, 10)));
    const guardShardMult = num(L.GUARD_MULT, 3);
    const band = bandOf(floor, cfg);
    let shards = 0;
    const geo = [0, 0, 0, 0, 0];

    const addRolls = (list, sum, times, guard) => {
      if (!(sum > 0) || !(times > 0)) return;
      const draws = times * mult;
      for (const item of list) {
        const p = draws * (num(item.w?.[band], 0) / sum);
        if (item.kind === 'geode') {
          const tier = Math.max(0, Math.min(4, Math.floor(+item.tier || 0)));
          geo[tier] += p;
        } else if (item.kind === 'shards') {
          shards += p * num(L.SHARDS?.[band], 0) * (guard ? guardShardMult : 1);
        }
      }
    };

    const wall = itemPool(band, false, cfg);
    addRolls(wall, weightSum(wall, band), wallRolls, false);
    if (guardEvery > 0 && floor % guardEvery === 0) {
      shards += num(L.GUARD_SHARDS?.[band], 0) * mult;
      const guard = itemPool(band, true, cfg);
      addRolls(guard, weightSum(guard, band), guardRolls, true);
    }
    return geo.reduce((s, n, tier) => s + n * worth[tier], 0) + shards;
  }

  function prefixFor(start, cfg) {
    let byStart = prefixCache.get(cfg);
    if (!byStart) {
      byStart = new Map();
      prefixCache.set(cfg, byStart);
    }
    if (byStart.has(start)) return byStart.get(start);
    const cap = Math.max(GRADIENT_CAP, Math.floor(num(cfg.FLOORS, 1000)));
    const pref = new Float64Array(cap + 1);
    for (let floor = 1; floor <= cap; floor++) {
      pref[floor] = pref[floor - 1] + (floor >= start ? floorYield(start, floor, cfg) : 0);
    }
    byStart.set(start, pref);
    return pref;
  }

  /**
   * Expected shard-equivalent yield for floors [start, end]:
   * geodes converted by GEM_PRICE / GEODE_UP, plus actual shards.
   * Uses the same START_BONUS × LOOT_MULT extra-roll expectation as the client.
   */
  function expectedYield(start, end, cfg) {
    const C = cfgOf(cfg);
    const from = Math.max(1, Math.floor(+start || 1));
    const to = Math.floor(+end || 0);
    if (!C || to < from) return 0;
    const pref = prefixFor(from, C);
    const hi = Math.min(to, pref.length - 1);
    return pref[hi] - pref[from - 1];
  }

  function unlockedStarts(opts = {}) {
    const given = Array.isArray(opts.starts) ? opts.starts.map((x) => Math.floor(+x || 0)).filter((x) => x > 0) : [];
    const best = Math.max(0, Math.floor(+opts.best || 0));
    const set = new Set([1, ...given]);
    if (!given.length && best > 0) {
      const floors = cfgOf(opts.cfg)?.START_FLOORS || [25, 50, 75, 100, 150];
      for (const f of floors) if (best >= f) set.add(Math.floor(+f));
    }
    return START_CHOICES.filter((s) => set.has(s));
  }

  function recommend(endFloor, opts = {}) {
    const C = cfgOf(opts.cfg);
    const end = Math.max(1, Math.round(+endFloor || 1));
    const starts = unlockedStarts({ ...opts, cfg: C }).filter((s) => s <= end);
    let bestStart = starts[0] || 1;
    let bestYield = -Infinity;
    const rows = starts.map((start) => {
      const value = expectedYield(start, end, C);
      if (value > bestYield + 1e-6 || (Math.abs(value - bestYield) <= 1e-6 && start > bestStart)) {
        bestYield = value;
        bestStart = start;
      }
      return { start, value, mult: lootMult(start, C) };
    });
    return {
      start: bestStart,
      end,
      value: bestYield === -Infinity ? 0 : bestYield,
      mult: lootMult(bestStart, C),
      rows,
    };
  }

  function gradient(opts = {}) {
    const C = cfgOf(opts.cfg);
    const starts = unlockedStarts({ ...opts, cfg: C });
    const out = [];
    let prev = null;
    let from = 1;
    for (let end = 1; end <= GRADIENT_CAP; end++) {
      const start = recommend(end, { ...opts, cfg: C, starts }).start;
      if (prev == null) {
        prev = start;
        from = end;
        continue;
      }
      if (start !== prev) {
        out.push({ from, to: end - 1, start: prev, open: false });
        prev = start;
        from = end;
      }
    }
    out.push({ from, to: null, start: prev || starts[0] || 1, open: true });
    return out.map((band, i) => {
      const mult = Math.round(lootMult(band.start, C) * 100) / 100;
      let note = '按这趟能打到的层数选出发';
      if (band.start === 1) note = '浅层掉落还值得捡，先从 1 层出发';
      else if (band.open) note = '更深以后这一档会拉开';
      else if (i > 0) note = `打到 ${band.from} 层起，改从 ${band.start} 层出发`;
      return { ...band, mult, note };
    });
  }

  function meanYield(summary, start, opts = {}) {
    const C = cfgOf(opts.cfg);
    const from = Math.max(1, Math.floor(+start || 1));
    const trials = Array.isArray(summary?.trials) ? summary.trials : [];
    if (trials.length) {
      const sum = trials.reduce((s, t) => s + expectedYield(from, Math.max(from, Math.floor(+t?.floor || 0)), C), 0);
      return sum / trials.length;
    }
    const end = Math.max(from, Math.round(+summary?.mean_floor || +summary?.meanFloor || from));
    return expectedYield(from, end, C);
  }

  function adviseFromFloor(endFloor, opts = {}) {
    const rec = recommend(endFloor, opts);
    return {
      start: rec.start,
      end: rec.end,
      value: Math.round(rec.value),
      mult: Math.round(rec.mult * 100) / 100,
      gradient: gradient(opts),
    };
  }

  PCWR.underStart = {
    START_CHOICES,
    lootMult,
    expectedYield,
    unlockedStarts,
    recommend,
    gradient,
    meanYield,
    adviseFromFloor,
  };
})();
