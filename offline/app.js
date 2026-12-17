/**
 * Offline Web Lab — recommend / BOX search / target upgrade paths on Rust WASM Workers.
 */
import { WasmPool, TIER_CONFIG, normalizeExclude } from '/js/wasm-pool.js';
import {
  importBoxWithData,
  rowsToPoolEntries,
  variantTag,
  banKey,
  parseBanKey,
} from '/js/box-import.js';

const HISTORY_KEY = 'pokecatch.offline.wasm.history.v1';
const BOX_KEY = 'pokecatch.offline.box.v1';
const MAX_HISTORY = 20;
const TARGET_PCT = 0.9;

const KIND_LABELS = {
  all: '全部玩法',
  zone: '普通传说（含沿途野生）',
  elite: '精英传说（I–V / 异色）',
  gym: '剧情联盟',
  league: '精英联盟',
  legmega: '周二传说超级团体战',
  mega: '天气窗超级团体战',
  wb: '世界首领（捕获 / 护盾）',
  raid: '今日闪光团体战（2+2）',
  candy: '糖果工厂（期望深度）',
};

const MODE_LABELS = {
  recommend: '全图鉴推荐',
  search: '盒内配对',
  target: '提升目标',
};

const TYPE_ZH = {
  normal: '一般', fire: '火', water: '水', grass: '草', electric: '电', ice: '冰',
  fighting: '格斗', poison: '毒', ground: '地面', flying: '飞行', psychic: '超能',
  bug: '虫', rock: '岩石', ghost: '幽灵', dragon: '龙', dark: '恶', steel: '钢', fairy: '妖精',
};

const $ = (id) => document.getElementById(id);

const state = {
  pool: new WasmPool(),
  fights: [],
  filteredFights: [],
  selectedKind: 'all',
  selectedFightKey: null,
  mode: 'recommend',
  tier: 'fast',
  level: 'max',
  /** @type {Set<string>} keys `${id}:${0|1}` */
  excludeKeys: new Set(),
  boxText: '',
  boxDoc: null,
  boxName: '',
  pendingDoc: null,
  history: [],
  running: false,
  cores: 0,
  meta: null,
};

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.slice(0, MAX_HISTORY) : [];
  } catch (err) {
    showStorageError(`无法读取本地历史记录：${err.message}`);
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, MAX_HISTORY)));
  } catch (err) {
    showStorageError(`本地历史记录写入失败：${err.message}`);
  }
}

