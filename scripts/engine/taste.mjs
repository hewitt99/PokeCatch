/**
 * Rainbow Pokéblock taste prediction for one save mon.
 * Matches live Game feed: domain "taste", index `${uid}:${td}`, two fixedRoll draws.
 * td is per mon. Feeding another mon does not advance this sequence.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const TASTE_ORDER = ['atk', 'def', 'spa', 'spd', 'spe'];

export const TASTE_LABEL = {
  atk: { stat: '攻击', flavor: '辣', item: '红色宝可方块' },
  def: { stat: '防御', flavor: '酸', item: '黄色宝可方块' },
  spa: { stat: '特攻', flavor: '涩', item: '蓝色宝可方块' },
  spd: { stat: '特防', flavor: '苦', item: '绿色宝可方块' },
  spe: { stat: '速度', flavor: '甜', item: '粉红色宝可方块' },
};

const FLAVOR = {
  atk: 'spicy',
  def: 'sour',
  spa: 'dry',
  spd: 'bitter',
  spe: 'sweet',
};

const TASTE_CFG = { MAX: 25, CAP: 0.2, LIN: 0.4, LIKE0: 0.1, DIS0: 0.2, RAISED: 2 };
const DEFAULT_DRAWS = 100;
const MAX_DRAWS = 10000;

const root = new URL('../../', import.meta.url);

/** Same hash53 stream as Game.fixedRoll. */
export function hash53(text) {
  let first = 1779033703 ^ ((24348 << 16) | 41597);
  let second = 3144134277 ^ ((15337 << 16) | 49222);
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 2654435761);
    second = Math.imul(second ^ code, 1597334677);
  }
  first =
    Math.imul(first ^ (first >>> 16), 2246822507) ^
    Math.imul(second ^ (second >>> 13), 3266489909);
  second =
    Math.imul(second ^ (second >>> 16), 2246822507) ^
    Math.imul(first ^ (first >>> 13), 3266489909);
  return (4294967296 * (2097151 & second) + (first >>> 0)) / 9007199254740992;
}

export function trainerKey(save) {
  const tr = save?.trainer || {};
  return `${tr.since ?? ''}:${tr.id ?? ''}`;
}

export function fixedRoll(save, domain, index, draw = 0) {
  return hash53(`${trainerKey(save)}|${domain}|${index}|${draw}`);
}

function tasteCurve(level) {
  const ratio = Math.min(Math.max(+level || 0, 0), TASTE_CFG.MAX) / TASTE_CFG.MAX;
  return TASTE_CFG.CAP * ((1 - TASTE_CFG.LIN) * (1 - (1 - ratio) ** 2) + TASTE_CFG.LIN * ratio);
}

/** Inverse of the taste curve; 50 midpoint steps, same as TASTES.finv. */
export function tasteFinv(target) {
  let lo = 0;
  let hi = TASTE_CFG.MAX;
  for (let step = 0; step < 50; step++) {
    const mid = (lo + hi) / 2;
    if (tasteCurve(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function likedStart() {
  return Math.round(tasteFinv(TASTE_CFG.LIKE0) * 1e6) / 1e6;
}

export function tasteValid(taste) {
  if (!taste || typeof taste !== 'object' || !(taste.h in FLAVOR)) return false;
  const up = taste.up || {};
  const keys = Object.keys(up);
  if (keys.some((stat) => !(stat in FLAVOR) || stat === taste.h || !(up[stat] > 0) || up[stat] > TASTE_CFG.MAX + 1e-6)) {
    return false;
  }
  return keys.length <= TASTE_CFG.RAISED && Number.isFinite(+(taste.n || 0));
}

/**
 * One rainbow redraw. Previous dislike is excluded; liked stat is drawn from the rest.
 * @param {object|null} prev
 * @param {() => number} roll
 */
export function drawTaste(prev, roll) {
  const dislikePool = TASTE_ORDER.filter((stat) => stat !== prev?.h);
  const dislike = dislikePool[Math.floor(roll() * dislikePool.length)];
  const likePool = TASTE_ORDER.filter((stat) => stat !== dislike);
  const liked = likePool[Math.floor(roll() * likePool.length)];
  return { h: dislike, up: { [liked]: likedStart() }, sw: {}, n: 0 };
}

export function likedStat(taste) {
  if (!taste?.up || typeof taste.up !== 'object') return null;
  let best = null;
  let bestVal = 0;
  for (const stat of TASTE_ORDER) {
    const val = +taste.up[stat] || 0;
    if (val > bestVal) {
      best = stat;
      bestVal = val;
    }
  }
  return best;
}

export function describeTaste(taste) {
  if (!tasteValid(taste)) return null;
  const liked = likedStat(taste);
  return {
    dislike: taste.h,
    dislikeFlavor: TASTE_LABEL[taste.h].flavor,
    dislikeStat: TASTE_LABEL[taste.h].stat,
    liked,
    likedFlavor: liked ? TASTE_LABEL[liked].flavor : null,
    likedStat: liked ? TASTE_LABEL[liked].stat : null,
    up: { ...taste.up },
  };
}

function uidTime(uid) {
  return typeof uid === 'string' && /^[0-9a-z]{8}/.test(uid) ? parseInt(uid.slice(0, 8), 36) : NaN;
}

function unpackMon(row, regions, places) {
  if (!Array.isArray(row)) return row;
  const mon = { shiny: false };
  if (row[0] != null) mon.uid = row[0];
  if (row[1] != null) mon.id = row[1];
  if (row[2] != null) mon.level = row[2];
  if (row[3] != null) mon.xp = row[3];
  if (row[4] != null) mon.reg = regions[row[4]];
  if (row[5] != null) mon.where = places[row[5]];
  const stamp = uidTime(row[0]);
  if (Number.isSafeInteger(row[6]) && Math.abs(row[6]) < 1e15 && Number.isSafeInteger(stamp)) {
    mon.caughtAt = stamp + row[6];
  }
  if (row[7] && typeof row[7] === 'object' && !Array.isArray(row[7])) Object.assign(mon, row[7]);
  return mon;
}

/** Unpack SaveWire fmt 2 so taste / td in the extra object survive. */
export function unpackSave(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('存档必须是 JSON 对象');
  }
  if (raw.fmt !== 2 || !raw.mz || typeof raw.mz !== 'object') return raw;
  const wire = raw.mz;
  const save = { ...raw };
  delete save.mz;
  delete save.fmt;
  const regions = Array.isArray(wire.r) ? wire.r : [];
  const places = Array.isArray(wire.w) ? wire.w : [];
  save.mons = Array.isArray(wire.m) ? wire.m.map((row) => unpackMon(row, regions, places)) : [];
  return save;
}

export function parseSaveJson(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('存档 JSON 无法解析');
  }
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error('存档 JSON 无法解析');
    }
  }
  return unpackSave(raw);
}

