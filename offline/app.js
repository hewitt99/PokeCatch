const $ = id => document.getElementById(id);
const all = selector => document.querySelectorAll(selector);
const modes = { manual: '手选试跑', search: '自动推荐', target: '目标四档' };
const kinds = {
  zone: '普通传说', elite: '精英传说', gym: '剧情联盟', league: '精英联盟',
  legmega: '周二传说超级团体战', mega: '天气窗超级团体战', raid: '今日闪光团体战',
  wb: '世界首领', candy: '糖果工厂',
};
const stats = { atk: '攻击', def: '防御', spa: '特攻', spd: '特防', spe: '速度', hp: '体力' };
const storageKey = 'pokecatch.offline.v1';
const initial = {
  version: '', sha256: '', text: '', name: '', fight: '', mode: 'manual', level: 'real',
  team: [], edits: {}, extra: '', last: null,
};

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function button(text, title, action, cls) {
  const el = node('button', cls, text);
  el.title = title;
  el.setAttribute('aria-label', title);
  el.onclick = action;
  return el;
}

function message(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}

function options(select, entries, current) {
  select.replaceChildren(...entries.map(([value, label]) => new Option(label, value)));
  if (current != null) select.value = String(current);
}

function readState() {
  try {
    return { ...initial, ...JSON.parse(localStorage.getItem(storageKey)) };
  } catch {
    message('storageError', '无法读取本机记录，已使用默认设置。');
    return { ...initial };
  }
}

const state = readState();
delete state.snapshots;
delete state.when;
let catalog;
let fight;
let box = new Map();
let busy = true;
let job = null;
let importRevision = 0;
let preview = null;
let pageSize = 60;
let shinyOnly = false;

function save() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    message('storageError', '浏览器存储空间不足或不可用。更改仅在本页生效，请及时导出结果。');
  }
}

function changed(note) {
  if (state.last) state.last.stale = true;
  message('runError', '');
  refreshAction(note);
  save();
}

async function request(path, body, signal) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET', signal, cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error || `本地服务返回 ${response.status}`);
  }
  return response;
}

function step(id) {
  for (const el of all('.pane')) el.classList.toggle('active', el.id === id);
  for (const el of all('.steps button')) {
    if (el.dataset.step === id) el.setAttribute('aria-current', 'step');
    else el.removeAttribute('aria-current');
  }
}
for (const el of all('[data-step]')) el.onclick = () => step(el.dataset.step);

// The server owns parsing and identity. Never infer an individual from its species alone.
async function parseBox(text, version) {
  const data = await (await request('/api/import', { text, version })).json();
  if (data.error) throw new Error(data.error);
  if (!Array.isArray(data.rows) || !Array.isArray(data.errors) ||
      (data.total !== 0 && data.total !== data.rows.length + data.errors.length) ||
      (data.total === 0 && data.rows.length) ||
      new Set(data.rows.map(row => row.uid)).size !== data.rows.length) {
    throw new Error('导入报告的总行数或个体标识不一致，请检查本地服务。');
  }
  return data;
}

function reasons(data) {
  return [
    ...data.errors.map(({ line, reason }) => `第 ${line} 行：${reason}`),
    ...(data.warnings || []),
  ];
}

function installBox({ data, text, name }, replace) {
  const next = new Map(data.rows.map(row => [row.uid, row]));
  const count = state.team.length;
  state.team = state.team.filter(uid => {
    const old = box.get(uid);
    const row = next.get(uid);
    return row && (!replace || (old && old.id === row.id && old.code === row.code &&
      old.name === row.name && old.line === row.line));
  });
  if (replace) state.edits = {};
  else {
    for (const uid of Object.keys(state.edits)) {
      if (!next.has(uid)) delete state.edits[uid];
    }
  }
  if (state.last && (replace || count !== state.team.length)) state.last.stale = true;
  state.text = text;
  state.name = name;
  box = next;
  $('count').textContent = box.size;
  $('fileName').textContent = name;
  $('fileName').title = name;
  $('query').value = '';
  shinyOnly = false;
  pageSize = 60;
  const notes = reasons(data);
  $('boxNotes').hidden = !notes.length;
  $('boxNotes').open = false;
  $('boxNotesSummary').textContent = notes.length ? `${notes.length} 条提示` : '导入提示';
  $('boxWarnings').replaceChildren(...notes.map(text => node('p', 'hint', text)));
  document.body.classList.toggle('need-box', !box.size);
  return count - state.team.length;
}

