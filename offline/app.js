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
import {
  isSubstituteSupported,
  validateSubstitute,
  buildQuickCandidates,
  findOwnedRank,
} from '/js/substitute.mjs';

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
  underground: '地下通道（深度 / 练度）',
};

const KIND_PILL_LABELS = {
  all: '全部玩法',
  zone: '普通传说',
  elite: '精英传说 I–V',
  gym: '剧情联盟',
  league: '精英联盟',
  legmega: '周二超级团战',
  mega: '天气超级团战',
  wb: '世界首领',
  raid: '闪光团体战',
  candy: '糖果工厂',
  underground: '地下通道',
};

const MODE_LABELS = {
  recommend: '全图鉴推荐',
  search: '盒内配对',
  multi: '多通道配队',
  target: '提升目标',
  underground: '地下通道',
  'underground-multi': '多通道配队',
  candy: '糖果工厂',
  'wb-shield': '世界首领护盾',
};

const UNDER_THEME_KEYS = ['flooded', 'volcanic', 'crystal', 'dark', 'ancient', 'galleries'];

const TYPE_ZH = {
  normal: '一般', fire: '火', water: '水', grass: '草', electric: '电', ice: '冰',
  fighting: '格斗', poison: '毒', ground: '地面', flying: '飞行', psychic: '超能',
  bug: '虫', rock: '岩石', ghost: '幽灵', dragon: '龙', dark: '恶', steel: '钢', fairy: '妖精',
};

/** CandyRun.TYPES — offline must pick; never invent water/fire. */
const CANDY_TYPES = Object.keys(TYPE_ZH);

/** CONFIG.UNDERGROUND.THEMES[].name is French in the client; catalog keys are stable. */
const UNDER_THEME_ZH = {
  flooded: '水淹',
  volcanic: '火山',
  crystal: '水晶',
  dark: '幽暗',
  ancient: '远古',
  galleries: '坑道',
};

function underThemeZh(themeOrKey) {
  const key =
    themeOrKey ||
    '';
  if (UNDER_THEME_ZH[key]) return UNDER_THEME_ZH[key];
  const fromFightKey = String(key).match(/^underground:([^:]+)/);
  if (fromFightKey && UNDER_THEME_ZH[fromFightKey[1]]) return UNDER_THEME_ZH[fromFightKey[1]];
  return key;
}

function candyTypeDay(type) {
  const zh = TYPE_ZH[type] || type;
  return zh ? `今日${zh}系` : '';
}

/** Offline candy day-type is manual only — never fall back to catalog/snapshot type. */
function effectiveCandyType() {
  return state.candyType && CANDY_TYPES.includes(state.candyType) ? state.candyType : '';
}

/** Localize catalog row for display (covers stale game_data titles). */
function localizeFight(f) {
  if (!f) return f;
  if (f.kind === 'candy') {
    const type = effectiveCandyType();
    const typeDay = candyTypeDay(type);
    const start = f.start ?? f.template?.start ?? 1;
    const day = f.day || f.template?.day || '';
    const tpl = f.template ? { ...f.template, type: type || null } : { type: type || null };
    return {
      ...f,
      type: type || null,
      typeDay,
      needType: !type,
      day,
      template: tpl,
      key: type ? `candy:${day || 'offline'}:${type}:${start}` : 'candy',
      title: typeDay ? `糖果工厂 · ${typeDay}` : '糖果工厂 · 请选日属性',
      subtitle: typeDay
        ? `${typeDay} · 出发 ${start}（敌方属性；己方不限）`
        : '请选择今日敌方属性后再计算（离线不会默认水系/火系）',
    };
  }
  if (f.kind !== 'underground') return f;
  const theme = f.theme || String(f.key || '').split(':')[1] || '';
  const zh = underThemeZh(theme);
  const types = f.template?.types || f.types || [];
  const typesZh = types.map((ty) => TYPE_ZH[ty] || ty).join(' / ');
  const start = f.template?.start ?? (String(f.key || '').split(':')[2] || '');
  return {
    ...f,
    title: `地下通道 · ${zh}`,
    subtitle: typesZh
      ? `属性 ${typesZh}${start ? ` · 出发 ${start}` : ''}`
      : start
        ? `出发 ${start}`
        : f.subtitle || '',
  };
}

const $ = (id) => document.getElementById(id);

const state = {
  pool: new WasmPool(),
  fights: [],
  filteredFights: [],
  selectedKind: 'all',
  selectedFightKey: null,
  /** @type {Set<string>} underground theme keys for multi-plan */
  selectedThemes: new Set(UNDER_THEME_KEYS.slice(0, 4)),
  /** @type {string|null} candy factory day type (manual; required offline) */
  candyType: null,
  mode: 'recommend',
  tier: 'fast',
  level: 'max',
  /** @type {Set<string>} keys `${id}:${0|1}` */
  excludeKeys: new Set(),
  boxText: '',
  boxDoc: null,
  boxName: '',
  pendingDoc: null,
  sub: null,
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
  const raw =
    state.fights.find((f) => f.key === state.selectedFightKey) || state.filteredFights[0] || null;
  return localizeFight(raw);
}

function hasBox() {
  return !!(state.boxDoc && state.boxDoc.rows?.length);
}

const REGION_ZH = {
  关都: 'kanto',
  城都: 'johto',
  丰缘: 'hoenn',
  神奥: 'sinnoh',
  合众: 'unova',
  卡洛斯: 'kalos',
};

