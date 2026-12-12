(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  function N() {
    return PCWR.bridge.ns();
  }

  const SHINY_BASE = 1 / 2048;

  /** Species id the game's Pokédex counts (forms → base; Mega excluded separately). */
  function dexBase(id) {
    const n = Number(id);
    if (!Number.isFinite(n) || n <= 0) return null;
    try {
      const b = N().FORMS?.baseOf?.(n);
      if (b != null) return Number(b);
    } catch {}
    try {
      const d = N().Game?.DEX?.[n];
      if (d && Number.isInteger(d.num) && d.num !== n) return d.num;
    } catch {}
    return n;
  }

  /**
   * Non-mega alternate form ids of a base (Game ss()).
   * Owning/registering any of these fills the base for dexAny / shiny×2.
   */
  function altFormIds(baseId) {
    const out = [];
    try {
      for (const f of N().FORMS?.LIST || []) {
        if (f?.base === baseId && f.id !== baseId && !f.mega) out.push(f.id);
      }
    } catch {}
    return out;
  }

  /**
   * Ever registered in the Pokédex (S.dex), itself or a non-Mega form.
   * Matches Game vs() / dexAny — this is what shiny×2 / completedRegions use.
   */
  function speciesRegistered(id) {
    const base = dexBase(id) ?? id;
    try {
      const G = N().Game;
      if (typeof G.dexAny === 'function') return !!G.dexAny(base);
    } catch {}
    try {
      const dex = N().Game.S?.dex || {};
      if (dex[base] || dex[id]) return true;
      for (const fid of altFormIds(base)) {
        if (dex[fid]) return true;
      }
    } catch {}
    return false;
  }

  /**
   * Still held now (Game.dexState === 'caught'): any non-Mega form counts.
   * Used for display only — NOT for shiny×2 / 达成.
   */
  function speciesHeld(id, ownedBases) {
    const base = dexBase(id);
    if (base == null) return false;
    try {
      if (typeof N().Game.dexState === 'function') {
        return N().Game.dexState(base) === 'caught';
      }
    } catch {}
    if (ownedBases) return ownedBases.has(base);
    return livingOwnedBases().has(base);
  }

  function livingOwnedBases() {
    const owned = new Set();
    let list = [];
    try {
      list = PCWR.team.allOwnedMons?.() || [];
    } catch {
      list = [];
    }
    if (!list.length) {
      try {
        const S = PCWR.predictRng?.saveState?.() || N().Game.S;
        list = [...(S?.mons || [])];
      } catch {
        list = [];
      }
    }
    for (const mon of list) {
      const id = Number(mon?.id);
      if (!Number.isFinite(id) || id <= 0) continue;
      if (PCWR.team.isMegaId?.(id)) continue;
      try {
        if (N().FORMS?.isMega?.(id)) continue;
      } catch {}
      const base = dexBase(id);
      if (base != null) owned.add(base);
      owned.add(id);
    }
    return owned;
  }

  function livingOwnedIds() {
    return livingOwnedBases();
  }

  function regionEntries() {
    try {
      return [...(N().STORY?.REGIONS || [])].filter((r) => Array.isArray(r?.dex));
    } catch {
      return [];
    }
  }

  /**
   * Game.regionDexIds: every POKEDEX id in region.dex (incl. legend/mythical).
   */
  function speciesInRegion(region) {
    if (!region?.dex || !Array.isArray(region.dex) || region.dex.length < 2) {
      return [];
    }
    try {
      const G = N().Game;
      if (typeof G.regionDexIds === 'function') {
        const ids = G.regionDexIds(region);
        if (Array.isArray(ids) && ids.length) return ids.map(Number).filter((n) => n > 0);
      }
    } catch {}
    const [lo, hi] = region.dex;
    const ns = N();
    const out = [];
    const seen = new Set();
    const list =
      (Array.isArray(ns.POKEDEX) && ns.POKEDEX.length
        ? ns.POKEDEX
        : Object.values(ns.Game?.DEX || {})) || [];
    for (const mon of list) {
      const id = Number(mon?.id);
      if (!Number.isInteger(id) || id < lo || id > hi) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    if (!out.length) {
      for (let id = lo; id <= hi; id++) {
        if (ns.Game?.DEX?.[id]) out.push(id);
      }
    }
    return out;
  }

  function shinyBaseRate(regKey) {
    if (!regKey) return 0;
    try {
      const r = +N().Game.shinyRate?.(regKey);
      if (Number.isFinite(r) && r > 0) return Math.min(1, r);
    } catch {}
    return 0;
  }

  /** Game.shinyDone / completedRegions — registration complete, not living held. */
  function regionCompleteNative(regKey) {
    try {
      const G = N().Game;
      if (typeof G.shinyDone === 'function') return !!G.shinyDone(regKey);
    } catch {}
    try {
      const done = N().Game.completedRegions?.();
      if (Array.isArray(done)) return done.includes(regKey);
    } catch {}
    const rate = shinyBaseRate(regKey);
    if (rate > 0) return rate >= SHINY_BASE * 2 * 0.99;
    return null;
  }

  function regionProgress(region) {
    const ids = speciesInRegion(region);
    const missing = [];
    let have = 0;
    let held = 0;
    for (const id of ids) {
      if (speciesRegistered(id)) {
        have += 1;
      } else {
        missing.push({
          id,
          name: PCWR.bridge.monName(id),
          sprite: PCWR.bridge.spriteUrl(id, false),
        });
      }
      if (speciesHeld(id)) held += 1;
    }
    const total = ids.length;
    const native = regionCompleteNative(region.key);
    // Prefer native shinyDone; else all registered.
    const complete =
      native == null ? total > 0 && missing.length === 0 : native;
    const gaps = complete ? [] : missing;
    const haveShow = complete ? total : have;
    return {
      key: region.key,
      name:
        PCWR.bridge.regionName(region.key || region) ||
        region.name ||
        region.key,
      /** Registered toward shiny×2 (Game vs / dexAny). */
      have: haveShow,
      total,
      /** Currently held (dexState caught) — informational. */
      held,
      missing: gaps,
      complete,
      shinyRate:
        shinyBaseRate(region.key) ||
        (complete ? SHINY_BASE * 2 : SHINY_BASE),
      shinyMult: complete ? 2 : 1,
    };
  }

  function livingDexComplete(regionOrKey) {
    let key =
      typeof regionOrKey === 'string' ? regionOrKey : regionOrKey?.key;
    if (!key && regionOrKey && typeof regionOrKey === 'object') {
      /* region object without key */
    }
    if (key) {
      const native = regionCompleteNative(key);
      if (native != null) return native;
      const region = regionEntries().find((r) => r.key === key);
      if (!region) return false;
      return regionProgress(region).complete;
    }
    if (regionOrKey && typeof regionOrKey === 'object') {
      return regionProgress(regionOrKey).complete;
    }
    return false;
  }

  function predictDex(opts = {}) {
    const S = opts.state || PCWR.predictRng?.saveState?.();
    if (!S?.trainer) {
      return { status: 'unknown', reason: '还读不到存档，请先进入游戏冒险。' };
    }
    const regions = regionEntries().map((r) => regionProgress(r));
    const completeCount = regions.filter((r) => r.complete).length;
    const missingTotal = regions.reduce((n, r) => n + r.missing.length, 0);
    return {
      status: 'ready',
      ownedCount: livingOwnedBases().size,
      completeCount,
      regionCount: regions.length,
      missingTotal,
      regions,
      note:
        '「达成 / 异色×2」跟游戏一样看图鉴收录（S.dex / dexAny：进化过、形态都算），不是当前箱子里还留不留。缺口只列从未进过图鉴的种类。某区收录齐后本区普通野外与化石 1/1024；蛋、传说区域、活动、团体战不享受；不跨区叠加。',
    };
  }

  PCWR.predictDex = {
    predictDex,
    livingOwnedIds,
    livingOwnedBases,
    livingDexComplete,
    regionProgress,
    speciesInRegion,
    speciesHeld,
    speciesRegistered,
    dexBase,
    shinyBaseRate,
    SHINY_BASE,
  };
})();