function clearPreview() {
  preview = null;
  $('confirm').disabled = true;
  $('previewData').replaceChildren();
  $('importStatus').textContent = '';
  return ++importRevision;
}

function openImport() {
  if (busy || $('dialog').open) return;
  clearPreview();
  $('paste').value = '';
  $('dialog').showModal();
}

async function inspect(source) {
  const revision = clearPreview();
  $('importStatus').textContent = '正在核对 BOX 行数和个体…';
  try {
    const name = typeof source === 'string' ? '粘贴的原文' : source.name;
    const text = typeof source === 'string' ? source : await source.text();
    if (!text.trim()) throw new Error('请先选择文件或粘贴完整原文。');
    const data = await parseBox(text, state.version);
    if (revision !== importRevision) return;
    const counts = node('div', 'preview-counts');
    for (const [label, count] of [['BOX 总行数', data.total], ['成功', data.rows.length], ['拒绝', data.errors.length]]) {
      const cell = node('div');
      cell.append(node('b', label === '拒绝' && count ? 'warning' : '', count), node('span', '', label));
      counts.append(cell);
    }
    const notes = reasons(data);
    const blocks = [counts];
    if (notes.length) {
      const details = node('details', 'import-notes');
      details.append(node('summary', '', `${notes.length} 条提示`),
        ...notes.map(text => node('p', 'hint warning', text)));
      blocks.push(details);
    }
    $('previewData').replaceChildren(...blocks);
    $('importStatus').textContent = data.rows.length ? `${name} · 只导入成功行` : `${name} · 没有可导入的个体`;
    if (data.rows.length) {
      preview = { name, text, data };
      $('confirm').disabled = false;
    }
  } catch (err) {
    if (revision === importRevision) $('importStatus').textContent = `未导入：${err.message}`;
  }
}

function inspectFile(file) {
  if (!file || busy) return;
  openImport();
  $('paste').value = '';
  inspect(file);
}
$('import').onclick = $('dropzone').onclick = openImport;
$('cancel').onclick = () => $('dialog').close();
// close fires asynchronously; a subsequent drop may already have reopened it.
$('dialog').onclose = () => { if (!$('dialog').open) clearPreview(); };
$('pick').onclick = () => $('file').click();
$('file').onchange = () => {
  inspectFile($('file').files[0]);
  $('file').value = '';
};
$('paste').oninput = event => {
  clearPreview();
  if (event.inputType === 'insertFromPaste') inspect($('paste').value);
};
$('preview').onclick = () => inspect($('paste').value);
$('confirm').onclick = () => {
  if (!preview || busy) return;
  const removed = installBox(preview, true);
  $('dialog').close();
  step('roster');
  $('roster').querySelector('.scroll').scrollTop = 0;
  renderRoster();
  changed(`已导入 ${box.size} 只${removed ? ` · 移除 ${removed} 名无法核对的队员` : ''}`);
};
document.addEventListener('paste', event => {
  if (busy || event.target.closest('input, textarea, [contenteditable]')) return;
  const text = event.clipboardData.getData('text/plain');
  if (!text.trim()) return;
  event.preventDefault();
  openImport();
  $('paste').value = text;
  inspect(text);
});
function dragging(on) {
  $('drag').hidden = !on || $('dialog').open;
  $('dialog').classList.toggle('over', on);
}
document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragging(!busy);
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) dragging(false);
});
document.addEventListener('drop', event => {
  dragging(false);
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  inspectFile(event.dataTransfer.files[0]);
});

// Settings are resolved against the selected local engine's catalog.
function isShield(f) {
  return f.kind === 'wb' && (f.template?.phase === 'shield' ||
    /shield|护盾/i.test(`${f.key} ${f.title} ${f.subtitle || ''}`));
}
function canTarget() {
  return fight.kind !== 'candy' && !isShield(fight);
}
function level() {
  return state.mode === 'target' ? 'max' : state.level;
}
function snapshot() {
  return fight.template || null;
}

