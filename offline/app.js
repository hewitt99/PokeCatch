/**
 * Offline Web Lab — Two-Column Zero-BOX UI powered by client-side Rust WASM Web Workers.
 */
import { WasmPool, TIER_CONFIG } from '/js/wasm-pool.js';

const HISTORY_KEY = 'pokecatch.offline.wasm.history.v1';
const MAX_HISTORY = 20;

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
  tier: 'fast',
  excludeIds: new Set(),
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
    const n = k === 'all' ? state.fights.length : counts.get(k);
    opt.textContent = `${KIND_LABELS[k] || k} (${n})`;
    sel.appendChild(opt);
  }
  sel.value = state.selectedKind;
}

function renderFightOptions() {
  const q = $('fightFilter').value.trim().toLowerCase();
  state.filteredFights = state.fights.filter((f) => {
    if (state.selectedKind !== 'all' && f.kind !== state.selectedKind) return false;
    if (!q) return true;
    const hay = `${f.title || ''} ${f.key || ''} ${f.reg || ''} ${f.subtitle || ''}`.toLowerCase();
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

  if (state.filteredFights.some((f) => f.key === state.selectedFightKey)) {
    sel.value = state.selectedFightKey;
  } else if (state.filteredFights.length) {
    state.selectedFightKey = state.filteredFights[0].key;
    sel.value = state.selectedFightKey;
  } else {
    state.selectedFightKey = null;
  }

  $('fightCount').textContent = `${state.filteredFights.length} / ${state.fights.length} 场`;
  renderSpotlight();
  renderSummary();
}

function renderSpotlight() {
  const f = currentFight();
  if (!f) {
    $('fightTitle').textContent = '无匹配场次';
    $('limit').textContent = '';
    $('subtitle').textContent = '请清空筛选关键词或切换玩法分类。';
    $('fightKey').textContent = '';
    $('run').disabled = true;
    return;
  }
  $('fightTitle').textContent = f.title || f.key;
  const rules = [];
  if (f.kind === 'elite' || f.kind === 'league' || f.kind === 'legmega') rules.push('限1传说 · 不重种');
  else if (f.kind === 'raid') rules.push('自选 2 只 + 2 助战');
  else if (f.kind === 'wb' && f.phase === 'shield') rules.push('护盾最高伤害');
  else rules.push('6 人队');
  if (f.template) rules.push('已套用假想模板');
  $('limit').textContent = rules.join(' · ');
  $('subtitle').textContent = f.subtitle || (f.template ? '限时活动：已自动套用内置假想模板离线推演。' : '全图鉴假想满级 · 等阶由低到高找到稳赢即停。');
  $('fightKey').textContent = f.key;
  $('run').disabled = state.running || !state.pool.ready;
}

function renderTier() {
  for (const btn of document.querySelectorAll('[data-tier]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.tier === state.tier));
  }
  $('tierHint').textContent =
    state.tier === 'deep'
      ? '深度档：初筛 48 / 确认 120 / 定稿 1000 局，并启用 Beam + 2-swap + 6 人站位优化，大幅压低抽样波动。'
      : '快速档：初筛 24 / 确认 48 / 定稿 200 局，按 0 阶→5 阶找到 100% 稳赢最低等阶即停。';
  renderSummary();
}

function renderBanned() {
  const wrap = $('bannedList');
  const ids = [...state.excludeIds];
  $('bannedCount').textContent = ids.length ? `(${ids.length})` : '';
  $('clearBanned').hidden = ids.length === 0;
  if (!ids.length) {
    wrap.innerHTML = '<span class="chip-empty">未禁用任何物种</span>';
    return;
  }
  wrap.innerHTML = ids
    .map((id) => {
      const p = state.pool.pokeMap.get(id);
      const label = p ? `${p.name} #${p.num}` : `#${id}`;
      return `<button type="button" class="chip" data-unban="${id}" title="点击解除禁用">${esc(label)} ×</button>`;
    })
    .join('');
}

function renderSummary() {
  const f = currentFight();
  const tierCfg = TIER_CONFIG[state.tier];
  const banText = state.excludeIds.size ? ` · 禁用 ${state.excludeIds.size} 种` : '';
  $('summary').innerHTML = f
    ? `<strong>${esc(f.title)}</strong> · ${esc(tierCfg.label)}${esc(banText)}`
    : '请选择要推演的关卡或首领';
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
        在左侧选定关卡与档位，点击底部「开始模拟」即可用本机多核 Rust WASM 秒级推演推荐阵容。
      </div>`;
    return;
  }

  wrap.innerHTML = state.history
    .map((rec, idx) => {
      const isLatest = idx === 0;
      const elapsed = rec.elapsedMs != null ? `${(rec.elapsedMs / 1000).toFixed(2)}s` : '';
      let heroHtml = '';
      if (rec.mode === 'wb-shield') {
        heroHtml = `
          <div class="hero-row">
            <div class="big-rate">${Number(rec.damage || 0).toLocaleString()} <small>期望伤害</small></div>
            <div class="hero-sub">区间 ${Number(rec.low || 0).toLocaleString()}–${Number(rec.high || 0).toLocaleString()} · 3 队合计 ${Number(rec.totalDamage || 0).toLocaleString()}</div>
          </div>`;
      } else if (rec.mode === 'candy') {
        heroHtml = `
          <div class="hero-row">
            <div class="big-rate">F${rec.depth} <small>期望深度</small></div>
            <div class="hero-sub">中位 F${rec.median} · ${rec.n} 局 · 达 10/20/40 层：${rec.reach?.f10}% / ${rec.reach?.f20}% / ${rec.reach?.f40}%</div>
          </div>`;
      } else {
        const cls = rec.pct >= 99.9 ? '' : rec.pct >= 60 ? 'warn' : 'low';
        heroHtml = `
          <div class="hero-row">
            <div class="big-rate ${cls}">${rec.pct.toFixed(1)}%</div>
            <div class="hero-sub">${rec.wins}/${rec.n} 胜 · 平均进度 ${(rec.prog * 100).toFixed(1)}% · 平均 ${rec.stepsAvg} 步</div>
          </div>`;
      }

      const rankBadge =
        rec.mode === 'wb-shield'
          ? '<span class="badge mint">护盾规划</span>'
          : rec.mode === 'candy'
            ? '<span class="badge mint">深度模拟</span>'
            : rec.stable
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

      const teamHtml = (rec.team || [])
        .map((m, i) => {
          const isBanned = state.excludeIds.has(m.id) || state.excludeIds.has(m.base_id);
          const types = (m.types || []).map((t) => TYPE_ZH[t] || t).join('/');
          const flags = [
            `Lv.${m.level || 100}`,
            `${m.rank || 0}阶`,
            m.shiny ? '✦异色' : '',
          ]
            .filter(Boolean)
            .join(' · ');
          return `
            <button type="button" class="mon-card ${isBanned ? 'banned' : ''}" data-toggle-ban="${m.id}" title="点击切换禁用 ${esc(m.name)}">
              <div class="mon-top">
                <span class="mon-slot">#${i + 1}</span>
                <span class="mon-meta">${esc(types)}</span>
              </div>
              <div class="mon-name">${esc(m.name)}</div>
              <div class="mon-meta">${esc(flags)}</div>
              ${isBanned ? '<span class="mon-ban-hint">已加入禁用列表</span>' : ''}
            </button>`;
        })
        .join('');

      const banNote = rec.excludeIds?.length
        ? `<span class="meta">本条已禁用 ${rec.excludeIds.length} 种</span>`
        : `<span class="meta">点击精灵可禁用</span>`;

      return `
        <article class="card ${isLatest ? 'latest' : ''}">
          <div class="card-head">
            <div>
              <div class="card-title">${esc(rec.title)}</div>
              <div class="card-tags">
                ${rankBadge}
                <span class="badge">${esc(rec.tierLabel || rec.tier)}</span>
                ${elapsed ? `<span class="meta">${esc(elapsed)} · ${rec.totalRuns || 0} 局试跑</span>` : ''}
              </div>
            </div>
            <span class="meta">${esc(fmtTime(rec.at))}</span>
          </div>
          ${heroHtml}
          ${ladderHtml}
          <div class="team-grid">${teamHtml}</div>
          <div class="card-foot">
            ${banNote}
            <button type="button" class="coral" data-rerun-fight="${esc(rec.fight)}" ${state.running ? 'disabled' : ''}>
              ${state.excludeIds.size ? `按禁用重推 (${state.excludeIds.size})` : '再次推演'}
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
  if (!running) {
    $('runs').textContent = '';
  }
  renderHistory();
}

async function runSimulation(overrideFightKey = null) {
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
  const f = currentFight();
  if (!f) return;

  $('runError').hidden = true;
  setRunningUI(true, `正在为「${f.title}」推演推荐阵容…`);
  $('status').textContent = `推演中：${f.title}`;
  $('bar').removeAttribute('value');

  // Switch to report tab on narrow viewports
  if (window.innerWidth <= 920) switchMobileStep('report');

  try {
    const result = await state.pool.runRecommend(f, {
      tier: state.tier,
      excludeIds: [...state.excludeIds],
      onProgress: ({ label, runs, total }) => {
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
      },
    });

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

function toggleBan(speciesId) {
  const id = Number(speciesId);
  if (!Number.isInteger(id)) return;
  if (state.excludeIds.has(id)) state.excludeIds.delete(id);
  else state.excludeIds.add(id);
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
    history: state.history,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pokecatch-recommend-${new Date().toISOString().slice(0, 10)}.json`;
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

async function boot() {
  state.history = loadHistory();
  renderHistory();
  renderBanned();
  renderTier();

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
    $('status').textContent = `就绪：共 ${state.fights.length} 场离线挑战，选择关卡后点击「开始模拟」。`;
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

  for (const btn of document.querySelectorAll('[data-tier]')) {
    btn.addEventListener('click', () => {
      state.tier = btn.dataset.tier;
      renderTier();
    });
  }

  $('bannedList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-unban]');
    if (!btn) return;
    toggleBan(btn.dataset.unban);
  });
  $('clearBanned').addEventListener('click', () => {
    state.excludeIds.clear();
    renderBanned();
    renderSummary();
    renderHistory();
  });

  $('results').addEventListener('click', (e) => {
    const banBtn = e.target.closest('[data-toggle-ban]');
    if (banBtn) {
      toggleBan(banBtn.dataset.toggleBan);
      return;
    }
    const rerunBtn = e.target.closest('[data-rerun-fight]');
    if (rerunBtn) {
      runSimulation(rerunBtn.dataset.rerunFight);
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
