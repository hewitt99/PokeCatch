(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});
  /** Keep in sync with extension/manifest.json version. */
  const VERSION = '1.7.41';
  PCWR.VERSION = VERSION;
  const EXPECTED = window.__pcwrExpectedBuild || '2df7d0f5fb';

  function debugOn() {
    try {
      return localStorage.getItem('pcwr-debug') === '1';
    } catch {
      return false;
    }
  }

  function ns() {
    return window.__pcwrNS || null;
  }

  function buildInfo() {
    const actual = window.BUILD || null;
    const match = !!actual && actual === EXPECTED;
    const relax = debugOn();
    return {
      expected: EXPECTED,
      actual,
      match,
      ok: match || relax,
      relaxed: relax && !match,
    };
  }

  function ready() {
    const N = ns();
    return !!(N && N.Game && N.Adventure && N.STORY);
  }

  function waitReady(timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        if (ready()) return resolve(ns());
        if (Date.now() - t0 > timeoutMs) {
          return reject(new Error('game namespace timeout'));
        }
        setTimeout(tick, 50);
      };
      tick();
    });
  }

  function adv() {
    const N = ns();
    try {
      return N.Adventure.ensure();
    } catch {
      return N?.Game?.S?.adv || null;
    }
  }

  // Game string catalog (zh-Hans etc.). REGION_* is a last-resort key map if _t is missing.
  const REGION_FALLBACK = {
    kanto: '关都',
    johto: '城都',
    hoenn: '丰缘',
    sinnoh: '神奥',
    unova: '合众',
    kalos: '卡洛斯',
    alola: '阿罗拉',
    galar: '伽勒尔',
    hisui: '洗翠',
    paldea: '帕底亚',
  };

  function t(s) {
    if (s == null || s === '') return '';
    const N = ns();
    try {
      if (typeof N._t === 'function') {
        const out = N._t(s);
        if (out != null && out !== '') return String(out);
      }
    } catch {}
    return String(s);
  }

  function regionOfCh(ch) {
    const N = ns();
    try {
      const r = N.STORY.regionOf(ch);
      if (r == null) return null;
      return typeof r === 'string' ? r : r.key || null;
    } catch {
      return null;
    }
  }

  function regionOpen(reg) {
    const N = ns();
    const a = adv();
    const key = typeof reg === 'string' ? reg : reg?.key;
    if (!key) return false;
    try {
      if (a && regionOfCh(a.chapter) === key) return true;
      return !!N.STORY.regionUnlocked(key, a);
    } catch {
      return false;
    }
  }

  function regionName(reg) {
    const key = typeof reg === 'string' ? reg : reg?.key;
    if (!key) return '';
    const N = ns();
    let raw = '';
    try {
      raw = N.STORY.REGIONS?.find((r) => r.key === key)?.name || '';
    } catch {}
    const translated = t(raw || key);
    if (translated && translated !== raw && translated !== key) return translated;
    // _t may return the English label unchanged on some builds; map known keys.
    if (REGION_FALLBACK[key]) return REGION_FALLBACK[key];
    if (REGION_FALLBACK[String(raw).toLowerCase()]) {
      return REGION_FALLBACK[String(raw).toLowerCase()];
    }
    return translated || key;
  }

  function monName(id) {
    const N = ns();
    try {
      if (typeof N.Game.nameOf === 'function') {
        const n = N.Game.nameOf(id);
        if (n) return t(n);
      }
      const d = N.Game.DEX?.[id];
      if (d?.name) return t(typeof d.name === 'string' ? d.name : String(d.name));
      if (N.LANG?.dex?.[id]) return N.LANG.dex[id];
    } catch {}
    return `#${id}`;
  }

  function spriteUrl(id, shiny = false) {
    try {
      const cdn = window.CDN || 'https://pokecatch-online.app/';
      const path = shiny ? `assets/pokemon/shiny/${id}.png` : `assets/pokemon/${id}.png`;
      return cdn + path;
    } catch {
      return '';
    }
  }

  function exposeDebug(extra = {}) {
    if (!debugOn()) return;
    window.__pcwr = {
      version: VERSION,
      build: buildInfo(),
      ready: ready(),
      ns: ns(),
      ...extra,
    };
  }

  PCWR.bridge = {
    VERSION,
    EXPECTED,
    debugOn,
    ns,
    buildInfo,
    ready,
    waitReady,
    adv,
    t,
    regionOfCh,
    regionOpen,
    regionName,
    monName,
    spriteUrl,
    exposeDebug,
  };
})();