function saveKeepsTasteFields(save) {
  const mons = Array.isArray(save.mons) ? save.mons : [];
  return mons.some((mon) => mon && (Object.hasOwn(mon, 'td') || Object.hasOwn(mon, 'taste')));
}

function monTd(mon) {
  return Math.max(0, Math.floor(+mon?.td || 0));
}

export async function loadNames() {
  const names = new Map();
  try {
    const pack = JSON.parse(await readFile(fileURLToPath(new URL('dist/i18n/zh-Hans.json', root)), 'utf8'));
    for (const [id, row] of Object.entries(pack.pokemon || {})) {
      if (Array.isArray(row) && row[0]) names.set(Number(id), String(row[0]));
    }
  } catch {
    // Names are display-only. Prediction does not need the language pack.
  }
  try {
    const data = JSON.parse(await readFile(fileURLToPath(new URL('extension/wasm/game_data.json', root)), 'utf8'));
    for (const poke of data.pokemon || []) {
      if (poke?.id != null && poke.name) names.set(Number(poke.id), String(poke.name));
    }
  } catch {
    // Optional local extract.
  }
  return names;
}

function monName(mon, names) {
  return names.get(Number(mon.id)) || `#${mon.id}`;
}

function normalizeQuery(query) {
  return String(query || '').trim();
}

export function resolveMon(save, query, names = new Map()) {
  const mons = Array.isArray(save.mons) ? save.mons.filter((mon) => mon?.uid) : [];
  const q = normalizeQuery(query);
  if (!q) throw new Error('口味预测需要 --mon（uid、编号或唯一名字）');

  const byUid = mons.filter((mon) => String(mon.uid) === q);
  if (byUid.length === 1) return byUid[0];
  if (byUid.length > 1) throw new Error(`存档里有多个 uid ${q}`);

  const code = /^#?(\d+)$/.exec(q);
  let matched = [];
  if (code) {
    const id = Number(code[1]);
    matched = mons.filter((mon) => Number(mon.id) === id);
  } else {
    const needle = q.toLowerCase();
    matched = mons.filter((mon) => monName(mon, names).toLowerCase() === needle);
  }
  if (matched.length === 1) return matched[0];
  if (!matched.length) throw new Error(`存档 mons[] 里找不到：${q}`);
  const lines = matched.slice(0, 12).map((mon) => {
    const shiny = mon.shiny ? ' 异色' : '';
    return `  ${mon.uid}  ${monName(mon, names)}  #${mon.id}  Lv.${mon.level ?? '?'}${shiny}`;
  });
  const more = matched.length > 12 ? `\n  …共 ${matched.length} 只` : '';
  throw new Error(`「${q}」对应多只，请改用 uid：\n${lines.join('\n')}${more}`);
}