function renderModes() {
  if (!canTarget() && state.mode === 'target') state.mode = 'search';
  for (const el of all('[data-mode]')) {
    el.setAttribute('aria-pressed', el.dataset.mode === state.mode);
    el.disabled = el.dataset.mode === 'target' && !canTarget();
  }
  for (const el of all('[data-level]')) {
    el.setAttribute('aria-pressed', el.dataset.level === level());
    el.disabled = state.mode === 'target' && el.dataset.level === 'real';
  }
  const tips = {
    manual: '按手选顺序试跑。',
    search: '比较可用队与已有队；手选可留空。',
    target: '满级四档目标，不保证 90%。',
  };
  const special = fight.kind === 'candy' ? ' 比深度，无目标档。' :
    isShield(fight) ? ' 比护盾伤害，无目标档。' :
    ['legmega', 'wb'].includes(fight.kind) ? ' 胜率不含捕获。' : '';
  $('modeHint').textContent = tips[state.mode] + special;
  $('teamHint').textContent = level() === 'max'
    ? '格内显示真实等级，入场按满级算。'
    : '可改练度并用于搜索；不改原文件。';
}

function selectFight(key) {
  fight = catalog.fights.find(item => item.key === key);
  state.fight = fight.key;
  $('fightKey').textContent = fight.key;
  $('fightTitle').textContent = fight.title;
  $('subtitle').textContent = fight.subtitle || '';
  $('limit').textContent = `最多 ${fight.size} 只`;
  renderModes();
  renderRoster();
}

function populateFights(preferred) {
  const entries = catalog.fights.filter(f => f.kind === $('kind').value);
  const term = $('fightFilter').value.trim().toLowerCase();
  const matches = entries.filter(f => `${f.title} ${f.subtitle || ''} ${f.key}`.toLowerCase().includes(term));
  $('fightCount').textContent = `${matches.length} 场`;
  $('fight').disabled = !matches.length;
  if (!matches.length) {
    options($('fight'), [['', '无匹配场次，请调整筛选']]);
    return;
  }
  const key = matches.find(f => f.key === preferred)?.key || matches[0].key;
  options($('fight'), matches.map(f => {
    const label = f.subtitle ? `${f.title} · ${f.subtitle}` : f.title;
    return [f.key, label];
  }), key);
  selectFight(key);
}

$('kind').onchange = () => {
  $('fightFilter').value = '';
  populateFights();
  changed();
};
$('fight').onchange = () => { selectFight($('fight').value); changed(); };
$('fightFilter').oninput = () => {
  const previous = state.fight;
  populateFights(previous);
  if (state.fight !== previous) changed();
  else refreshAction();
};
for (const el of all('[data-mode], [data-level]')) {
  el.onclick = () => {
    if (el.getAttribute('aria-pressed') === 'true') return;
    if (el.dataset.mode) state.mode = el.dataset.mode;
    else state.level = el.dataset.level;
    renderModes();
    changed();
  };
}
$('extra').value = state.extra;
$('extra').oninput = () => { state.extra = $('extra').value; changed(); };
$('advanced').open = Boolean(state.extra);

