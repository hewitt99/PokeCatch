// ==UserScript==
// @name         PokeCatch 闪光图鉴标记
// @namespace    https://github.com/hewitt99/PokeCatch
// @version      1.0.0
// @description  打开精灵详情卡时，已收录闪光的家族小卡显示金色精灵球。只读，适配手机 Via / 油猴。
// @author       hewitt99
// @license      MIT
// @match        https://pokecatch-online.app/*
// @match        https://*.pokecatch-online.pages.dev/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const MARK = 'pcwr-shiny-dex';
  const STYLE_ID = 'pcwr-shiny-dex-style';
  const SAVE_KEY = 'gachamon-save-v1';
  const TIP = '该种类闪光图鉴已收录。得到过一次就一直算，不要求现在还留着闪光。';
  const SRC_RE =
    /\/pokemon\/(?:art\/)?(?:shiny\/)?(?:still\/)?(\d+)\.(?:png|gif)(?:\?|$)/i;
  /** [formId, baseId, tag] — used when Via injects after the game namespace freezes. */
  const FORM_ROWS = [[35101,351,""],[35102,351,""],[35103,351,""],[38601,386,""],[38602,386,""],[38603,386,""],[41201,412,""],[41202,412,""],[41301,413,""],[41302,413,""],[42201,422,""],[42301,423,""],[47901,479,""],[47902,479,""],[47903,479,""],[47904,479,""],[47905,479,""],[48701,487,""],[49201,492,""],[49301,493,""],[49302,493,""],[49303,493,""],[49304,493,""],[49305,493,""],[49306,493,""],[49307,493,""],[49308,493,""],[49309,493,""],[49310,493,""],[49311,493,""],[49312,493,""],[49313,493,""],[49314,493,""],[49315,493,""],[49316,493,""],[49317,493,""],[64601,646,""],[64602,646,""],[64101,641,""],[64201,642,""],[64501,645,""],[64801,648,""],[58501,585,""],[58601,586,""],[58502,585,""],[58602,586,""],[58503,585,""],[58603,586,""],[64901,649,""],[64902,649,""],[64903,649,""],[64904,649,""],[72001,720,""],[52101,521,""],[59201,592,""],[59301,593,""],[66801,668,""],[67801,678,""],[66901,669,""],[67001,670,""],[67101,671,""],[66902,669,""],[67002,670,""],[67102,671,""],[66903,669,""],[67003,670,""],[67103,671,""],[66904,669,""],[67004,670,""],[67104,671,""],[71001,710,""],[71101,711,""],[71002,710,""],[71102,711,""],[71003,710,""],[71103,711,""],[66601,666,""],[66602,666,""],[66603,666,""],[66604,666,""],[66605,666,""],[66606,666,""],[66607,666,""],[66608,666,""],[66609,666,""],[66610,666,""],[66611,666,""],[66612,666,""],[66613,666,""],[66614,666,""],[66615,666,""],[66616,666,""],[66617,666,""],[66618,666,""],[66619,666,""],[67601,676,""],[67602,676,""],[67603,676,""],[67604,676,""],[67605,676,""],[67606,676,""],[67607,676,""],[67608,676,""],[67609,676,""],[17201,172,""],[42101,421,""],[55001,550,""],[55501,555,""],[68101,681,""],[70031,3,"M"],[70061,6,"MX"],[70062,6,"MY"],[70091,9,"M"],[70151,15,"M"],[70181,18,"M"],[70651,65,"M"],[70801,80,"M"],[70941,94,"M"],[71151,115,"M"],[71271,127,"M"],[71301,130,"M"],[71421,142,"M"],[71501,150,"MX"],[71502,150,"MY"],[71811,181,"M"],[72081,208,"M"],[72121,212,"M"],[72141,214,"M"],[72291,229,"M"],[72481,248,"M"],[72541,254,"M"],[72571,257,"M"],[72601,260,"M"],[72821,282,"M"],[73021,302,"M"],[73031,303,"M"],[73061,306,"M"],[73081,308,"M"],[73101,310,"M"],[73191,319,"M"],[73231,323,"M"],[73341,334,"M"],[73541,354,"M"],[73591,359,"M"],[73621,362,"M"],[73731,373,"M"],[73761,376,"M"],[73801,380,"M"],[73811,381,"M"],[73821,382,"P"],[73831,383,"P"],[73841,384,"M"],[74281,428,"M"],[74451,445,"M"],[74481,448,"M"],[74601,460,"M"],[74751,475,"M"],[75311,531,"M"],[77191,719,"M"]];

  const FORM_BY_ID = new Map(FORM_ROWS.map(([id, base, tag]) => [id, { id, base, tag }]));
  const FORMS_BY_BASE = new Map();
  for (const [id, base] of FORM_ROWS) {
    if (!FORMS_BY_BASE.has(base)) FORMS_BY_BASE.set(base, []);
    FORMS_BY_BASE.get(base).push(id);
  }

  const page = (() => {
    try {
      return typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    } catch {
      return window;
    }
  })();

  let started = false;
  let scheduled = 0;
  let observer = null;

  function isNamespace(o) {
    return (
      !!o &&
      typeof o === 'object' &&
      'STORY' in o &&
      'Adventure' in o &&
      'Game' in o &&
      'DAYTIME' in o
    );
  }

  function hookNamespace() {
    if (page.__pcwrShinyHooked) return;
    page.__pcwrShinyHooked = true;
    const freeze = page.Object.freeze;
    page.Object.freeze = new Proxy(freeze, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        try {
          if (isNamespace(result)) page.__pcwrShinyNS = result;
        } catch {}
        return result;
      },
    });
  }

  function dexEntry(entry) {
    if (Array.isArray(entry)) {
      const out = {};
      if (entry[0] != null) out.caught = entry[0];
      if (entry[3] != null) out.shiny = entry[3];
      if (entry[4] != null) out.n = entry[4];
      return out;
    }
    return entry;
  }

  function readSave() {
    try {
      const raw = JSON.parse(page.localStorage.getItem(SAVE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return null;
      const dex = raw.dex;
      if (!dex || typeof dex !== 'object') return raw;
      const packed = raw.fmt === 2 && raw.mz && raw.mz.dx === 1;
      if (!packed) return raw;
      const next = {};
      for (const key of Object.keys(dex)) next[key] = dexEntry(dex[key]);
      return { ...raw, dex: next };
    } catch {
      return null;
    }
  }

  function liveApi() {
    const ns = page.__pcwrShinyNS || page.__pcwrNS || null;
    if (ns?.Game?.S) return { Game: ns.Game, FORMS: ns.FORMS };
    const save = readSave();
    if (!save?.dex) return null;
    return {
      Game: { S: save },
      FORMS: {
        LIST: FORM_ROWS.map(([id, base, tag]) => ({ id, base, tag })),
        isMega: (id) => {
          const tag = FORM_BY_ID.get(Number(id))?.tag || '';
          return tag === 'M' || tag === 'MX' || tag === 'MY' || tag === 'P';
        },
        baseOf: (id) => FORM_BY_ID.get(Number(id))?.base ?? null,
      },
    };
  }

  function speciesIdFromSrc(src) {
    const m = SRC_RE.exec(String(src || ''));
    if (!m) return null;
    const id = Number(m[1]);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  function dexShiny(dex, id) {
    if (!dex) return false;
    const entry = dexEntry(dex[id] ?? dex[String(id)]);
    return !!(entry && entry.shiny);
  }

  function fallbackGot(id, api) {
    const dex = api?.Game?.S?.dex;
    if (!dex) return null;
    if (dexShiny(dex, id)) return true;
    const forms = api?.FORMS?.LIST;
    if (Array.isArray(forms)) {
      for (const form of forms) {
        if (form?.base === id && dexShiny(dex, form.id)) return true;
      }
    } else {
      for (const formId of FORMS_BY_BASE.get(id) || []) {
        if (dexShiny(dex, formId)) return true;
      }
    }
    return false;
  }

  function gotOnce(id, api) {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return null;
    if (!api?.Game?.S) return null;
    if (typeof api.Game.shinyGot === 'function') {
      try {
        return !!api.Game.shinyGot(n);
      } catch {}
    }
    return fallbackGot(n, api);
  }

  function megaBase(id, api) {
    try {
      if (api?.FORMS?.isMega?.(id)) {
        const base = Number(api.FORMS.baseOf?.(id));
        if (Number.isInteger(base) && base > 0) return base;
      }
    } catch {}
    const tag = FORM_BY_ID.get(Number(id))?.tag || '';
    if (tag === 'M' || tag === 'MX' || tag === 'MY' || tag === 'P') {
      return FORM_BY_ID.get(Number(id)).base;
    }
    return null;
  }

  function shinyCollected(id, api = liveApi()) {
    const self = gotOnce(id, api);
    if (self === true) return true;
    const base = megaBase(id, api);
    if (base && base !== Number(id)) {
      const baseGot = gotOnce(base, api);
      if (baseGot === true) return true;
      if (self == null && baseGot == null) return null;
      if (self == null) return baseGot;
    }
    return self;
  }

  function isTargetCard(card) {
    if (!card?.classList?.contains('dexcard') || !card.classList.contains('v2')) {
      return false;
    }
    if (card.classList.contains('ug-gemcard')) return false;
    if (card.classList.contains('mon-card')) return true;
    const hero = card.querySelector('.dc-hero');
    if (!hero) return false;
    return (
      hero.classList.contains('caught') ||
      hero.classList.contains('not-caught') ||
      hero.classList.contains('unknown')
    );
  }

  function cardSpeciesId(card) {
    if (!card) return null;
    const imgs = card.querySelectorAll('.dc-hero img');
    for (const img of imgs) {
      const id = speciesIdFromSrc(img.getAttribute('src') || img.src);
      if (id) return id;
    }
    return null;
  }

  function tileSpeciesId(tile) {
    if (!tile) return null;
    const raw = tile.dataset?.evo ?? tile.getAttribute?.('data-evo');
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
    const img = tile.querySelector?.('img');
    return speciesIdFromSrc(img?.getAttribute?.('src') || img?.src);
  }

  function familyTiles(card) {
    return [...(card.querySelectorAll?.('.evo-chain .evo[data-evo]') || [])];
  }

  function ballHtml() {
    return (
      '<svg viewBox="0 0 32 32" width="14" height="14" aria-hidden="true">' +
      '<circle cx="16" cy="16" r="14.2" fill="#1a1408"/>' +
      '<path fill="#f6c445" d="M3.2 16A12.8 12.8 0 0 1 28.8 16H3.2z"/>' +
      '<path fill="#fff6d8" d="M3.2 16A12.8 12.8 0 0 0 28.8 16H3.2z"/>' +
      '<rect x="3.2" y="14.1" width="25.6" height="3.8" fill="#1a1408"/>' +
      '<circle cx="16" cy="16" r="4.4" fill="#1a1408"/>' +
      '<circle cx="16" cy="16" r="2.5" fill="#ffe08a"/>' +
      '</svg>'
    );
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.dexcard.v2 .evo-chain .evo,
.dexcard.v2 .dc-hero { position: relative; }
.${MARK} {
  box-sizing: border-box;
  position: absolute;
  top: 2px;
  left: 2px;
  z-index: 3;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  margin: 0;
  padding: 0;
  border-radius: 50%;
  border: 1px solid #c8961a;
  background: #2a2108;
  box-shadow: 0 0 0 1px rgba(26, 20, 8, 0.55), 0 0 6px rgba(246, 196, 69, 0.35);
  line-height: 0;
  pointer-events: none;
}
.${MARK} svg { display: block; width: 12px; height: 12px; }
.dexcard.v2 .dc-hero > .${MARK} {
  top: 6px;
  left: 6px;
  width: 22px;
  height: 22px;
}
.dexcard.v2 .dc-hero > .${MARK} svg { width: 16px; height: 16px; }
.dexcard.v2 .evo-chain .evo.egg > .${MARK} { left: 22px; }
`;
    (document.head || document.documentElement).appendChild(style);
  }

  function directMark(host) {
    if (!host?.children) return null;
    for (const child of host.children) {
      if (child.classList?.contains(MARK)) return child;
    }
    return null;
  }

  function ensureMark(host, id) {
    let mark = directMark(host);
    if (!mark) {
      mark = document.createElement('span');
      mark.className = MARK;
      mark.setAttribute('role', 'img');
      mark.innerHTML = ballHtml();
      host.insertBefore(mark, host.firstChild);
    }
    mark.title = TIP;
    mark.setAttribute('aria-label', TIP);
    mark.dataset.id = String(id);
    return mark;
  }

  function clearMarks(root) {
    root.querySelectorAll?.('.' + MARK).forEach((el) => el.remove());
  }

  function syncHost(host, id, api) {
    const collected = id != null ? shinyCollected(id, api) : null;
    if (collected !== true) {
      directMark(host)?.remove();
      return;
    }
    ensureMark(host, id);
  }

  function syncCard(card, api = liveApi()) {
    if (!isTargetCard(card)) {
      clearMarks(card);
      return;
    }
    const tiles = familyTiles(card);
    const tileSet = new Set(tiles);
    for (const mark of [...card.querySelectorAll('.' + MARK)]) {
      const host = mark.parentElement;
      const onTile = host && tileSet.has(host);
      const onHero = !tiles.length && host?.classList?.contains('dc-hero');
      if (!onTile && !onHero) mark.remove();
    }
    if (tiles.length) {
      for (const tile of tiles) syncHost(tile, tileSpeciesId(tile), api);
      return;
    }
    const hero = card.querySelector('.dc-hero');
    if (hero) syncHost(hero, cardSpeciesId(card), api);
  }

  function syncAll(root = document) {
    ensureStyle();
    const api = liveApi();
    const cards = root.querySelectorAll?.('.dexcard.v2') || [];
    for (const card of cards) syncCard(card, api);
  }

  function schedule() {
    if (scheduled) return;
    scheduled = requestAnimationFrame(() => {
      scheduled = 0;
      try {
        syncAll();
      } catch {}
    });
  }

  function start() {
    if (started) {
      schedule();
      return;
    }
    started = true;
    observer = new MutationObserver(schedule);
    const root = document.documentElement || document;
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'class', 'data-evo'],
    });
    schedule();
  }

  hookNamespace();
  page.__pcwrShinyDex = {
    start,
    syncAll,
    shinyCollected,
    speciesIdFromSrc,
    liveApi,
  };

  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
  document.addEventListener('DOMContentLoaded', schedule, { once: true });
  page.addEventListener('load', schedule, { once: true });
})();