function assertPredictable(save, mon) {
  const trainer = save.trainer;
  if (!trainer || trainer.since == null || trainer.since === '' || trainer.id == null || trainer.id === '') {
    throw new Error('存档缺少 trainer.since / trainer.id，无法对齐彩虹抽取');
  }
  if (!saveKeepsTasteFields(save)) {
    throw new Error('这份存档没有口味字段 taste / td。精简快照会把它们剥掉，不能当成从未喂过。请用游戏里的完整存档（含每只的 taste 与 td）');
  }
  if (tasteValid(mon.taste) && !Object.hasOwn(mon, 'td')) {
    throw new Error('这只精灵有口味，但存档没有 td，无法定位下一次彩虹');
  }
}

/**
 * @param {object} save unpacked or raw save
 * @param {{ mon: string, draws?: number|string, names?: Map<number, string> }} opts
 */
export function predictTaste(save, opts) {
  const unpacked = unpackSave(save);
  const draws = opts.draws == null || opts.draws === '' ? DEFAULT_DRAWS : Number(opts.draws);
  if (!Number.isInteger(draws) || draws < 1 || draws > MAX_DRAWS) {
    throw new Error(`--draws 须为 1..${MAX_DRAWS} 的整数`);
  }
  const names = opts.names || new Map();
  const mon = resolveMon(unpacked, opts.mon, names);
  assertPredictable(unpacked, mon);

  const warnings = [];
  if (mon.taste && !tasteValid(mon.taste)) {
    warnings.push('当前口味无效，按游戏读档规则视为尚未揭示');
  }
  if (unpacked.link) {
    warnings.push('存档有地区联动：部分精灵在当地联盟前不能喂方块。序列仍按这只的 td 计算');
  }

  let taste = tasteValid(mon.taste) ? mon.taste : null;
  let td = monTd(mon);
  const startTd = td;
  const current = describeTaste(taste);
  const feeds = [];
  for (let n = 1; n <= draws; n++) {
    let draw = 0;
    const before = td;
    taste = drawTaste(taste, () => fixedRoll(unpacked, 'taste', `${mon.uid}:${before}`, draw++));
    td = before + 1;
    const shown = describeTaste(taste);
    feeds.push({
      n,
      td: before,
      nextTd: td,
      dislike: shown.dislike,
      dislikeFlavor: shown.dislikeFlavor,
      dislikeStat: shown.dislikeStat,
      liked: shown.liked,
      likedFlavor: shown.likedFlavor,
      likedStat: shown.likedStat,
      likedStart: taste.up[shown.liked],
    });
  }

  return {
    mode: 'taste',
    trainer: { since: unpacked.trainer.since, id: String(unpacked.trainer.id) },
    mon: {
      uid: String(mon.uid),
      id: Number(mon.id),
      name: monName(mon, names),
      level: mon.level ?? null,
      shiny: !!mon.shiny,
      td: startTd,
    },
    current,
    draws,
    feeds,
    assumptions: [
      '接下来每一次彩虹都喂给这只精灵',
      '这只自己的 td 每次 +1；喂别的精灵、喂彩色方块都不改这条序列',
      '每次彩虹重抽讨厌口味和喜欢口味，并清掉已经喂过的彩色方块',
      '100 次可以预测；次数上限只受 --draws 约束，彩虹按 uid 与 td 定位，没有战斗那种序列游标',
    ],
    warnings,
  };
}

export async function predictTasteFromFile(savePath, opts) {
  const text = await readFile(savePath, 'utf8');
  const save = parseSaveJson(text);
  const names = await loadNames();
  return predictTaste(save, { ...opts, names });
}

export function formatTasteReport(result) {
  const mon = result.mon;
  const shiny = mon.shiny ? ' 异色' : '';
  const lines = [
    `彩虹口味预测 · ${mon.name} #${mon.id}${shiny} · uid ${mon.uid} · Lv.${mon.level ?? '?'}`,
    `训练家 ${result.trainer.id} · since ${result.trainer.since} · 当前 td ${mon.td}`,
  ];
  if (result.current) {
    lines.push(
      `当前：讨厌${result.current.dislikeFlavor}（${result.current.dislikeStat}）· 喜欢${result.current.likedFlavor}（${result.current.likedStat}）`,
    );
  } else {
    lines.push('当前：口味尚未揭示');
  }
  lines.push(`接下来 ${result.draws} 次彩虹（只喂这只）：`);
  for (const feed of result.feeds) {
    lines.push(
      `  ${String(feed.n).padStart(3)}  td ${feed.td}→${feed.nextTd}  讨厌${feed.dislikeFlavor}（${feed.dislikeStat}）  喜欢${feed.likedFlavor}（${feed.likedStat}）  起始 ${feed.likedStart}`,
    );
  }
  lines.push(...result.assumptions.map((line) => `· ${line}`));
  if (result.warnings.length) lines.push(...result.warnings);
  return lines.join('\n');
}