// A team contains only ordered IDs. Local training changes are shared with search.
function individual(uid) {
  return { ...box.get(uid), ...state.edits[uid] };
}
function taste(row) {
  if (!row.cube && !row.up && !row.down) return '无方块';
  return `↑${stats[row.up] || row.up || '?'} ↓${stats[row.down] || row.down || '?'}`;
}
function identity(row, detail) {
  const el = node('div', 'identity');
  const name = node('strong', '', row.name || row.code);
  if (row.shiny) name.prepend(node('span', 'star', '✦ '));
  el.append(name, node('small', '', detail));
  el.title = `${row.name} ${detail}`;
  return el;
}
function edit(uid, field, value) {
  const { rank, level, shiny } = individual(uid);
  const update = { rank, level, shiny, [field]: value };
  if (Object.keys(update).every(k => update[k] === box.get(uid)[k])) delete state.edits[uid];
  else state.edits[uid] = update;
  renderBox();
  changed();
}
function changeTeam(team) {
  state.team = team;
  renderRoster();
  changed();
}
function move(index, delta) {
  const team = [...state.team];
  const [uid] = team.splice(index, 1);
  team.splice(index + delta, 0, uid);
  changeTeam(team);
  $('team').children[index + delta].scrollIntoView({ block: 'nearest' });
}
function member(uid, index) {
  const row = individual(uid);
  const item = node('div', 'member');
  const title = `第 ${index + 1} 位 ${row.name}`;
  const lv = node('input');
  Object.assign(lv, { type: 'number', min: 1, max: 100, value: row.level, required: true });
  lv.setAttribute('aria-label', `${title} 等级`);
  lv.oninput = () => {
    if (lv.validity.valid) edit(uid, 'level', lv.valueAsNumber);
    else refreshAction();
  };
  const lvLabel = node('label', '', 'Lv');
  lvLabel.append(lv);
  const rank = node('select');
  options(rank, Array.from({ length: 6 }, (_, i) => [i, `${i}阶`]), row.rank);
  rank.setAttribute('aria-label', `${title} 等阶`);
  rank.onchange = () => edit(uid, 'rank', +rank.value);
  const rankLabel = node('label');
  rankLabel.append(rank);
  const shiny = button('✦', `${title} 异色`, () => {
    edit(uid, 'shiny', !row.shiny);
    renderTeam();
  }, 'toggle');
  shiny.setAttribute('aria-pressed', row.shiny);
  const tools = node('div', 'tools');
  const up = button('↑', `${title} 上移`, () => move(index, -1));
  const down = button('↓', `${title} 下移`, () => move(index, 1));
  up.disabled = index === 0;
  down.disabled = index === state.team.length - 1;
  tools.append(up, down, button('×', `${title} 移除`, () => changeTeam(state.team.filter(id => id !== uid))));
  const id = identity(row, `${row.code} · ${row.uid}`);
  id.title += ` · ${taste(row)}`;
  item.append(node('span', 'number', index + 1), id, lvLabel, rankLabel, shiny, tools);
  return item;
}
function renderTeam() {
  $('teamCount').textContent = `${state.team.length}/${fight.size}`;
  $('clear').disabled = busy || !state.team.length;
  if (state.team.length) $('team').replaceChildren(...state.team.map(member));
  else {
    const slots = node('div', 'slots');
    slots.setAttribute('aria-label', `空队，最多 ${fight.size} 只`);
    for (let i = 1; i <= fight.size; i++) slots.append(node('span', 'slot', i));
    $('team').replaceChildren(slots);
  }
}
function specimen(row) {
  const selected = state.team.includes(row.uid);
  const action = selected ? '移除' : '加入';
  const detail = `${row.code} · ${row.uid} · 第 ${row.line} 行`;
  const item = button('', `${action} ${row.name} ${detail} · ${taste(row)} · Lv.${row.level} · ${row.rank}阶`, () => {
    changeTeam(selected ? state.team.filter(id => id !== row.uid) : [...state.team, row.uid]);
  }, 'specimen');
  item.setAttribute('aria-pressed', selected);
  item.disabled = !selected && state.team.length >= fight.size;
  item.append(identity(row, detail), node('span', 'taste', taste(row)),
    node('span', 'number', `Lv.${row.level} · ${row.rank}阶`),
    node('span', 'add', selected ? '✓' : '+'));
  return item;
}
function renderBox() {
  const q = $('query').value.trim().toLowerCase();
  const hits = [];
  for (const uid of box.keys()) {
    const row = individual(uid);
    if (shinyOnly && !row.shiny) continue;
    if (`${row.code} ${row.name} ${row.id} ${uid}`.toLowerCase().includes(q)) hits.push(row);
  }
  $('reset').hidden = !Object.keys(state.edits).length;
  $('reset').disabled = busy;
  $('shinyFilter').setAttribute('aria-pressed', shinyOnly);
  $('query').disabled = $('shinyFilter').disabled = !box.size;
  $('dropzone').hidden = !!box.size;
  $('matches').textContent = box.size ? `${hits.length} / ${box.size}` : '';
  $('box').replaceChildren(...hits.slice(0, pageSize).map(specimen));
  if (box.size && !hits.length) $('box').append(node('p', 'hint', '没有匹配的个体，试试其他编号或名称。'));
  $('more').hidden = hits.length <= pageSize;
  $('more').textContent = `显示更多 · 还有 ${hits.length - pageSize} 只`;
}
function renderRoster() {
  renderTeam();
  renderBox();
}
$('clear').onclick = () => changeTeam([]);
$('reset').onclick = () => {
  state.edits = {};
  renderRoster();
  changed();
};
function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
$('query').oninput = debounce(() => { pageSize = 60; renderBox(); }, 150);
$('shinyFilter').onclick = () => { shinyOnly = !shinyOnly; pageSize = 60; renderBox(); };
$('more').onclick = () => { pageSize += 60; renderBox(); };