function loadBox() {
  try {
    const raw = localStorage.getItem(BOX_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    showStorageError(`无法读取本地盒子：${err.message}`);
    return null;
  }
}

function saveBox() {
  try {
    if (!state.boxText || !state.boxDoc) {
      localStorage.removeItem(BOX_KEY);
      return;
    }
    localStorage.setItem(
      BOX_KEY,
      JSON.stringify({
        text: state.boxText,
        name: state.boxName || 'box.txt',
        savedAt: Date.now(),
      }),
    );
  } catch (err) {
    showStorageError(`本地盒子写入失败：${err.message}`);
  }
}

function showStorageError(msg) {
  const el = $('storageError');
  el.textContent = msg;
  el.hidden = !msg;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

function currentFight() {
  return state.fights.find((f) => f.key === state.selectedFightKey) || state.filteredFights[0] || null;
}

function hasBox() {
  return !!(state.boxDoc && state.boxDoc.rows?.length);
}

function boxPoolEntries() {
  const maxLv = state.pool.gameData?.config?.MAX_LEVEL || 100;
  return rowsToPoolEntries(state.boxDoc.rows, {
    maxLevel: state.mode !== 'search' || state.level === 'max',
    maxLv,
  });
}

function renderKinds() {
  const counts = new Map();
  for (const f of state.fights) {
    counts.set(f.kind, (counts.get(f.kind) || 0) + 1);
  }
  const order = ['all', 'zone', 'elite', 'gym', 'league', 'legmega', 'mega', 'wb', 'raid', 'candy'];
  const sel = $('kind');
  sel.innerHTML = '';
  for (const k of order) {
    if (k !== 'all' && !counts.has(k)) continue;
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k === 'all' ? KIND_LABELS.all : `${KIND_LABELS[k] || k}（${counts.get(k)}）`;
    sel.appendChild(opt);
  }
  sel.value = state.selectedKind;
}

function renderFightOptions() {
  const q = ($('fightFilter').value || '').trim().toLowerCase();
  state.filteredFights = state.fights.filter((f) => {
    if (state.selectedKind !== 'all' && f.kind !== state.selectedKind) return false;
    if (!q) return true;
    const hay = `${f.title || ''} ${f.subtitle || ''} ${f.key || ''} ${f.reg || ''}`.toLowerCase();
    return hay.includes(q);
  });
  const sel = $('fight');
  sel.innerHTML = '';
  for (const f of state.filteredFights) {
    const opt = document.createElement('option');
    opt.value = f.key;
    opt.textContent = f.title || f.key;
    sel.appendChild(opt);
  }
  $('fightCount').textContent = `${state.filteredFights.length} 场`;
  if (!state.filteredFights.length) {
    state.selectedFightKey = null;
    renderSpotlight();
    return;
  }
  if (!state.filteredFights.some((f) => f.key === state.selectedFightKey)) {
    state.selectedFightKey = state.filteredFights[0].key;
  }
  sel.value = state.selectedFightKey;
  renderSpotlight();
}

function renderSpotlight() {
  const f = currentFight();
  if (!f) {
    $('fightTitle').textContent = '没有匹配的场次';
    $('limit').textContent = '';
    $('subtitle').textContent = '';
    $('fightKey').textContent = '';
    updateRunEnabled();
    return;
  }
  $('fightTitle').textContent = f.title || f.key;
  $('limit').textContent = KIND_LABELS[f.kind] || f.kind;
  $('subtitle').textContent = f.subtitle || '';
  $('fightKey').textContent = f.key;
  updateRunEnabled();
}

function renderMode() {
  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === state.mode));
  }
  const needsBox = state.mode === 'search' || state.mode === 'target';
  $('modeHint').textContent =
    state.mode === 'recommend'
      ? '全图鉴假想满级，按 0 阶→最高等阶找最低稳赢档；可点击结果卡禁用异色 / Mega / 异色Mega 变体后重推。'
      : state.mode === 'search'
        ? '只搜索盒子里已有、且符合本场资格的个体（可用 / 已有双轨）。需先导入 BOX。'
        : '假想满级目标四档：列出升阶、超级进化、捕捉等缺口，达标线为定稿 ≥90%。需先导入 BOX。';
  $('levelRow').hidden = state.mode !== 'search';
  $('banPanel').hidden = state.mode !== 'recommend';
  if (needsBox && !hasBox()) {
    $('modeHint').textContent += ' （尚未导入盒子，请先点「导入 BOX」。）';
  }
  updateRunEnabled();
  renderSummary();
}

