(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const metaCache = new Map();

  function zhName(raw, ch) {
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
      if (raw) return zhName(raw, ch);
    } catch {}
    return '';
  }

  function chapterMeta(ch) {
    const n = +ch;
    if (!Number.isInteger(n) || n < 0) return null;
    if (metaCache.has(n)) return metaCache.get(n);
    const N = PCWR.bridge.ns();
    const CH = N.STORY?.CHAPTERS || [];
    const reg = PCWR.bridge.regionOfCh?.(n) || '';
    const idxs = [];
    for (let i = 0; i < CH.length; i++) {
      if ((PCWR.bridge.regionOfCh(i) || '') === reg) idxs.push(i);
    }
    const pos = idxs.indexOf(n);
    let lastLeague = -1;
    idxs.forEach((c, i) => {
      if (CH[c]?.league) lastLeague = i;
    });
    const league = !!CH[n]?.league;
    const post = !league && lastLeague >= 0 && pos > lastLeague;
    const kind = league ? 'league' : post ? 'post' : 'main';
    const name = chapterTitle(n);
    const gym =
      kind === 'league' ? '宝可梦联盟' : kind === 'post' ? '打败联盟后' : name;
    const meta = {
      ch: n,
      reg,
      kind,
      local: pos + 1,
      name,
      gym: gym || name || '',
    };
    metaCache.set(n, meta);
    return meta;
  }

  function anchorOf(ch) {
    return chapterMeta(ch)?.gym || '';
  }

  function resolveCh(reg, placeName) {
    const want = String(placeName || '');
    if (!want) return null;
    const CH = PCWR.bridge.ns()?.STORY?.CHAPTERS || [];
    const needReg = reg || null;
    for (let i = 0; i < CH.length; i++) {
      if (needReg && (PCWR.bridge.regionOfCh(i) || '') !== needReg) continue;
      const steps = CH[i]?.steps || [];
      if (steps.some((s) => s && s.name === want)) return i;
    }
    return null;
  }

  /**
   * 【地图】·【道馆】·其余
   * gym = 徽章名 / 宝可梦联盟 / 打败联盟后 / 地点名
   */
  function formatWhere(opts = {}) {
    const ch = opts.ch;
    const meta = ch != null && ch >= 0 ? chapterMeta(ch) : null;
    const reg = opts.reg || meta?.reg || '';
    const map = PCWR.bridge.regionName(reg) || '';
    const gym = String(opts.gym || meta?.gym || opts.chapter || '').trim();
    const extra = []
      .concat(opts.extra || [])
      .map((x) => String(x || '').trim())
      .filter(Boolean);
    const bits = [];
    const push = (s) => {
      if (!s || bits[bits.length - 1] === s) return;
      if (s === map && bits.length) return;
      bits.push(s);
    };
    push(map);
    push(gym);
    extra.forEach(push);
    return bits.join(' · ');
  }

  function liveWhere() {
    try {
      const adv = PCWR.bridge.adv();
      if (!adv) return '';
      const node = adv.nodes?.[adv.node] || null;
      const extra = node?.name ? zhName(node.name, adv.chapter) : '';
      return formatWhere({ ch: adv.chapter | 0, extra: extra ? [extra] : [] });
    } catch {
      return '';
    }
  }

  function clearCache() {
    metaCache.clear();
  }

  PCWR.place = {
    zhName,
    chapterTitle,
    chapterMeta,
    anchorOf,
    resolveCh,
    formatWhere,
    liveWhere,
    clearCache,
  };
})();