// Only display metrics produced by the engine. An invalid row isn't a lost battle.
const num = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
function metric(parent, label, value) {
  const line = node('div', 'between');
  line.append(node('span', '', label), node('span', 'number', value));
  parent.append(line);
}
function resultCard(row, label, recommended, context) {
  const card = node('article', `card${recommended ? ' recommended' : ''}`);
  const head = node('div', 'card-head');
  const metrics = node('div', 'metrics');
  head.append(node('h3', '', label));
  card.append(head);
  function score(value, caption) {
    head.append(node('div', 'score', value), node('p', 'meta', caption));
  }
  if (row.reason || (!(row.n > 0) && !Number.isFinite(row.damage))) {
    card.append(node('p', 'notice', row.reason || '没有有效对局'));
  } else if (Number.isFinite(row.damage)) {
    score(num.format(row.damage), '护盾伤害');
    metric(metrics, '伤害区间', `${num.format(row.lo)}–${num.format(row.hi)}`);
    metric(metrics, '预计耗时', `${row.secs} 秒`);
  } else if (Number.isFinite(row.depth)) {
    score(num.format(row.depth), '期望深度 · 层');
    metric(metrics, '对局', `${row.n} 局`);
    if (Number.isFinite(row.median)) metric(metrics, '中位层', num.format(row.median));
    for (const [floor, pct] of Object.entries(row.reach || {})) {
      metric(metrics, `${floor} 层到达率`, `${pct}%`);
    }
  } else if (context.kind !== 'candy' && !context.shield && Number.isFinite(row.pct)) {
    score(`${num.format(row.pct)}%`, ['wb', 'legmega'].includes(context.kind) ? '击倒胜率' : '胜率');
    metric(metrics, '胜场 / 对局', `${row.wins} / ${row.n}`);
    if (Number.isFinite(row.prog)) metric(metrics, '平均进度', `${num.format(row.prog * 100)}%`);
    const duration = row.steps ?? row.turns;
    metric(metrics, context.kind === 'raid' ? '平均获胜回合' : '平均获胜步数',
      row.wins && Number.isFinite(duration) ? num.format(duration) : '—');
    if (context.mode === 'target' && recommended) {
      metric(metrics, '目标 90%', row.wins / row.n >= .9 ? '已达标' : '未达标');
    }
  } else {
    card.append(node('p', 'notice', '引擎未返回该玩法的结算指标。'));
  }
  if (row.allies?.length) metric(metrics, '助战', row.allies.join('、'));
  if (metrics.childElementCount) card.append(metrics);
  if (row.team?.length) {
    const lineup = node('div', 'lineup');
    for (const mon of row.team) {
      const lv = mon.actualLevel && mon.actualLevel !== mon.level ? `${mon.actualLevel}→${mon.level}` : mon.level;
      const details = [mon.code, `Lv.${lv}`, `${mon.rank}阶`, mon.uid, mon.away ? '外出' : '', mon.need ? '待获得' : ''];
      lineup.append(identity(mon, details.filter(Boolean).join(' · ')));
    }
    card.append(lineup);
  }
  for (const gap of row.gaps || []) card.append(node('p', 'notice', `缺口：${gap}`));
  return card;
}

