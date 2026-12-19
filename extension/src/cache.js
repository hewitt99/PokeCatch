(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const STORE_KEY = 'pcwr-result-cache-v1';
  const MAX_FIGHTS = 40;
  const KINDS = ['chance', 'best', 'target', 'recommend'];

  /** tab -> { fp, value } — session only */
  const predictMemo = new Map();

  function buildTag() {
    try {
      return String(window.BUILD || PCWR.bridge?.buildInfo?.()?.actual || '');
    } catch {
      return '';
    }
  }

  function hashIds(ids) {
    const list = [...new Set((ids || []).map(Number).filter((n) => n > 0))].sort(
      (a, b) => a - b,
    );
    let h = 2166136261;
    for (const id of list) {
      h ^= id;
      h = Math.imul(h, 16777619);
    }
    return `${list.length}:${(h >>> 0).toString(36)}`;
  }

  function ownedSpeciesIds() {
    try {
      const mons = PCWR.team.allOwnedMons?.() || [];
      return mons.map((m) => Number(m?.id)).filter((n) => n > 0);
    } catch {
      return [];
    }
  }

  function megaStoneDigest() {
    try {
      const S = PCWR.bridge.ns().Game.S;
      const g = S?.mega?.g || {};
      const s = S?.mega?.s || {};
      const keys = [...new Set([...Object.keys(g), ...Object.keys(s)])].sort();
      const bits = [];
      for (const k of keys) {
        const gn = (g[k] || []).some((v) => +v > 0) ? 1 : 0;
        const sn = (s[k] || []).some((v) => +v > 0) ? 1 : 0;
        if (gn || sn) bits.push(`${k}:${gn}${sn}`);
      }
      return bits.join(',') || '0';
    } catch {
      return '0';
    }
  }

  function unlockDigest(fight) {
    try {
      const S = PCWR.bridge.ns().Game.S;
      const ch = S?.adv?.unlocked | 0;
      const chapter = S?.adv?.chapter | 0;
      const open = fight?.off ? 0 : 1;
      const done = fight?.done ? 1 : 0;
      const phase = fight?.st?.phase || '';
      return `${ch}:${chapter}:${open}:${done}:${phase}`;
    } catch {
      return '0';
    }
  }

  function candyDigest(fight) {
    if (fight?.kind !== 'candy') return '';
    try {
      const best = +fight.best || 0;
      const start = +fight.start || 1;
      const day = fight.day || '';
      const type = fight.type || '';
      return `candy:${day}:${type}:${start}:${best}`;
    } catch {
      return 'candy:0';
    }
  }

  function underDigest(fight) {
    if (fight?.kind !== 'underground') return '';
    try {
      const theme = fight.theme || fight.under_theme || '';
      const start = +fight.start || +fight.under_start || 1;
      const starts = Array.isArray(fight.starts) ? fight.starts.join('.') : String(start);
      const best = +fight.best || +fight.under_best || 0;
      // Box ranks matter for depth / tips — include a short held-rank snapshot.
      let ranks = '';
      try {
        const S = PCWR.bridge.ns()?.Game?.S;
        const uids = S?.eventTeams?.underground || [];
        ranks = uids
          .map((u) => {
            const m = (S?.mons || []).find((x) => x?.uid === u);
            return m ? `${m.id}:r${m.rank || 0}` : '';
          })
          .filter(Boolean)
          .join(',');
      } catch {}
      return `under:${theme}:${start}:${starts}:${best}:${ranks}`;
    } catch {
      return 'under:0';
    }
  }

  function heldUids(fight) {
    try {
      return (PCWR.team.heldUids?.(fight) || []).join(',');
    } catch {
      return '';
    }
  }

  function fpChance(fight) {
    const candy = candyDigest(fight);
    const under = underDigest(fight);
    return `c|${buildTag()}|${fight?.key || ''}|${heldUids(fight)}${
      candy ? `|${candy}` : ''
    }${under ? `|${under}` : ''}`;
  }

  function fpBest(fight) {
    const candy = candyDigest(fight);
    const under = underDigest(fight);
    return `b|${buildTag()}|${fight?.key || ''}|${hashIds(ownedSpeciesIds())}${
      candy ? `|${candy}` : ''
    }${under ? `|${under}` : ''}`;
  }

  function fpTarget(fight) {
    // v4: league eventTeams + mega stones for hypo — bust stale 0% caches
    return `t4|${buildTag()}|${fight?.key || ''}|${unlockDigest(fight)}|${megaStoneDigest()}`;
  }

  /** 推荐：解锁进度 + 石头 + 精确 (id, shiny) 禁用名单；与盒子阵容指纹分开。 */
  function fpRecommend(fight, excludeOrIds) {
    const items = Array.isArray(excludeOrIds) ? excludeOrIds : [];
    const tokens = [];
    const seen = new Set();
    for (const item of items) {
      let id = 0;
      let shiny = false;
      if (item && typeof item === 'object' && item.id != null) {
        id = Math.floor(+item.id);
        shiny = !!item.shiny;
      } else if (typeof item === 'string' && item.includes(':')) {
        const [a, b] = item.split(':');
        id = Math.floor(+a);
        shiny = b === '1' || b === 'true';
      } else {
        id = Math.floor(+item);
      }
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const tok = `${id}:${shiny ? 1 : 0}`;
      if (seen.has(tok)) continue;
      seen.add(tok);
      tokens.push(tok);
    }
    tokens.sort();
    return `r3|${buildTag()}|${fight?.key || ''}|${unlockDigest(fight)}|${megaStoneDigest()}|x:${tokens.join(',')}`;
  }

  function fingerprint(kind, fight, opts = {}) {
    if (kind === 'chance') return fpChance(fight);
    if (kind === 'best') return fpBest(fight);
    if (kind === 'target') return fpTarget(fight);
    if (kind === 'recommend') return fpRecommend(fight, opts.exclude ?? opts.excludeIds);
    if (kind === 'train') return fpTrain();
    return '';
  }

  /** Party levels/xp/rank + story progress — bust when grind inputs change. */
  function partyTrainDigest() {
    try {
      const G = PCWR.bridge.ns().Game;
      const uids = [...(G.S?.team || [])].filter(Boolean);
      return uids
        .map((u) => {
          const m = G.getMon(u);
          if (!m) return `${u}:?`;
          const rank = PCWR.team.rankOf?.(m) || 0;
          return `${u}:${m.id}|${m.level | 0}|${rank}`;
        })
        .join(',');
    } catch {
      return '0';
    }
  }

  function fpTrain() {
    try {
      const S = PCWR.bridge.ns().Game.S;
      const unlocked = S?.adv?.unlocked | 0;
      const chapter = S?.adv?.chapter | 0;
      return `tr4|${buildTag()}|${unlocked}|${chapter}|${partyTrainDigest()}`;
    } catch {
      return `tr1|${buildTag()}|0`;
    }
  }

  function getTrain() {
    const data = readStore();
    const block = data.train;
    if (!block || block.payload == null) return null;
    return {
      payload: block.payload,
      fp: block.fp,
      at: block.at || 0,
    };
  }

  function setTrain(fp, payload) {
    if (payload == null) return;
    const data = readStore();
    data.train = { fp, payload, at: Date.now() };
    writeStore(data);
  }

  function forgetTrain() {
    const data = readStore();
    if (!data.train) return;
    delete data.train;
    writeStore(data);
  }

  /** Return cached train plan only when fingerprint still matches. */
  function loadTrain() {
    const hit = getTrain();
    if (!hit) return null;
    const live = fpTrain();
    if (live && hit.fp && live !== hit.fp) return null;
    return hit;
  }

  function readStore() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return { fights: {} };
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return { fights: {} };
      if (!data.fights || typeof data.fights !== 'object') data.fights = {};
      return data;
    } catch {
      return { fights: {} };
    }
  }

  function writeStore(data) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(data));
    } catch {
      /* quota / private mode */
    }
  }

  function touchLru(data, fightKey) {
    const entry = data.fights[fightKey];
    if (!entry) return;
    entry.at = Date.now();
    const keys = Object.keys(data.fights);
    if (keys.length <= MAX_FIGHTS) return;
    keys
      .map((k) => ({ k, at: data.fights[k]?.at || 0 }))
      .sort((a, b) => a.at - b.at)
      .slice(0, keys.length - MAX_FIGHTS)
      .forEach(({ k }) => {
        delete data.fights[k];
      });
  }

  function get(fightKey, kind) {
    if (!fightKey || !KINDS.includes(kind)) return null;
    const data = readStore();
    const entry = data.fights[fightKey];
    if (!entry) return null;
    const block = entry[kind];
    if (!block || block.payload == null) return null;
    return {
      payload: block.payload,
      fp: block.fp,
      at: block.at || entry.at || 0,
    };
  }

  function set(fightKey, kind, fp, payload) {
    if (!fightKey || !KINDS.includes(kind) || payload == null) return;
    const data = readStore();
    const entry = data.fights[fightKey] || { fps: {}, at: Date.now() };
    entry[kind] = { fp, payload, at: Date.now() };
    entry.fps = entry.fps || {};
    entry.fps[kind] = fp;
    entry.at = Date.now();
    data.fights[fightKey] = entry;
    touchLru(data, fightKey);
    writeStore(data);
  }

  function forget(fightKey, kind) {
    const data = readStore();
    const entry = data.fights[fightKey];
    if (!entry) return;
    if (kind) {
      delete entry[kind];
      if (entry.fps) delete entry.fps[kind];
    } else {
      delete data.fights[fightKey];
    }
    writeStore(data);
  }

  /**
   * Hydrate in-memory results from disk. Only applies a kind when its stored fp
   * still matches the live fingerprint for that fight.
   */
  function loadAll(findFight) {
    const data = readStore();
    const out = {};
    const meta = {};
    for (const [key, entry] of Object.entries(data.fights || {})) {
      let fight = null;
      try {
        fight = typeof findFight === 'function' ? findFight(key) : null;
      } catch {
        fight = null;
      }
      const row = {};
      const rowMeta = {};
      for (const kind of KINDS) {
        const block = entry[kind];
        if (!block?.payload) continue;
        if (fight) {
          const live = fingerprint(
            kind,
            fight,
            kind === 'recommend'
              ? { excludeIds: block.payload?.excludeIds }
              : {},
          );
          if (live && block.fp && live !== block.fp) continue;
        }
        if (kind === 'target') {
          row.target = block.payload;
          rowMeta.target = { fp: block.fp, at: block.at || entry.at || 0 };
        } else if (kind === 'recommend') {
          row.recommend = block.payload;
          rowMeta.recommend = { fp: block.fp, at: block.at || entry.at || 0 };
        } else if (kind === 'chance') {
          Object.assign(row, block.payload);
          rowMeta.chance = { fp: block.fp, at: block.at || entry.at || 0 };
        } else if (kind === 'best') {
          Object.assign(row, block.payload);
          rowMeta.best = { fp: block.fp, at: block.at || entry.at || 0 };
        }
      }
      if (Object.keys(row).length) {
        out[key] = row;
        meta[key] = rowMeta;
      }
    }
    return { results: out, meta };
  }

  function predictFp(tab) {
    try {
      const S = PCWR.predictRng?.saveState?.() || PCWR.bridge.ns().Game.S;
      const wild = PCWR.predictRng?.wildCursor?.(S) ?? S?.wildN ?? 0;
      const fossil = PCWR.predictRng?.fossilCursor?.(S) ?? S?.fossilN ?? 0;
      const battles = S?.stats?.battles | 0;
      const living = hashIds(
        PCWR.predictDex?.livingOwnedIds
          ? [...PCWR.predictDex.livingOwnedIds()]
          : ownedSpeciesIds(),
      );
      const mega = megaStoneDigest();
      const chapter = S?.adv?.chapter | 0;
      return `${tab}|${buildTag()}|${wild}|${fossil}|${battles}|${living}|${mega}|${chapter}`;
    } catch {
      return `${tab}|${Date.now()}`;
    }
  }

  function memoPredict(tab, fn) {
    const fp = predictFp(tab);
    const hit = predictMemo.get(tab);
    if (hit && hit.fp === fp) return hit.value;
    const value = fn();
    predictMemo.set(tab, { fp, value });
    return value;
  }

  function clearPredict(tab) {
    if (tab) predictMemo.delete(tab);
    else predictMemo.clear();
  }

  function cacheAgeLabel(at) {
    const t = Number(at) || 0;
    if (!t) return '缓存';
    const sec = (Date.now() - t) / 1000;
    if (sec < 90) return '缓存 · 刚才算的';
    if (sec < 3600) return `缓存 · ${Math.round(sec / 60)} 分钟前`;
    if (sec < 86400) return `缓存 · ${Math.round(sec / 3600)} 小时前`;
    return '缓存 · 较早';
  }

  PCWR.cache = {
    STORE_KEY,
    fingerprint,
    fpChance,
    fpBest,
    fpTarget,
    fpRecommend,
    fpTrain,
    get,
    set,
    forget,
    getTrain,
    setTrain,
    forgetTrain,
    loadTrain,
    loadAll,
    memoPredict,
    clearPredict,
    predictFp,
    cacheAgeLabel,
    hashIds,
    partyTrainDigest,
  };
})();
