(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const PANEL_GEO_KEY = 'pcwr-panel-geo';
  /**
   * Fixed panel size (no user resize). Sized/placed like the wide reference
   * helper (~86vw × ~85vh, top-centered), not the old bottom-right 480×800.
   */
  const PANEL_WIDTH = 1100;
  const PANEL_HEIGHT = 720;
  const FAB_GEO_KEY = 'pcwr-fab-geo';
  const UI_PREF_KEY = 'pcwr-ui-pref';
  const PREDICT_TABS = new Set(['shiny', 'stones', 'dex']);
  const TABS = new Set([
    'zone',
    'league',
    'event',
    'train',
    'beatable',
    'shiny',
    'stones',
    'dex',
  ]);
  /** Tabs shown in the panel; others stay in DOM but `hidden`. */
  const VISIBLE_TABS = new Set(['beatable', 'event', 'shiny', 'dex']);
  const BEATABLE_FILTERS = [
    { id: 'ready', label: '可扫' },
    { id: 'gap', label: '缺员' },
    { id: 'empty', label: '无队' },
    { id: 'all', label: '全部' },
  ];
  const BEATABLE_FILTER_IDS = new Set(BEATABLE_FILTERS.map((f) => f.id));

  /** Inline pixel pokéball (matches extension brand); no img/CSP dependency. */
  function fabIconHtml() {
    return (
      '<i class="pcwr-fab-glow" aria-hidden="true"></i>' +
      '<svg class="pcwr-fab-ic" viewBox="0 0 16 16" width="24" height="24" aria-hidden="true" shape-rendering="crispEdges">' +
      '<path fill="#1b1b22" d="M5 2h6v1h1v1h1v1h1v6h-1v1h-1v1h-1v1H5v-1H4v-1H3v-1H2V5h1V4h1V3h1z"/>' +
      '<path fill="#f6c445" d="M5 3h6v1h1v1h1v2H3V5h1V4h1z"/>' +
      '<path fill="#f4f5f8" d="M3 9h10v2h-1v1h-1v1H5v-1H4v-1H3z"/>' +
      '<path fill="#1b1b22" d="M3 7h10v2H3z"/>' +
      '<path fill="#f6c445" d="M7 7h2v2H7z"/>' +
      '<path fill="#1b1b22" d="M7 8h2v1H7z" fill-opacity=".35"/>' +
      '</svg>'
    );
  }

  const SHINY_NEON_THRESHOLD = 500;

  /** @returns {'berry'|'natural'|null} berry wins when both are under threshold. */
  function shinyNeonMode() {
    try {
      if (!PCWR.bridge?.ready?.()) return null;
      const res = PCWR.predictShiny?.predictShiny?.();
      if (!res || res.status !== 'ready') return null;
      const berry = res.nextBerryOnly?.remaining;
      const nat = res.nextNatural?.remaining;
      if (berry != null && berry < SHINY_NEON_THRESHOLD) return 'berry';
      if (nat != null && nat < SHINY_NEON_THRESHOLD) return 'natural';
      return null;
    } catch {
      return null;
    }
  }

  function ensureFabGlow(fab) {
    if (!fab || fab.querySelector('.pcwr-fab-glow')) return;
    const g = document.createElement('i');
    g.className = 'pcwr-fab-glow';
    g.setAttribute('aria-hidden', 'true');
    fab.prepend(g);
  }

  /** Neon breathe on topbar fab when next shiny is within 500 battles. */
  function syncFabShinyNeon(fab = document.getElementById('pcwr-fab')) {
    if (!fab) return;
    ensureFabGlow(fab);
    const mode = shinyNeonMode();
    fab.classList.toggle('pcwr-neon-berry', mode === 'berry');
    fab.classList.toggle('pcwr-neon-natural', mode === 'natural');
    const ver = PCWR.VERSION || '';
    let title = `PokeCatch 助手 ${ver}`.trim();
    if (mode === 'berry') {
      title += ' · 星桃专属闪光临近（需吃星桃）';
    } else if (mode === 'natural') {
      title += ' · 自然闪光临近';
    }
    fab.title = title;
    fab.setAttribute('aria-label', title);
  }
  const EVENT_FILTERS = [
    { id: 'all', label: '全部' },
    { id: 'open', label: '开放中' },
    { id: 'done', label: '已捕获' },
    { id: 'candy', label: '糖果' },
    { id: 'underground', label: '地下' },
    { id: 'wb', label: '世界首领' },
    { id: 'raid', label: '团体战' },
    { id: 'legmega', label: '传说超级团体战' },
    { id: 'mega', label: '超级团体战' },
  ];
  const EVENT_FILTER_IDS = new Set(EVENT_FILTERS.map((f) => f.id));

  const state = {
    open: false,
    tab: 'beatable', // zone | league | event | train | beatable | shiny | stones | dex
    /** Snapshot of Game.S.team for 练级 tab */
    trainParty: null,
    trainResult: null,
    /** Live-save «可打过» catalog filter + last scan payload */
    beatableFilter: 'ready',
    beatableLevelUp: false,
    beatableRankUp: false,
    beatableResult: null,
    /** { fp, at } for persisted 练级 plan */
    trainCacheMeta: null,
    results: {},
    /** Per-fight cache meta: { chance?, best?, target? } -> { fp, at } */
    cacheMeta: {},
    progress: null,
    /** Activity tab secondary filter pill */
    eventFilter: 'all',
    /** Per-fight result pane: now | avail | owned | target */
    panes: {},
    /** Per-fight target lane id when pane=target */
    targetLane: {},
    /** Per-fight banned species ids for recommend re-run */
    excludeByFight: {},
    /** Expanded region keys on 收集 tab */
    dexOpen: {},
    /** 超级石子页：field | raid */
    stonePane: 'field',
    help: false,
  };

  let raidSyncing = false;
  let candySyncing = false;
  let legMegaSyncing = false;
  let cacheHydrated = false;

  function awayTip(where) {
    if (where === 'daycare') return '培育屋（可召回）';
    if (where === 'under') return '地下通道（等探险回来）';
    if (where === 'trade') return '交换中';
    return '';
  }

  function awayTag(where) {
    if (where === 'daycare') return '育';
    if (where === 'under') return '矿';
    if (where === 'trade') return '换';
    return '外';
  }

  function ensureCacheHydrated() {
    if (cacheHydrated || !PCWR.cache?.loadAll) return;
    cacheHydrated = true;
    try {
      const { results, meta } = PCWR.cache.loadAll((k) =>
        PCWR.fights.findFight(k),
      );
      state.results = { ...results, ...state.results };
      state.cacheMeta = { ...meta, ...state.cacheMeta };
      for (const [key, row] of Object.entries(state.results)) {
        const recEx = row.recommend?.exclude || row.recommend?.excludeIds;
        if (
          recEx &&
          !Object.prototype.hasOwnProperty.call(state.excludeByFight, key)
        ) {
          state.excludeByFight[key] = PCWR.wasmAdapter
            ? PCWR.wasmAdapter.normalizeExclude(recEx)
            : [...recEx];
        }
        if (!state.panes[key]) {
          if (row.recommend) state.panes[key] = 'recommend';
          else if (row.target) state.panes[key] = 'target';
          else if (row.dual || (row.available && row.owned)) state.panes[key] = 'avail';
          else state.panes[key] = 'now';
        }
        if (row.target && !state.targetLane[key]) {
          state.targetLane[key] =
            pickDefaultTargetLane(row.target?.lanes) || undefined;
        }
      }
      if (state.trainResult == null && PCWR.cache.loadTrain) {
        const hit = PCWR.cache.loadTrain();
        if (hit?.payload) {
          state.trainResult = hit.payload;
          state.trainCacheMeta = { fp: hit.fp, at: hit.at };
          if (!state.trainParty && hit.payload.party?.uids) {
            state.trainParty = {
              uids: [...hit.payload.party.uids],
              at: hit.payload.party.at || hit.at,
            };
          }
        }
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  /** Drop in-memory kinds whose fingerprint no longer matches (target survives bag changes). */
  function syncCacheValidity() {
    ensureCacheHydrated();
    if (!PCWR.cache?.fingerprint || !PCWR.bridge.ready()) return;
    for (const key of Object.keys(state.cacheMeta)) {
      const fight = PCWR.fights.findFight(key);
      if (!fight) continue;
      const meta = state.cacheMeta[key];
      if (!meta) continue;
      for (const kind of ['chance', 'best', 'target', 'recommend']) {
        if (!meta[kind]?.fp) continue;
        const live = PCWR.cache.fingerprint(
          kind,
          fight,
          kind === 'recommend'
            ? {
                exclude:
                  state.excludeByFight[key] ||
                  state.results[key]?.recommend?.exclude ||
                  state.results[key]?.recommend?.excludeIds,
              }
            : {},
        );
        if (!live || meta[kind].fp === live) continue;
        delete meta[kind];
        if (kind === 'target') {
          if (state.results[key]) delete state.results[key].target;
        } else if (kind === 'recommend') {
          if (state.results[key]) delete state.results[key].recommend;
        } else {
          const target = state.results[key]?.target;
          const recommend = state.results[key]?.recommend;
          const other = kind === 'best' ? 'chance' : 'best';
          const otherHit =
            meta[other] && PCWR.cache.get(key, other)?.fp === meta[other].fp
              ? PCWR.cache.get(key, other)
              : null;
          if (otherHit) {
            state.results[key] = { ...otherHit.payload, target, recommend };
          } else if (target || recommend) {
            state.results[key] = {
              ...(target ? { target } : {}),
              ...(recommend ? { recommend } : {}),
            };
          } else {
            delete state.results[key];
          }
        }
      }
      if (meta && !meta.chance && !meta.best && !meta.target && !meta.recommend) {
        delete state.cacheMeta[key];
      }
      if (state.results[key] && !Object.keys(state.results[key]).length) {
        delete state.results[key];
      }
    }
    syncTrainCacheValidity();
  }

  function syncTrainCacheValidity() {
    if (!PCWR.cache?.fpTrain || !PCWR.bridge.ready()) return;
    if (!state.trainResult && !state.trainCacheMeta) {
      state.trainStale = false;
      return;
    }
    const live = PCWR.cache.fpTrain();
    const fp = state.trainCacheMeta?.fp;
    if (!fp || !live || fp === live) {
      state.trainStale = false;
      return;
    }
    // Keep the last plan on screen; XP ticks used to wipe it every few seconds.
    state.trainStale = true;
  }

  function sanitizeTrainPayload(res) {
    if (!res || res.failed) return res;
    try {
      const copy = JSON.parse(
        JSON.stringify(res, (key, val) => {
          if (key === 'gym' || key === 'boss') return undefined;
          if (key === 'mons' && Array.isArray(val)) return undefined;
          return val;
        }),
      );
      if (copy.party) {
        copy.party = {
          uids: [...(copy.party.uids || [])],
          at: copy.party.at || Date.now(),
        };
      }
      if (copy.chapter?.fight) {
        const f = copy.chapter.fight;
        copy.chapter.fight = {
          kind: f.kind,
          key: f.key,
          ch: f.ch,
          reg: f.reg,
          cap: f.cap,
          here: f.here,
          next: f.next,
          replay: f.replay,
        };
      }
      return copy;
    } catch {
      return null;
    }
  }

  function setCacheMeta(key, kind, fp, at) {
    if (!state.cacheMeta[key]) state.cacheMeta[key] = {};
    state.cacheMeta[key][kind] = { fp, at: at || Date.now() };
  }

  function cacheNoteHtml(key) {
    // Age is shown on the fight card header; keep body free of a thick note.
    void key;
    return '';
  }

  function applyCachedPayload(key, kind, hit) {
    const prev = state.results[key] || {};
    if (kind === 'target') {
      state.results[key] = { ...prev, target: hit.payload };
      state.panes[key] = 'target';
      state.targetLane[key] =
        pickDefaultTargetLane(hit.payload?.lanes) || state.targetLane[key];
    } else if (kind === 'recommend') {
      state.results[key] = { ...prev, recommend: hit.payload };
      state.panes[key] = 'recommend';
    } else {
      state.results[key] = {
        ...hit.payload,
        target: prev.target,
        recommend: prev.recommend,
      };
      if (kind === 'best') {
        const res = hit.payload;
        state.panes[key] =
          res.ownedDiffers && !res.sameAvail
            ? 'avail'
            : res.ownedDiffers
              ? 'owned'
              : res.sameAvail
                ? 'now'
                : 'avail';
      } else {
        state.panes[key] = 'now';
      }
    }
    setCacheMeta(key, kind, hit.fp, hit.at);
  }

  function progText(p) {
    const runs = Math.max(0, +p?.runs || 0);
    const total = Math.max(runs, +p?.total || 0);
    const label = p?.label ? `${p.label} ` : '';
    return total ? `${label}模拟中 ${runs}/${total}` : '模拟中…';
  }

  function fmtClock(ms) {
    const s = Math.max(0, Math.round((+ms || 0) / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m >= 60) {
      const h = Math.floor(m / 60);
      return `${h} 小时 ${m % 60} 分`;
    }
    if (m > 0) return r ? `${m} 分 ${r} 秒` : `${m} 分`;
    return `${s} 秒`;
  }

  function trainProgHtml(p) {
    const total = Math.max(0, +p?.total || 0);
    const step = Math.max(0, +p?.step || +p?.runs || 0);
    const pct = total
      ? Math.min(99, Math.round((step / total) * 100))
      : Math.min(99, +p?.pct || 0);
    const placeN = Math.max(0, +p?.placeN || 0);
    const placeI = Math.max(0, +p?.placeI || 0);
    const place = p?.place || '';
    const phase = p?.phase || '比较中';
    const k = +p?.k || 0;
    const maxK = +p?.maxK || 0;
    const mapLine =
      placeI > 0 && placeN
        ? `第 ${placeI}/${placeN} 张`
        : placeN
          ? `共 ${placeN} 张图`
          : '';
    const kLine =
      k > 0 && maxK > 0 ? `带 ${k}/${maxK} 只` : k > 0 ? `带 ${k} 只` : '';
    const eta =
      p?.etaMs > 800
        ? `大约还要 ${fmtClock(p.etaMs)}`
        : step <= 0
          ? '先跑完第一档再估剩余时间'
          : '正在估剩余时间';
    const used = p?.elapsed > 400 ? `已用 ${fmtClock(p.elapsed)}` : '';
    return `<div class="pcwr-train-prog" data-prog="__train__">
      <div class="pcwr-train-prog-h">全图比较 · 不限时</div>
      <div class="pcwr-train-prog-now">${esc(
        [mapLine, place].filter(Boolean).join(' · ') || '准备全图比较',
      )}</div>
      <div class="pcwr-train-prog-meta">${esc(
        [phase, kLine, total ? `档位 ${step}/${total}` : '']
          .filter(Boolean)
          .join(' · '),
      )}</div>
      <div class="pcwr-train-prog-eta">${esc(
        [used, eta].filter(Boolean).join(' · '),
      )}</div>
      <div class="pcwr-train-prog-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
        <i style="width:${pct}%"></i>
      </div>
      <div class="pcwr-train-prog-foot">进度 ${pct}% · 可点停止</div>
    </div>`;
  }

  function updateProgressRow() {
    const p = state.progress;
    if (!p?.key) return;
    const el = document.querySelector(`[data-prog="${CSS.escape(p.key)}"]`);
    if (p.key === '__train__') {
      const host =
        el || document.querySelector('.pcwr-train [data-prog="__train__"]');
      if (host) {
        const wrap = document.createElement('div');
        wrap.innerHTML = trainProgHtml(p);
        host.replaceWith(wrap.firstElementChild);
      }
      const train = document.querySelector('.pcwr-train-actions');
      if (train) {
        const stopBtn = train.querySelector('[data-act="stop"]');
        train.querySelectorAll('button:not([data-act="stop"])').forEach((b) => {
          b.disabled = true;
        });
        if (!stopBtn) {
          train.insertAdjacentHTML(
            'beforeend',
            `<button type="button" data-act="stop">停止</button>`,
          );
        }
      }
      return;
    }
    if (el) el.textContent = progText(p);
    const card = document.querySelector(`.pcwr-fight[data-key="${CSS.escape(p.key)}"]`);
    if (!card) return;
    const stop = card.querySelector('[data-act="stop"]');
    const actions = card.querySelector('.pcwr-actions');
    if (actions && !stop) {
      actions.insertAdjacentHTML(
        'beforeend',
        `<button type="button" data-act="stop">停止</button>`,
      );
    }
    actions?.querySelectorAll('button:not([data-act="stop"])').forEach((b) => {
      b.disabled = true;
    });
  }

  /** When Events tab opens before Cloud raid day is loaded, sync once then re-render. */
  function kickRaidSync() {
    if (raidSyncing || state.tab !== 'event' || !state.open) return;
    if (!PCWR.fights.raidsPending?.()) return;
    raidSyncing = true;
    Promise.resolve(PCWR.fights.syncRaids())
      .catch(() => false)
      .then(() => {
        raidSyncing = false;
        if (state.open && state.tab === 'event') render();
      });
  }

  /** Sync Candy Factory day type (Cloud.candy) when pending. */
  function kickCandySync() {
    if (candySyncing || state.tab !== 'event' || !state.open) return;
    if (!PCWR.fights.candyPending?.()) return;
    candySyncing = true;
    Promise.resolve(PCWR.fights.syncCandy())
      .catch(() => false)
      .then(() => {
        candySyncing = false;
        if (state.open && state.tab === 'event') render();
      });
  }

  /** Sync Tuesday Legendary Mega Raid week boss when pending. */
  function kickLegMegaSync() {
    if (legMegaSyncing || state.tab !== 'event' || !state.open) return;
    if (!PCWR.fights.legMegaPending?.()) return;
    legMegaSyncing = true;
    Promise.resolve(PCWR.fights.syncLegMega())
      .catch(() => false)
      .then(() => {
        legMegaSyncing = false;
        if (state.open && state.tab === 'event') render();
      });
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/"/g, '&quot;');
  }

  /** Usable target lane (has a searchable result, not locked/failed). */
  function targetLaneUsable(l) {
    return !!(l && !l.none && !l.off && !l.failed && !l.shut);
  }

  /**
   * Default target-lane pick: cheapest ≥90% first (easy→ceiling order),
   * else best wins/prog among usable lanes. Avoids sticking on mid=0% for
   * hard Tuesday legmega while ceiling/hard actually has signal.
   */
  function pickDefaultTargetLane(lanes) {
    const list = (lanes || []).filter(Boolean);
    if (!list.length) return null;
    const ok = list.find((l) => l.ok && targetLaneUsable(l));
    if (ok) return ok.lane;
    const pool = list.filter(targetLaneUsable);
    const cands = (pool.length ? pool : list).map((l, i) => ({ l, i }));
    cands.sort((a, b) => {
      const wa = +(a.l.team?.wins ?? 0);
      const wb = +(b.l.team?.wins ?? 0);
      if (wb !== wa) return wb - wa;
      const pa = +(a.l.team?.prog ?? 0);
      const pb = +(b.l.team?.prog ?? 0);
      if (pb !== pa) return pb - pa;
      return a.i - b.i;
    });
    return cands[0].l.lane;
  }

  function targetLaneChipLabel(l) {
    if (!l) return '';
    const mark = l.ok ? '✓ ' : '';
    const pct = l.team?.pct;
    if (pct != null && l.team?.n) return `${mark}${l.label} ${pct}%`;
    if (l.team?.n != null && l.team?.wins != null) {
      return `${mark}${l.label} ${l.team.wins}/${l.team.n}`;
    }
    return `${mark}${l.label}`;
  }

  /** Long explanatory copy → hover/focus tip; keep decision digits inline. */
  function infoTipHtml(text, ariaLabel = '说明') {
    if (!text) return '';
    return (
      `<span class="pcwr-tip-wrap">` +
      `<button type="button" class="pcwr-tip-btn" data-act="info-tip" aria-expanded="false" aria-label="${esc(
        ariaLabel,
      )}">?</button>` +
      `<span class="pcwr-tip" role="tooltip">${esc(text)}</span>` +
      `</span>`
    );
  }

  function predictTabHtml(tab) {
    return PCWR.uiPredict.tabHtml(tab, { esc, state, infoTipHtml });
  }

  function helpHtml() {
    return PCWR.uiPredict.helpHtml({ esc, state, infoTipHtml });
  }

  function loadJson(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      return null;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }

  function loadPanelGeo() {
    return loadJson(PANEL_GEO_KEY);
  }

  function savePanelGeo(panel) {
    const r = panel.getBoundingClientRect();
    saveJson(PANEL_GEO_KEY, {
      left: r.left,
      top: r.top,
      width: PANEL_WIDTH,
      height: PANEL_HEIGHT,
    });
  }

  function applyPanelGeo(panel) {
    const geo = loadPanelGeo();
    const maxW = Math.max(360, window.innerWidth - 48);
    const maxH = Math.max(420, window.innerHeight - 72);
    const w = Math.min(maxW, PANEL_WIDTH);
    const h = Math.min(maxH, PANEL_HEIGHT);
    panel.style.width = `${w}px`;
    panel.style.height = `${h}px`;
    // Prefer saved drag position; else top-center like the reference helper.
    // Drop stale geo from the old 480×800 bottom-right panel.
    let left;
    let top;
    const geoOk =
      geo &&
      Number.isFinite(geo.left) &&
      Number.isFinite(geo.top) &&
      (geo.width == null || Math.abs(+geo.width - PANEL_WIDTH) <= 80);
    if (geoOk) {
      left = geo.left;
      top = geo.top;
    } else {
      left = Math.round((window.innerWidth - w) / 2);
      top = 48;
    }
    panel.style.left = `${Math.max(8, Math.min(left, window.innerWidth - w - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(top, window.innerHeight - h - 8))}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function loadFabGeo() {
    return loadJson(FAB_GEO_KEY);
  }

  function saveFabGeo(fab) {
    if (fab?.classList?.contains('pcwr-docked')) return;
    const r = fab.getBoundingClientRect();
    saveJson(FAB_GEO_KEY, { left: r.left, top: r.top });
  }

  function clampFabPos(left, top, size = 40) {
    const maxL = Math.max(8, window.innerWidth - size - 8);
    const maxT = Math.max(8, window.innerHeight - size - 8);
    return {
      left: Math.max(8, Math.min(+left || 8, maxL)),
      top: Math.max(8, Math.min(+top || 8, maxT)),
    };
  }

  function applyFabGeo(fab) {
    if (fab?.classList?.contains('pcwr-docked')) return;
    const geo = loadFabGeo();
    if (!geo || !Number.isFinite(geo.left) || !Number.isFinite(geo.top)) return;
    const pos = clampFabPos(geo.left, geo.top, fab.offsetWidth || 40);
    fab.style.left = `${pos.left}px`;
    fab.style.top = `${pos.top}px`;
    fab.style.right = 'auto';
    fab.style.bottom = 'auto';
  }

  function normalizeVisibleTab() {
    if (!VISIBLE_TABS.has(state.tab)) state.tab = 'beatable';
  }

  /** Place launcher beside game `#support-btn` (or where it would sit). */
  function dockFab(fab) {
    if (!fab) return false;
    const acts = document.querySelector('#topbar .tb-acts');
    if (!acts) return false;
    const support = document.getElementById('support-btn');
    const online = document.getElementById('tb-online');
    const save = document.getElementById('save-btn');

    fab.classList.add('tb-don', 'pcwr-docked');
    fab.classList.remove('dragging');
    fab.style.cssText = '';
    fab.title = `PokeCatch 助手 ${PCWR.VERSION || ''}`.trim();
    fab.setAttribute('aria-label', fab.title);
    if (!fab.querySelector('svg.pcwr-fab-ic')) {
      fab.innerHTML = fabIconHtml();
    } else {
      ensureFabGlow(fab);
    }

    let anchor = null;
    if (support && support.parentElement === acts) anchor = support;
    else if (online && online.parentElement === acts) anchor = online;
    if (anchor) {
      if (fab.previousElementSibling !== anchor) anchor.after(fab);
    } else if (save && save.parentElement === acts) {
      if (fab.nextElementSibling !== save) acts.insertBefore(fab, save);
    } else if (fab.parentElement !== acts) {
      acts.appendChild(fab);
    }
    return true;
  }

  function ensureFabDocked(fab) {
    if (dockFab(fab)) return;
    applyFabGeo(fab);
  }

  function watchFabDock(fab) {
    if (fab._pcwrDockWatch) return;
    fab._pcwrDockWatch = true;
    let scheduled = 0;
    const tryDock = () => ensureFabDocked(fab);
    const schedule = () => {
      if (scheduled) return;
      scheduled = window.requestAnimationFrame(() => {
        scheduled = 0;
        tryDock();
      });
    };
    const obs = new MutationObserver(schedule);
    const bindTopbar = () => {
      const topbar = document.getElementById('topbar');
      if (!topbar || fab._pcwrTopbarObs) return !!topbar;
      fab._pcwrTopbarObs = true;
      obs.observe(topbar, { childList: true, subtree: true });
      return true;
    };
    if (!bindTopbar()) {
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
    window.addEventListener('resize', schedule);
    // Topbar / #support-btn appear after cloud refresh.
    let n = 0;
    const tick = window.setInterval(() => {
      tryDock();
      if (bindTopbar()) {
        // Narrow observer once topbar exists.
        if (!fab._pcwrTopbarObsNarrowed) {
          fab._pcwrTopbarObsNarrowed = true;
          obs.disconnect();
          obs.observe(document.getElementById('topbar'), {
            childList: true,
            subtree: true,
          });
        }
      }
      if (++n > 60) window.clearInterval(tick);
    }, 500);
  }

  function loadUiPref() {
    const pref = loadJson(UI_PREF_KEY);
    if (pref?.tab && TABS.has(pref.tab)) state.tab = pref.tab;
    normalizeVisibleTab();
    if (pref?.eventFilter && EVENT_FILTER_IDS.has(pref.eventFilter)) {
      state.eventFilter = pref.eventFilter;
    }
    if (pref?.beatableFilter && BEATABLE_FILTER_IDS.has(pref.beatableFilter)) {
      state.beatableFilter = pref.beatableFilter;
    }
    if (typeof pref?.beatableLevelUp === 'boolean') state.beatableLevelUp = pref.beatableLevelUp;
    if (typeof pref?.beatableRankUp === 'boolean') state.beatableRankUp = pref.beatableRankUp;
  }

  function saveUiPref() {
    saveJson(UI_PREF_KEY, {
      tab: state.tab,
      eventFilter: state.eventFilter || 'all',
      beatableFilter: state.beatableFilter || 'ready',
      beatableLevelUp: !!state.beatableLevelUp,
      beatableRankUp: !!state.beatableRankUp,
    });
  }

  function isEventOpen(f) {
    if (!f || f.locked || f.off) return false;
    if (f.kind === 'raid' && f.done) return false;
    if (f.kind === 'candy' && f.done) return false;
    if (f.kind === 'legmega' && f.done) return false;
    return true;
  }

  function eventFilterMatch(f, filter) {
    const id = filter || 'all';
    if (id === 'all') return true;
    if (id === 'open') return isEventOpen(f);
    if (id === 'done') return f.kind === 'raid' && !!f.done;
    if (id === 'candy') return f.kind === 'candy';
    if (id === 'underground') return f.kind === 'underground';
    if (id === 'wb') return f.kind === 'wb';
    if (id === 'raid') return f.kind === 'raid';
    if (id === 'legmega') return f.kind === 'legmega';
    if (id === 'mega') return f.kind === 'mega';
    return true;
  }

  function eventFilterCounts(fights) {
    const counts = { all: fights.length };
    for (const f of EVENT_FILTERS) {
      if (f.id === 'all') continue;
      counts[f.id] = fights.filter((x) => eventFilterMatch(x, f.id)).length;
    }
    return counts;
  }

  function candyTypeDayHint(fights) {
    const candy = (fights || []).find((f) => f?.kind === 'candy' && f.typeDay);
    return candy?.typeDay || '';
  }

  function eventPillsHtml(fights) {
    const counts = eventFilterCounts(fights);
    const cur = EVENT_FILTER_IDS.has(state.eventFilter)
      ? state.eventFilter
      : 'all';
    if (cur !== 'all' && !(counts[cur] > 0)) state.eventFilter = 'all';
    const active = state.eventFilter || 'all';
    const candyDay = candyTypeDayHint(fights);
    const chip = PCWR.components?.chipHtml;
    let html = `<pcwr-pill-bar aria-label="活动筛选">`;
    for (const f of EVENT_FILTERS) {
      const n = counts[f.id] || 0;
      if (f.id !== 'all' && n === 0) continue;
      const label =
        f.id === 'candy' && candyDay ? `糖果·${candyDay}` : f.label;
      const text = f.id === 'all' ? label : `${label} ${n}`;
      html += chip
        ? chip({
            label: text,
            on: f.id === active,
            role: 'tab',
            dataset: { 'event-filter': f.id },
          })
        : `<button type="button" data-event-filter="${esc(f.id)}" class="${
            f.id === active ? 'on' : ''
          }" role="tab" aria-selected="${f.id === active ? 'true' : 'false'}">${esc(
            text,
          )}</button>`;
    }
    html += `</pcwr-pill-bar>`;
    return html;
  }

  function fightStatusBadge(fight) {
    if (fight.locked) {
      return { text: '未解锁', tone: 'muted' };
    }
    if (fight.kind === 'raid' && fight.done) {
      return { text: '已捕获', tone: 'muted' };
    }
    if (fight.kind === 'candy' && fight.needType) {
      return { text: '请选属性', tone: 'warn' };
    }
    if (fight.kind === 'candy' && fight.done) {
      return { text: '今日已打', tone: 'muted' };
    }
    if (fight.kind === 'legmega' && fight.done) {
      return { text: '已完成', tone: 'muted' };
    }
    if (fight.kind === 'wb' && fight.st?.phase === 'shield') {
      return { text: '护盾', tone: 'warn' };
    }
    if (fight.kind === 'wb' && fight.st?.phase === 'capture') {
      return { text: '捕获', tone: 'warn' };
    }
    if (fight.off) {
      return { text: '不可模拟', tone: 'muted' };
    }
    if (fight.kind === 'legmega' && fight.step === 7) {
      return { text: '捕捉', tone: 'warn' };
    }
    if (fight.kind === 'legmega' && fight.step === 6) {
      return { text: '异色捕捉', tone: 'warn' };
    }
    if (fight.kind === 'legmega' && fight.step >= 1 && fight.step <= 5) {
      return { text: '精英', tone: 'good' };
    }
    if (fight.here) {
      return { text: '进行中', tone: 'good' };
    }
    if (
      fight.kind === 'raid' ||
      fight.kind === 'mega' ||
      fight.kind === 'legmega' ||
      fight.kind === 'wb'
    ) {
      return { text: '可挑战', tone: 'good' };
    }
    return { text: '开放中', tone: 'good' };
  }

  /** Headline metric from cached result for fight card header. */
  function fightHeadlineMetric(fight) {
    const res = state.results[fight.key];
    const meta = state.cacheMeta[fight.key];
    if (!res) {
      return { text: '', age: '' };
    }
    const row =
      res.now ||
      res.best ||
      res.available ||
      (res.depth ? res : null);
    let text = '';
    if (row?.meanFloor != null || row?.depth) {
      text = `期望 ${row.meanFloor ?? '—'}`;
    } else if (row?.dmg != null) {
      text = `${row.dmg}`;
    } else if (row?.pct != null) {
      text = `${row.pct}%`;
    } else if (row?.wins != null && row?.n) {
      text = `${row.wins}/${row.n}`;
    }
    let age = '';
    if (meta?.chance?.at || meta?.best?.at) {
      const at = Math.max(meta.chance?.at || 0, meta.best?.at || 0);
      age = PCWR.cache?.cacheAgeLabel?.(at) || '';
    } else if (meta?.target?.at && !text) {
      age = PCWR.cache?.cacheAgeLabel?.(meta.target.at) || '';
    }
    return { text, age };
  }

  function ensureDom() {
    if (document.getElementById('pcwr-root')) return;
    loadUiPref();
    const root = document.createElement('div');
    root.id = 'pcwr-root';
    const ver = PCWR.VERSION || '';
    const tab = (id, label) =>
      PCWR.components?.chipHtml
        ? PCWR.components.chipHtml({
            label,
            role: 'tab',
            dataset: { tab: id },
          })
        : `<button type="button" data-tab="${id}">${label}</button>`;
    root.innerHTML = `
      <pcwr-panel id="pcwr-panel" aria-label="PokeCatch 助手 ${ver}">
        <div class="pcwr-head">
          <b>PokeCatch 助手 <span class="pcwr-ver">v${ver}</span></b>
          <div class="pcwr-head-acts">
            <div class="pcwr-build-wrap" hidden>
              <button type="button" data-act="build-notice" class="pcwr-build-btn" aria-expanded="false">!</button>
              <div class="pcwr-build-tip" role="tooltip"></div>
            </div>
            <button type="button" data-act="help" title="说明" class="pcwr-help-btn">?</button>
            <button type="button" data-act="close" title="关闭">×</button>
          </div>
        </div>
        <pcwr-tabs-wrap>
          <pcwr-tab-bar aria-label="战斗与养成" hidden>
            ${tab('zone', '传说')}
            ${tab('league', '联盟')}
            ${tab('event', '活动')}
            ${tab('train', '练级')}
          </pcwr-tab-bar>
          <pcwr-tab-bar primary aria-label="主功能">
            ${tab('beatable', '可打过')}
            ${tab('event', '活动')}
            ${tab('shiny', '闪光')}
            ${tab('stones', '超级石')}
            ${tab('dex', '收集')}
          </pcwr-tab-bar>
        </pcwr-tabs-wrap>
        <div class="pcwr-body" id="pcwr-body"></div>
      </pcwr-panel>
    `;
    // Keep hidden tabs in DOM; mark non-visible chips so they stay out of the way.
    root.querySelectorAll('[data-tab]').forEach((el) => {
      if (!VISIBLE_TABS.has(el.dataset.tab)) el.hidden = true;
    });
    document.documentElement.appendChild(root);

    // Native topbar button (class tb-don) beside 【支持】; brand pokéball icon only.
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.id = 'pcwr-fab';
    fab.className = 'tb-don';
    fab.innerHTML = fabIconHtml();
    fab.title = `PokeCatch 助手 ${ver}`.trim();
    fab.setAttribute('aria-label', fab.title);
    document.documentElement.appendChild(fab);
    ensureFabDocked(fab);
    watchFabDock(fab);
    fab.addEventListener('click', () => {
      state.open = !state.open;
      hideMonPreview();
      render();
    });

    const panel = root.querySelector('#pcwr-panel');
    applyPanelGeo(panel);
    panel.addEventListener('click', onPanelClick);
    panel.addEventListener(
      'pointerover',
      (e) => {
        const mon = e.target.closest('.pcwr-mon');
        if (mon && panel.contains(mon)) showMonPreview(mon);
      },
      true,
    );
    panel.addEventListener(
      'pointerout',
      (e) => {
        const mon = e.target.closest('.pcwr-mon');
        if (!mon) return;
        const to = e.relatedTarget?.closest?.('.pcwr-mon');
        if (to === mon) return;
        hideMonPreview();
      },
      true,
    );
    panel.addEventListener(
      'focusin',
      (e) => {
        const mon = e.target.closest?.('.pcwr-mon');
        if (mon) showMonPreview(mon);
      },
      true,
    );
    panel.addEventListener(
      'focusout',
      (e) => {
        if (!e.relatedTarget?.closest?.('.pcwr-mon')) hideMonPreview();
      },
      true,
    );

    const head = panel.querySelector('.pcwr-head');
    let drag = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      drag = { x: e.clientX - r.left, y: e.clientY - r.top };
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      panel.style.left = `${Math.max(8, e.clientX - drag.x)}px`;
      panel.style.top = `${Math.max(8, e.clientY - drag.y)}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    });
    head.addEventListener('pointerup', () => {
      drag = null;
      savePanelGeo(panel);
    });

    // Click outside panel / fab → close (capture so game UI still receives the click).
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!state.open) return;
        const el = e.target;
        if (
          el?.closest?.('#pcwr-panel') ||
          el?.closest?.('#pcwr-fab') ||
          el?.closest?.('#pcwr-mon-preview') ||
          el?.closest?.('#pcwr-root')
        ) {
          return;
        }
        state.open = false;
        state.help = false;
        hideMonPreview();
        render();
      },
      true,
    );
  }

  function flashCopied(monEl, name) {
    const tip = monEl.dataset.tip || name;
    monEl.dataset.tip = `已复制：${name}`;
    monEl.classList.add('copied');
    showMonPreview(monEl);
    setTimeout(() => {
      monEl.dataset.tip = tip;
      monEl.classList.remove('copied');
      if (document.getElementById('pcwr-mon-preview') && !monEl.matches(':hover')) {
        hideMonPreview();
      } else if (monEl.matches(':hover')) {
        showMonPreview(monEl);
      }
    }, 900);
  }

  async function copyMonName(monEl) {
    const name = monEl?.dataset?.name;
    if (!name) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(name);
      } else {
        const ta = document.createElement('textarea');
        ta.value = name;
        ta.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      flashCopied(monEl, name);
    } catch {
      flashCopied(monEl, name);
    }
  }

  function closeOpenTips(panel, except) {
    panel.querySelectorAll('.pcwr-tip-wrap.open').forEach((w) => {
      if (except && w === except) return;
      w.classList.remove('open');
      w.querySelector('.pcwr-tip-btn')?.setAttribute('aria-expanded', 'false');
    });
  }

  function onPanelClick(e) {
    const panel = e.currentTarget;
    const wrap = panel.querySelector('.pcwr-build-wrap');
    if (wrap && !e.target.closest('.pcwr-build-wrap')) {
      wrap.classList.remove('open');
      wrap.querySelector('.pcwr-build-btn')?.setAttribute('aria-expanded', 'false');
    }
    if (!e.target.closest('.pcwr-tip-wrap')) {
      closeOpenTips(panel);
    }
    const banBtn = e.target.closest('[data-ban-id],[data-ban-clear],[data-ban-rerun]');
    if (banBtn) {
      e.preventDefault();
      const fightKey =
        banBtn.dataset.banKey ||
        banBtn.closest('.pcwr-fight')?.dataset?.key;
      if (banBtn.dataset.banClear != null && fightKey) {
        state.excludeByFight[fightKey] = [];
        render();
        return;
      }
      if (banBtn.dataset.banRerun != null && fightKey) {
        runRecommend(fightKey, true);
        return;
      }
      if (banBtn.dataset.banId != null && fightKey) {
        const id = Math.floor(+banBtn.dataset.banId);
        const shiny = banBtn.dataset.banShiny === '1';
        if (!Number.isSafeInteger(id) || id <= 0) return;
        const list = excludeFor(fightKey);
        const i = list.findIndex((x) => x.id === id && !!x.shiny === shiny);
        if (i >= 0) list.splice(i, 1);
        else if (list.length < 64) list.push({ id, shiny });
        state.excludeByFight[fightKey] = PCWR.wasmAdapter
          ? PCWR.wasmAdapter.normalizeExclude(list)
          : list;
        render();
        return;
      }
    }
    const mon = e.target.closest('.pcwr-mon');
    if (mon?.dataset?.name) {
      e.preventDefault();
      copyMonName(mon);
      return;
    }
    const candyTypeBtn = e.target.closest('[data-candy-type]');
    if (candyTypeBtn) {
      const ty = candyTypeBtn.dataset.candyType || '';
      PCWR.fights.setCandyTypePick?.(ty === 'clear' ? null : ty);
      render();
      return;
    }
    const t = e.target.closest(
      '[data-act],[data-tab],[data-event-filter],[data-beatable-filter],[data-beatable-opt],[data-calc],[data-best],[data-target],[data-recommend],[data-pane],[data-tlane],[data-stone-pane],[data-recalc]',
    );
    if (!t) return;
    if (t.dataset.tab) {
      const next =
        t.dataset.tab === 'fossils' || t.dataset.tab === 'capture'
          ? 'shiny'
          : t.dataset.tab;
      if (!VISIBLE_TABS.has(next)) return;
      state.tab = next;
      state.help = false;
      saveUiPref();
      render();
      return;
    }
    if (t.dataset.beatableFilter) {
      const id = t.dataset.beatableFilter;
      if (BEATABLE_FILTER_IDS.has(id)) {
        state.beatableFilter = id;
        saveUiPref();
        render();
      }
      return;
    }
    if (t.dataset.beatableOpt) {
      if (PCWR.beatable?.busy?.() || t.hasAttribute('disabled')) return;
      if (t.dataset.beatableOpt === 'level') state.beatableLevelUp = !state.beatableLevelUp;
      if (t.dataset.beatableOpt === 'rank') state.beatableRankUp = !state.beatableRankUp;
      state.beatableResult = null;
      saveUiPref();
      render();
      return;
    }
    if (t.dataset.eventFilter) {
      const id = t.dataset.eventFilter;
      if (EVENT_FILTER_IDS.has(id)) {
        state.eventFilter = id;
        saveUiPref();
        render();
      }
      return;
    }
    if (t.dataset.stonePane) {
      state.stonePane =
        t.dataset.stonePane === 'raid' ? 'raid' : 'field';
      render();
      return;
    }
    if (t.dataset.pane) {
      const key = t.closest('.pcwr-fight')?.dataset?.key;
      if (key) {
        state.panes[key] = t.dataset.pane;
        render();
      }
      return;
    }
    if (t.dataset.tlane) {
      const key = t.closest('.pcwr-fight')?.dataset?.key;
      if (key) {
        state.targetLane[key] = t.dataset.tlane;
        state.panes[key] = 'target';
        render();
      }
      return;
    }
    const act = t.dataset.act;
    if (act === 'refresh-train') {
      refreshTrainParty();
      return;
    }
    if (act === 'run-train') {
      runTrain(false);
      return;
    }
    if (act === 'recalc-train') {
      runTrain(true);
      return;
    }
    if (act === 'predict-refresh') {
      PCWR.cache?.clearPredict?.();
      render();
      return;
    }
    if (act === 'beatable-refresh') {
      state.beatableResult = null;
      render();
      return;
    }
    if (act === 'beatable-scan') {
      runBeatableScan();
      return;
    }
    if (act === 'beatable-stop') {
      PCWR.beatable?.stop?.();
      return;
    }
    if (act === 'goto-event') {
      state.tab = 'event';
      saveUiPref();
      render();
      return;
    }
    if (act === 'dex-toggle') {
      const key = t.dataset.reg;
      if (key) {
        state.dexOpen[key] = !state.dexOpen[key];
        render();
      }
      return;
    }
    if (act === 'info-tip') {
      const tipWrap = t.closest('.pcwr-tip-wrap');
      if (!tipWrap) return;
      closeOpenTips(panel, tipWrap);
      const open = tipWrap.classList.toggle('open');
      t.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (act === 'build-notice') {
      closeOpenTips(panel);
      const open = wrap?.classList.toggle('open');
      t.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (act === 'close') {
      state.open = false;
      // Keep results cached; only hide the panel.
      const panel = document.getElementById('pcwr-panel');
      panel?.classList.remove('open');
      hideMonPreview();
      return;
    }
    if (act === 'help') {
      state.help = !state.help;
      render();
      return;
    }
    if (act === 'stop') {
      PCWR.wasmHost.stop();
      return;
    }
    if (t.dataset.recalc) {
      const [kind, key] = String(t.dataset.recalc).split('::');
      if (kind === 'chance') runCalc(key, false, true);
      else if (kind === 'best') runCalc(key, true, true);
      else if (kind === 'target') runTarget(key, true);
      else if (kind === 'recommend') runRecommend(key, true);
      return;
    }
    if (t.dataset.calc) {
      runCalc(t.dataset.calc, false, false);
      return;
    }
    if (t.dataset.best) {
      runCalc(t.dataset.best, true, false);
      return;
    }
    if (t.dataset.target) {
      runTarget(t.dataset.target, false);
      return;
    }
    if (t.dataset.recommend) {
      runRecommend(t.dataset.recommend, false);
    }
  }

  async function runCalc(key, findBest, force = false) {
    const fight = PCWR.fights.findFight(key);
    if (!fight || PCWR.wasmHost.busy()) return;
    ensureCacheHydrated();
    const kind = findBest ? 'best' : 'chance';
    const fp = PCWR.cache?.fingerprint?.(kind, fight) || '';
    if (!force && PCWR.cache) {
      const hit = PCWR.cache.get(key, kind);
      if (hit && hit.fp === fp) {
        applyCachedPayload(key, kind, hit);
        render();
        return;
      }
    }
    const prevTarget = state.results[key]?.target;
    const prevRecommend = state.results[key]?.recommend;
    state.progress = { key, runs: 0, total: 0 };
    render();
    const onProgress = (p) => {
      state.progress = {
        key,
        runs: p.runs || 0,
        total: p.total || 0,
        pct: p.pct,
        label: p.label,
      };
      updateProgressRow();
    };
    try {
      const res = findBest
        ? await PCWR.wasmHost.search(fight, { onProgress })
        : await PCWR.wasmHost.chanceOnly(fight, { onProgress });
      state.results[key] = {
        ...res,
        ...(prevTarget ? { target: prevTarget } : {}),
        ...(prevRecommend ? { recommend: prevRecommend } : {}),
      };
      if (findBest) {
        state.panes[key] =
          res.ownedDiffers && !res.sameAvail
            ? 'avail'
            : res.ownedDiffers
              ? 'owned'
              : res.sameAvail
                ? 'now'
                : 'avail';
      } else {
        state.panes[key] = 'now';
      }
      const liveFp = PCWR.cache?.fingerprint?.(kind, fight) || fp;
      PCWR.cache?.set?.(key, kind, liveFp, res);
      setCacheMeta(key, kind, liveFp, Date.now());
      PCWR.bridge.exposeDebug({ last: { key, res, cached: false } });
    } catch (err) {
      if (String(err?.message) !== 'stopped') {
        state.results[key] = {
          ...(prevTarget ? { target: prevTarget } : {}),
          failed: true,
          error: String(err?.message || err),
        };
      }
    } finally {
      state.progress = null;
      render();
    }
  }

  function refreshTrainParty() {
    try {
      state.trainParty = PCWR.train.readParty();
    } catch {
      state.trainParty = { uids: [], mons: [], at: Date.now() };
    }
    syncTrainCacheValidity();
    render();
  }

  function ensureTrainParty() {
    try {
      state.trainParty = PCWR.train.readParty();
    } catch {
      if (!state.trainParty) {
        state.trainParty = { uids: [], mons: [], at: Date.now() };
      }
    }
  }

  async function runTrain(force = false) {
    if (PCWR.wasmHost.busy()) return;
    ensureCacheHydrated();
    try {
      state.trainParty = PCWR.train.readParty();
    } catch {
      state.trainParty = { uids: [], mons: [], at: Date.now() };
    }
    if (!state.trainParty?.uids?.length) {
      state.trainResult = {
        failed: true,
        error: '当前队伍为空：请在游戏里组队后再点刷新',
      };
      state.trainCacheMeta = null;
      render();
      return;
    }
    const fp = PCWR.cache?.fpTrain?.() || '';
    if (!force && PCWR.cache?.getTrain) {
      const hit = PCWR.cache.getTrain();
      if (hit && hit.fp === fp && hit.payload && !hit.payload.failed) {
        state.trainResult = hit.payload;
        state.trainCacheMeta = { fp: hit.fp, at: hit.at };
        state.trainStale = false;
        render();
        return;
      }
    }
    state.trainResult = null;
    state.trainCacheMeta = null;
    state.progress = { key: '__train__', runs: 0, total: 0, label: '练级' };
    render();
    const onProgress = (p) => {
      state.progress = {
        key: '__train__',
        runs: p.runs || 0,
        total: p.total || 0,
        label: p.label || '练级',
      };
      updateProgressRow();
    };
    try {
      const res = await PCWR.train.searchTrainPlan({ onProgress });
      state.trainResult = res;
      if (res?.party) {
        state.trainParty = {
          uids: [...(res.party.uids || [])],
          at: res.party.at || Date.now(),
        };
      }
      const liveFp = PCWR.cache?.fpTrain?.() || fp;
      const payload = sanitizeTrainPayload(res);
      state.trainStale = false;
      if (payload && !payload.failed && !payload.none) {
        PCWR.cache?.setTrain?.(liveFp, payload);
        state.trainCacheMeta = { fp: liveFp, at: Date.now() };
      } else {
        PCWR.cache?.forgetTrain?.();
        state.trainCacheMeta = null;
      }
      PCWR.bridge.exposeDebug({ lastTrain: res, cached: false });
    } catch (err) {
      if (String(err?.message) !== 'stopped') {
        state.trainResult = {
          failed: true,
          error: String(err?.message || err),
        };
        state.trainCacheMeta = null;
      }
    } finally {
      state.progress = null;
      render();
    }
  }

  async function runTarget(key, force = false) {
    const fight = PCWR.fights.findFight(key);
    if (!fight || PCWR.wasmHost.busy()) return;
    ensureCacheHydrated();
    const fp = PCWR.cache?.fingerprint?.('target', fight) || '';
    if (!force && PCWR.cache) {
      const hit = PCWR.cache.get(key, 'target');
      if (hit && hit.fp === fp) {
        applyCachedPayload(key, 'target', hit);
        render();
        return;
      }
    }
    const prev = state.results[key] || {};
    state.progress = { key, runs: 0, total: 0, label: '目标阵容' };
    render();
    const onProgress = (p) => {
      state.progress = {
        key,
        runs: p.runs || 0,
        total: p.total || 0,
        pct: p.pct,
        label: p.label || '目标阵容',
      };
      updateProgressRow();
    };
    try {
      const target = await PCWR.wasmHost.searchTarget(fight, { onProgress });
      state.results[key] = { ...prev, target };
      state.panes[key] = 'target';
      state.targetLane[key] = pickDefaultTargetLane(target?.lanes) || undefined;
      const liveFp = PCWR.cache?.fingerprint?.('target', fight) || fp;
      PCWR.cache?.set?.(key, 'target', liveFp, target);
      setCacheMeta(key, 'target', liveFp, Date.now());
      PCWR.bridge.exposeDebug({ lastTarget: { key, target, cached: false } });
    } catch (err) {
      if (String(err?.message) !== 'stopped') {
        state.results[key] = {
          ...prev,
          target: {
            failed: true,
            key: fight.key,
            error: String(err?.message || err),
          },
        };
      }
    } finally {
      state.progress = null;
      render();
    }
  }

  function excludeFor(key) {
    const raw =
      state.excludeByFight[key] ??
      state.results[key]?.recommend?.exclude ??
      state.results[key]?.recommend?.excludeIds ??
      [];
    return PCWR.wasmAdapter ? PCWR.wasmAdapter.normalizeExclude(raw) : [];
  }

  async function runRecommend(key, force = false) {
    const fight = PCWR.fights.findFight(key);
    if (!fight || PCWR.wasmHost.busy()) return;
    ensureCacheHydrated();
    const exclude = excludeFor(key);
    state.excludeByFight[key] = [...exclude];
    const fp =
      PCWR.cache?.fingerprint?.('recommend', fight, { exclude }) || '';
    if (!force && PCWR.cache) {
      const hit = PCWR.cache.get(key, 'recommend');
      if (hit && hit.fp === fp) {
        applyCachedPayload(key, 'recommend', hit);
        const cachedEx = hit.payload?.exclude || hit.payload?.excludeIds;
        if (cachedEx) {
          state.excludeByFight[key] = PCWR.wasmAdapter.normalizeExclude(cachedEx);
        }
        render();
        return;
      }
    }
    const prev = state.results[key] || {};
    state.progress = { key, runs: 0, total: 0, label: '推荐' };
    render();
    const onProgress = (p) => {
      state.progress = {
        key,
        runs: p.runs || 0,
        total: p.total || 0,
        pct: p.pct,
        label: p.label || '推荐',
      };
      updateProgressRow();
    };
    try {
      const recommend = await PCWR.wasmHost.searchRecommend(fight, {
        onProgress,
        exclude,
      });
      state.results[key] = { ...prev, recommend };
      state.panes[key] = 'recommend';
      if (recommend?.exclude) {
        state.excludeByFight[key] = [...recommend.exclude];
      }
      const liveFp =
        PCWR.cache?.fingerprint?.('recommend', fight, {
          exclude: recommend?.exclude || exclude,
        }) || fp;
      PCWR.cache?.set?.(key, 'recommend', liveFp, recommend);
      setCacheMeta(key, 'recommend', liveFp, Date.now());
      PCWR.bridge.exposeDebug({
        lastRecommend: { key, recommend, cached: false },
      });
    } catch (err) {
      if (String(err?.message) !== 'stopped') {
        state.results[key] = {
          ...prev,
          recommend: {
            failed: true,
            key: fight.key,
            error: String(err?.message || err),
            exclude,
            excludeIds: exclude.map((x) => x.id),
          },
        };
      }
    } finally {
      state.progress = null;
      render();
    }
  }

  function monsHtml(uids, fight, opts = {}) {
    const size = PCWR.team.teamSize(fight);
    const list = PCWR.team.describeUids(uids);
    const cells = [];
    for (let i = 0; i < size; i++) {
      const m = list[i];
      if (!m) continue;
      const awayNote = m.away ? awayTip(m.away) : '';
      const rankNote = m.rankLabel ? ` · 等阶 ${m.rankLabel}` : '';
      const tip = `${m.name}${m.mega ? ' · Mega' : ''}${m.shiny ? ' · 闪光' : ''}${
        awayNote ? ` · ${awayNote}` : ''
      }${rankNote} · Lv.${m.level}`;
      const cls = [
        'pcwr-mon',
        m.mega ? 'mega' : '',
        m.shiny ? 'shiny' : '',
        m.away ? 'away' : '',
        m.rank ? 'ranked' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const tag = m.away
        ? `<span class="tag away">${awayTag(m.away)}</span>`
        : m.mega
          ? `<span class="tag mega">M</span>`
          : m.shiny
            ? `<span class="tag shiny">☆</span>`
            : '';
      const rankBadge = m.rankLabel
        ? `<span class="tag rank" title="等阶 ${esc(m.rankLabel)}">${esc(m.rankLabel)}</span>`
        : '';
      cells.push(
        `<span class="${cls}" tabindex="0" role="button" data-name="${esc(m.name)}" data-tip="${esc(tip)}" data-sprite="${esc(m.sprite)}" title="${esc(tip)}（点击复制）">` +
          `<img src="${esc(m.sprite)}" alt="" loading="lazy" />` +
          tag +
          rankBadge +
          `<span class="lv">${m.level}</span>` +
          `<span class="nm">${esc(m.name)}</span>` +
          `</span>`,
      );
    }
    const few =
      cells.length <= 2 ? ' few' : cells.length <= 3 ? ' mid' : '';
    const wrap = `pcwr-mons${opts.best ? ' best' : ''}${few}`;
    return cells.length
      ? `<div class="${wrap}">${cells.join('')}</div>`
      : `<div class="pcwr-row"><span class="pcwr-label">（队伍为空）</span></div>`;
  }

  function ensureMonPreview() {
    let el = document.getElementById('pcwr-mon-preview');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'pcwr-mon-preview';
    el.hidden = true;
    el.innerHTML = `<img alt="" /><div class="txt"></div>`;
    document.getElementById('pcwr-root')?.appendChild(el);
    return el;
  }

  function showMonPreview(monEl) {
    const tip = monEl?.dataset?.tip;
    const src = monEl?.dataset?.sprite;
    if (!tip || !src) return;
    const el = ensureMonPreview();
    const img = el.querySelector('img');
    const txt = el.querySelector('.txt');
    img.src = src;
    txt.textContent = tip;
    el.hidden = false;
    const r = monEl.getBoundingClientRect();
    const pw = 132;
    const ph = 150;
    let left = r.left + r.width / 2 - pw / 2;
    let top = r.top - ph - 8;
    if (top < 8) top = r.bottom + 8;
    left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }

  function hideMonPreview() {
    const el = document.getElementById('pcwr-mon-preview');
    if (el) el.hidden = true;
  }

  function alliesHtml(row, fight, bag) {
    if (fight.kind !== 'raid' || !row?.allies?.length) return '';
    const who = bag?.allies || {};
    const bits = row.allies
      .map((k) => {
        const o = who[k] || (fight.offers || []).find((x) => x.key === k);
        if (!o) return esc(k);
        const names = (o.mons || [])
          .map((m) => PCWR.bridge.monName(m.id))
          .join('+');
        return `${o.friend ? '友' : '训'}:${esc(names || o.name || k)}`;
      })
      .join(' · ');
    return `<div class="pcwr-row"><span class="pcwr-label">同伴</span><span>${bits}</span></div>`;
  }

  function rankTipsHtml(tips) {
    if (!tips?.length) return '';
    const lines = tips
      .slice(0, 5)
      .map((t) => {
        const name = esc(t.name || `#${t.id}`);
        const dF = t.deltaFloor ?? t.delta_floor ?? 0;
        const leg = t.geodeLegend ?? t.geode_legend ?? '—';
        const sup = t.geodeSupreme ?? t.geode_supreme ?? '—';
        return `<div class="pcwr-row"><span class="pcwr-label">升等阶</span><span class="pcwr-label">${name} R${t.fromRank ?? t.from_rank}→R${t.toRank ?? t.to_rank} · ΔF${dF} · 传说晶洞 ${leg} / 至尊 ${sup}</span></div>`;
      })
      .join('');
    return (
      `<div class="pcwr-row"><span class="pcwr-label">练度建议</span><span class="pcwr-label">假想升一阶（传说宝石需自备）</span></div>` +
      lines
    );
  }

  function underStartHtml(fight, res, pane) {
    if (fight?.kind !== 'underground' || fight.locked || !PCWR.underStart?.gradient) return '';
    const opts = { starts: fight.starts, best: fight.best };
    const row =
      pane === 'avail' || pane === 'owned'
        ? res?.available || res?.best || res?.now
        : res?.now;
    const advice = row?.startAdvice || res?.startAdvice || null;
    const floor = row?.meanFloor != null ? Math.round(+row.meanFloor) : Math.max(0, +fight.best || 0);
    const live = floor
      ? PCWR.underStart.adviseFromFloor(floor, opts)
      : { start: 1, end: 0, mult: PCWR.underStart.lootMult(1), gradient: PCWR.underStart.gradient(opts) };
    const shown = advice || live;
    const bands = shown.gradient || live.gradient || [];
    const basis = row?.meanFloor != null ? `期望 ${row.meanFloor} 层` : fight.best ? `纪录 ${fight.best} 层` : '尚未计算';
    const sim = row?.start != null ? ` · 本次按 ${row.start} 层出发推演` : '';
    const unlocked = new Set(PCWR.underStart.unlockedStarts?.(opts) || [1]);
    const lines = bands
      .map((b) => {
        const span = b.open || b.to == null ? `${b.from} 及以上` : b.from === b.to ? `${b.from}` : `${b.from}–${b.to}`;
        const on = floor && floor >= b.from && (b.to == null || floor <= b.to);
        const lock = unlocked.has(b.start) ? '' : ' · 未解锁';
        return `<tr class="${on ? 'on' : ''}"><td>${esc(span)}</td><td>${b.start}</td><td>×${b.mult ?? '—'}</td><td>${esc((b.note || '') + lock)}</td></tr>`;
      })
      .join('');
    return (
      `<div class="pcwr-under-start">` +
      `<div class="pcwr-row"><span class="pcwr-label">出发建议</span>` +
      `<span class="pcwr-label">${esc(basis)} · 从 ${shown.start} 层出发 · ×${shown.mult ?? '—'}${esc(sim)}</span></div>` +
      `<table class="pcwr-under-table">` +
      `<thead><tr><th>打到</th><th>出发层</th><th>倍率</th><th>说明</th></tr></thead>` +
      `<tbody>${lines}</tbody></table>` +
      `<div class="pcwr-row"><span class="pcwr-label">按这趟能打到的层数选出发。25 层无加成，不要选。请在游戏里手动改出发层。</span></div>` +
      `</div>`
    );
  }

  function depthHtml(label, row) {
    if (!row || row.meanFloor == null) return '';
    const reach = row.reach || {};
    const bits = Object.keys(reach)
      .map(Number)
      .sort((a, b) => a - b)
      .map((k) => `${k}层 ${reach[k]}%`)
      .join(' · ');
    const geode =
      row.geodeLegend != null || row.geodeSupreme != null
        ? `<div class="pcwr-row"><span class="pcwr-label">晶洞期望</span><span class="pcwr-label">传说 ${row.geodeLegend ?? '—'} · 至尊 ${row.geodeSupreme ?? '—'}</span></div>`
        : '';
    return (
      `<div class="pcwr-row"><span class="pcwr-label">${label}</span>` +
      `<span class="pcwr-pct">期望 ${row.meanFloor}</span>` +
      ` <span class="pcwr-label">层 · 中位 ${row.p50 ?? '—'} · ${row.n || 0} 跑</span></div>` +
      (bits
        ? `<div class="pcwr-row"><span class="pcwr-label">到达率</span><span class="pcwr-label">${esc(bits)}</span></div>`
        : '') +
      geode
    );
  }

  function scoreHtml(label, row) {
    if (!row) return '';
    if (row.depth || row.meanFloor != null) return depthHtml(label, row);
    if (row.dmg != null) {
      return (
        `<div class="pcwr-row"><span class="pcwr-label">${label}</span>` +
        `<span class="pcwr-pct">${row.dmg}</span>` +
        ` <span class="pcwr-label">伤害（${row.lo}–${row.hi}）· ~${row.secs}s</span></div>`
      );
    }
    if (row.wins == null || row.n == null) return '';
    const cls = row.wins > 0 ? 'pcwr-pct' : 'pcwr-pct zero';
    const prog =
      row.wins === 0 && row.prog != null
        ? ` · 平均进度 ${Math.round((+row.prog || 0) * 1000) / 10}%`
        : '';
    return (
      `<div class="pcwr-row"><span class="pcwr-label">${label}</span>` +
      `<span class="${cls}">${row.wins}/${row.n}</span>` +
      (row.pct != null
        ? ` <span class="pcwr-label">(${row.pct}%)</span>`
        : '') +
      (row.n
        ? ` <span class="pcwr-label">· ${row.n} 局抽样${esc(prog)}</span>`
        : '') +
      `</div>`
    );
  }

  function awayNoteHtml(row) {
    if (!row?.awayN) return '';
    const parts = [];
    for (const [u, w] of Object.entries(row.awayMarks || {})) {
      const name = PCWR.team.describeUids([u])[0]?.name || u;
      parts.push(`${name}·${awayTip(w) || '外出'}`);
    }
    return `<div class="pcwr-row pcwr-away-note"><span class="pcwr-label">外出</span>${esc(parts.join('；'))} — 召回或等探险回来后可换上</div>`;
  }

  function targetMonsHtml(lane, fight) {
    const size = PCWR.team.teamSize(fight);
    const uids = lane.team?.uids || [];
    const cells = [];
    for (let i = 0; i < size; i++) {
      const u = uids[i];
      if (!u) continue;
      const m = lane.byUid?.[u];
      if (!m) continue;
      const rankNote = m.rankLabel ? ` · 等阶 ${m.rankLabel}` : '';
      const tip = `${m.name}${m.mega ? ' · Mega' : ''}${m.need ? ' · 缺' : ''}${rankNote} · Lv.${m.level}`;
      const cls = [
        'pcwr-mon',
        m.mega ? 'mega' : '',
        m.need ? 'need' : '',
        m.rank ? 'ranked' : '',
      ]
        .filter(Boolean)
        .join(' ');
      cells.push(
        `<span class="${cls}" tabindex="0" role="button" data-name="${esc(m.name)}" data-tip="${esc(tip)}" data-sprite="${esc(m.sprite)}" title="${esc(tip)}（点击复制）">` +
          `<img src="${esc(m.sprite)}" alt="" loading="lazy" />` +
          (m.need ? `<span class="tag need">缺</span>` : '') +
          (m.mega && !m.need ? `<span class="tag mega">M</span>` : '') +
          (m.rankLabel
            ? `<span class="tag rank">${esc(m.rankLabel)}</span>`
            : '') +
          `<span class="lv">${m.level}</span>` +
          `<span class="nm">${esc(m.name)}</span>` +
          `</span>`,
      );
    }
    const few =
      cells.length <= 2 ? ' few' : cells.length <= 3 ? ' mid' : '';
    return cells.length
      ? `<div class="pcwr-mons best${few}">${cells.join('')}</div>`
      : '';
  }

  function diagLine(diag) {
    if (!diag) return '';
    const bits = [
      diag.prog != null ? `平均进度 ${diag.prog}%` : '',
      diag.steps != null ? `平均 ${diag.steps} 步` : '',
      diag.errN ? `异常 ${diag.errN} 局` : '',
      diag.error || diag.hint || '',
    ].filter(Boolean);
    if (!bits.length) return '';
    return `<div class="pcwr-row"><span class="pcwr-label">诊断</span>${esc(bits.join(' · '))}</div>`;
  }

  function targetLaneBody(lane, fight) {
    if (!lane) return `<div class="pcwr-row">暂无此档结果</div>`;
    if (lane.failed || lane.shut || lane.off || lane.none) {
      const why =
        lane.reason ||
        lane.error ||
        (lane.shut
          ? '区域当前关闭'
          : lane.off
            ? '当前不可挑战'
            : '没有可上场的结果');
      return `<div class="pcwr-row">${esc(why)}</div>` + diagLine(lane.diag);
    }
    const team = lane.team;
    const badge = lane.ok
      ? `<span class="pcwr-pct">≥90%</span>`
      : `<span class="pcwr-pct zero">未达 90%</span>`;
    const laneExplain =
      lane.lane === 'ceiling' || lane.ceiling
        ? '假想满级全图鉴（含传说/Mega），按本关克制搜索理论上限；不一定能到 90%。'
        : '成型档：不新开传说，Mega 按超级石难度截断；已有传说/一键队会保底参与比较。可能低于游戏「一键优化」（它可用全部已有传说）。找阵容/当前才对齐一键队。';
    let html = `<div class="pcwr-row">${badge}`;
    if (team?.wins != null && team?.n != null) {
      html += ` <span class="pcwr-label">${team.wins}/${team.n}`;
      if (team.pct != null) html += ` (${team.pct}%)`;
      if (team.wins === 0 && team.prog != null) {
        html += ` · 平均进度 ${Math.round((+team.prog || 0) * 1000) / 10}%`;
      }
      html += `</span>`;
    }
    html += ` ${infoTipHtml(laneExplain, '目标档说明')}</div>`;
    html += diagLine(lane.diag);
    html += targetMonsHtml(lane, fight);
    if (lane.stoneHint) {
      html += `<div class="pcwr-row"><span class="pcwr-label">超级石</span>本队最难：${esc(lane.stoneHint)}</div>`;
    }
    if (lane.gaps?.length) {
      const txt = lane.gaps
        .map((g) => `${g.name}${g.mega ? '（Mega）' : ''}：${g.reason}`)
        .join('；');
      html += `<div class="pcwr-row pcwr-gaps"><span class="pcwr-label">缺口</span>${esc(txt)}</div>`;
    } else if (lane.ok) {
      html += `<div class="pcwr-row"><span class="pcwr-label">缺口</span>无</div>`;
    }
    return html;
  }

  function targetPaneHtml(fight, target) {
    if (!target) return `<div class="pcwr-row">尚未计算目标阵容</div>`;
    if (target.skip) {
      return `<div class="pcwr-row">${esc(target.reason || '此阶段不设胜率目标')}</div>`;
    }
    if (target.off) {
      return `<div class="pcwr-row">${esc(target.reason || '当前不可跑目标阵容')}</div>`;
    }
    if (target.failed) {
      const key = target.key ? `${target.key} ` : '';
      return `<div class="pcwr-row">失败：${esc(key + (target.error || ''))}</div>`;
    }
    const lanes = target.lanes || [];
    if (!lanes.length) return `<div class="pcwr-row">无结果</div>`;
    const cur =
      state.targetLane[fight.key] || pickDefaultTargetLane(lanes) || lanes[0].lane;
    if (!state.targetLane[fight.key]) state.targetLane[fight.key] = cur;
    const lane = lanes.find((l) => l.lane === cur) || lanes[0];
    const chip = PCWR.components?.chipHtml;
    let html = `<pcwr-subpanes aria-label="目标档位">`;
    for (const l of lanes) {
      const label = targetLaneChipLabel(l);
      html += chip
        ? chip({
            label,
            on: l.lane === lane.lane,
            role: 'tab',
            dataset: { tlane: l.lane },
          })
        : `<button type="button" data-tlane="${esc(l.lane)}" class="${
            l.lane === lane.lane ? 'on' : ''
          }">${esc(label)}</button>`;
    }
    html += `</pcwr-subpanes>`;
    html += targetLaneBody(lane, fight);
    return html;
  }

  function recommendBanBarHtml(fight, busy) {
    const key = fight.key;
    const bans = excludeFor(key);
    if (!bans.length) return '';
    const names = bans
      .map((item) => {
        const mon = Object.values(state.results[key]?.recommend?.byUid || {}).find(
          (m) => m && Math.floor(+m.id) === item.id && !!m.shiny === !!item.shiny,
        );
        const baseName = mon?.name || PCWR.bridge.monName?.(item.id) || `#${item.id}`;
        return item.shiny ? `异色 ${baseName}` : baseName;
      })
      .join('、');
    return (
      `<div class="pcwr-row pcwr-ban-bar">` +
      `<span class="pcwr-label">已禁用：${esc(names)}</span>` +
      `<button type="button" class="ghost" data-ban-clear="" data-ban-key="${esc(key)}" ${
        busy ? 'disabled' : ''
      }>清空</button>` +
      `<button type="button" data-ban-rerun="" data-ban-key="${esc(key)}" ${
        busy ? 'disabled' : ''
      }>按禁用重推</button>` +
      `</div>`
    );
  }

  function recommendMonsHtml(rec, fight, busy) {
    const size = PCWR.team.teamSize(fight);
    const uids = rec.team?.uids || [];
    const bans = new Set(
      excludeFor(fight.key).map((b) => PCWR.wasmAdapter.excludeKey(b.id, b.shiny)),
    );
    const cells = [];
    for (let i = 0; i < size; i++) {
      const u = uids[i];
      if (!u) continue;
      const m = rec.byUid?.[u];
      if (!m) continue;
      const banned = bans.has(PCWR.wasmAdapter.excludeKey(m.id, !!m.shiny));
      const rankNote = m.rankLabel ? ` · 等阶 ${m.rankLabel}` : '';
      const tip = `${m.name}${m.mega ? ' · Mega' : ''}${m.shiny ? ' · 异色' : ''}${m.need ? ' · 缺' : ''}${rankNote} · Lv.${m.level}`;
      const cls = [
        'pcwr-mon',
        m.mega ? 'mega' : '',
        m.shiny ? 'shiny' : '',
        m.need ? 'need' : '',
        m.rank ? 'ranked' : '',
        banned ? 'banned' : '',
      ]
        .filter(Boolean)
        .join(' ');
      cells.push(
        `<span class="pcwr-mon-wrap${banned ? ' banned' : ''}">` +
          `<span class="${cls}" tabindex="0" role="button" data-name="${esc(m.name)}" data-tip="${esc(tip)}" data-sprite="${esc(m.sprite)}" title="${esc(tip)}（点击复制）">` +
          `<img src="${esc(m.sprite)}" alt="" loading="lazy" />` +
          (m.need ? `<span class="tag need">缺</span>` : '') +
          (m.mega && !m.need ? `<span class="tag mega">M</span>` : '') +
          (m.shiny && !m.need && !m.mega ? `<span class="tag shiny">☆</span>` : '') +
          (m.rankLabel
            ? `<span class="tag rank">${esc(m.rankLabel)}</span>`
            : '') +
          `<span class="lv">${m.level}</span>` +
          `<span class="nm">${esc(m.name)}</span>` +
          `</span>` +
          `<button type="button" class="pcwr-ban${banned ? ' on' : ''}" data-ban-id="${esc(
            String(m.id),
          )}" data-ban-shiny="${m.shiny ? '1' : '0'}" data-ban-key="${esc(fight.key)}" title="${
            banned ? '从禁用名单移除' : '加入精确变体禁用名单（不自动重跑）'
          }" ${busy ? 'disabled' : ''}>${banned ? '已禁' : '禁用'}</button>` +
          `</span>`,
      );
    }
    const few =
      cells.length <= 2 ? ' few' : cells.length <= 3 ? ' mid' : '';
    return cells.length
      ? `<div class="pcwr-mons best${few}">${cells.join('')}</div>`
      : '';
  }

  function recommendPaneHtml(fight, rec) {
    const busy = !!state.progress;
    const banBar = recommendBanBarHtml(fight, busy);
    if (!rec) {
      return banBar + `<div class="pcwr-row">尚未计算推荐</div>`;
    }
    if (rec.skip) {
      return (
        banBar +
        `<div class="pcwr-row">${esc(rec.reason || '此阶段不跑推荐')}</div>`
      );
    }
    if (rec.off) {
      return (
        banBar +
        `<div class="pcwr-row">${esc(rec.reason || '当前不可跑推荐')}</div>`
      );
    }
    if (rec.shut) {
      return banBar + `<div class="pcwr-row">区域当前关闭，稍后才能模拟</div>`;
    }
    if (rec.none) {
      return (
        banBar +
        `<div class="pcwr-row">${esc(rec.reason || '假想个体组不成合法队伍')}</div>`
      );
    }
    if (rec.failed) {
      const key = rec.key ? `${rec.key} ` : '';
      return (
        banBar +
        `<div class="pcwr-row">失败：${esc(key + (rec.error || ''))}</div>`
      );
    }
    const team = rec.team;
    if (!team?.uids?.length) {
      return banBar + `<div class="pcwr-row">无结果</div>`;
    }
    const stable =
      team.n > 0 && team.wins / team.n >= 1 - 1e-9
        ? `<span class="pcwr-pct">稳赢 ${team.wins}/${team.n}</span>`
        : `<span class="pcwr-pct zero">${team.wins ?? 0}/${team.n ?? 0}${
            team.pct != null ? ` (${team.pct}%)` : ''
          }</span>`;
    const explain =
      '推荐阵容：全图鉴假想满级，含 Mega / 异色 Mega，不计口味；等阶由低到高，找到定稿 60/60 稳赢的最低档即停。结果可禁精灵后重推。';
    let html = banBar;
    html += `<div class="pcwr-row">${stable}`;
    if (rec.rank != null) {
      html += ` <span class="pcwr-label">· ${rec.rank} 阶起稳</span>`;
    }
    html += ` ${infoTipHtml(explain, '推荐说明')}</div>`;
    if (rec.subLabel) {
      html += `<div class="pcwr-row"><span class="pcwr-label">${esc(rec.subLabel)}</span></div>`;
    }
    html += recommendMonsHtml(rec, fight, busy);
    if (rec.gaps?.length) {
      const txt = rec.gaps
        .map((g) => `${g.name}${g.mega ? '（Mega）' : ''}：${g.reason}`)
        .join('；');
      html += `<div class="pcwr-row pcwr-gaps"><span class="pcwr-label">缺口</span>${esc(txt)}</div>`;
    } else {
      html += `<div class="pcwr-row"><span class="pcwr-label">缺口</span>无（盒子已有等价个体）</div>`;
    }
    return html;
  }

  function teamPaneBody(fight, res, kind) {
    const shield = fight.kind === 'wb' && fight.st?.phase === 'shield';
    if (kind === 'now') {
      const now = res?.now;
      if (now) {
        return (
          scoreHtml('当前', now) +
          monsHtml(now.held || now.uids, fight) +
          alliesHtml(now, fight, res) +
          (res?.total != null && shield
            ? `<div class="pcwr-row"><span class="pcwr-label">今日计划合计</span><span class="pcwr-pct">${res.total}</span></div>`
            : '')
        );
      }
      return (
        `<div class="pcwr-row"><span class="pcwr-label">当前</span></div>` +
        monsHtml(PCWR.team.teamNow(fight), fight)
      );
    }
    if (kind === 'avail') {
      const row = res?.available || res?.best;
      if (!row) return `<div class="pcwr-row">尚未找阵容</div>`;
      const tips = fight.kind === 'underground' ? rankTipsHtml(res?.rankTips) : '';
      if (res.sameAvail || res.same) {
        const zero = row.n > 0 && !row.wins;
        const prog =
          zero && row.prog != null
            ? ` · 平均进度 ${Math.round((+row.prog || 0) * 1000) / 10}%`
            : '';
        const label = zero ? '当前盒子里这场没有更高胜率' : '已是可用最优';
        return (
          `<div class="pcwr-row"><span class="pcwr-label">${label}</span>` +
          (zero
            ? `<span class="pcwr-pct zero">0/${row.n}</span><span class="pcwr-label">${esc(prog)}</span>`
            : '') +
          `</div>` +
          monsHtml(row.held || row.uids, fight, { best: true }) +
          alliesHtml(row, fight, res) +
          tips
        );
      }
      return (
        scoreHtml('可用最优', row) +
        monsHtml(row.uids, fight, { best: true }) +
        alliesHtml(row, fight, res) +
        tips
      );
    }
    if (kind === 'owned') {
      const row = res?.owned || res?.available || res?.best;
      if (!row) return `<div class="pcwr-row">尚未找阵容</div>`;
      if (!res?.ownedDiffers) {
        return (
          `<div class="pcwr-row"><span class="pcwr-label">与可用最优相同</span></div>` +
          monsHtml(row.uids, fight, { best: true }) +
          alliesHtml(row, fight, res)
        );
      }
      return (
        scoreHtml('已有最优', row) +
        monsHtml(row.uids, fight, { best: true }) +
        alliesHtml(row, fight, res) +
        awayNoteHtml(row)
      );
    }
    if (kind === 'target') return targetPaneHtml(fight, res?.target);
    if (kind === 'recommend') return recommendPaneHtml(fight, res?.recommend);
    return '';
  }

  function panesBar(fight, res) {
    const key = fight.key;
    const cur = state.panes[key] || 'now';
    const hasDual = !!(res?.dual || (res?.available && res?.owned));
    const hasTarget = !!res?.target;
    const hasRecommend = !!res?.recommend;
    const tabs = [
      { id: 'now', label: '当前' },
      ...(hasDual ? [{ id: 'avail', label: '可用最优' }] : []),
      ...(hasDual ? [{ id: 'owned', label: '已有最优' }] : []),
      ...(hasTarget ? [{ id: 'target', label: '目标' }] : []),
      ...(hasRecommend ? [{ id: 'recommend', label: '推荐' }] : []),
    ];
    if (tabs.length <= 1) return '';
    const chip = PCWR.components?.chipHtml;
    let html = `<pcwr-panes aria-label="结果分栏">`;
    for (const t of tabs) {
      html += chip
        ? chip({
            label: t.label,
            on: t.id === cur,
            role: 'tab',
            dataset: { pane: t.id },
          })
        : `<button type="button" data-pane="${t.id}" class="${
            t.id === cur ? 'on' : ''
          }">${t.label}</button>`;
    }
    html += `</pcwr-panes>`;
    return html;
  }

  function resultHtml(fight) {
    const res = state.results[fight.key];
    const busy = state.progress?.key === fight.key;
    const prog = busy
      ? `<div class="pcwr-row" data-prog="${esc(fight.key)}">${esc(progText(state.progress))}</div>`
      : '';

    const candyTypeBlock = candyTypePickerHtml(fight);

    if (!res && !busy) {
      if (fight.kind === 'candy' && fight.locked) {
        return (
          `<div class="pcwr-row">糖果工厂未解锁（需丰缘大师徽章）</div>` +
          actionsHtml(fight)
        );
      }
      if (fight.kind === 'legmega' && fight.locked) {
        return (
          `<div class="pcwr-row">传说超级团体战未解锁（需卡洛斯通关）</div>` +
          actionsHtml(fight)
        );
      }
      return (
        prog +
        candyTypeBlock +
        teamPaneBody(fight, null, 'now') +
        underStartHtml(fight, null, 'now') +
        actionsHtml(fight)
      );
    }
    if (res?.shut && !res?.target && !res?.recommend) {
      return (
        `<div class="pcwr-row">${
          fight.kind === 'elite'
            ? '精英传说当前时段未开放，且找不到下次开放时间'
            : '区域当前关闭，稍后才能模拟'
        }</div>` + actionsHtml(fight)
      );
    }
    if (
      res?.off &&
      !res?.now &&
      !res?.best &&
      !res?.available &&
      !res?.target &&
      !res?.recommend
    ) {
      return (
        prog +
        `<div class="pcwr-row">${
          fight.kind === 'raid'
            ? '团体战未就绪、未抽同伴，或今日已捕获'
            : fight.kind === 'wb'
              ? '当前阶段不可攻击，或今日次数已用完'
              : fight.kind === 'candy'
                ? fight.locked
                  ? '糖果工厂未解锁（需丰缘大师徽章）'
                  : '糖果工厂当前不可模拟'
                : fight.kind === 'legmega'
                  ? fight.locked
                    ? '传说超级团体战未解锁（需卡洛斯通关）'
                    : fight.done
                      ? '本周传说超级团体战已完成'
                      : '传说超级团体战当前不可模拟'
                  : '当前不可挑战'
        }</div>` +
        actionsHtml(fight)
      );
    }
    if (res?.none && !res?.target && !res?.recommend) {
      return prog + `<div class="pcwr-row">可上场宝可梦或同伴不足</div>` + actionsHtml(fight);
    }
    if (res?.empty && !res?.target && !res?.recommend) {
      return `<div class="pcwr-row">队伍为空（请在游戏里先组队）</div>` + actionsHtml(fight);
    }
    if (res?.failed && !res?.target && !res?.recommend) {
      return `<div class="pcwr-row">计算失败：${esc(res.error || '')}</div>` + actionsHtml(fight);
    }

    const pane = state.panes[fight.key] || 'now';
    const valid = new Set(['now']);
    if (res?.dual || (res?.available && res?.owned)) {
      valid.add('avail');
      valid.add('owned');
    }
    if (res?.target) valid.add('target');
    if (res?.recommend) valid.add('recommend');
    const show = valid.has(pane) ? pane : 'now';
    if (show !== pane) state.panes[fight.key] = show;

    return (
      prog +
      candyTypeBlock +
      cacheNoteHtml(fight.key) +
      panesBar(fight, res) +
      `<pcwr-pane-body>${teamPaneBody(fight, res, show)}</pcwr-pane-body>` +
      underStartHtml(fight, res, show) +
      actionsHtml(fight)
    );
  }

  function candyTypePickerHtml(fight) {
    if (fight?.kind !== 'candy' || fight.locked) return '';
    const types = PCWR.fights.candyTypes?.() || [];
    const cur = fight.type || '';
    const synced = fight.syncedType || '';
    const chip = PCWR.components?.chipHtml;
    const chips = types
      .map((ty) => {
        const zh = PCWR.fights.typeLabel?.(ty) || ty;
        if (chip) {
          return chip({
            label: zh,
            value: ty,
            on: ty === cur,
            dataset: { 'candy-type': ty },
          });
        }
        return `<button type="button" class="pcwr-type-chip ${
          ty === cur ? 'on' : ''
        }" data-candy-type="${esc(ty)}" aria-pressed="${
          ty === cur ? 'true' : 'false'
        }">${esc(zh)}</button>`;
      })
      .join('');
    const status = !cur
      ? '未选定 — 无法计算（勿用错误属性硬算）'
      : fight.typeSource === 'manual'
        ? `当前手动：${fight.typeDay || cur}（可改）`
        : `当前同步：${fight.typeDay || cur}（不对可改）`;
    const reset =
      fight.typeSource === 'manual' && synced
        ? `<button type="button" class="ghost pcwr-type-reset" data-candy-type="clear">用回同步 ${esc(
            PCWR.fights.typeDayLabel?.(synced) || synced,
          )}</button>`
        : '';
    return (
      `<pcwr-candy-type>` +
      `<div class="pcwr-row"><span class="pcwr-label">敌方日属性</span>` +
      `<span class="pcwr-label">${esc(status)}</span></div>` +
      `<pcwr-chip-group class="pcwr-type-chips" aria-label="糖果工厂日属性">${chips}</pcwr-chip-group>` +
      `<div class="pcwr-row"><span class="pcwr-label">己方不限属性 · 优先克制所选敌方</span>${reset}</div>` +
      `</pcwr-candy-type>`
    );
  }

  function actionsHtml(fight) {
    const busy = PCWR.wasmHost.busy();
    const thisBusy = state.progress?.key === fight.key;
    const shield = fight.kind === 'wb' && fight.st?.phase === 'shield';
    const candy = fight.kind === 'candy';
    const under = fight.kind === 'underground';
    // Short labels: 胜率/找阵容(盒内)/推荐 (depth/dmg variants stay parallel).
    const bestLabel = shield ? '更高伤' : under ? '阵容/练度' : '找阵容';
    const calcLabel = shield ? '伤害' : candy || under ? '深度' : '胜率';
    const legmega = fight.kind === 'legmega';
    const locked = !!(fight.locked || ((candy || legmega || under) && fight.off));
    const wantTarget = !candy && !shield && !under;
    const meta = state.cacheMeta[fight.key] || {};
    const recalc = [];
    if (meta.chance) {
      recalc.push(
        `<button type="button" class="ghost" data-recalc="chance::${esc(fight.key)}" ${busy || locked ? 'disabled' : ''}>${
          candy || under ? '重深度' : shield ? '重伤害' : '重胜率'
        }</button>`,
      );
    }
    if (meta.best) {
      recalc.push(
        `<button type="button" class="ghost" data-recalc="best::${esc(fight.key)}" ${busy || locked ? 'disabled' : ''}>${
          shield ? '重更高伤' : '重找阵容'
        }</button>`,
      );
    }
    if (meta.target && wantTarget) {
      recalc.push(
        `<button type="button" class="ghost" data-recalc="target::${esc(fight.key)}" ${busy ? 'disabled' : ''}>重目标</button>`,
      );
    }
    if (meta.recommend && wantTarget) {
      recalc.push(
        `<button type="button" class="ghost" data-recalc="recommend::${esc(fight.key)}" ${busy ? 'disabled' : ''}>重推荐</button>`,
      );
    }
    const targetBtn = wantTarget
      ? `<button type="button" data-target="${esc(fight.key)}" ${busy ? 'disabled' : ''}>目标</button>`
      : '';
    const recommendBtn = wantTarget
      ? `<button type="button" data-recommend="${esc(fight.key)}" ${busy ? 'disabled' : ''}>推荐</button>`
      : '';
    return `<pcwr-actions>
      <button type="button" class="primary" data-calc="${esc(fight.key)}" ${busy || locked ? 'disabled' : ''}>${calcLabel}</button>
      <button type="button" data-best="${esc(fight.key)}" ${busy || locked ? 'disabled' : ''}>${bestLabel}</button>
      ${targetBtn}
      ${recommendBtn}
      ${recalc.join('')}
      ${thisBusy ? `<button type="button" data-act="stop">停止</button>` : ''}
    </pcwr-actions>`;
  }

  function fightCard(fight) {
    const img =
      fight.kind === 'zone' ||
      fight.kind === 'elite' ||
      fight.kind === 'legmega' ||
      fight.kind === 'raid' ||
      fight.kind === 'wb' ||
      fight.kind === 'mega'
        ? PCWR.bridge.spriteUrl(
            fight.foe,
            (fight.kind === 'elite' && fight.tier === 6) ||
              (fight.kind === 'legmega' && fight.tier === 6) ||
              !!fight.shiny,
          )
        : '';
    const badge = fightStatusBadge(fight);
    const metric = fightHeadlineMetric(fight);
    const badgeHtml = PCWR.components?.badgeHtml;
    const typeDay =
      fight.kind === 'candy' && fight.typeDay
        ? badgeHtml
          ? badgeHtml(
              fight.typeDay,
              'warn',
              '敌方为今日属性；己方不限属性，优先克制',
            )
          : `<span class="pcwr-badge warn" title="敌方为今日属性；己方不限属性，优先克制">${esc(
              fight.typeDay,
            )}</span>`
        : '';
    const statusBadge = badgeHtml
      ? badgeHtml(badge.text, badge.tone)
      : `<span class="pcwr-badge ${esc(badge.tone)}">${esc(badge.text)}</span>`;
    return `<pcwr-fight data-key="${esc(fight.key)}">
      <pcwr-fight-head>
        ${img ? `<img src="${esc(img)}" alt="" />` : ''}
        <div class="pcwr-meta">
          <div class="pcwr-meta-top">
            <b>${esc(fight.title)}</b>
            ${typeDay}
            ${statusBadge}
          </div>
          <span class="pcwr-sub">${esc(fight.subtitle || '')}</span>
        </div>
        <div class="pcwr-head-metric">
          ${
            metric.text
              ? `<span class="pcwr-pct">${esc(metric.text)}</span>`
              : `<span class="pcwr-metric-empty">未计算</span>`
          }
          ${metric.age ? `<span class="pcwr-cache-age">${esc(metric.age)}</span>` : ''}
        </div>
      </pcwr-fight-head>
      ${resultHtml(fight)}
    </pcwr-fight>`;
  }

  function emptyMsg(tab) {
    if (tab === 'zone') return '当前没有可模拟的传说或精英传说。';
    if (tab === 'league') return '没有可模拟的联盟：剧情未进入且没有开放的精英联盟。';
    if (tab === 'train') return '练级推荐需要已解锁的剧情章节。';
    if (tab === 'beatable') return '当前没有下一档精英传说 / 精英联盟。';
    if (PREDICT_TABS.has(tab)) return '预测模块未加载。';
    return '地下通道未解锁（需森林徽章），或当前没有可展示的地下通道。';
  }

  function beatableStatusLabel(status) {
    if (status === 'ready') return '可扫';
    if (status === 'partial') return '缺员';
    if (status === 'empty') return '无队';
    if (status === 'missing') return '缺员';
    return status || '';
  }

  function beatableRowMatch(row, filter) {
    const id = filter || 'ready';
    if (id === 'all') return true;
    if (id === 'ready') return row.scannable;
    if (id === 'gap') return row.teamStatus === 'partial' || row.teamStatus === 'missing';
    if (id === 'empty') return row.teamStatus === 'empty';
    return true;
  }

  function beatableTabHtml() {
    if (!PCWR.beatable?.listCatalog) {
      return `<div class="pcwr-empty">可打过模块未加载。</div>`;
    }
    const prep = PCWR.beatable.listCatalog();
    if (prep.status !== 'ready') {
      return `<div class="pcwr-empty">${esc(prep.reason || '暂时算不出可打过目录')}</div>`;
    }
    const filter = state.beatableFilter || 'ready';
    const pct = Math.round((PCWR.beatable.BEATABLE_PCT || 0.25) * 100);
    const runs = PCWR.beatable.BEATABLE_RUNS || 60;
    const scanning = !!PCWR.beatable.busy?.() || state.progress?.key === '__beatable__';
    const res = state.beatableResult;
    const chip = PCWR.components?.chipHtml;
    const levelOn = !!state.beatableLevelUp;
    const rankOn = !!state.beatableRankUp;
    const optChip = (id, label, on) =>
      chip
        ? chip({
            label,
            on,
            disabled: scanning,
            dataset: { 'beatable-opt': id },
          })
        : `<button type="button" class="pcwr-chip${on ? ' on' : ''}" data-beatable-opt="${id}" ${
            scanning ? 'disabled' : ''
          }>${label}</button>`;
    const assumedLevel = res ? !!res.levelUp : levelOn;
    const assumedRank = res ? !!res.rankUp : rankOn;
    const levelNote = `${assumedLevel ? '满级' : '真实等级'} · ${
      assumedRank ? '升至本档等阶上限' : '真实等阶'
    }`;
    const pills = BEATABLE_FILTERS.map((f) =>
      chip
        ? chip({
            label: f.label,
            on: filter === f.id,
            dataset: { 'beatable-filter': f.id },
          })
        : `<button type="button" class="pcwr-chip${
            filter === f.id ? ' on' : ''
          }" data-beatable-filter="${f.id}">${f.label}</button>`,
    ).join('');
    const filtered = (prep.catalog || []).filter((r) => beatableRowMatch(r, filter));
    const catalogRows = filtered
      .map((r) => {
        const st = beatableStatusLabel(r.teamStatus);
        const shut = r.shut ? ' · 暂未开放' : '';
        const gaps = (r.gaps || []).length
          ? `<div class="pcwr-pred-meta">${esc(r.gaps.slice(0, 2).join('；'))}</div>`
          : '';
        return `<div class="pcwr-pred-card">
          <b>${esc(r.title)}</b>
          <div class="pcwr-pred-meta">${esc(r.subtitle || '')}${esc(shut)} · ${esc(st)}</div>
          <div class="pcwr-pred-meta">${esc(r.teamSummary || '—')}</div>
          ${gaps}
        </div>`;
      })
      .join('');

    let resultHtml = '';
    if (res?.beatable || res?.below) {
      const ok = (res.beatable || [])
        .map(
          (r) =>
            `<div class="pcwr-pred-card"><b>${esc(r.title)}</b>
              <div class="pcwr-pred-meta"><span class="pcwr-pct">${esc(String(r.pct))}%</span> · ${esc(r.wins)}/${esc(r.n)} · ${esc(r.teamSummary || '')}</div>
            </div>`,
        )
        .join('');
      const below = (res.below || [])
        .map(
          (r) =>
            `<div class="pcwr-pred-card"><b>${esc(r.title)}</b>
              <div class="pcwr-pred-meta">${esc(String(r.pct))}% · ${esc(r.wins)}/${esc(r.n)} · 未达 ${pct}%</div>
            </div>`,
        )
        .join('');
      resultHtml = `
        <div class="pcwr-pred-h">可打过 <span class="pcwr-pct">${res.beatable?.length || 0}</span></div>
        <div class="pcwr-pred-list">${ok || '<div class="pcwr-row pcwr-dim">无</div>'}</div>
        <div class="pcwr-pred-h">未达标 <span class="pcwr-pct">${res.below?.length || 0}</span></div>
        <div class="pcwr-pred-list">${below || '<div class="pcwr-row pcwr-dim">无</div>'}</div>`;
    }

    const prog =
      scanning && state.progress?.key === '__beatable__'
        ? `<div class="pcwr-banner">${esc(state.progress.label || '扫描中…')} ${
            state.progress.total
              ? `· ${state.progress.runs}/${state.progress.total}`
              : ''
          }</div>`
        : '';

    return `<div class="pcwr-predict">
      ${prog}
      <div class="pcwr-pred-h">存档可打过精英
        <span class="pcwr-pred-meta">≥${pct}% · 各 ${runs} 局 · ${esc(levelNote)} · 实时读存档</span>
      </div>
      <div class="pcwr-row"><span class="pcwr-label">可扫</span><span class="pcwr-pct">${prep.scannable.length}</span> / ${prep.catalog.length} 场下一档</div>
      <div class="pcwr-pills" role="group" aria-label="扫描假设">
        ${optChip('level', '可以升级', levelOn)}
        ${optChip('rank', '可以升阶', rankOn)}
      </div>
      <div class="pcwr-pred-meta">先勾选假设，再开始扫描。可以升级按满级；可以升阶把专属队升到该场精英等阶上限。都不勾则按当前等级和等阶。</div>
      <pcwr-actions class="pcwr-actions">
        ${
          scanning
            ? `<button type="button" data-act="beatable-stop">停止</button>`
            : `<button type="button" class="primary" data-act="beatable-scan" ${
                prep.scannable.length ? '' : 'disabled'
              }>开始扫描</button>`
        }
        <button type="button" data-act="beatable-refresh" ${scanning ? 'disabled' : ''}>刷新目录</button>
      </pcwr-actions>
      ${resultHtml}
      <div class="pcwr-pred-h">下一档目录</div>
      <div class="pcwr-pills" role="group" aria-label="清单筛选">${pills}</div>
      <div class="pcwr-pred-list">${catalogRows || '<div class="pcwr-row pcwr-dim">当前筛选下没有场次</div>'}</div>
      <div class="pcwr-pred-meta">按当前游戏存档的下一档精英传说 / 精英联盟专属队试跑；缺员或无队不可扫。开放与否不影响试跑，仅作标注。</div>
    </div>`;
  }

  async function runBeatableScan() {
    if (!PCWR.beatable?.scanAll || PCWR.beatable.busy?.() || PCWR.wasmHost?.busy?.()) {
      return;
    }
    state.progress = { key: '__beatable__', runs: 0, total: 0, label: '可打过扫描' };
    state.beatableResult = null;
    render();
    const onProgress = (p) => {
      state.progress = {
        key: '__beatable__',
        runs: p.runs || 0,
        total: p.total || 0,
        label: p.label || '可打过扫描',
      };
      updateProgressRow();
      const body = document.getElementById('pcwr-body');
      if (body && state.tab === 'beatable' && state.open) {
        const banner = body.querySelector('.pcwr-banner');
        if (banner) {
          banner.textContent = `${p.label || '扫描中…'}${
            p.total ? ` · ${p.runs}/${p.total}` : ''
          }`;
        }
      }
    };
    try {
      const res = await PCWR.beatable.scanAll({
        onProgress,
        levelUp: !!state.beatableLevelUp,
        rankUp: !!state.beatableRankUp,
      });
      state.beatableResult = res;
      state.progress = null;
      render();
    } catch (err) {
      state.progress = null;
      if (String(err?.message) === 'stopped') {
        render();
        return;
      }
      state.beatableResult = {
        failed: true,
        error: err?.message || String(err),
        beatable: [],
        below: [],
      };
      render();
    }
  }

  function trainPartyHtml() {
    ensureTrainParty();
    const party = state.trainParty;
    const fakeFight = { kind: 'gym', key: 'train-party', reg: null };
    const uids = party?.uids || [];
    return (
      `<div class="pcwr-train-pick-h">游戏当前队伍（改队后点「刷新」；满级默认不练）</div>` +
      (uids.length
        ? monsHtml(uids, fakeFight)
        : `<div class="pcwr-row pcwr-dim">队伍为空</div>`)
    );
  }

  function trainResultHtml() {
    const busy = state.progress?.key === '__train__';
    const prog = busy ? trainProgHtml(state.progress) : '';
    const res = state.trainResult;
    let body = '';
    const cacheNote =
      state.trainCacheMeta?.at && res && !res.failed && !busy
        ? `<div class="pcwr-pred-meta pcwr-cache-note">${esc(
            PCWR.cache.cacheAgeLabel(state.trainCacheMeta.at),
          )}${
            state.trainStale
              ? ' · 队伍或等级已变，点「重算练级」更新'
              : ''
          }</div>`
        : state.trainStale && res && !res.failed && !busy
          ? `<div class="pcwr-pred-meta pcwr-cache-note">队伍或等级已变，点「重算练级」更新</div>`
          : '';
    if (!res && !busy) {
      body = `<div class="pcwr-row pcwr-dim">在游戏里把要练的精灵放进队伍 → 刷新 → 推荐练级。只读，不写存档。</div>`;
    } else if (res?.failed) {
      body = `<div class="pcwr-row">失败：${esc(res.error || '')}</div>`;
    } else if (res?.none) {
      body = `<div class="pcwr-row">${esc(res.error || '无可用章节')}</div>`;
    } else if (res) {
      if (res.compare) {
        try {
          const G = PCWR.bridge.ns().Game;
          res.compare.money = +(G.S?.money ?? G.S?.coins ?? 0);
        } catch {
          /* keep cached money */
        }
      }
      const ch = res.chapter;
      const fakeFight = { kind: 'gym', key: ch?.fight?.key || 'train', reg: ch?.fight?.reg };
      const winCls =
        res.belowThreshold || (res.winPct != null && res.winPct < 85)
          ? 'pcwr-pct zero'
          : 'pcwr-pct';
      body =
        `<div class="pcwr-row"><span class="pcwr-label">带几只</span>` +
        `<span class="pcwr-pct">${res.suggestCount ?? '?'}/${res.maxCount ?? '?'}</span>` +
        (res.keepAll
          ? ` <span class="pcwr-label">全带经验效率最高</span>`
          : ` <span class="pcwr-label">此人数整体经验更快</span>`) +
        `</div>` +
        `<div class="pcwr-row"><span class="pcwr-label">刷哪里</span>` +
        `<span><b>${esc(ch?.name || '')}</b>` +
        (ch?.route ? ` · ${esc(ch.route)}` : '') +
        ` · 上限 Lv.${ch?.cap || '?'}</span></div>` +
        `<div class="pcwr-row"><span class="pcwr-label">胜率</span>` +
        `<span class="${winCls}">${res.team?.wins ?? 0}/${res.team?.n ?? 0}</span>` +
        (res.winPct != null ? ` <span class="pcwr-label">(${res.winPct}%)</span>` : '') +
        `</div>` +
        `<div class="pcwr-row"><span class="pcwr-label">推荐阵容</span></div>` +
        monsHtml(res.team?.uids || [], fakeFight, { best: true }) +
        `<div class="pcwr-row"><span class="pcwr-label">效率</span>` +
        `<span>约 ${res.xpEff ?? '?'} XP/步` +
        (res.compare?.avgSteps != null
          ? ` · 平均 ${res.compare.avgSteps} 步/局`
          : '') +
        (res.compare?.xpPerAttempt != null
          ? ` · 期望 ${res.compare.xpPerAttempt} XP/局`
          : '') +
        `</span></div>` +
        `<div class="pcwr-row"><span class="pcwr-label">对比</span>` +
        `<span>目标 Lv.${res.targetLv}` +
        (res.compare?.xpOnWin
          ? ` · 通关约 ${res.compare.xpOnWin} XP`
          : '') +
        (res.compare?.xpPerRun != null
          ? ` · 期望均摊约 ${res.compare.xpPerRun}/只·局`
          : '') +
        `</span></div>`;
      const fastLbl =
        res.eta?.fastLabel ||
        res.compare?.timing?.fastLabel ||
        '×3';
      const etaTagsHtml = (p) => {
        if (!p || !(p.etaOnlineFast || p.etaOffline || p.etaOnline1x)) {
          return '';
        }
        return (
          `<div class="pcwr-eta-tags">` +
          `<span class="pcwr-eta-tag afk"><i>挂机${esc(fastLbl)}</i><b>${esc(p.etaOnlineFast || '—')}</b></span>` +
          `<span class="pcwr-eta-tag off"><i>离线</i><b>${esc(p.etaOffline || '—')}</b></span>` +
          `<span class="pcwr-eta-tag x1"><i>×1</i><b>${esc(p.etaOnline1x || '—')}</b></span>` +
          `</div>`
        );
      };
      const rows = (res.compare?.perTrainee || [])
        .map((t) => {
          const rk = t.rankLabel ? ` · 等阶${t.rankLabel}` : '';
          const runsTxt = Number.isFinite(t.runs) ? t.runs : '—';
          return (
            `<div class="pcwr-cmp-mon">` +
            `<div class="pcwr-cmp-line"><b>${esc(t.name)}</b>${esc(rk)}` +
            `：需 ${t.xpNeed} XP · 刷章约 ${runsTxt} 次 · 买糖约 ${t.candyGold} 金</div>` +
            etaTagsHtml(t) +
            `</div>`
          );
        })
        .join('');
      body +=
        `<div class="pcwr-row pcwr-train-cmp">${rows || '—'}</div>` +
        `<div class="pcwr-row"><span class="pcwr-label">持有金币</span>${res.compare?.money ?? '?'}</div>`;
      const candy = res.candyAdvice;
      if (candy) {
        body += `<div class="pcwr-row"><span class="pcwr-label">升级果</span>`;
        if (candy.grindHeavyFrom != null) {
          body += `<span class="pcwr-pct">Lv.${candy.grindHeavyFrom}+ 更划算</span>`;
        } else {
          body += `<span class="pcwr-label">当前刷级仍快于吃糖补级</span>`;
        }
        if (candy.bestCandy) {
          body += ` <span class="pcwr-label">· 店糖约 ${candy.bestCandy.goldPerXp} 金/XP</span>`;
        }
        body += `</div>`;
        if (candy.rareCandyFrom != null) {
          body += `<div class="pcwr-row"><span class="pcwr-label">神奇糖果</span>建议 Lv.${candy.rareCandyFrom}+ 再用（单级 XP ≥ 最大块经验糖）</div>`;
        }
        if (candy.bands?.length) {
          const bandTxt = candy.bands
            .slice(0, 6)
            .map((b) => {
              const st = b.steps != null ? `${b.steps}步` : '—';
              return `Lv.${b.level}→${b.level + 1}：${b.xp}XP · 刷${st} · 糖${b.gold}金`;
            })
            .join('<br/>');
          body += `<div class="pcwr-row pcwr-train-cmp">${bandTxt}</div>`;
        }
        if (candy.summary) {
          body += `<div class="pcwr-row"><span class="pcwr-label">糖果说明</span>${infoTipHtml(
            candy.summary,
            '升级果说明',
          )}</div>`;
        }
      }
      const eta = res.eta;
      if (eta?.full) {
        const etaBlock = (title, p, extra = '') => {
          if (!p) return '';
          const runs = p.runs != null ? `约 ${p.runs} 局` : '';
          const tail = [runs, extra].filter(Boolean).join(' · ');
          return (
            `<div class="pcwr-eta">` +
            `<div class="pcwr-eta-head">${esc(title)}` +
            (tail ? `<span class="pcwr-eta-runs">${esc(tail)}</span>` : '') +
            `</div>${etaTagsHtml(p)}</div>`
          );
        };
        body += `<div class="pcwr-row pcwr-eta-row"><span class="pcwr-label">耗时</span>`;
        body += etaBlock('全队刷满（按最慢那只）', eta.full);
        body += `</div>`;
        if (eta.hybrid) {
          body += `<div class="pcwr-row pcwr-eta-row"><span class="pcwr-label">甜品</span>`;
          body += etaBlock(
            `→Lv.${eta.hybrid.cut}`,
            eta.hybrid,
            eta.hybrid.candyGold != null ? `糖 ${eta.hybrid.candyGold} 金` : '',
          );
          body += `</div>`;
        }
        const tm = eta.timing || res.compare?.timing || {};
        const afkMs =
          tm.actionMs > 0 && tm.fastPace > 0
            ? Math.round(tm.actionMs / tm.fastPace)
            : null;
        const offMs = tm.offlineStepMs > 0 ? tm.offlineStepMs : null;
        const samePace =
          afkMs != null && offMs != null && afkMs === offMs;
        const cap = tm.offlineCapH;
        let tip = samePace
          ? `挂机${fastLbl}与离线同为约 ${afkMs}ms/步（游戏把 OFFLINE_STEP_MS 设成 ACTION_MS÷加速），墙钟相同；×1 更慢`
          : `挂机${fastLbl}=开着游戏最快加速；离线=关游戏（OFFLINE_STEP_MS）`;
        if (cap) tip += `；单次离线最多约 ${cap} 小时`;
        body += `<div class="pcwr-row"><span class="pcwr-label">耗时说明</span>${infoTipHtml(
          tip,
          '挂机与离线',
        )}</div>`;
      }
      if (res.note) {
        body += `<div class="pcwr-row"><span class="pcwr-label">备注</span>${infoTipHtml(
          res.note,
          '练级备注',
        )}</div>`;
      }
    }
    const busyBtn = PCWR.wasmHost.busy();
    const hasCached =
      !!state.trainCacheMeta?.at && res && !res.failed && !res.none;
    const actions = `<pcwr-actions top class="pcwr-train-actions">
      <button type="button" data-act="refresh-train" ${busyBtn ? 'disabled' : ''}>刷新队伍</button>
      <button type="button" class="primary" data-act="run-train" ${busyBtn ? 'disabled' : ''}>推荐练级</button>
      ${
        hasCached
          ? `<button type="button" data-act="recalc-train" ${busyBtn ? 'disabled' : ''}>重算练级</button>`
          : ''
      }
      ${busy ? `<button type="button" data-act="stop">停止</button>` : ''}
    </pcwr-actions>`;
    return `<div class="pcwr-train" data-key="__train__">${actions}${prog}${trainPartyHtml()}${cacheNote}${body}</div>`;
  }

  function syncBuildNotice() {
    const wrap = document.querySelector('.pcwr-build-wrap');
    const btn = wrap?.querySelector('.pcwr-build-btn');
    const tip = wrap?.querySelector('.pcwr-build-tip');
    if (!wrap || !btn || !tip) return;
    const build = PCWR.bridge.buildInfo();
    let text = '';
    let bad = false;
    if (!build.actual) {
      text = '尚未读到游戏 BUILD，请刷新页面。';
      bad = true;
    } else if (!build.match) {
      text = `游戏已更新（${build.actual}），扩展数据按 ${build.expected}。战斗/练级/预测照常可用，公式若有变动才可能偏离；可择机 npm run wasm:data && npm run ext:wasm。`;
    }
    wrap.hidden = !text;
    if (!text) {
      wrap.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('bad');
      tip.textContent = '';
      return;
    }
    tip.textContent = text;
    btn.classList.toggle('bad', bad);
    btn.setAttribute('aria-label', text);
  }

  function render() {
    ensureDom();
    // Restore fight/train results from localStorage before paint (refresh / SPA remount).
    ensureCacheHydrated();
    hideMonPreview();
    if (
      state.tab === 'fossils' ||
      state.tab === 'journal' ||
      state.tab === 'capture'
    ) {
      state.tab = 'beatable';
    }
    normalizeVisibleTab();
    const fab = document.getElementById('pcwr-fab');
    ensureFabDocked(fab);
    if (fab) {
      fab.classList.toggle('on', state.open);
      fab.setAttribute('aria-pressed', state.open ? 'true' : 'false');
    }
    syncFabShinyNeon(fab);
    if (state.open) syncCacheValidity();
    else if (PCWR.bridge.ready()) syncTrainCacheValidity();
    const panel = document.getElementById('pcwr-panel');
    const body = document.getElementById('pcwr-body');
    if (!panel || !body) return;
    panel.classList.toggle('open', state.open);
    document.querySelectorAll('#pcwr-panel .pcwr-tabs [data-tab]').forEach((b) => {
      const active = b.dataset.tab === state.tab;
      if (b.tagName === 'PCWR-CHIP') b.on = active;
      else b.classList.toggle('on', active);
    });
    const helpBtn = panel.querySelector('.pcwr-help-btn');
    helpBtn?.classList.toggle('on', !!state.help);
    if (!state.open) return;
    syncBuildNotice();
    if (state.help) {
      body.innerHTML = helpHtml();
      return;
    }

    if (!PCWR.bridge.ready()) {
      body.innerHTML = `<div class="pcwr-empty">等待游戏加载…</div>`;
      return;
    }

    let banner = '';

    if (PREDICT_TABS.has(state.tab)) {
      body.innerHTML = predictTabHtml(state.tab);
      return;
    }

    if (state.tab === 'train') {
      ensureTrainParty();
      body.innerHTML = banner + trainResultHtml();
      if (state.progress?.key) updateProgressRow();
      return;
    }

    if (state.tab === 'beatable') {
      let html = beatableTabHtml();
      if (state.beatableResult?.failed) {
        html =
          `<div class="pcwr-banner bad">${esc(
            state.beatableResult.error || '扫描失败',
          )}</div>` + html;
      }
      body.innerHTML = html;
      if (state.progress?.key) updateProgressRow();
      return;
    }

    const fights =
      state.tab === 'zone'
        ? PCWR.fights.listZones()
        : state.tab === 'league'
          ? PCWR.fights.listLeague()
          : PCWR.fights.listEvents().filter((f) => f.kind === 'underground');

    if (!fights.length) {
      body.innerHTML = banner + `<div class="pcwr-empty">${emptyMsg(state.tab)}</div>`;
      return;
    }

    body.innerHTML = banner + fights.map(fightCard).join('');

    if (state.progress?.key) updateProgressRow();
  }

  PCWR.ui = { render, state, syncFabShinyNeon };
})();
