(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const MARK = 'pcwr-shiny-dex';
  const TIP =
    '该种类闪光图鉴已收录。得到过一次就一直算，不要求现在还留着闪光。';
  const SRC_RE =
    /\/pokemon\/(?:art\/)?(?:shiny\/)?(?:still\/)?(\d+)\.(?:png|gif)(?:\?|$)/i;

  let started = false;
  let scheduled = 0;
  let observer = null;

  function liveApi() {
    const N = PCWR.bridge?.ns?.() || null;
    if (!N) return null;
    return { Game: N.Game, FORMS: N.FORMS };
  }

  /** Parse a species id out of a game sprite / art URL. */
  function speciesIdFromSrc(src) {
    const m = SRC_RE.exec(String(src || ''));
    if (!m) return null;
    const id = Number(m[1]);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  function dexShiny(dex, id) {
    return !!(dex && dex[id] && dex[id].shiny);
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
      } catch {
        /* fall through to dex */
      }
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
    return null;
  }

  /**
   * true = ever registered a shiny of this species.
   * false = known not registered.
   * null = cannot tell; caller must not draw a mark.
   * seenShiny alone is not collection.
   */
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

  /** Family / evolution tile id. data-evo is the game's own species key. */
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
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'class', 'data-evo'],
    });
    schedule();
  }

  PCWR.shinyDexBadge = {
    start,
    syncAll,
    syncCard,
    speciesIdFromSrc,
    shinyCollected,
    cardSpeciesId,
    tileSpeciesId,
    isTargetCard,
  };
})();
