(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const PANEL_GEO_KEY = 'pcwr-panel-geo';
  const PREDICT_TABS = new Set([
    'shiny',
    'stones',
    'capture',
    'dex',
    'journal',
  ]);

  const state = {
    open: false,
    tab: 'zone', // zone | league | event | train | shiny | stones | capture | dex | journal
    /** Snapshot of Game.S.team for 练级 tab */
    trainParty: null,
    trainResult: null,
    /** { fp, at } for persisted 练级 plan */
    trainCacheMeta: null,
    results: {},
    /** Per-fight cache meta: { chance?, best?, target? } -> { fp, at } */
    cacheMeta: {},
    progress: null,
    showDoneRaids: false,
    /** Per-fight result pane: now | avail | owned | target */
    panes: {},
    /** Per-fight target lane id when pane=target */
    targetLane: {},
    captureQuery: '',
    journalDay: '',
    journalMissedOnly: false,
    /** Expanded region keys on 收集 tab */
    dexOpen: {},
    /** 超级石子页：field | raid */
    stonePane: 'field',
    help: false,
  };

  let raidSyncing = false;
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
        if (!state.panes[key]) {
          if (row.target) state.panes[key] = 'target';
          else if (row.dual || (row.available && row.owned)) state.panes[key] = 'avail';
          else state.panes[key] = 'now';
        }
        if (row.target && !state.targetLane[key]) {
          const lanes = row.target?.lanes || [];
          state.targetLane[key] =
            lanes.find((l) => l.lane === 'mid' && !l.none && !l.off)?.lane ||
            lanes.find((l) => l.ok)?.lane ||
            lanes.find((l) => l.lane === 'mid')?.lane ||
            lanes[0]?.lane;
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
      for (const kind of ['chance', 'best', 'target']) {
        if (!meta[kind]?.fp) continue;
        const live = PCWR.cache.fingerprint(kind, fight);
        if (!live || meta[kind].fp === live) continue;
        delete meta[kind];
        if (kind === 'target') {
          if (state.results[key]) delete state.results[key].target;
        } else {
          const target = state.results[key]?.target;
          const other = kind === 'best' ? 'chance' : 'best';
          const otherHit =
            meta[other] && PCWR.cache.get(key, other)?.fp === meta[other].fp
              ? PCWR.cache.get(key, other)
              : null;
          if (otherHit) {
            state.results[key] = { ...otherHit.payload, target };
          } else if (target) {
            state.results[key] = { target };
          } else {
            delete state.results[key];
          }
        }
      }
      if (meta && !meta.chance && !meta.best && !meta.target) {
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
    if (!state.trainResult && !state.trainCacheMeta) return;
    const live = PCWR.cache.fpTrain();
    const fp = state.trainCacheMeta?.fp;
    if (!fp || !live || fp === live) return;
    state.trainResult = null;
    state.trainCacheMeta = null;
    PCWR.cache.forgetTrain?.();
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
    const meta = state.cacheMeta[key];
    if (!meta) return '';
    const parts = [];
    if (meta.chance) parts.push(`胜率 ${PCWR.cache.cacheAgeLabel(meta.chance.at)}`);
    if (meta.best) parts.push(`阵容 ${PCWR.cache.cacheAgeLabel(meta.best.at)}`);
    if (meta.target) parts.push(`目标 ${PCWR.cache.cacheAgeLabel(meta.target.at)}`);
    if (!parts.length) return '';
    return `<div class="pcwr-pred-meta pcwr-cache-note">${esc(parts.join(' · '))}</div>`;
  }

  function applyCachedPayload(key, kind, hit) {
    const prev = state.results[key] || {};
    if (kind === 'target') {
      state.results[key] = { ...prev, target: hit.payload };
      state.panes[key] = 'target';
      const lanes = hit.payload?.lanes || [];
      state.targetLane[key] =
        lanes.find((l) => l.lane === 'mid' && !l.none && !l.off)?.lane ||
        lanes.find((l) => l.ok)?.lane ||
        lanes.find((l) => l.lane === 'mid')?.lane ||
        lanes[0]?.lane ||
        state.targetLane[key];
    } else {
      state.results[key] = {
        ...hit.payload,
        target: prev.target,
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

  function updateProgressRow() {
    const p = state.progress;
    if (!p?.key) return;
    const el = document.querySelector(`[data-prog="${CSS.escape(p.key)}"]`);
    if (el) el.textContent = progText(p);
    if (p.key === '__train__') {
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

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/"/g, '&quot;');
  }

  function loadPanelGeo() {
    try {
      return JSON.parse(localStorage.getItem(PANEL_GEO_KEY) || 'null');
    } catch {
      return null;
    }
  }

  function savePanelGeo(panel) {
    try {
      const r = panel.getBoundingClientRect();
      localStorage.setItem(
        PANEL_GEO_KEY,
        JSON.stringify({
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
        }),
      );
    } catch {}
  }

  function applyPanelGeo(panel) {
    const geo = loadPanelGeo();
    const maxW = Math.max(360, window.innerWidth - 24);
    const maxH = Math.max(420, window.innerHeight - 24);
    // Prefer remembered size; bump legacy compact panels to the current floor.
    let w = geo?.width || 640;
    let h = geo?.height || 800;
    if (geo?.width && geo.width < 600) w = 640;
    if (geo?.height && geo.height < 740) h = 800;
    w = Math.min(maxW, Math.max(480, w));
    h = Math.min(maxH, Math.max(480, h));
    panel.style.width = `${w}px`;
    panel.style.height = `${h}px`;
    if (geo && Number.isFinite(geo.left) && Number.isFinite(geo.top)) {
      panel.style.left = `${Math.max(8, Math.min(geo.left, window.innerWidth - w - 8))}px`;
      panel.style.top = `${Math.max(8, Math.min(geo.top, window.innerHeight - h - 8))}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    }
  }

  function ensureDom() {
    if (document.getElementById('pcwr-root')) return;
    const root = document.createElement('div');
    root.id = 'pcwr-root';
    root.innerHTML = `
      <button type="button" id="pcwr-fab" title="PokeCatch 助手 ${PCWR.VERSION || ''}">助手</button>
      <div id="pcwr-panel" aria-label="PokeCatch 助手 ${PCWR.VERSION || ''}">
        <div class="pcwr-head">
          <b>PokeCatch 助手 <span class="pcwr-ver">v${PCWR.VERSION || ''}</span></b>
          <div class="pcwr-head-acts">
            <button type="button" data-act="help" title="说明" class="pcwr-help-btn">?</button>
            <button type="button" data-act="close" title="关闭">×</button>
          </div>
        </div>
        <div class="pcwr-tabs-wrap">
          <div class="pcwr-tabs">
            <button type="button" data-tab="zone">传说</button>
            <button type="button" data-tab="league">联盟</button>
            <button type="button" data-tab="event">活动</button>
            <button type="button" data-tab="train">练级</button>
          </div>
          <div class="pcwr-tabs predict">
            <button type="button" data-tab="shiny">闪光</button>
            <button type="button" data-tab="stones">超级石</button>
            <button type="button" data-tab="capture">捕捉</button>
            <button type="button" data-tab="dex">收集</button>
            <button type="button" data-tab="journal">记录</button>
          </div>
        </div>
        <div class="pcwr-body" id="pcwr-body"></div>
        <div class="pcwr-resize" title="拖拽调整大小" aria-label="调整大小"></div>
      </div>
    `;
    document.documentElement.appendChild(root);

    root.querySelector('#pcwr-fab').addEventListener('click', () => {
      state.open = !state.open;
      hideMonPreview();
      render();
    });

    const panel = root.querySelector('#pcwr-panel');
    applyPanelGeo(panel);
    panel.addEventListener('click', onPanelClick);
    panel.addEventListener('input', (e) => {
      const el = e.target;
      if (el?.matches?.('input[data-act="capture-query"]')) {
        state.captureQuery = el.value || '';
        const body = document.getElementById('pcwr-body');
        if (body && state.tab === 'capture') {
          const keep = el.selectionStart;
          body.innerHTML = predictTabHtml('capture');
          const again = body.querySelector('input[data-act="capture-query"]');
          if (again) {
            again.focus();
            try {
              again.setSelectionRange(keep, keep);
            } catch {}
          }
        }
        return;
      }
      if (el?.matches?.('input[data-act="journal-day"]')) {
        state.journalDay = el.value || '';
        render();
      }
    });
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

    const handle = panel.querySelector('.pcwr-resize');
    let resize = null;
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const r = panel.getBoundingClientRect();
      resize = {
        x: e.clientX,
        y: e.clientY,
        w: r.width,
        h: r.height,
        left: r.left,
        top: r.top,
      };
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (!resize) return;
      const maxW = window.innerWidth - resize.left - 8;
      const maxH = window.innerHeight - resize.top - 8;
      const w = Math.min(maxW, Math.max(480, resize.w + (e.clientX - resize.x)));
      const h = Math.min(maxH, Math.max(480, resize.h + (e.clientY - resize.y)));
      panel.style.width = `${w}px`;
      panel.style.height = `${h}px`;
      panel.style.left = `${resize.left}px`;
      panel.style.top = `${resize.top}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    });
    handle.addEventListener('pointerup', () => {
      resize = null;
      savePanelGeo(panel);
    });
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

  function onPanelClick(e) {
    const mon = e.target.closest('.pcwr-mon');
    if (mon?.dataset?.name) {
      e.preventDefault();
      copyMonName(mon);
      return;
    }
    const t = e.target.closest(
      '[data-act],[data-tab],[data-calc],[data-best],[data-target],[data-pane],[data-tlane],[data-stone-pane],[data-set-target],[data-dex],[data-recalc]',
    );
    if (!t) return;
    if (t.dataset.tab) {
      // 化石已并入闪光；旧状态 / 缓存仍可能指向 fossils
      state.tab = t.dataset.tab === 'fossils' ? 'shiny' : t.dataset.tab;
      state.help = false;
      render();
      return;
    }
    if (t.dataset.stonePane) {
      state.stonePane =
        t.dataset.stonePane === 'raid' ? 'raid' : 'field';
      render();
      return;
    }
    if (t.dataset.setTarget != null) {
      const id = t.dataset.setTarget === '' ? null : +t.dataset.setTarget;
      PCWR.predictCapture?.setTargetId?.(Number.isFinite(id) ? id : null);
      render();
      return;
    }
    if (t.dataset.dex != null) {
      PCWR.predictCapture?.setTargetId?.(+t.dataset.dex);
      state.captureQuery = '';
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
    if (act === 'goto-event') {
      state.tab = 'event';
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
    if (act === 'journal-missed') {
      state.journalMissedOnly = !state.journalMissedOnly;
      render();
      return;
    }
    if (act === 'toggle-done-raids') {
      state.showDoneRaids = !state.showDoneRaids;
      render();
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
      PCWR.sim.stop();
      return;
    }
    if (t.dataset.recalc) {
      const [kind, key] = String(t.dataset.recalc).split('::');
      if (kind === 'chance') runCalc(key, false, true);
      else if (kind === 'best') runCalc(key, true, true);
      else if (kind === 'target') runTarget(key, true);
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
    }
  }

  async function runCalc(key, findBest, force = false) {
    const fight = PCWR.fights.findFight(key);
    if (!fight || PCWR.sim.busy()) return;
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
        ? await PCWR.sim.search(fight, { onProgress })
        : await PCWR.sim.chanceOnly(fight, { onProgress });
      state.results[key] = prevTarget ? { ...res, target: prevTarget } : res;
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
    if (PCWR.sim.busy()) return;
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
    if (!fight || PCWR.sim.busy()) return;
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
      const target = await PCWR.target.searchTarget(fight, { onProgress });
      state.results[key] = { ...prev, target };
      state.panes[key] = 'target';
      const lanes = target?.lanes || [];
      state.targetLane[key] =
        lanes.find((l) => l.lane === 'mid' && !l.none && !l.off)?.lane ||
        lanes.find((l) => l.ok)?.lane ||
        lanes.find((l) => l.lane === 'mid')?.lane ||
        lanes[0]?.lane;
      const liveFp = PCWR.cache?.fingerprint?.('target', fight) || fp;
      PCWR.cache?.set?.(key, 'target', liveFp, target);
      setCacheMeta(key, 'target', liveFp, Date.now());
      PCWR.bridge.exposeDebug({ lastTarget: { key, target, cached: false } });
    } catch (err) {
      if (String(err?.message) !== 'stopped') {
        state.results[key] = {
          ...prev,
          target: { failed: true, error: String(err?.message || err) },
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

  function scoreHtml(label, row) {
    if (!row) return '';
    if (row.dmg != null) {
      return (
        `<div class="pcwr-row"><span class="pcwr-label">${label}</span>` +
        `<span class="pcwr-pct">${row.dmg}</span>` +
        ` <span class="pcwr-label">伤害（${row.lo}–${row.hi}）· ~${row.secs}s</span></div>`
      );
    }
    if (row.wins == null || row.n == null) return '';
    const cls = row.wins > 0 ? 'pcwr-pct' : 'pcwr-pct zero';
    return (
      `<div class="pcwr-row"><span class="pcwr-label">${label}</span>` +
      `<span class="${cls}">${row.wins}/${row.n}</span>` +
      (row.pct != null
        ? ` <span class="pcwr-label">(${row.pct}%)</span>`
        : '') +
      (row.n
        ? ` <span class="pcwr-label">· ${row.n} 局抽样</span>`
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

  function targetLaneBody(lane, fight) {
    if (!lane) return `<div class="pcwr-row">暂无此档结果</div>`;
    if (lane.shut) return `<div class="pcwr-row">区域关闭</div>`;
    if (lane.off) return `<div class="pcwr-row">当前不可挑战</div>`;
    if (lane.none) return `<div class="pcwr-row">候选不足</div>`;
    const team = lane.team;
    const badge = lane.ok
      ? `<span class="pcwr-pct">≥90%</span>`
      : `<span class="pcwr-pct zero">未达 90%</span>`;
    let html = `<div class="pcwr-row">${badge}`;
    if (team?.wins != null && team?.n != null) {
      html += ` <span class="pcwr-label">${team.wins}/${team.n}`;
      if (team.pct != null) html += ` (${team.pct}%)`;
      html += `</span>`;
    }
    html += `</div>`;
    if (lane.lane === 'ceiling' || lane.ceiling) {
      html += `<div class="pcwr-pred-meta">假想满级全图鉴（含传说/Mega），按本关克制搜索理论上限；不一定能到 90%。</div>`;
    } else {
      html += `<div class="pcwr-pred-meta">成型档：不新开传说，Mega 按超级石难度截断；已有传说/一键队会保底参与比较。可能低于游戏「一键优化」（它可用全部已有传说）。找阵容/当前才对齐一键队。</div>`;
    }
    if (lane.diag?.hint) {
      html += `<div class="pcwr-pred-meta">诊断：平均进度 ${esc(String(lane.diag.prog))}%，${esc(lane.diag.hint)}</div>`;
    }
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
    if (target.off) return `<div class="pcwr-row">当前不可跑目标阵容</div>`;
    if (target.failed) {
      return `<div class="pcwr-row">失败：${esc(target.error || '')}</div>`;
    }
    const lanes = target.lanes || [];
    if (!lanes.length) return `<div class="pcwr-row">无结果</div>`;
    const cur =
      state.targetLane[fight.key] ||
      lanes.find((l) => l.lane === 'mid')?.lane ||
      lanes.find((l) => l.ok)?.lane ||
      lanes[0].lane;
    if (!state.targetLane[fight.key]) state.targetLane[fight.key] = cur;
    const lane = lanes.find((l) => l.lane === cur) || lanes[0];
    let html = `<div class="pcwr-subpanes">`;
    for (const l of lanes) {
      html += `<button type="button" data-tlane="${esc(l.lane)}" class="${
        l.lane === lane.lane ? 'on' : ''
      }">${esc(l.label)}</button>`;
    }
    html += `</div>`;
    html += targetLaneBody(lane, fight);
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
      if (res.sameAvail || res.same) {
        return `<div class="pcwr-row"><span class="pcwr-label">已是可用最优</span></div>` +
          monsHtml(row.held || row.uids, fight, { best: true }) +
          alliesHtml(row, fight, res);
      }
      return (
        scoreHtml('可用最优', row) +
        monsHtml(row.uids, fight, { best: true }) +
        alliesHtml(row, fight, res)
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
    return '';
  }

  function panesBar(fight, res) {
    const key = fight.key;
    const cur = state.panes[key] || 'now';
    const hasDual = !!(res?.dual || (res?.available && res?.owned));
    const hasTarget = !!res?.target;
    const tabs = [
      { id: 'now', label: '当前' },
      ...(hasDual ? [{ id: 'avail', label: '可用最优' }] : []),
      ...(hasDual ? [{ id: 'owned', label: '已有最优' }] : []),
      ...(hasTarget ? [{ id: 'target', label: '目标' }] : []),
    ];
    if (tabs.length <= 1) return '';
    let html = `<div class="pcwr-panes">`;
    for (const t of tabs) {
      html += `<button type="button" data-pane="${t.id}" class="${
        t.id === cur ? 'on' : ''
      }">${t.label}</button>`;
    }
    html += `</div>`;
    return html;
  }

  function resultHtml(fight) {
    const res = state.results[fight.key];
    const busy = state.progress?.key === fight.key;
    const prog = busy
      ? `<div class="pcwr-row" data-prog="${esc(fight.key)}">${esc(progText(state.progress))}</div>`
      : '';

    if (!res && !busy) {
      return (
        prog +
        teamPaneBody(fight, null, 'now') +
        actionsHtml(fight)
      );
    }
    if (res?.shut && !res?.target) {
      return (
        `<div class="pcwr-row">${
          fight.kind === 'elite'
            ? '精英传说当前时段未开放，且找不到下次开放时间'
            : '区域当前关闭，稍后才能模拟'
        }</div>` + actionsHtml(fight)
      );
    }
    if (res?.off && !res?.now && !res?.best && !res?.available && !res?.target) {
      return (
        prog +
        `<div class="pcwr-row">${
          fight.kind === 'raid'
            ? '团体战未就绪、未抽同伴，或今日已捕获'
            : fight.kind === 'wb'
              ? '当前阶段不可攻击，或今日次数已用完'
              : '当前不可挑战'
        }</div>` +
        actionsHtml(fight)
      );
    }
    if (res?.none && !res?.target) {
      return prog + `<div class="pcwr-row">可上场宝可梦或同伴不足</div>` + actionsHtml(fight);
    }
    if (res?.empty && !res?.target) {
      return `<div class="pcwr-row">队伍为空（请在游戏里先组队）</div>` + actionsHtml(fight);
    }
    if (res?.failed && !res?.target) {
      return `<div class="pcwr-row">计算失败：${esc(res.error || '')}</div>` + actionsHtml(fight);
    }

    const pane = state.panes[fight.key] || 'now';
    const valid = new Set(['now']);
    if (res?.dual || (res?.available && res?.owned)) {
      valid.add('avail');
      valid.add('owned');
    }
    if (res?.target) valid.add('target');
    const show = valid.has(pane) ? pane : 'now';
    if (show !== pane) state.panes[fight.key] = show;

    return (
      prog +
      cacheNoteHtml(fight.key) +
      panesBar(fight, res) +
      `<div class="pcwr-pane-body">${teamPaneBody(fight, res, show)}</div>` +
      actionsHtml(fight)
    );
  }

  function actionsHtml(fight) {
    const busy = PCWR.sim.busy();
    const thisBusy = state.progress?.key === fight.key;
    const shield = fight.kind === 'wb' && fight.st?.phase === 'shield';
    const bestLabel = shield ? '找更高伤' : '找阵容';
    const calcLabel = shield ? '估算伤害' : '计算胜率';
    const meta = state.cacheMeta[fight.key] || {};
    const recalc = [];
    if (meta.chance) {
      recalc.push(
        `<button type="button" data-recalc="chance::${esc(fight.key)}" ${busy ? 'disabled' : ''}>重算胜率</button>`,
      );
    }
    if (meta.best) {
      recalc.push(
        `<button type="button" data-recalc="best::${esc(fight.key)}" ${busy ? 'disabled' : ''}>重算阵容</button>`,
      );
    }
    if (meta.target) {
      recalc.push(
        `<button type="button" data-recalc="target::${esc(fight.key)}" ${busy ? 'disabled' : ''}>重算目标</button>`,
      );
    }
    const targetBtn =
      fight.kind === 'mega'
        ? ''
        : `<button type="button" data-target="${esc(fight.key)}" ${busy ? 'disabled' : ''}>目标</button>`;
    return `<div class="pcwr-actions">
      <button type="button" class="primary" data-calc="${esc(fight.key)}" ${busy ? 'disabled' : ''}>${calcLabel}</button>
      <button type="button" data-best="${esc(fight.key)}" ${busy ? 'disabled' : ''}>${bestLabel}</button>
      ${targetBtn}
      ${recalc.join('')}
      ${thisBusy ? `<button type="button" data-act="stop">停止</button>` : ''}
    </div>`;
  }

  function fightCard(fight) {
    const img =
      fight.kind === 'zone' ||
      fight.kind === 'elite' ||
      fight.kind === 'raid' ||
      fight.kind === 'wb' ||
      fight.kind === 'mega'
        ? PCWR.bridge.spriteUrl(
            fight.foe,
            (fight.kind === 'elite' && fight.tier === 6) || !!fight.shiny,
          )
        : '';
    return `<div class="pcwr-fight" data-key="${esc(fight.key)}">
      <div class="pcwr-fight-h">
        ${img ? `<img src="${esc(img)}" alt="" />` : ''}
        <div class="pcwr-meta">
          <b>${esc(fight.title)}</b>
          <span>${esc(fight.subtitle || '')}${fight.here ? ' · 进行中' : ''}</span>
        </div>
      </div>
      ${resultHtml(fight)}
    </div>`;
  }

  function emptyMsg(tab) {
    if (tab === 'zone') return '当前没有可模拟的传说或精英传说。';
    if (tab === 'league') return '没有可模拟的联盟：剧情未进入且没有开放的精英联盟。';
    if (tab === 'train') return '练级推荐需要已解锁的剧情章节。';
    if (PREDICT_TABS.has(tab)) return '预测模块未加载。';
    return '活动未开放：没有超级团体战天气窗口、世界首领未开启，或今日团体战未解锁。掉落看「超级石」，胜率在本页窗口开放时出现。';
  }

  function fmtPct(p) {
    if (p == null || !Number.isFinite(p)) return '—';
    return `${(p * 100).toFixed(2)}%`;
  }

  function kindLabel(kind) {
    if (kind === 'single') return '野外单遇掉落';
    if (kind === 'spot') return '定点拾取';
    if (kind === 'challenge') return '超级团体战';
    return kind || '';
  }

  function predictRefreshBar(extra = '') {
    return (
      `<div class="pcwr-actions pcwr-actions-top">` +
      `<button type="button" data-act="predict-refresh">刷新</button>` +
      extra +
      `</div>`
    );
  }

  function fossilsSectionHtml() {
    const res = PCWR.predictFossils?.predictFossils?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-pred-h">化石闪光</div>
        <div class="pcwr-row pcwr-dim">${esc(res?.reason || '暂时算不出化石闪光')}</div>`;
    }
    let next;
    if (!res.next) {
      next = '很远，暂未算到下一只要出闪光的领取';
    } else if (res.next.shinyAtBase) {
      next = `大约再领 ${res.next.remaining} 只时必闪（该化石所属地区达不达成都会闪）`;
    } else if (res.next.shinyIfDex) {
      next = `大约再领 ${res.next.remaining} 只时：只有领取时「该化石所属地区」已达成全收集才会闪；未达成则是普通`;
    } else {
      next = `大约再领 ${res.next.remaining} 只时，按当前算法还算不到闪光`;
    }
    let batches = '';
    for (const b of res.batches || []) {
      const status =
        b.status === 'ready' ? '可以领了' : '还在地下探险';
      batches += `<div class="pcwr-pred-card"><b>探险舱 ${b.bay ?? b.slot + 1} · ${status}</b>`;
      for (const f of b.fossils || []) {
        const shine =
          f.shiny == null
            ? '探险没结束，先不判定'
            : f.shiny
              ? '领到会是闪光'
              : '领到是普通';
        batches += `<div class="pcwr-pred-meta">${esc(f.name)} Lv.${f.level ?? '?'} · ${shine}</div>`;
      }
      batches += `</div>`;
    }
    return `<div class="pcwr-pred-h">化石闪光</div>
      ${res.note ? `<div class="pcwr-pred-meta">${esc(res.note)}</div>` : ''}
      <div class="pcwr-row"><span class="pcwr-label">下一次闪光化石</span>${esc(next)}</div>
      <div class="pcwr-pred-h">你当前的探险化石</div>
      <div class="pcwr-pred-list">${batches || '<div class="pcwr-row pcwr-dim">现在没有正在进行或待领取的化石</div>'}</div>`;
  }

  function shinyTabHtml() {
    const res = PCWR.predictShiny?.predictShiny?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-predict">${predictRefreshBar()}
        <div class="pcwr-row">${esc(res?.reason || '暂时算不出闪光')}</div>
        ${fossilsSectionHtml()}
      </div>`;
    }
    const rateTxt = res.dexComplete
      ? `本区已达成 · 普通野外 ${res.rateLabel || '1/1024'}`
      : `本区未达成 · 普通野外 ${res.rateLabel || '1/2048'}`;
    const nat = res.nextNatural?.remaining;
    const boost = res.nextBoosted?.remaining;
    const berryOnly = res.nextBerryOnly?.remaining;
    const berryOn = res.shinyBuff > 1;
    const actual = berryOn ? boost : nat;
    const actualLabel = berryOn ? '按你现在（已吃星桃）' : '按你现在（没吃星桃）';
    const rows = (res.natural || [])
      .slice(0, 6)
      .map(
        (h, i) =>
          `<div class="pcwr-pred-card"><b>自然闪 #${i + 1} · 约 ${h.remaining} 场后</b><div class="pcwr-pred-meta">不吃星桃也会出</div></div>`,
      )
      .join('');
    const berryRows = (res.berryOnly || [])
      .slice(0, 4)
      .map(
        (h, i) =>
          `<div class="pcwr-pred-card"><b>星桃专属 #${i + 1} · 约 ${h.remaining} 场后</b><div class="pcwr-pred-meta">只有吃星桃才会闪</div></div>`,
      )
      .join('');
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">野外闪光 · ${esc(res.regionName || '当前地区')} · ${esc(rateTxt)}${
        berryOn ? ' · 星桃果生效中' : ''
      }</div>
      ${
        res.note
          ? `<div class="pcwr-pred-meta">${esc(res.note)}</div>`
          : ''
      }
      ${
        res.tip
          ? `<div class="pcwr-pred-card"><b>怎么吃星桃</b><div class="pcwr-pred-meta">${esc(res.tip)}</div></div>`
          : ''
      }
      <div class="pcwr-row"><span class="pcwr-label">${esc(actualLabel)}</span>${
        actual != null
          ? `下一只闪光大约再打 <span class="pcwr-pct">${actual}</span> 场`
          : '很远，暂未算到'
      }</div>
      <div class="pcwr-row"><span class="pcwr-label">下一只自然闪</span>${
        nat != null ? `约 <span class="pcwr-pct">${nat}</span> 场（不吃也会）` : '—'
      }</div>
      <div class="pcwr-row"><span class="pcwr-label">下一只星桃专属</span>${
        berryOnly != null
          ? `约 <span class="pcwr-pct">${berryOnly}</span> 场（必须吃星桃）`
          : '近期没有'
      }</div>
      <div class="pcwr-pred-h">自然闪（不吃星桃也会出）</div>
      <div class="pcwr-pred-list">${rows || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
      <div class="pcwr-pred-h">星桃专属（只有吃了才闪）</div>
      <div class="pcwr-pred-list">${berryRows || '<div class="pcwr-row pcwr-dim">近期没有</div>'}</div>
      ${fossilsSectionHtml()}
    </div>`;
  }

  function stoneOwnLine(s) {
    if (s.complete) {
      return s.shinyOnly ? '异色石已有' : '普通石和异色石都有了';
    }
    if (s.shinyOnly) {
      if (s.haveNormal && !s.haveShiny) return '普通石已有 · 还差异色石';
      if (s.haveShiny) return '异色石已有';
      return '还差异色石（本入口掉异色）';
    }
    if (s.haveNormal && !s.haveShiny) return '普通石已有 · 还差异色石';
    if (!s.haveNormal && s.haveShiny) return '异色石已有 · 还差普通石';
    if (s.haveNormal && s.haveShiny) return '普通石和异色石都有了';
    return '普通 / 异色都还没有';
  }

  function stoneCard(s) {
    const next = s.next
      ? `大约再有效 ${s.next.remaining} 次后掉下一颗${s.next.shiny ? '（异色石）' : '（普通石）'}`
      : s.wait
        ? `已经刷出来了，去地图上捡${s.wait.shiny ? '（异色石）' : '（普通石）'}`
        : s.complete
          ? stoneOwnLine(s)
          : '暂时算不到下一颗';
    const own = stoneOwnLine(s);
    const placeArr = Array.isArray(s.places)
      ? s.places
      : s.places
        ? [s.places]
        : [];
    const places = placeArr.map(String).filter(Boolean).join('；');
    const when =
      s.whenLabel ||
      (s.when
        ? {
            day: '白天',
            morning: '早晨',
            night: '夜间',
            rain: '下雨',
            storm: '暴风雨',
            blizzard: '暴风雪',
            snow: '下雪',
            gale: '大风',
            sun: '大晴天',
            fog: '起雾',
          }[s.when] || s.when
        : '');
    const where = places
      ? `地点：${places}`
      : s.hint
        ? `地点：${s.hint}`
        : '';
    const farm = s.farm || {};
    const badgeClass = farm.now
      ? ' now'
      : farm.timeOk
        ? ' soon'
        : farm.etaLabel
          ? ' wait'
          : '';
    const badge = farm.badge
      ? `<span class="pcwr-stone-badge${badgeClass}">${esc(farm.badge)}</span>`
      : '';
    const goWin =
      s.kind === 'challenge' && farm.now && !s.complete
        ? `<div class="pcwr-actions"><button type="button" class="primary" data-act="goto-event">看胜率</button></div>`
        : '';
    return `<div class="pcwr-pred-card${farm.now ? ' pcwr-stone-now' : farm.timeOk ? ' pcwr-stone-soon' : ''}">
      <div class="pcwr-stone-title"><b>${esc(s.name)}</b>${badge}</div>
      ${farm.detail ? `<div class="pcwr-stone-status">${esc(farm.detail)}</div>` : ''}
      <div class="pcwr-pred-meta">${esc(kindLabel(s.kind))}${when ? ` · ${esc(when)}` : ''} · ${esc(next)}</div>
      ${s.rules ? `<div class="pcwr-pred-meta">条件：${esc(s.rules)}</div>` : ''}
      ${!s.complete ? `<div class="pcwr-pred-meta">${esc(own)}</div>` : ''}
      ${where ? `<div class="pcwr-pred-meta">${esc(where)}</div>` : ''}
      ${goWin}
    </div>`;
  }

  /** 有效次数：待捡=0，有推算=remaining，否则无限大。 */
  function stoneRemainKey(s) {
    if (s?.wait) return 0;
    const n = s?.next?.remaining;
    if (n != null && Number.isFinite(+n)) return Math.max(0, +n);
    return Number.POSITIVE_INFINITY;
  }

  function stoneEtaKey(s) {
    if (s?.farm?.now || s?.farm?.timeOk) return 0;
    const h = s?.farm?.etaHours;
    if (h != null && Number.isFinite(+h)) return Math.max(0, +h);
    return Number.POSITIVE_INFINITY;
  }

  function stoneSortKey(a, b) {
    const an = a?.farm?.now ? 0 : a?.farm?.timeOk ? 1 : 2;
    const bn = b?.farm?.now ? 0 : b?.farm?.timeOk ? 1 : 2;
    return (
      an - bn ||
      stoneEtaKey(a) - stoneEtaKey(b) ||
      stoneRemainKey(a) - stoneRemainKey(b) ||
      String(a.name || '').localeCompare(String(b.name || ''), 'zh')
    );
  }

  function stonesTabHtml() {
    const res = PCWR.predictMega?.predictMegaStones?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-predict">${predictRefreshBar()}
        <div class="pcwr-row">${esc(res?.reason || '暂时算不出超级石')}</div></div>`;
    }
    const pane = state.stonePane === 'raid' ? 'raid' : 'field';
    const field = [...(res.singles || []), ...(res.spots || [])];
    const raids = [...(res.challenges || [])];
    const pool = pane === 'raid' ? raids : field;
    const open = pool
      .filter((s) => !s.complete && (s.next || s.wait))
      .sort(stoneSortKey);
    const rest = pool
      .filter((s) => s.complete || !(s.next || s.wait))
      .sort(stoneSortKey);
    const hint =
      pane === 'raid'
        ? '超级团体战：天气开放时才打得成。窗口内可到「活动」页用当前 6 人队算胜率。'
        : '野外 / 地图：可刷优先，再按有效次数';
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">${esc(res.note || '')}</div>
      <div class="pcwr-subpanes">
        <button type="button" data-stone-pane="field" class="${pane === 'field' ? 'on' : ''}">野外</button>
        <button type="button" data-stone-pane="raid" class="${pane === 'raid' ? 'on' : ''}">超级团体战</button>
      </div>
      <div class="pcwr-pred-h">${esc(hint)}</div>
      <div class="pcwr-pred-list">${open.map(stoneCard).join('') || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
      <div class="pcwr-pred-h">其它或已集齐</div>
      <div class="pcwr-pred-list">${rest.slice(0, 12).map(stoneCard).join('') || '<div class="pcwr-row pcwr-dim">暂无</div>'}</div>
    </div>`;
  }

  function captureWildHtml(wild, targetName) {
    if (!wild) return '';
    if (wild.status === 'absent' || (wild.status !== 'ready' && !wild.spots?.length)) {
      return `<div class="pcwr-pred-card"><b>野外</b>
        <div class="pcwr-pred-meta">${esc(targetName || '')} · ${esc(
          wild.reason || '图鉴路线里遇不到',
        )}</div>
      </div>`;
    }
    if (wild.status !== 'ready') {
      return `<div class="pcwr-pred-card"><b>野外</b>
        <div class="pcwr-pred-meta">${esc(wild.reason || '暂时算不出')}</div></div>`;
    }
    const cards = (wild.spots || [])
      .map((s) => {
        return `<div class="pcwr-pred-card${s.lock ? ' pcwr-dim' : ''}"><b>野外</b>
          <div class="pcwr-pred-meta">${esc(s.line || '')}${
            s.lock ? ' · 未解锁' : ''
          }</div>
        </div>`;
      })
      .join('');
    return (
      cards +
      (wild.note
        ? `<div class="pcwr-row pcwr-dim">${esc(wild.note)}</div>`
        : '')
    );
  }

  function captureTabHtml() {
    const q = state.captureQuery || '';
    const res = PCWR.predictCapture?.predictCapture?.();
    const hits = q ? PCWR.predictCapture?.searchDex?.(q, 20) || [] : [];
    const target = res?.target;
    const wild = res?.wild;
    let body = `<div class="pcwr-predict">
      ${predictRefreshBar(
        target || res?.targetId
          ? `<button type="button" data-set-target="">清除目标</button>`
          : '',
      )}
      <div class="pcwr-pred-h">搜索目标：按图鉴章节/路线列出野外还要约多少场；下面是下一只闪光场的抓住率（果子）。</div>
      <input type="search" data-act="capture-query" placeholder="输入中文名或编号" value="${esc(q)}" />`;
    if (hits.length) {
      body += hits
        .map(
          (h) =>
            `<button type="button" class="pcwr-dex-hit${res?.targetId === h.id ? ' on' : ''}" data-dex="${h.id}">
              <img src="${esc(h.sprite)}" alt="" /><span>${esc(h.name)}（${h.id}）· 游戏捕获值 ${h.captureRate ?? '—'}</span>
            </button>`,
        )
        .join('');
    }
    if (res?.targetId) {
      body += `<div class="pcwr-pred-h">野外（按章节）</div>`;
      body += captureWildHtml(wild, target?.name);
      body += `<div class="pcwr-pred-h">闪光场抓住率（参考）</div>`;
      if (target?.remaining != null) {
        body += `<div class="pcwr-pred-card"><b>目标：${esc(target.name)}</b>
          <div class="pcwr-pred-meta">按大约 ${target.remaining} 场后的那只闪光来算 · 不吃果时抓住率约 ${fmtPct(target.baseP)}</div></div>`;
        body += (target.scenarios || [])
          .map(
            (s) =>
              `<div class="pcwr-pred-card"><b>${esc(s.label)}</b>
                <div class="pcwr-pred-meta">抓住率约 ${fmtPct(s.probability)} · ${
                  s.success == null ? '还不能判定' : s.success ? '这次球会成功' : '这次球会失败'
                }</div></div>`,
          )
          .join('');
      } else {
        body += `<div class="pcwr-row pcwr-dim">暂时算不到下一只闪光场，普通遭遇仍可用。</div>`;
      }
    }
    body += `</div>`;
    return body;
  }

  function dexTabHtml() {
    const res = PCWR.predictDex?.predictDex?.();
    if (!res || res.status !== 'ready') {
      return `<div class="pcwr-predict">${predictRefreshBar()}
        <div class="pcwr-row">${esc(res?.reason || '暂时算不出收集进度')}</div></div>`;
    }
    const rows = (res.regions || [])
      .map((r) => {
        const open = !!state.dexOpen[r.key];
        const status = r.complete
          ? '已达成 · 本区野外/化石异色 ×2'
          : `未达成 · 收录还差 ${r.missing.length} 种`;
        const heldTxt =
          r.held != null && r.held !== r.have
            ? ` · 当前持有 ${r.held}/${r.total}`
            : '';
        const miss = open
          ? `<div class="pcwr-dex-miss">${(r.missing || [])
              .map(
                (m) =>
                  `<span class="pcwr-dex-chip" title="#${m.id}">` +
                  `<img src="${esc(m.sprite)}" alt="" width="28" height="28" />` +
                  `<span>${esc(m.name)}</span></span>`,
              )
              .join('') || '<span class="pcwr-dim">无</span>'}</div>`
          : '';
        return `<button type="button" class="pcwr-pred-card pcwr-dex-reg${r.complete ? ' ok' : ''}" data-act="dex-toggle" data-reg="${esc(r.key)}">
          <b>${esc(r.name)} · 收录 ${r.have}/${r.total}${heldTxt}</b>
          <div class="pcwr-pred-meta">${esc(status)}${r.complete ? '' : open ? ' · 点击收起' : ' · 点击看缺口'}</div>
          ${miss}
        </button>`;
      })
      .join('');
    return `<div class="pcwr-predict">
      ${predictRefreshBar()}
      <div class="pcwr-pred-h">${esc(res.note || '')}</div>
      <div class="pcwr-row"><span class="pcwr-label">达成</span>已达成地区 <span class="pcwr-pct">${res.completeCount}</span>/${res.regionCount} · 缺口合计 <span class="pcwr-pct">${res.missingTotal}</span> 种</div>
      <div class="pcwr-pred-list">${rows}</div>
    </div>`;
  }

  function journalTabHtml() {
    const day =
      state.journalDay ||
      PCWR.predictJournal?.dayKey?.(Date.now()) ||
      '';
    const rows =
      PCWR.predictJournal?.listByDay?.(day, {
        missedOnly: state.journalMissedOnly,
      }) || [];
    const list = rows
      .map((r) => {
        const st =
          r.status === 'caught'
            ? '已抓住'
            : r.status === 'missed'
              ? '跑了 / 没抓'
              : '结果还不确定';
        const t = new Date(r.at).toLocaleTimeString();
        return `<div class="pcwr-pred-card"><b>${esc(r.name)}</b>
          <div class="pcwr-pred-meta">${t} · ${st}</div></div>`;
      })
      .join('');
    return `<div class="pcwr-predict">
      ${predictRefreshBar(
        `<button type="button" data-act="journal-missed">${
          state.journalMissedOnly ? '显示全部' : '只看没抓住的'
        }</button>`,
      )}
      <div class="pcwr-pred-h">按日期看你遇到过的野外闪光。关掉面板也会继续记。</div>
      <input type="date" data-act="journal-day" value="${esc(day)}" />
      <div class="pcwr-pred-list">${list || '<div class="pcwr-row pcwr-dim">这天还没有记录</div>'}</div>
    </div>`;
  }

  function helpHtml() {
    return `<div class="pcwr-predict pcwr-help">
      <div class="pcwr-pred-h">只读：在本地副本上算，不改队伍、不写存档。推荐请到游戏里手动换上。</div>
      <div class="pcwr-pred-card"><b>这场怎么打</b>
        <div class="pcwr-pred-meta">传说 / 联盟 / 活动。活动里：天气窗超级团体战 → 世界首领 → 今日团体战。掉落在「超级石」，胜率在「活动」。点「计算胜率」用当前队（60 局抽样会抖）。「找阵容」不得弱于当前队。「目标」是假想满级档，可能低于一键优化。</div></div>
      <div class="pcwr-pred-card"><b>去哪练</b>
        <div class="pcwr-pred-meta">练级：按当前 6 人队估 XP/步，并结合升级果拐点。结果按队伍指纹缓存，点「重算练级」刷新。</div></div>
      <div class="pcwr-pred-card"><b>下一闪 / 下一石</b>
        <div class="pcwr-pred-meta">闪光含野外与化石。超级石分野外与超级团体战；时段未到会显示大约几小时后。无固定道路的石（如班基拉斯）任意处打赢目标精灵即计次。</div></div>
      <div class="pcwr-pred-card"><b>图鉴与记录</b>
        <div class="pcwr-pred-meta">收集看图鉴收录（进化过即算），与游戏 ✨×2 一致；达成后仅本区野外/化石异色 ×2。记录按本机日期记下野外闪光。</div></div>
      <div class="pcwr-pred-meta">拖标题栏移动面板，右下角改大小。点精灵格复制中文名。扩展页若显示 Service Worker 无效，只要页内「助手」能开就可以忽略。</div>
    </div>`;
  }

  function predictTabHtml(tab) {
    try {
      const run = () => {
        if (tab === 'shiny' || tab === 'fossils') return shinyTabHtml();
        if (tab === 'stones') return stonesTabHtml();
        if (tab === 'capture') return captureTabHtml();
        if (tab === 'dex') return dexTabHtml();
        if (tab === 'journal') return journalTabHtml();
        return '';
      };
      // journal/capture/dex: UI filters; stones: 现在可刷 depends on live time/place
      if (
        tab === 'journal' ||
        tab === 'capture' ||
        tab === 'dex' ||
        tab === 'stones' ||
        !PCWR.cache?.memoPredict
      ) {
        return run();
      }
      return PCWR.cache.memoPredict(tab, run);
    } catch (err) {
      return `<div class="pcwr-row">预测失败：${esc(err?.message || err)}</div>`;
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
    const prog = busy
      ? `<div class="pcwr-row" data-prog="__train__">${esc(progText(state.progress))}</div>`
      : '';
    const res = state.trainResult;
    let body = '';
    const cacheNote =
      state.trainCacheMeta?.at && res && !res.failed && !busy
        ? `<div class="pcwr-pred-meta pcwr-cache-note">${esc(
            PCWR.cache.cacheAgeLabel(state.trainCacheMeta.at),
          )}</div>`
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
        (res.winPct != null ? ` <span class="pcwr-label">(${res.winPct}%，仅参考)</span>` : '') +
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
          body += `<div class="pcwr-row pcwr-dim">${esc(candy.summary)}</div>`;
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
        body += `<div class="pcwr-row pcwr-dim">${esc(tip)}</div>`;
      }
      body += `<div class="pcwr-row pcwr-dim">${esc(res.note || '')}</div>`;
    }
    const busyBtn = PCWR.sim.busy();
    const hasCached =
      !!state.trainCacheMeta?.at && res && !res.failed && !res.none;
    const actions = `<div class="pcwr-actions pcwr-actions-top pcwr-train-actions">
      <button type="button" data-act="refresh-train" ${busyBtn ? 'disabled' : ''}>刷新队伍</button>
      <button type="button" class="primary" data-act="run-train" ${busyBtn ? 'disabled' : ''}>推荐练级</button>
      ${
        hasCached
          ? `<button type="button" data-act="recalc-train" ${busyBtn ? 'disabled' : ''}>重算练级</button>`
          : ''
      }
      ${busy ? `<button type="button" data-act="stop">停止</button>` : ''}
    </div>`;
    return `<div class="pcwr-train" data-key="__train__">${actions}${trainPartyHtml()}${cacheNote}${prog}${body}</div>`;
  }

  function splitEventFights(fights) {
    const open = [];
    const done = [];
    for (const f of fights) {
      if (f.kind === 'raid' && f.done) done.push(f);
      else open.push(f);
    }
    return { open, done };
  }

  function render() {
    ensureDom();
    hideMonPreview();
    if (state.tab === 'fossils') state.tab = 'shiny';
    if (state.open) syncCacheValidity();
    const panel = document.getElementById('pcwr-panel');
    const body = document.getElementById('pcwr-body');
    panel.classList.toggle('open', state.open);
    document.querySelectorAll('#pcwr-panel .pcwr-tabs button').forEach((b) => {
      b.classList.toggle('on', b.dataset.tab === state.tab);
    });
    const helpBtn = panel.querySelector('.pcwr-help-btn');
    helpBtn?.classList.toggle('on', !!state.help);
    if (!state.open) return;
    if (state.help) {
      body.innerHTML = helpHtml();
      return;
    }

    const build = PCWR.bridge.buildInfo();
    let banner = '';
    if (!build.actual) {
      banner = `<div class="pcwr-banner bad">尚未读到游戏 BUILD，请刷新页面。</div>`;
    } else if (!build.match && !build.ok) {
      banner = `<div class="pcwr-banner bad">游戏构建 ${esc(build.actual)} 与扩展预期 ${esc(build.expected)} 不一致，已禁用计算。适配后更新扩展，或临时设 localStorage.pcwr-debug=1。</div>`;
    } else if (build.relaxed) {
      banner = `<div class="pcwr-banner">调试模式：BUILD ${esc(build.actual)} ≠ ${esc(build.expected)}，仍允许计算。</div>`;
    }

    if (!PCWR.bridge.ready()) {
      body.innerHTML = banner + `<div class="pcwr-empty">等待游戏加载…</div>`;
      return;
    }

    // Predict tabs still work when BUILD mismatches (read-only cursors); battle sim stays gated.
    if (!build.ok && !PREDICT_TABS.has(state.tab)) {
      body.innerHTML = banner + `<div class="pcwr-empty">构建未验证，无法计算。</div>`;
      return;
    }

    if (PREDICT_TABS.has(state.tab)) {
      if (!build.match) {
        banner += `<div class="pcwr-banner">游戏 BUILD 与扩展预期不一致，预测可能偏离实况。</div>`;
      }
      body.innerHTML = banner + predictTabHtml(state.tab);
      return;
    }

    if (!build.ok) {
      body.innerHTML = banner + `<div class="pcwr-empty">构建未验证，无法计算。</div>`;
      return;
    }

    if (state.tab === 'event') kickRaidSync();

    if (state.tab === 'train') {
      ensureTrainParty();
      body.innerHTML = banner + trainResultHtml();
      if (state.progress?.key) updateProgressRow();
      return;
    }

    const fights =
      state.tab === 'zone'
        ? PCWR.fights.listZones()
        : state.tab === 'league'
          ? PCWR.fights.listLeague()
          : PCWR.fights.listEvents();

    if (state.tab === 'event' && PCWR.fights.raidsPending?.()) {
      banner += `<div class="pcwr-banner">团体战今日首领尚未同步，正在拉取…也可先打开游戏「活动」页。</div>`;
    }

    if (!fights.length) {
      body.innerHTML = banner + `<div class="pcwr-empty">${emptyMsg(state.tab)}</div>`;
      return;
    }

    if (state.tab === 'event') {
      const { open, done } = splitEventFights(fights);
      let html = banner + open.map(fightCard).join('');
      if (done.length) {
        const n = done.length;
        html += `<button type="button" class="pcwr-fold" data-act="toggle-done-raids">${
          state.showDoneRaids ? `收起已捕获团体战（${n}）` : `已捕获团体战（${n}）`
        }</button>`;
        if (state.showDoneRaids) html += done.map(fightCard).join('');
      }
      body.innerHTML = html;
    } else {
      body.innerHTML = banner + fights.map(fightCard).join('');
    }

    if (state.progress?.key) updateProgressRow();
  }

  PCWR.ui = { render, state };
})();