function renderResults() {
  const el = $('results');
  el.replaceChildren();
  if (!state.last) {
    const hero = node('div', 'empty-report');
    hero.append(node('div', 'duel', 'VS'), node('h3', '', '等待首次模拟'),
      node('p', 'hint', box.size ? '选好场次后开始模拟。' : '先导入 BOX。'));
    el.append(hero);
    return;
  }
  const { result, context } = state.last;
  const cards = node('div', 'compare');
  const add = (row, label, recommended) => {
    if (row) cards.append(resultCard(row, row.label || label, recommended, context));
  };
  add(result.now, '手选队', false);
  add(result.available, '可用推荐', true);
  add(result.owned, '已有推荐', true);
  (result.lanes || []).forEach((row, i) => add(row, ['易成型', '中等', '较难', '天花板'][i], true));
  el.append(node('h3', 'result-title', result.title || context.title),
    node('p', 'hint', `${modes[context.mode]} · ${context.level === 'max' ? '满级' : '真实等级'}`),
    node('p', 'meta tech', `${context.version} · ${new Date(context.at).toLocaleString('zh-CN')}`));
  if (cards.childElementCount) el.append(cards);
  else el.append(node('p', 'notice', '本次没有可显示的定稿队伍。'));
  if (result.total != null) {
    el.append(node('h3', '', `可用队伍预计总伤害 ${num.format(result.total)}`));
    result.later?.forEach((row, i) => el.append(resultCard(row, `第 ${i + 2} 次`, true, context)));
  }
  if (result.extra) {
    el.append(node('hr'), node('h3', '', '额外复核 · 独立样本'),
      resultCard(result.extra, result.extra.label || '复核队伍', false, context));
  }
  if (result.warnings?.length) {
    const details = node('details');
    details.open = result.warnings.length <= 10;
    details.append(node('summary', '', `模拟条件与提示 · ${result.warnings.length}`),
      ...result.warnings.map(text => node('p', 'hint warning', text)));
    el.append(details);
  }
}
$('export').onclick = () => {
  const blob = new Blob([JSON.stringify(state.last.result, null, 2)], { type: 'application/json' });
  const link = node('a');
  link.href = URL.createObjectURL(blob);
  link.download = `pokecatch-${state.last.context.mode}-${Date.now()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

function teamConflict() {
  if (state.team.length > fight.size) return `本场最多 ${fight.size} 只，请移除多余队员。`;
  if ($('team').querySelector('input:invalid')) return '等级必须是 1–100 的整数。';
  return '';
}
function refreshAction(note) {
  const conflict = teamConflict();
  const warnings = [];
  if (new Set(state.team.map(uid => box.get(uid).id)).size < state.team.length) {
    warnings.push('阵容含同种个体，以本场引擎限制为准。');
  }
  message('conflict', [conflict, ...warnings].filter(Boolean).join('\n'));
  $('advancedState').textContent = state.extra ? `${state.extra} 局` : '';
  const problem = conflict || (!$('fight').value && '没有匹配场次，请调整筛选。') ||
    (!$('extra').validity.valid && '复核局数须为非负整数。') ||
    (!box.size && '请先导入 BOX。') ||
    (state.mode === 'manual' && !state.team.length && '请选择队员，或切换到自动推荐。');
  $('summary').textContent = `${fight.title} · ${modes[state.mode]} · ${level() === 'max' ? '满级' : '真实等级'}`;
  $('summary').title = $('summary').textContent;
  $('run').disabled = busy || !!problem;
  $('run').title = problem || modes[state.mode];
  $('status').textContent = note || problem || '准备就绪 · 开始后可随时停止';
  $('export').disabled = busy || !state.last || state.last.stale;
  $('stale').hidden = !state.last?.stale;
}

function lock(value) {
  busy = value;
  for (const id of ['import', 'config', 'editor', 'version', 'retry', 'reset']) $(id).disabled = value;
  $('clear').disabled = value || !state.team.length;
  $('run').disabled = value;
  $('export').disabled = value || !state.last || state.last.stale;
  $('stop').hidden = !job;
  $('run').hidden = !!job;
  $('bar').hidden = !job;
  $('pending').hidden = !job;
  $('pending').textContent = state.last ? '正在模拟 · 下方为上次结果' : '正在模拟 · 进度见底部';
  $('bar').removeAttribute('value');
  $('runs').textContent = '';
}

function progress({ label, runs, total }) {
  $('status').textContent = label || '模拟中…';
  $('runs').textContent = total > 0 ? `${runs} / ${total} 局` : `${runs || 0} 局`;
  if (total > 0) {
    $('bar').max = total;
    $('bar').value = runs;
  } else $('bar').removeAttribute('value');
}

async function runStream(payload, signal) {
  const response = await request('/api/run', payload, signal);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new DOMException('已停止', 'AbortError');
      const lines = (pending + (value || '')).split('\n');
      pending = done ? '' : lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error || event.type === 'error') throw new Error(event.error || event.message);
        if (event.type === 'progress') progress(event);
        if (event.type === 'result' && event.result) return event.result;
      }
      if (done) throw new Error('任务流已中断，没有收到结算结果。');
    }
  } finally {
    reader.releaseLock();
  }
}

$('stop').onclick = () => job?.abort();
$('run').onclick = async () => {
  if (busy || $('run').disabled) return;
  const payload = {
    text: state.text, version: state.version, fight: fight.key, team: state.team, edits: state.edits,
    mode: state.mode, level: level(), snapshot: snapshot(),
  };
  if (+state.extra > 0) payload.extra = +state.extra;
  const context = {
    mode: state.mode, level: payload.level, kind: fight.kind, shield: isShield(fight),
    title: fight.title, version: state.version, at: Date.now(),
  };
  job = new AbortController();
  lock(true);
  message('runError', '');
  $('status').textContent = '正在准备本地模拟…';
  $('report').querySelector('.scroll').scrollTop = 0;
  let note;
  try {
    const result = await runStream(payload, job.signal);
    state.last = { result, context, stale: false };
    renderResults();
    save();
    note = '模拟完成 · 已更新结果';
    step('report');
  } catch (err) {
    note = job.signal.aborted ? '已停止 · 本次未生成结果' : `模拟失败：${err.message}`;
    message('runError', note + (state.last ? '\n下方保留上次结果。' : ''));
    if (!job.signal.aborted) step('report');
  } finally {
    job = null;
    lock(false);
    refreshAction(note);
  }
};

async function connect(version) {
  lock(true);
  $('connection').textContent = '连接本地引擎';
  $('connection').classList.remove('ready');
  $('status').textContent = '读取场次并校验本机 BOX…';
  try {
    const url = version ? `/api/info?version=${encodeURIComponent(version)}` : '/api/info';
    const info = await (await request(url)).json();
    if (!info.fights?.length) throw new Error(info.error || '该版本没有可用场次。');
    const { file, sha256, build } = info.version;
    const data = state.text ? await parseBox(state.text, file) : null;
    const versionChanged = state.version !== file || state.sha256 !== sha256;
    const chosen = info.fights.find(f => f.key === state.fight) ||
      info.fights.find(f => f.key === 'zone:150') || info.fights[0];
    if (state.last && (versionChanged || chosen.key !== state.fight)) state.last.stale = true;
    if (data) installBox({ data, text: state.text, name: state.name }, false);
    else document.body.classList.add('need-box');
    catalog = info;
    state.version = file;
    state.sha256 = sha256;
    options($('version'), info.versions.map(name => [name, name]), file);
    $('version').title = `SHA-256: ${sha256}`;
    $('build').textContent = `BUILD ${build || '未核实'} · SHA-256 ${sha256.slice(0, 12)}`;
    const groups = [...new Set(info.fights.map(f => f.kind))];
    options($('kind'), groups.map(kind => [kind, kinds[kind] || kind]), chosen.kind);
    $('fightFilter').value = '';
    populateFights(chosen.key);
    $('connection').textContent = '本地引擎';
    $('connection').classList.add('ready');
    $('retry').hidden = true;
    message('runError', '');
    renderResults();
    lock(false);
    refreshAction();
    save();
  } catch (err) {
    $('connection').textContent = '连接失败';
    $('status').textContent = err.message;
    $('retry').hidden = false;
    $('retry').disabled = false;
    if (catalog) {
      $('version').value = state.version;
      lock(false);
      refreshAction(`切换失败，保留原版本：${err.message}`);
    }
  }
}
$('version').onchange = () => connect($('version').value);
$('retry').onclick = () => connect('');
connect(state.version);