function boxShinyBonuses() {
  const out = {};
  for (const b of state.boxDoc?.bonuses || []) {
    const rk = REGION_ZH[b.region];
    if (rk && Number.isFinite(b.bonus)) out[rk] = b.bonus;
  }
  return out;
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
  const order = ['all', 'zone', 'elite', 'gym', 'league', 'legmega', 'mega', 'wb', 'raid', 'candy', 'underground'];
  const wrap = $('kindChips');
  wrap.innerHTML = '';
  for (const k of order) {
    if (k !== 'all' && !counts.has(k)) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.dataset.kind = k;
    btn.setAttribute('aria-pressed', String(k === state.selectedKind));
    btn.textContent = KIND_PILL_LABELS[k] || KIND_LABELS[k] || k;
    const full = KIND_LABELS[k] || k;
    btn.title = k === 'all' ? `${full} · 共 ${state.fights.length} 场` : `${full} · ${counts.get(k)} 场`;
    btn.addEventListener('click', () => {
      state.selectedKind = k;
      renderKinds();
      renderFightOptions();
      renderMode();
    });
    wrap.appendChild(btn);
  }
}

function renderCandyPanel() {
  const f = currentFight();
  const show =
    state.selectedKind === 'candy' ||
    (state.selectedKind === 'all' && f?.kind === 'candy');
  const panel = $('candyPanel');
  if (!panel) return;
  panel.hidden = !show;
  if (!show) return;
  const wrap = $('candyTypeChips');
  wrap.innerHTML = '';
  for (const ty of CANDY_TYPES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.dataset.candyType = ty;
    btn.setAttribute('aria-pressed', String(state.candyType === ty));
    btn.textContent = TYPE_ZH[ty] || ty;
    btn.addEventListener('click', () => {
      state.candyType = ty;
      renderCandyPanel();
      renderFightOptions();
      renderMode();
      updateRunEnabled();
      renderSummary();
    });
    wrap.appendChild(btn);
  }
  const day = candyTypeDay(state.candyType);
  $('candyTypeHint').textContent = day
    ? `已选 ${day}：敌方为该属性，己方不限、优先克制。与游戏「今日属性」不一致时请改选。`
    : '离线无法同步云端日属性，请按游戏内今日属性点选；未选中不可计算（不会默认水系/火系）。';
}

function renderUnderPanel() {
  const under = state.selectedKind === 'underground';
  $('underPanel').hidden = !under || state.mode !== 'multi';
  if (under && state.mode === 'multi') $('fightPickBlock').hidden = true;
  else if ($('fightPickBlock')) $('fightPickBlock').hidden = false;
  renderCandyPanel();
  if (!under || state.mode !== 'multi') return;
  const wrap = $('themeChips');
  wrap.innerHTML = '';
  const selected = [...state.selectedThemes];
  for (const key of UNDER_THEME_KEYS) {
    const on = state.selectedThemes.has(key);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.dataset.theme = key;
    btn.setAttribute('aria-pressed', String(on));
    btn.textContent = UNDER_THEME_ZH[key] || key;
    btn.disabled = !on && selected.length >= 4;
    btn.addEventListener('click', () => {
      if (state.selectedThemes.has(key)) {
        if (state.selectedThemes.size <= 1) return;
        state.selectedThemes.delete(key);
      } else if (state.selectedThemes.size < 4) {
        state.selectedThemes.add(key);
      }
      renderUnderPanel();
      updateRunEnabled();
      renderSummary();
    });
    wrap.appendChild(btn);
  }
  $('themeHint').textContent = `已选 ${state.selectedThemes.size}/4 · 派出后游戏会刷新下一条主题；离线无法核实当日已用/外出。`;
}

