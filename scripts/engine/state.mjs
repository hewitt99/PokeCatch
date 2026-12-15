import { parseBoxDocument } from './box.mjs';

const regions = new Map(Object.entries({
  关都: 'kanto', 城都: 'johto', 丰缘: 'hoenn', 神奥: 'sinnoh', 合众: 'unova', 卡洛斯: 'kalos',
}));

export function resolveId(N, code) {
  const match = /^#(\d+)(?:-([a-z0-9]+))?$/i.exec(code);
  if (!match) return null;
  const base = Number(match[1]);
  const tag = match[2]?.toUpperCase();
  if (!base || !N.Game.DEX[base]) return null;
  if (!tag) return base;
  const form = N.FORMS.LIST.find(f => f.base === base && (
    /^\d{2}$/.test(tag) ? f.id === base * 100 + Number(tag) : f.tag?.toUpperCase() === tag
  ));
  // Unown letters are in DEX but not FORMS.LIST.
  const id = form?.id ?? (base === 201 && /^\d{2}$/.test(tag) ? 20100 + Number(tag) : null);
  return id && N.Game.DEX[id] ? id : null;
}

export function importDocument(N, text) {
  const doc = parseBoxDocument(text);
  const names = new Map();
  doc.rows = doc.rows.filter(row => {
    row.id = resolveId(N, row.code);
    if (!row.id) {
      doc.errors.push({ line: row.line, reason: `该版本无此编号或形态：${row.code}` });
      return false;
    }
    if (names.has(row.id) && names.get(row.id) !== row.name)
      doc.warnings.push(`第 ${row.line} 行 ${row.code} 名称不一致，按编号计算`);
    names.set(row.id, row.name);
    return true;
  });
  return doc;
}

// The client reads shiny bonuses from the *outer* dex even inside a trial.
// Supply only the aggregate counts to a disposable, empty browser profile.
// These count-only entries never become the scenario dex or owned specimens.
export function bonusProfile(N, doc) {
  const dex = {};
  for (const row of doc.bonuses) {
    const reg = N.STORY.REGIONS.find(r => r.key && r.key === regions.get(row.region));
    if (!reg) throw new Error(`无法映射异色图鉴地区：${row.region}`);
    const ids = N.Game.shinyDexIds(reg);
    if (ids.length !== row.total) throw new Error(`${row.region} 异色图鉴总数与所选客户端不符`);
    for (const id of ids.slice(0, row.have)) dex[id] = { shiny: 1, caught: 1 };
  }
  return { v: N.Game.freshState().v, dex };
}

function stone(value) {
  if (value === '已使用') return [0, 1];
  if (value.startsWith('已持有') || value === '未使用') return [1, 0];
  if (value === '未获得') return [0, 0];
  throw new Error(`无法识别超级石状态：${value}`);
}

export function makeState(N, doc, task) {
  const G = N.Game;
  const state = G.freshState();
  const warnings = [...doc.warnings];
  const names = new Map();
  for (const row of doc.bonuses) {
    const actual = G.shinyDex(regions.get(row.region));
    if (actual.n !== row.have || Math.abs(actual.bonus - row.bonus) > 1e-6)
      throw new Error(`${row.region} 异色加成未对齐：客户端 ${actual.bonus * 100}% / BOX ${row.bonus * 100}%`);
  }
  state.muted = true;
  state.trainer = { name: 'BOX' };
  state.mega = { g: {}, s: {} };
  for (const row of doc.stones) {
    const key = N.Mega?.byMega?.[resolveId(N, row.code)]?.key;
    if (!key) {
      warnings.push(`客户端未识别超级石 ${row.code}`);
      continue;
    }
    state.mega.g[key] = stone(row.normal);
    state.mega.s[key] = stone(row.shiny);
  }
  for (const p of doc.progress) {
    const id = resolveId(N, p.code);
    if (p.kind === 'league') {
      const reg = regions.get(p.region);
      if (reg) (state.eliteLeague ??= {})[reg] = { t: p.tier };
    } else if (id) {
      (state.elite ??= {})[id] = { t: p.tier, r: { t: p.tier, ats: {} } };
    } else warnings.push(`客户端未识别进度编号 ${p.code}`);
  }
  for (const row of doc.rows) {
    const { uid, id } = row;
    const edit = task.edits?.[uid] ?? {};
    const { level = row.level, rank = row.rank, shiny = row.shiny } = edit;
    if (!Number.isInteger(level) || level < 1 || level > N.CONFIG.MAX_LEVEL ||
        !Number.isInteger(rank) || rank < 0 || rank > N.CONFIG.UNDERGROUND.RANK_MAX ||
        typeof shiny !== 'boolean') throw new Error(`第 ${row.line} 行练度无效`);
    const mon = { uid, id, level, rank, shiny, caughtAt: 1, xp: 0, reg: G.regionOfDex(id) };
    if (row.up && row.down) {
      const strength = task.snapshot?.taste?.[uid];
      // The extension's specimen key reads up/down separately; nested
      // taste.up alone would stringify as "[object Object]" for every stat.
      mon.up = `${row.up}:${strength ?? '?'}`;
      mon.down = row.down;
      if (strength == null) {
        warnings.push(`${uid} 缺口味强度，本次按无加成假设`);
      } else if (!Number.isFinite(strength) || strength <= 0 || strength > N.CONFIG.TASTES.MAX) {
        throw new Error(`${uid} 口味强度须大于 0 且不超过 ${N.CONFIG.TASTES.MAX}`);
      } else mon.taste = { h: row.down, up: { [row.up]: strength }, sw: {}, n: 1 };
    }
    const key = N.Mega?.byMega?.[id]?.key;
    if (key && !state.mega[shiny ? 's' : 'g'][key]?.[1]) {
      const reason = `${uid} ${row.code} 缺对应${shiny ? '异色' : '普通'}石已使用记录`;
      if (task.team.includes(uid)) throw new Error(reason);
      warnings.push(`${reason}，未加入可计算个体`);
      continue;
    }
    state.mons.push(mon);
    const owned = state.dex[id] ??= { caught: 0 };
    owned.caught++;
    if (row.shiny) owned.shiny = 1;
    names.set(uid, { ...row, level, rank, shiny, strength: task.snapshot?.taste?.[uid] });
  }
  for (const uid of Object.keys(task.edits || {})) {
    if (!names.has(uid)) throw new Error(`练度调整引用了不存在的个体 ${uid}`);
  }
  const away = task.snapshot?.away || [];
  if (!Array.isArray(away) || away.some(u => !names.has(u))) throw new Error('外出名单须使用 BOX 个体 uid');
  const out = new Set(away);
  state.pension.mons = state.mons.filter(m => out.has(m.uid)).map(mon => ({ mon }));
  state.mons = state.mons.filter(m => !out.has(m.uid));
  state.team = [...task.team];
  G.sandbox(state, () => {
    const adv = N.Adventure.ensure();
    if (!Array.isArray(adv.nodes)) throw new Error('客户端冒险节点初始化失败');
  });
  return { state, names, out, warnings };
}