function renderTier() {
  for (const btn of document.querySelectorAll('[data-tier]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.tier === state.tier));
  }
  $('tierHint').textContent =
    state.tier === 'deep'
      ? '深度档：初筛 48 / 确认 120 / 定稿 1000 局，并启用 Beam + 2-swap 深度搜索。'
      : '快速档：初筛 24 / 确认 48 / 定稿 200 局。';
  renderSummary();
}

function renderLevel() {
  for (const btn of document.querySelectorAll('[data-level]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.level === state.level));
  }
}

function renderBox() {
  const count = $('boxCount');
  const notes = $('boxNotes');
  const clear = $('clearBox');
  if (!hasBox()) {
    count.textContent = '未导入';
    notes.textContent = '盒内配对与提升目标需要导入 ## BOX 八列表。推荐模式可不导入。';
    clear.hidden = true;
    return;
  }
  const doc = state.boxDoc;
  const rejected = doc.errors?.length || 0;
  count.textContent = `${doc.rows.length} 只成功` + (rejected ? ` · ${rejected} 拒绝` : '');
  const warn = (doc.warnings || []).slice(0, 3);
  notes.textContent = [
    state.boxName ? `来源 ${state.boxName}` : '',
    warn.length ? warn.join('；') : '导入成功，可切换盒内配对 / 提升目标。',
  ]
    .filter(Boolean)
    .join(' · ');
  clear.hidden = false;
}

function updateRunEnabled() {
  const f = currentFight();
  const needsBox = state.mode === 'search' || state.mode === 'target';
  $('run').disabled = state.running || !state.pool.ready || !f || (needsBox && !hasBox());
}

function monLabel(id, shiny) {
  const p = state.pool.pokeMap.get(id);
  const name = p ? p.name : `#${id}`;
  const tag = variantTag({ id, shiny, is_mega: !!p?.is_mega });
  return tag ? `${name} · ${tag}` : name;
}

function renderBanned() {
  const wrap = $('bannedList');
  const keys = [...state.excludeKeys];
  $('bannedCount').textContent = keys.length ? `(${keys.length})` : '';
  $('clearBanned').hidden = keys.length === 0;
  if (!keys.length) {
    wrap.innerHTML = '<span class="chip-empty">未禁用任何变体</span>';
    return;
  }
  wrap.innerHTML = keys
    .map((key) => {
      const { id, shiny } = parseBanKey(key);
      return `<button type="button" class="chip" data-unban="${esc(key)}" title="点击解除禁用">${esc(monLabel(id, shiny))} ×</button>`;
    })
    .join('');
}

function renderSummary() {
  const f = currentFight();
  const tierCfg = TIER_CONFIG[state.tier];
  const mode = MODE_LABELS[state.mode] || state.mode;
  const banText =
    state.mode === 'recommend' && state.excludeKeys.size
      ? ` · 禁用 ${state.excludeKeys.size} 变体`
      : '';
  const boxText = hasBox() ? ` · 盒 ${state.boxDoc.rows.length}` : '';
  $('summary').innerHTML = f
    ? `<strong>${esc(f.title)}</strong> · ${esc(mode)} · ${esc(tierCfg.label)}${esc(banText)}${esc(boxText)}`
    : '请选择要推演的关卡或首领';
}

function variantBadgeHtml(m) {
  const tag = variantTag(m);
  if (!tag) return '';
  const cls = tag === '异色Mega' ? 'v-shiny-mega' : tag === 'Mega' ? 'v-mega' : 'v-shiny';
  return `<span class="vtag ${cls}">${esc(tag)}</span>`;
}

function teamGridHtml(team, { banable = false } = {}) {
  return (team || [])
    .map((m, i) => {
      const key = banKey(m.id, !!m.shiny);
      const isBanned = banable && state.excludeKeys.has(key);
      const types = (m.types || []).map((t) => TYPE_ZH[t] || t).join('/');
      const flags = [`Lv.${m.level || 100}`, `${m.rank || 0}阶`].join(' · ');
      const banAttr = banable
        ? `data-toggle-ban="${esc(key)}" title="点击切换禁用 ${esc(m.name)}"`
        : 'disabled';
      return `
        <button type="button" class="mon-card ${isBanned ? 'banned' : ''}" ${banAttr}>
          <div class="mon-top">
            <span class="mon-slot">#${i + 1}</span>
            <span class="mon-meta">${esc(types)}</span>
          </div>
          <div class="mon-name">${esc(m.name)} ${variantBadgeHtml(m)}</div>
          <div class="mon-meta">${esc(flags)}</div>
          ${isBanned ? '<span class="mon-ban-hint">已加入禁用列表</span>' : ''}
        </button>`;
    })
    .join('');
}

function trackBlockHtml(label, track) {
  if (!track?.team?.length) return '';
  const cls = track.pct >= 99.9 ? '' : track.pct >= 60 ? 'warn' : 'low';
  return `
    <div class="track-block">
      <div class="track-head">
        <strong>${esc(label)}</strong>
        <span class="big-rate ${cls}" style="font-size:18px">${track.pct.toFixed(1)}%</span>
        <span class="meta">${track.wins}/${track.n} 胜 · 进度 ${(track.prog * 100).toFixed(1)}%</span>
      </div>
      <div class="team-grid">${teamGridHtml(track.team)}</div>
    </div>`;
}

function lanesHtml(lanes) {
  if (!lanes?.length) return '';
  return `
    <div class="lanes">
      ${lanes
        .map((lane) => {
          const ok = lane.ok ? '<span class="badge mint">≥90% 达标</span>' : '<span class="badge">未达标</span>';
          const gaps = lane.gaps?.length
            ? `<ul class="gaps">${lane.gaps.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>`
            : '<p class="hint">缺口：无（定稿队均为盒子已有个体）</p>';
          return `
            <details class="lane" ${lane.ok ? 'open' : ''}>
              <summary>
                <span>${esc(lane.label)}</span>
                <span class="meta">${lane.pct}% · ${lane.wins}/${lane.n}</span>
                ${ok}
              </summary>
              <div class="team-grid">${teamGridHtml(lane.team)}</div>
              ${gaps}
            </details>`;
        })
        .join('')}
    </div>`;
}

function renderHistory() {
  const wrap = $('results');
  $('historyCount').textContent = `${state.history.length} / ${MAX_HISTORY}`;
  $('export').disabled = state.history.length === 0;
  $('clearHistory').disabled = state.history.length === 0;

  if (!state.history.length) {
    wrap.innerHTML = `
      <div class="empty-state">
        <strong>还没有推演记录</strong>
        选定关卡与模式后点击「开始模拟」。全图鉴推荐可不导入盒子；盒内配对 / 提升目标需先导入 BOX。
      </div>`;
    return;
  }

  wrap.innerHTML = state.history
    .map((rec, idx) => {
      const isLatest = idx === 0;
      const elapsed = rec.elapsedMs != null ? `${(rec.elapsedMs / 1000).toFixed(2)}s` : '';
      const modeBadge = `<span class="badge">${esc(MODE_LABELS[rec.mode] || rec.mode)}</span>`;

      let body = '';
      if (rec.mode === 'wb-shield') {
        body = `
          <div class="hero-row">
            <div class="big-rate">${Number(rec.damage || 0).toLocaleString()} <small>期望伤害</small></div>
            <div class="hero-sub">区间 ${Number(rec.low || 0).toLocaleString()}–${Number(rec.high || 0).toLocaleString()}</div>
          </div>
          <div class="team-grid">${teamGridHtml(rec.team, { banable: true })}</div>`;
      } else if (rec.mode === 'candy') {
        body = `
          <div class="hero-row">
            <div class="big-rate">F${rec.depth} <small>期望深度</small></div>
            <div class="hero-sub">中位 F${rec.median} · ${rec.n} 局</div>
          </div>
          <div class="team-grid">${teamGridHtml(rec.team, { banable: true })}</div>`;
      } else if (rec.mode === 'search') {
        body = `
          ${trackBlockHtml('可用最优', rec.available)}
          ${trackBlockHtml('已有最优（含外出）', rec.owned)}
          ${!rec.available && !rec.owned ? `<div class="team-grid">${teamGridHtml(rec.team)}</div>` : ''}`;
      } else if (rec.mode === 'target') {
        body = `
          <div class="hero-row">
            <div class="hero-sub">四档目标 · 达标线 ${(TARGET_PCT * 100).toFixed(0)}% · 满级入算</div>
          </div>
          ${lanesHtml(rec.lanes)}`;
      } else {
        const cls = rec.pct >= 99.9 ? '' : rec.pct >= 60 ? 'warn' : 'low';
        const rankBadge = rec.stable
          ? `<span class="badge mint">${rec.rank} 阶稳赢</span>`
          : `<span class="badge gold">${rec.rank} 阶最高胜率</span>`;
        const ladderHtml = rec.ladder?.length
          ? `<div class="ladder">${rec.ladder
              .map(
                (s) =>
                  `<span class="ladder-step ${s.stable ? 'win' : ''}">${s.rank}阶 ${s.wins}/${s.n} (${s.pct}%)</span>`,
              )
              .join('')}</div>`
          : '';
        body = `
          <div class="card-tags" style="margin-bottom:8px">${rankBadge}</div>
          <div class="hero-row">
            <div class="big-rate ${cls}">${Number(rec.pct || 0).toFixed(1)}%</div>
            <div class="hero-sub">${rec.wins}/${rec.n} 胜 · 平均进度 ${((rec.prog || 0) * 100).toFixed(1)}% · 平均 ${rec.stepsAvg || 0} 步</div>
          </div>
          ${ladderHtml}
          <div class="team-grid">${teamGridHtml(rec.team, { banable: true })}</div>`;
      }

      const banNote =
        rec.mode === 'recommend'
          ? rec.exclude?.length
            ? `<span class="meta">本条已禁用 ${rec.exclude.length} 变体</span>`
            : `<span class="meta">点击精灵可禁用该变体</span>`
          : `<span class="meta">${esc(MODE_LABELS[rec.mode] || '')}</span>`;

      const canRerunBan = rec.mode === 'recommend' && state.excludeKeys.size;

      return `
        <article class="card ${isLatest ? 'latest' : ''}">
          <div class="card-head">
            <div>
              <div class="card-title">${esc(rec.title)}</div>
              <div class="card-tags">
                ${modeBadge}
                <span class="badge">${esc(rec.tierLabel || rec.tier)}</span>
                ${elapsed ? `<span class="meta">${esc(elapsed)} · ${rec.totalRuns || 0} 局</span>` : ''}
              </div>
            </div>
            <span class="meta">${esc(fmtTime(rec.at))}</span>
          </div>
          ${body}
          <div class="card-foot">
            ${banNote}
            <button type="button" class="coral" data-rerun-fight="${esc(rec.fight)}" data-rerun-mode="${esc(rec.mode)}" ${state.running ? 'disabled' : ''}>
              ${canRerunBan ? `按禁用重推 (${state.excludeKeys.size})` : '再次推演'}
            </button>
          </div>
        </article>`;
    })
    .join('');
}

function setRunningUI(running, label = '') {
  state.running = running;
  $('run').hidden = running;
  $('stop').hidden = !running;
  $('config').disabled = running || !state.pool.ready;
  $('runningBanner').hidden = !running;
  if (label) $('runningText').textContent = label;
  $('bar').hidden = !running;
  if (!running) $('runs').textContent = '';
  updateRunEnabled();
  renderHistory();
}

async function runSimulation(overrideFightKey = null, overrideMode = null) {
  if (state.running || !state.pool.ready) return;
  if (overrideFightKey) {
    const exists = state.fights.find((f) => f.key === overrideFightKey);
    if (exists) {
      state.selectedKind = 'all';
      $('kind').value = 'all';
      $('fightFilter').value = '';
      state.selectedFightKey = overrideFightKey;
      renderFightOptions();
    }
  }
  if (overrideMode && MODE_LABELS[overrideMode]) {
    state.mode = overrideMode;
    renderMode();
  }
  const f = currentFight();
  if (!f) return;
  if ((state.mode === 'search' || state.mode === 'target') && !hasBox()) {
    $('runError').textContent = '请先导入 BOX 后再运行盒内配对或提升目标';
    $('runError').hidden = false;
    return;
  }

  $('runError').hidden = true;
  const modeName = MODE_LABELS[state.mode];
  setRunningUI(true, `正在为「${f.title}」推演${modeName}…`);
  $('status').textContent = `推演中：${f.title} · ${modeName}`;
  $('bar').removeAttribute('value');
  if (window.innerWidth <= 920) switchMobileStep('report');

  const onProgress = ({ label, runs, total }) => {
    $('status').textContent = label || '推演中…';
    $('runningText').textContent = `${f.title} · ${label || '推演中…'}`;
    if (total > 0) {
      $('runs').textContent = `${runs} / ${total}`;
      $('bar').max = total;
      $('bar').value = Math.min(runs, total);
    } else {
      $('runs').textContent = '';
      $('bar').removeAttribute('value');
    }
  };

  try {
    let result;
    if (state.mode === 'search') {
      result = await state.pool.runSearchBox(f, boxPoolEntries(), {
        tier: state.tier,
        forceMaxLevel: state.level === 'max',
        onProgress,
      });
    } else if (state.mode === 'target') {
      result = await state.pool.runSearchTarget(f, boxPoolEntries(), {
        tier: state.tier,
        onProgress,
      });
    } else {
      result = await state.pool.runRecommend(f, {
        tier: state.tier,
        exclude: normalizeExclude(state.excludeKeys),
        onProgress,
      });
    }

    const record = { ...result, at: Date.now() };
    state.history.unshift(record);
    if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY;
    saveHistory();
    $('status').textContent = `完成：${f.title}（${(result.elapsedMs / 1000).toFixed(2)}s · ${state.cores} 核 WASM）`;
  } catch (err) {
    if (err?.name === 'AbortError') {
      $('status').textContent = '已停止当前模拟（历史结果保持不变）';
    } else {
      $('runError').textContent = err?.message || String(err);
      $('runError').hidden = false;
      $('status').textContent = '推演失败';
    }
  } finally {
    setRunningUI(false);
    renderSpotlight();
  }
}

function stopSimulation() {
  if (!state.running) return;
  state.pool.cancelAll();
  $('status').textContent = '正在停止 Worker 池…';
}

function toggleBan(key) {
  if (!key) return;
  if (state.excludeKeys.has(key)) state.excludeKeys.delete(key);
  else state.excludeKeys.add(key);
  renderBanned();
  renderSummary();
  renderHistory();
}

function exportJson() {
  if (!state.history.length) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    engine: 'pokecatch-rust-wasm',
    meta: state.meta,
    box: hasBox()
      ? { name: state.boxName, imported: state.boxDoc.rows.length, total: state.boxDoc.total }
      : null,
    history: state.history,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pokecatch-offline-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function switchMobileStep(step) {
  for (const btn of document.querySelectorAll('.steps button')) {
    btn.setAttribute('aria-current', btn.dataset.step === step ? 'step' : 'false');
  }
  $('setup').classList.toggle('active', step === 'setup');
  $('report').classList.toggle('active', step === 'report');
}

function previewBoxText(text, name = '') {
  if (!state.pool.gameData) {
    $('importStatus').textContent = '引擎尚未就绪';
    $('boxConfirm').disabled = true;
    return;
  }
  const doc = importBoxWithData(state.pool.gameData, text);
  state.pendingDoc = { doc, text, name };
  const preview = $('boxPreview');
  preview.hidden = false;
  const errLines = (doc.errors || [])
    .slice(0, 8)
    .map((e) => `第 ${e.line} 行：${e.reason}`)
    .join('\n');
  preview.innerHTML = `
    <div class="preview-counts">
      <span>总行 ${doc.total}</span>
      <span>成功 ${doc.rows.length}</span>
      <span>拒绝 ${doc.errors.length}</span>
    </div>
    ${
      doc.errors.length
        ? `<details class="import-notes" open><summary>拒绝明细</summary><pre>${esc(errLines)}</pre></details>`
        : ''
    }
    ${
      doc.warnings?.length
        ? `<details class="import-notes"><summary>警告 ${doc.warnings.length}</summary><pre>${esc(doc.warnings.slice(0, 12).join('\n'))}</pre></details>`
        : ''
    }`;
  $('importStatus').textContent = doc.rows.length
    ? '确认后将整表替换为成功行（不清空取消）。'
    : '没有可导入的成功行，无法确认。';
  $('boxConfirm').disabled = doc.rows.length === 0;
}

function confirmBoxImport() {
  if (!state.pendingDoc?.doc?.rows?.length) return;
  state.boxDoc = state.pendingDoc.doc;
  state.boxText = state.pendingDoc.text;
  state.boxName = state.pendingDoc.name || '粘贴导入';
  state.pendingDoc = null;
  saveBox();
  renderBox();
  renderMode();
  $('boxDialog').close();
  $('status').textContent = `已导入盒子 ${state.boxDoc.rows.length} 只`;
}

function clearBox() {
  state.boxDoc = null;
  state.boxText = '';
  state.boxName = '';
  saveBox();
  if (state.mode !== 'recommend') {
    state.mode = 'recommend';
  }
  renderBox();
  renderMode();
}

function applySavedBox(saved) {
  if (!saved?.text || !state.pool.gameData) return;
  const doc = importBoxWithData(state.pool.gameData, saved.text);
  if (!doc.rows.length) return;
  state.boxDoc = doc;
  state.boxText = saved.text;
  state.boxName = saved.name || '本地缓存';
  renderBox();
}

async function boot() {
  state.history = loadHistory();
  renderHistory();
  renderBanned();
  renderTier();
  renderLevel();
  renderMode();
  renderBox();

  const conn = $('connection');
  conn.className = '';
  conn.textContent = '加载 WASM 引擎…';
  $('retry').hidden = true;

  try {
    const info = await state.pool.init((msg) => {
      $('status').textContent = msg;
    });
    state.meta = info.meta;
    state.fights = info.fights || [];
    state.cores = info.cores;

    conn.className = 'ready';
    conn.textContent = `WASM 就绪 · ${info.meta?.file || '本地数据'}`;
    $('coresBadge').textContent = `${info.cores} 核并发`;
    $('coresBadge').hidden = false;
    $('build').textContent = `客户端 ${info.meta?.file || '?'} · SHA256 ${(info.meta?.sha256 || '').slice(0, 12)} · ${info.cores} Web Workers`;

    $('config').disabled = false;
    renderKinds();
    renderFightOptions();

    const saved = loadBox();
    if (saved) applySavedBox(saved);

    $('status').textContent = `就绪：共 ${state.fights.length} 场离线挑战。`;
    updateRunEnabled();
  } catch (err) {
    conn.className = 'error';
    conn.textContent = 'WASM 加载失败';
    $('retry').hidden = false;
    $('status').textContent = err?.message || String(err);
    $('runError').textContent = err?.message || String(err);
    $('runError').hidden = false;
  }
}

function bindEvents() {
  $('kind').addEventListener('change', (e) => {
    state.selectedKind = e.target.value;
    renderFightOptions();
  });
  $('fightFilter').addEventListener('input', () => renderFightOptions());
  $('fight').addEventListener('change', (e) => {
    state.selectedFightKey = e.target.value;
    renderSpotlight();
    renderSummary();
  });

  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.mode;
      renderMode();
    });
  }
  for (const btn of document.querySelectorAll('[data-tier]')) {
    btn.addEventListener('click', () => {
      state.tier = btn.dataset.tier;
      renderTier();
    });
  }
  for (const btn of document.querySelectorAll('[data-level]')) {
    btn.addEventListener('click', () => {
      state.level = btn.dataset.level;
      renderLevel();
    });
  }

  $('bannedList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-unban]');
    if (!btn) return;
    toggleBan(btn.dataset.unban);
  });
  $('clearBanned').addEventListener('click', () => {
    state.excludeKeys.clear();
    renderBanned();
    renderSummary();
    renderHistory();
  });

  $('importBox').addEventListener('click', () => {
    $('boxPaste').value = state.boxText || '';
    $('boxPreview').hidden = true;
    $('boxConfirm').disabled = true;
    $('importStatus').textContent = '';
    state.pendingDoc = null;
    $('boxDialog').showModal();
  });
  $('clearBox').addEventListener('click', () => clearBox());
  $('boxCancel').addEventListener('click', () => $('boxDialog').close());
  $('boxConfirm').addEventListener('click', () => confirmBoxImport());
  $('boxPick').addEventListener('click', () => $('boxFile').click());
  $('boxFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    $('boxPaste').value = text;
    previewBoxText(text, file.name);
    e.target.value = '';
  });
  $('boxPaste').addEventListener('input', () => {
    const text = $('boxPaste').value;
    if (text.trim()) previewBoxText(text, '粘贴导入');
  });

  document.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  document.addEventListener('drop', async (e) => {
    const file = [...(e.dataTransfer?.files || [])].find((f) => /\.(txt|md)$/i.test(f.name) || f.type.startsWith('text/'));
    if (!file) return;
    e.preventDefault();
    const text = await file.text();
    $('boxPaste').value = text;
    if (!$('boxDialog').open) $('boxDialog').showModal();
    previewBoxText(text, file.name);
  });

  $('results').addEventListener('click', (e) => {
    const banBtn = e.target.closest('[data-toggle-ban]');
    if (banBtn) {
      toggleBan(banBtn.dataset.toggleBan);
      return;
    }
    const rerunBtn = e.target.closest('[data-rerun-fight]');
    if (rerunBtn) {
      runSimulation(rerunBtn.dataset.rerunFight, rerunBtn.dataset.rerunMode || null);
    }
  });

  $('run').addEventListener('click', () => runSimulation());
  $('stop').addEventListener('click', () => stopSimulation());
  $('retry').addEventListener('click', () => boot());
  $('export').addEventListener('click', () => exportJson());
  $('clearHistory').addEventListener('click', () => {
    state.history = [];
    saveHistory();
    renderHistory();
  });

  for (const btn of document.querySelectorAll('[data-step]')) {
    btn.addEventListener('click', () => switchMobileStep(btn.dataset.step));
  }
}

bindEvents();
boot();