function renderFightOptions() {
  const q = ($('fightFilter').value || '').trim().toLowerCase();
  state.filteredFights = state.fights
    .map(localizeFight)
    .filter((f) => {
      if (state.selectedKind !== 'all' && f.kind !== state.selectedKind) return false;
      if (!q) return true;
      const hay = `${f.title || ''} ${f.subtitle || ''} ${f.key || ''} ${f.reg || ''} ${f.theme || ''}`.toLowerCase();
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
  renderCandyPanel();
}

function renderSpotlight() {
  const f = currentFight();
  if (!f) {
    $('fightTitle').textContent = '没有匹配的场次';
    $('limit').textContent = '';
    $('subtitle').textContent = '';
    $('fightKey').textContent = '';
    updateRunEnabled();
    renderCandyPanel();
    return;
  }
  $('fightTitle').textContent = f.title || f.key;
  $('limit').textContent = KIND_LABELS[f.kind] || f.kind;
  $('subtitle').textContent = f.subtitle || '';
  $('fightKey').textContent = f.key;
  renderMode();
  renderCandyPanel();
}

function depthOnlyKind(kind) {
  return kind === 'underground' || kind === 'candy';
}

function fightPhase(fight) {
  if (!fight) return null;
  if (fight.phase) return fight.phase;
  const key = String(fight.key || '');
  if (key.includes(':shield')) return 'shield';
  if (key.includes(':capture')) return 'capture';
  return null;
}

/**
 * Converge mode chips by kind filter (+ selected fight when kind=all / wb).
 * underground → depth + box + multi; candy / wb-shield → no target; win-rate kinds → full set.
 */
function modesForKind(kind, fight = null) {
  const f = fight || (kind === 'all' || kind === 'wb' ? currentFight() : null);
  const effective = kind === 'all' ? f?.kind || null : kind;

  if (kind === 'underground') return ['recommend', 'search', 'multi'];
  if (effective === 'underground') return ['recommend', 'search'];
  if (effective === 'candy') return ['recommend', 'search'];
  if (effective === 'wb') {
    return fightPhase(f) === 'shield'
      ? ['recommend', 'search']
      : ['recommend', 'search', 'target'];
  }
  return ['recommend', 'search', 'target'];
}

function ensureAllowedMode(allowed) {
  if (!allowed.length) return;
  if (allowed.includes(state.mode)) return;
  if (state.mode === 'target' && allowed.includes('multi')) {
    state.mode = 'multi';
    return;
  }
  state.mode = allowed.includes('recommend') ? 'recommend' : allowed[0];
}

function modeButtonCopy(mode, kind, fight) {
  const effective = kind === 'all' ? fight?.kind || kind : kind;
  const phase = fightPhase(fight);
  if (mode === 'recommend') {
    if (effective === 'underground') return ['全图鉴深度', '假想满级 · 3 人队期望层'];
    if (effective === 'candy') return ['全图鉴深度', '假想满级 · 期望深度'];
    if (effective === 'wb' && phase === 'shield') return ['护盾伤害', '全图鉴 · 最高期望伤害'];
    return ['全图鉴推荐', '假想满级 · 可禁变体重推'];
  }
  if (mode === 'search') {
    if (effective === 'underground') return ['盒内配对', '深度 MC · 练度建议'];
    if (effective === 'candy') return ['盒内阵容', '探针筛选 · 期望深度'];
    if (effective === 'wb' && phase === 'shield') return ['盒内伤害', '仅搜盒子已有个体'];
    return ['盒内配对', '仅搜盒子已有个体'];
  }
  if (mode === 'multi') return ['多通道配队', '互斥 3 人队 · 晶洞期望'];
  if (mode === 'target') return ['提升目标', '升阶 / Mega / 缺口'];
  return [MODE_LABELS[mode] || mode, ''];
}

function modeHintText(mode, kind, fight) {
  const effective = kind === 'all' ? fight?.kind || kind : kind;
  const phase = fightPhase(fight);
  if (mode === 'multi') {
    return '多通道配队：按勾选主题拆出互斥 3 人队，优先传说晶洞期望合计；离线未核实当日已用/外出。需先导入 BOX。';
  }
  if (mode === 'recommend') {
    if (effective === 'underground') {
      return '地下通道：全图鉴 3 人队深度推演；结果为期望层与晶洞期望，不是胜率%。';
    }
    if (effective === 'candy') {
      const day = fight?.typeDay || candyTypeDay(effectiveCandyType());
      return day
        ? `糖果工厂（${day}）：敌方为该属性；己方不限、优先克制。全图鉴深度推演，结果为期望层 / 中位层。`
        : '糖果工厂：请先点选今日敌方属性；未选不可算。结果为期望层 / 中位层，不是胜率%。';
    }
    if (effective === 'wb' && phase === 'shield') {
      return '世界首领护盾：全图鉴推最高期望伤害阵容（非胜率）。可禁用变体后重推。';
    }
    return '全图鉴假想满级，按 0 阶→最高等阶找最低稳赢档；点「禁用」禁变体后重推，点卡片可换非异色试算。';
  }
  if (mode === 'search') {
    if (effective === 'underground') {
      return '地下通道盒内配对：探针筛选 → 深度 MC；并给出假想升一阶的练度建议（传说宝石需自备）。需先导入 BOX。';
    }
    if (effective === 'candy') {
      const day = fight?.typeDay || candyTypeDay(effectiveCandyType());
      return day
        ? `糖果工厂盒内阵容（${day}）：敌方为该属性；己方不限、优先克制。探针筛选 → 深度 MC。需先导入 BOX。`
        : '糖果工厂盒内阵容：请先点选今日敌方属性，再导入 BOX 后推演。';
    }
    if (effective === 'wb' && phase === 'shield') {
      return '护盾盒内伤害：只从盒子可用个体中推最高期望伤害。需先导入 BOX。';
    }
    return '只搜索盒子里已有、且符合本场资格的个体（可用 / 已有双轨）。需先导入 BOX。';
  }
  return '假想满级目标四档：列出升阶、超级进化、捕捉等缺口，达标线为定稿 ≥90%。需先导入 BOX。';
}

function renderMode() {
  const f = currentFight();
  const allowed = modesForKind(state.selectedKind, f);
  ensureAllowedMode(allowed);

  for (const btn of document.querySelectorAll('[data-mode]')) {
    const mode = btn.dataset.mode;
    const on = allowed.includes(mode);
    btn.hidden = !on;
    btn.setAttribute('aria-pressed', String(on && mode === state.mode));
    if (on) {
      const [title, sub] = modeButtonCopy(mode, state.selectedKind, f);
      btn.replaceChildren(
        document.createTextNode(title),
        Object.assign(document.createElement('small'), { textContent: sub }),
      );
    }
  }

  const needsBox = state.mode === 'search' || state.mode === 'target' || state.mode === 'multi';
  $('modeHint').textContent = modeHintText(state.mode, state.selectedKind, f);
  if (needsBox && !hasBox()) {
    $('modeHint').textContent += ' （尚未导入盒子，请先点「导入 BOX」。）';
  }
  $('levelRow').hidden = state.mode !== 'search';
  $('banPanel').hidden = state.mode !== 'recommend';
  const banHint = $('banHint');
  if (banHint) {
    const depthKind =
      state.selectedKind === 'candy' ||
      state.selectedKind === 'underground' ||
      f?.kind === 'candy' ||
      f?.kind === 'underground';
    banHint.textContent = depthKind
      ? '全图鉴深度：点「禁用」按变体精确禁用后「按禁用重推」（异色/普通分禁；深度场次无平替试算）。'
      : '全图鉴推荐：点「禁用」按变体精确禁用后「按禁用重推」；点卡片或「换非异色」可把异色换成普通种再试算（不连带禁普通种）。';
  }
  $('fightPickBlock').hidden = state.mode === 'multi';
  renderUnderPanel();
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
      : '快速档：初筛 24 / 确认 48 / 定稿 200 局（Beam 2 + 轻量 2-swap）。';
  renderSummary();
}

function renderLevel() {
  for (const btn of document.querySelectorAll('[data-level]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.level === state.level));
  }
}

function renderBox() {
  const count = $('boxCount');
  const clear = $('clearBox');
  const bar = document.querySelector('.box-bar');
  if (!hasBox()) {
    count.textContent = '未导入';
    if (bar) bar.title = '导入 ## BOX 八列表；盒内配对 / 多通道 / 目标需要盒子';
    clear.hidden = true;
    return;
  }
  const doc = state.boxDoc;
  const rejected = doc.errors?.length || 0;
  count.textContent = `盒 ${doc.rows.length}` + (rejected ? ` · ${rejected} 拒` : '');
  const tipParts = [
    state.boxName ? `来源 ${state.boxName}` : '',
    ...(doc.warnings || []).slice(0, 2),
  ].filter(Boolean);
  if (bar) bar.title = tipParts.join(' · ') || `已导入 ${doc.rows.length} 只`;
  clear.hidden = false;
}

function updateRunEnabled() {
  const f = currentFight();
  const needsBox = state.mode === 'search' || state.mode === 'target' || state.mode === 'multi';
  const multiOk = state.mode !== 'multi' || state.selectedThemes.size >= 1;
  const fightOk = state.mode === 'multi' ? state.selectedKind === 'underground' : !!f;
  const candyOk = !(f?.kind === 'candy' && !effectiveCandyType());
  $('run').disabled =
    state.running ||
    !state.pool.ready ||
    !fightOk ||
    (needsBox && !hasBox()) ||
    !multiOk ||
    !candyOk;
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
  if (state.mode === 'multi') {
    const themes = [...state.selectedThemes].map(underThemeZh).join(' · ');
    $('summary').innerHTML = `<strong>多通道配队</strong> · ${esc(themes)} · ${esc(tierCfg.label)}${esc(boxText)}`;
    return;
  }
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

function teamGridHtml(team, { banable = false, subCtx = null } = {}) {
  return (team || [])
    .map((m, i) => {
      const key = banKey(m.id, !!m.shiny);
      const isBanned = banable && state.excludeKeys.has(key);
      const shiny = !!m.shiny;
      const types = (m.types || []).map((t) => TYPE_ZH[t] || t).join('/');
      const flags = [`Lv.${m.level || 100}`, `${m.rank || 0}阶`].join(' · ');
      // Prefer 平替 as the card action when available — ban is a separate chip
      // so "换成非异色再计算" is one click away (opens dialog on 同种普通).
      let cardAttr = 'disabled';
      if (subCtx) {
        const tip = shiny
          ? `点击换成非异色并试算 ${esc(m.name)}`
          : `点击打开平替 ${esc(m.name)}`;
        cardAttr = `data-open-sub="${esc(subCtx)}" data-sub-slot="${i}" title="${tip}"`;
      } else if (banable) {
        cardAttr = `data-toggle-ban="${esc(key)}" title="点击切换禁用 ${esc(m.name)}"`;
      }
      const card = `
        <button type="button" class="mon-card ${isBanned ? 'banned' : ''}" ${cardAttr}>
          <div class="mon-top">
            <span class="mon-slot">#${i + 1}</span>
            <span class="mon-meta">${esc(types)}</span>
          </div>
          <div class="mon-name">${esc(m.name)} ${variantBadgeHtml(m)}</div>
          <div class="mon-meta">${esc(flags)}</div>
          ${isBanned ? '<span class="mon-ban-hint">已加入禁用列表</span>' : ''}
        </button>`;
      if (!subCtx) return card;
      const banBtn = banable
        ? `<button type="button" class="mon-ban-btn ${isBanned ? 'on' : ''}" data-toggle-ban="${esc(key)}" title="${
            isBanned ? '从禁用名单移除' : '禁用该变体后点「按禁用重推」（异色/普通分禁）'
          }">${isBanned ? '已禁' : '禁用'}</button>`
        : '';
      const subLabel = shiny ? '换非异色' : '平替';
      const subTip = shiny
        ? `换成非异色 ${esc(m.name)} 并试算 R0–R5`
        : `替换 #${i + 1} ${esc(m.name)} 并试算 R0–R5`;
      return `
        <div class="mon-card-wrap">
          ${card}
          ${banBtn}
          <button type="button" class="mon-sub-btn" data-open-sub="${esc(subCtx)}" data-sub-slot="${i}" title="${subTip}">${subLabel}</button>
        </div>`;
    })
    .join('');
}

function trackBlockHtml(label, track, subCtx = null) {
  if (!track?.team?.length) return '';
  const cls = track.pct >= 99.9 ? '' : track.pct >= 60 ? 'warn' : 'low';
  return `
    <div class="track-block">
      <div class="track-head">
        <strong>${esc(label)}</strong>
        <span class="big-rate ${cls}" style="font-size:18px">${track.pct.toFixed(1)}%</span>
        <span class="meta">${track.wins}/${track.n} 胜 · 进度 ${(track.prog * 100).toFixed(1)}%</span>
      </div>
      <div class="team-grid">${teamGridHtml(track.team, { subCtx })}</div>
    </div>`;
}

function lanesHtml(lanes, histIdx = -1, subEnabled = false) {
  if (!lanes?.length) return '';
  return `
    <div class="lanes">
      ${lanes
        .map((lane, laneIdx) => {
          const ok = lane.ok ? '<span class="badge mint">≥90% 达标</span>' : '<span class="badge">未达标</span>';
          const gaps = lane.gaps?.length
            ? `<ul class="gaps">${lane.gaps.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>`
            : '<p class="hint">缺口：无（定稿队均为盒子已有个体）</p>';
          const subCtx = subEnabled ? `${histIdx}:lane:${laneIdx}` : null;
          return `
            <details class="lane" ${lane.ok ? 'open' : ''}>
              <summary>
                <span>${esc(lane.label)}</span>
                <span class="meta">${lane.pct}% · ${lane.wins}/${lane.n}</span>
                ${ok}
              </summary>
              <div class="team-grid">${teamGridHtml(lane.team, { subCtx })}</div>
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
      } else if (rec.mode === 'underground') {
        const tips = (rec.rankTips || [])
          .slice(0, 5)
          .map(
            (t) =>
              `<div class="ladder-step">升等阶 ${esc(t.name)} R${t.fromRank}→R${t.toRank} · ΔF${t.deltaFloor} · 传说晶洞 ${t.geodeLegend} / 至尊 ${t.geodeSupreme}</div>`,
          )
          .join('');
        body = `
          <div class="hero-row">
            <div class="big-rate">F${rec.depth} <small>期望深度</small></div>
            <div class="hero-sub">中位 F${rec.median} · 到达150 ${rec.reach?.f150 ?? 0}% · 到达200 ${rec.reach?.f200 ?? 0}% · ${rec.n} 局</div>
          </div>
          <div class="hero-sub">传说晶洞期望 ${rec.geodeLegend ?? 0} · 至尊晶洞期望 ${rec.geodeSupreme ?? 0}</div>
          <div class="team-grid">${teamGridHtml(rec.team, { banable: rec.mode !== 'search' })}</div>
          ${tips ? `<div class="ladder"><span class="badge">练度建议</span>${tips}</div>` : '<div class="hero-sub">当前队升一阶无明显加深</div>'}`;
      } else if (rec.mode === 'underground-multi' || rec.mode === 'multi') {
        const plans = (rec.plans || [])
          .map((p) => {
            const zh = underThemeZh(p.theme);
            return `
              <div class="plan-block">
                <div class="plan-head">
                  <strong>通道 ${esc(zh)}</strong>
                  <span class="meta">期望 F${p.depth} · 中位 ${p.median} · 传说晶洞 ${p.geodeLegend} · 至尊 ${p.geodeSupreme}</span>
                </div>
                <div class="team-grid">${teamGridHtml(p.team)}</div>
              </div>`;
          })
          .join('');
        const skipped = (rec.skipped || []).length
          ? `<div class="hero-sub">未出队主题：${rec.skipped.map((t) => underThemeZh(t)).join('、')}（盒子不够或搜不到合格队）</div>`
          : '';
        body = `
          <div class="hero-row">
            <div class="big-rate">${rec.plans?.length || 0} <small>支互斥队</small></div>
            <div class="hero-sub">传说晶洞合计 ${rec.totalGeodeLegend ?? 0} · 至尊合计 ${rec.totalGeodeSupreme ?? 0}</div>
          </div>
          <div class="hero-sub">离线未核实当日已用 / 外出，回游戏前请自行排除。</div>
          ${plans || '<div class="hero-sub">没有可组的计划队</div>'}
          ${skipped}`;
      } else if (rec.mode === 'search') {
        const subOk = isSubstituteSupported({ kind: rec.kind, key: rec.fight, phase: rec.phase });
        body = `
          ${trackBlockHtml('可用最优', rec.available, subOk ? `${idx}:available` : null)}
          ${trackBlockHtml('已有最优（含外出）', rec.owned, subOk ? `${idx}:owned` : null)}
          ${!rec.available && !rec.owned ? `<div class="team-grid">${teamGridHtml(rec.team, { subCtx: subOk ? `${idx}:team` : null })}</div>` : ''}`;
      } else if (rec.mode === 'target') {
        const subOk = isSubstituteSupported({ kind: rec.kind, key: rec.fight, phase: rec.phase });
        body = `
          <div class="hero-row">
            <div class="hero-sub">四档目标 · 达标线 ${(TARGET_PCT * 100).toFixed(0)}% · 满级入算</div>
          </div>
          ${lanesHtml(rec.lanes, idx, subOk)}`;
      } else {
        const subOk = isSubstituteSupported({ kind: rec.kind, key: rec.fight, phase: rec.phase });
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
          <div class="team-grid">${teamGridHtml(rec.team, { banable: true, subCtx: subOk ? `${idx}:team` : null })}</div>`;
      }

      const banNote =
        rec.mode === 'recommend'
          ? rec.exclude?.length
            ? `<span class="meta">本条已禁用 ${rec.exclude.length} 变体</span>`
            : `<span class="meta">点「禁用」禁变体；点卡片可换非异色试算</span>`
          : `<span class="meta">${esc(MODE_LABELS[rec.mode] || '')}</span>`;

      const canRerunBan = rec.mode === 'recommend' && state.excludeKeys.size;

      return `
        <article class="card ${isLatest ? 'latest' : ''}">
          <div class="card-head">
            <div>
              <div class="card-title">${esc(
                rec.mode === 'underground-multi' || rec.mode === 'multi'
                  ? `地下通道 · 多通道配队（${(rec.plans || []).length} 队）`
                  : rec.kind === 'underground'
                    ? `地下通道 · ${underThemeZh(rec.theme || rec.fight)}`
                    : rec.title,
              )}</div>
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
  $('kindConfig').disabled = running || !state.pool.ready;
  $('importBox').disabled = running || !state.pool.ready;
  $('clearBox').disabled = running || !state.pool.ready;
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
      state.selectedKind = exists.kind === 'underground' ? 'underground' : 'all';
      $('fightFilter').value = '';
      state.selectedFightKey = overrideFightKey;
      renderKinds();
      renderFightOptions();
      renderUnderPanel();
    }
  }
  if (overrideMode && MODE_LABELS[overrideMode]) {
    state.mode = overrideMode === 'underground-multi' ? 'multi' : overrideMode;
    renderMode();
  }
  const multi = state.mode === 'multi';
  const f = multi
    ? state.fights.find((x) => x.kind === 'underground') || currentFight()
    : currentFight();
  if (!multi && !f) return;
  if ((state.mode === 'search' || state.mode === 'target' || multi) && !hasBox()) {
    $('runError').textContent = '请先导入 BOX 后再运行盒内配对、多通道配队或提升目标';
    $('runError').hidden = false;
    return;
  }
  if (multi && state.selectedThemes.size < 1) {
    $('runError').textContent = '请至少勾选 1 个地下主题';
    $('runError').hidden = false;
    return;
  }
  if (!multi && f?.kind === 'candy' && !effectiveCandyType()) {
    $('runError').textContent = '请先点选糖果工厂今日敌方属性（离线不会默认水系/火系）';
    $('runError').hidden = false;
    return;
  }
  if (state.mode === 'target' && depthOnlyKind(f?.kind)) {
    $('runError').textContent = '本场次不设胜率目标（请用深度 / 盒内配对 / 多通道配队）';
    $('runError').hidden = false;
    return;
  }

  $('runError').hidden = true;
  const modeName = MODE_LABELS[state.mode];
  const title = multi
    ? `多通道（${[...state.selectedThemes].map(underThemeZh).join('·')}）`
    : f.title;
  setRunningUI(true, `正在为「${title}」推演${modeName}…`);
  $('status').textContent = `推演中：${title} · ${modeName}`;
  $('bar').removeAttribute('value');
  if (window.innerWidth <= 920) switchMobileStep('report');

  const onProgress = ({ label, runs, total }) => {
    $('status').textContent = label || '推演中…';
    $('runningText').textContent = `${title} · ${label || '推演中…'}`;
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
    const shinyBonuses = boxShinyBonuses();
    if (multi) {
      result = await state.pool.runUnderMulti(f, boxPoolEntries(), {
        themes: [...state.selectedThemes],
        tier: state.tier,
        forceMaxLevel: true,
        shinyBonuses,
        onProgress,
      });
    } else if (state.mode === 'search') {
      result = await state.pool.runSearchBox(f, boxPoolEntries(), {
        tier: state.tier,
        forceMaxLevel: state.level === 'max',
        shinyBonuses,
        onProgress,
      });
    } else if (state.mode === 'target') {
      result = await state.pool.runSearchTarget(f, boxPoolEntries(), {
        tier: state.tier,
        shinyBonuses,
        onProgress,
      });
    } else {
      result = await state.pool.runRecommend(f, {
        tier: state.tier,
        exclude: normalizeExclude(state.excludeKeys),
        shinyBonuses,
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

function openSubDialog(ctxStr, slotIdx) {
  if (!state.pool.ready || !state.pool.gameData) return;
  const [histStr, source, laneStr] = String(ctxStr || '').split(':');
  const rec = state.history[Number(histStr)];
  if (!rec) return;
  let baseTeam = null;
  let baseLabel = rec.title || rec.fight;
  if (source === 'available') {
    baseTeam = rec.available?.team;
    baseLabel += ' · 可用最优';
  } else if (source === 'owned') {
    baseTeam = rec.owned?.team;
    baseLabel += ' · 已有最优';
  } else if (source === 'lane') {
    const lane = rec.lanes?.[Number(laneStr)];
    baseTeam = lane?.team;
    baseLabel += ` · ${lane?.label || '目标'}`;
  } else {
    baseTeam = rec.team;
  }
  if (!baseTeam?.length || slotIdx < 0 || slotIdx >= baseTeam.length) return;
  const entry =
    state.fights.find((f) => f.key === rec.fight) || {
      key: rec.fight,
      kind: rec.kind,
      title: rec.title,
      tier: 0,
      phase: rec.phase || null,
    };
  if (!isSubstituteSupported(entry)) return;

  const boxRows = state.boxDoc?.rows || [];
  const quick = buildQuickCandidates(baseTeam, slotIdx, boxRows, state.pool.gameData, entry);
  const replaced = baseTeam[slotIdx];
  const initial = quick[0] || { id: replaced.id, shiny: !replaced.shiny };

  state.sub = {
    entry,
    baseLabel,
    baseTeam: baseTeam.map((m) => ({ ...m })),
    slotIdx,
    levelMode: rec.level === 'real' ? 'real' : 'max',
    selectedId: Number(initial.id),
    selectedShiny: Boolean(initial.shiny),
    lastResult: null,
    running: false,
  };

  $('subQuery').value = '';
  $('subBoxOnly').checked = false;
  $('subBoxOnly').disabled = !boxRows.length;
  $('subShiny').checked = state.sub.selectedShiny;
  $('subLevel').value = state.sub.levelMode;
  $('subResult').hidden = true;
  $('subResult').innerHTML = '';
  $('subStatus').textContent = '';
  $('subRunDeep').hidden = true;
  $('subExport').hidden = true;
  $('subApplyBase').hidden = true;
  renderSubDialog();
  if (!$('subDialog').open) $('subDialog').showModal();
}

function renderSubDialog() {
  const s = state.sub;
  if (!s) return;
  const cur = s.baseTeam[s.slotIdx];
  const boxRows = state.boxDoc?.rows || [];
  $('subSubtitle').textContent = `${s.baseLabel} · 替换 #${s.slotIdx + 1} ${cur.name}（Lv.${cur.level || 100} · ${cur.rank || 0}阶${cur.shiny ? ' · 异色' : ''}）`;

  $('subTeamStrip').innerHTML = s.baseTeam
    .map(
      (m, i) =>
        `<button type="button" class="sub-mate ${i === s.slotIdx ? 'is-slot' : ''}" data-sub-switch="${i}">#${i + 1} ${esc(m.name)} R${m.rank || 0}${m.shiny ? '✦' : ''}</button>`,
    )
    .join('');

  const quick = buildQuickCandidates(s.baseTeam, s.slotIdx, boxRows, state.pool.gameData, s.entry);
  $('subQuick').innerHTML = quick.length
    ? quick
        .map((q) => {
          const active = q.id === s.selectedId && q.shiny === s.selectedShiny;
          const ownedTag = q.ownedRank !== null ? ` · 已有R${q.ownedRank}` : '';
          return `<button type="button" class="chip" aria-pressed="${active}" data-sub-quick="${q.id}:${q.shiny ? 1 : 0}">${esc(q.name)}${q.shiny ? '✦' : ''}<small> ${esc(q.reason)}${ownedTag}</small></button>`;
        })
        .join('')
    : '<span class="hint">暂无快捷候选，请直接在下方搜索</span>';

  renderSubPickList();
  validateSubSelection();
}

function renderSubPickList() {
  const s = state.sub;
  if (!s || !state.pool.gameData) return;
  const q = $('subQuery').value.trim().toLowerCase().replace(/^#/, '');
  const boxOnly = $('subBoxOnly').checked;
  const boxRows = state.boxDoc?.rows || [];
  const boxIds = new Set(boxRows.map((r) => Number(r.id)));
  const all = (state.pool.gameData.pokemon || []).filter((p) => !p.is_art);
  const byId = state.pool.pokeMap;

  const matched = [];
  const seen = new Set();
  const push = (p) => {
    if (!p || p.is_art || seen.has(p.id)) return;
    seen.add(p.id);
    matched.push(p);
  };

  for (const p of all) {
    if (boxOnly && !boxIds.has(p.id)) continue;
    if (q) {
      const hit =
        String(p.id).includes(q) ||
        String(p.num).includes(q) ||
        String(p.name || '').toLowerCase().includes(q) ||
        String(p.en || '').toLowerCase().includes(q);
      if (!hit) continue;
    }
    push(p);
    if (matched.length >= 120) break;
  }

  // Keep current / replaced species visible even when outside the first 120 rows
  // (e.g. Dialga #483) so the select doesn't look empty after picking 同种普通.
  for (const id of [s.selectedId, s.baseTeam[s.slotIdx]?.id]) {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    const p = byId.get(n);
    if (!p || p.is_art) continue;
    if (boxOnly && !boxIds.has(n)) continue;
    matched.unshift(p);
    seen.add(n);
  }

  const sel = $('subPick');
  sel.innerHTML = matched
    .map((p) => {
      const ownedR = findOwnedRank(boxRows, p.id, s.selectedShiny, s.baseTeam, s.slotIdx);
      const owned = ownedR !== null ? ` [已有 R${ownedR}]` : '';
      return `<option value="${p.id}" ${p.id === s.selectedId ? 'selected' : ''}>#${String(p.num).padStart(3, '0')} ${esc(p.name)}${p.is_mega ? ' (Mega)' : ''}${owned}</option>`;
    })
    .join('');
}

function validateSubSelection() {
  const s = state.sub;
  if (!s) return false;
  const errEl = $('subError');
  const check = validateSubstitute(s.entry, s.baseTeam, s.slotIdx, s.selectedId, state.pool.gameData);
  if (!check.ok) {
    errEl.textContent = check.reason;
    errEl.hidden = false;
    $('subRun').disabled = true;
    $('subRunDeep').disabled = true;
    return false;
  }
  errEl.hidden = true;
  $('subRun').disabled = s.running || state.running;
  $('subRunDeep').disabled = s.running || state.running;
  return true;
}

async function runSubSimulation(tierOverride = null) {
  const s = state.sub;
  if (!s || s.running || state.running) return;
  if (!validateSubSelection()) return;
  const tier = tierOverride || state.tier || 'fast';
  const boxRows = state.boxDoc?.rows || [];
  s.running = true;
  $('subRun').disabled = true;
  $('subRunDeep').disabled = true;
  $('subStatus').textContent = '准备平替试算…';
  try {
    const res = await state.pool.runSubstituteLadder(s.entry, s.baseTeam, {
      slotIdx: s.slotIdx,
      replacement: { id: s.selectedId, shiny: s.selectedShiny },
      ranks: [0, 1, 2, 3, 4, 5],
      tier,
      levelMode: s.levelMode,
      shinyBonuses: boxShinyBonuses(),
      boxRows,
      onProgress: ({ label, runs, total }) => {
        $('subStatus').textContent = total ? `${label} (${runs}/${total})` : label;
      },
    });
    s.lastResult = res;
    renderSubResult(res);
    $('subStatus').textContent = `完成（${(res.elapsedMs / 1000).toFixed(2)}s · ${res.runs} 局/阶）`;
    $('subRunDeep').hidden = res.tier === 'deep';
    $('subExport').hidden = false;
    $('subApplyBase').hidden = false;
  } catch (err) {
    if (err?.name === 'AbortError') {
      $('subStatus').textContent = '已取消';
    } else {
      $('subError').textContent = err?.message || String(err);
      $('subError').hidden = false;
      $('subStatus').textContent = '';
    }
  } finally {
    s.running = false;
    validateSubSelection();
  }
}

function renderSubResult(res) {
  const rowsHtml = res.rows
    .map((r) => {
      const tags = [];
      if (r.isOwned) tags.push('<span class="badge">当前已有</span>');
      if (r.isTarget) tags.push('<span class="badge mint">达标</span>');
      if (r.isParity) tags.push('<span class="badge gold">平替</span>');
      if (r.isSoftCap) tags.push('<span class="badge">软上限</span>');
      const sign = r.deltaPct > 0 ? '+' : '';
      const trCls = `${r.isOwned ? 'is-owned' : ''} ${r.isParity ? 'is-parity' : ''}`;
      return `
        <tr class="${trCls}">
          <td>R${r.rank}</td>
          <td>${r.wins}/${r.n}</td>
          <td>${r.pct.toFixed(1)}%</td>
          <td>${sign}${r.deltaPct.toFixed(1)}%</td>
          <td>${(r.prog * 100).toFixed(1)}%</td>
          <td>${r.stepsAvg}</td>
          <td><div class="sub-tags">${tags.join('')}</div></td>
        </tr>`;
    })
    .join('');

  $('subResult').innerHTML = `
    <div class="sub-banner">${esc(res.summaryText)}</div>
    <div class="sub-note">基准（#${res.slot} ${esc(res.replaced.name)} R${res.replaced.rank}${res.replaced.shiny ? ' 异色' : ''}）：${res.baseline.wins}/${res.baseline.n} 胜 · ${res.baseline.pct.toFixed(1)}% · 进度 ${(res.baseline.prog * 100).toFixed(1)}% · 步数 ${res.baseline.stepsAvg}</div>
    <div class="sub-note">${esc(res.shinyBonusNote)}</div>
    <table class="sub-table">
      <thead>
        <tr><th>等阶</th><th>胜场</th><th>胜率</th><th>Δ胜率</th><th>进度</th><th>步数</th><th>标记</th></tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div class="sub-note">假想场景 · 同场次同种子（${res.seedStart} 起 ${res.runs} 局）· 胜率为击倒率</div>`;
  $('subResult').hidden = false;
}

function bindSubDialog() {
  const close = () => {
    if (state.sub?.running) state.pool.cancelAll();
    $('subDialog').close();
  };
  $('subCancel').addEventListener('click', close);
  $('subCloseTop').addEventListener('click', close);
  $('subTeamStrip').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sub-switch]');
    if (!btn || !state.sub || state.sub.running) return;
    state.sub.slotIdx = Number(btn.dataset.subSwitch);
    const boxRows = state.boxDoc?.rows || [];
    const quick = buildQuickCandidates(state.sub.baseTeam, state.sub.slotIdx, boxRows, state.pool.gameData, state.sub.entry);
    const rep = state.sub.baseTeam[state.sub.slotIdx];
    const next = quick[0] || { id: rep.id, shiny: !rep.shiny };
    state.sub.selectedId = Number(next.id);
    state.sub.selectedShiny = Boolean(next.shiny);
    state.sub.lastResult = null;
    $('subShiny').checked = state.sub.selectedShiny;
    $('subResult').hidden = true;
    $('subRunDeep').hidden = true;
    $('subExport').hidden = true;
    $('subApplyBase').hidden = true;
    renderSubDialog();
  });
  $('subQuick').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sub-quick]');
    if (!btn || !state.sub) return;
    const [idStr, shStr] = btn.dataset.subQuick.split(':');
    state.sub.selectedId = Number(idStr);
    state.sub.selectedShiny = shStr === '1';
    $('subShiny').checked = state.sub.selectedShiny;
    $('subQuery').value = '';
    renderSubDialog();
  });
  $('subQuery').addEventListener('input', () => renderSubPickList());
  $('subBoxOnly').addEventListener('change', () => renderSubPickList());
  $('subShiny').addEventListener('change', () => {
    if (!state.sub) return;
    state.sub.selectedShiny = $('subShiny').checked;
    renderSubDialog();
  });
  $('subLevel').addEventListener('change', () => {
    if (!state.sub) return;
    state.sub.levelMode = $('subLevel').value;
  });
  $('subPick').addEventListener('change', () => {
    if (!state.sub) return;
    const id = Number($('subPick').value);
    if (Number.isInteger(id) && id > 0) {
      state.sub.selectedId = id;
      validateSubSelection();
    }
  });
  $('subRun').addEventListener('click', () => runSubSimulation());
  $('subRunDeep').addEventListener('click', () => runSubSimulation('deep'));
  $('subExport').addEventListener('click', () => {
    if (!state.sub?.lastResult) return;
    const blob = new Blob([JSON.stringify(state.sub.lastResult, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pokecatch-substitute-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('subApplyBase').addEventListener('click', () => {
    const s = state.sub;
    const res = s?.lastResult;
    if (!s || !res) return;
    const pickRank = res.minParityRank ?? res.minTargetRank ?? res.ownedRank ?? 0;
    const enriched = state.pool._enrichMon({
      uid: `sub:${res.replacement.id}:${res.replacement.shiny ? 's' : 'n'}:r${pickRank}`,
      id: res.replacement.id,
      level: s.levelMode === 'max' ? (state.pool.gameData?.config?.MAX_LEVEL || 100) : 100,
      rank: pickRank,
      shiny: res.replacement.shiny,
    });
    s.baseTeam[s.slotIdx] = enriched;
    s.lastResult = null;
    $('subResult').hidden = true;
    $('subRunDeep').hidden = true;
    $('subExport').hidden = true;
    $('subApplyBase').hidden = true;
    $('subStatus').textContent = `已将 #${s.slotIdx + 1} 设为 ${enriched.name} R${pickRank}${enriched.shiny ? '（异色）' : ''}，可继续切换其他槽位`;
    renderSubDialog();
  });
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
    $('kindConfig').disabled = false;
    $('importBox').disabled = false;
    $('clearBox').disabled = false;
    renderKinds();
    renderFightOptions();
    renderUnderPanel();
    renderMode();
    renderBox();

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
      renderUnderPanel();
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
    const subBtn = e.target.closest('[data-open-sub]');
    if (subBtn) {
      openSubDialog(subBtn.dataset.openSub, Number(subBtn.dataset.subSlot));
      return;
    }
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

  bindSubDialog();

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
