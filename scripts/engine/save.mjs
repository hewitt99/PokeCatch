/**
 * Parse a full game save JSON for offline elite beatable scans.
 * Progress / eventTeams come from the save; BOX can be synthesized from mons[]
 * (uid-preserving) or supplied separately as the usual eight-column export.
 */

const REGION_KEYS = ['kanto', 'johto', 'hoenn', 'sinnoh', 'unova', 'kalos'];
const REGION_ZH = {
  kanto: '关都',
  johto: '城都',
  hoenn: '丰缘',
  sinnoh: '神奥',
  unova: '合众',
  kalos: '卡洛斯',
};
const TASTE_STATS = new Set(['atk', 'def', 'spa', 'spd', 'spe']);

/** `#006` / `#006-MX` / `#64602` — matches BOX / resolveSpeciesId codes. */
export function formatSpeciesCode(gameData, id) {
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0) return null;
  const form = (gameData.forms_tags || []).find((f) => f.id === n);
  if (form?.tag) {
    return `#${String(form.base).padStart(3, '0')}-${form.tag}`;
  }
  const poke = gameData._pokeById?.get(n);
  if (poke?.num != null && poke.num === n) {
    return `#${String(n).padStart(3, '0')}`;
  }
  return `#${n}`;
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

/** Unpack SaveWire fmt 2 so taste / td / ban in the extra object survive. */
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

function dexEntry(dex, id) {
  if (!dex || typeof dex !== 'object') return null;
  return dex[id] ?? dex[String(id)] ?? null;
}

function formsByBase(gameData) {
  const map = new Map();
  for (const form of gameData.forms_tags || []) {
    const base = Number(form.base);
    if (!Number.isFinite(base)) continue;
    if (!map.has(base)) map.set(base, []);
    map.get(base).push(Number(form.id));
  }
  return map;
}

/** Live `Game` shinyGot: base dex shiny, or any form with that base. */
function shinyGot(dex, id, forms) {
  if (dexEntry(dex, id)?.shiny) return true;
  for (const formId of forms.get(id) || []) {
    if (dexEntry(dex, formId)?.shiny) return true;
  }
  return false;
}

/**
 * Live shiny-dex bonus rows, same contract as BOX「异色图鉴加成」.
 * Formula: step = min(STEPS, floor(have * STEPS / total)); bonus = step * (MAX / STEPS).
 */
export function shinyDexBonuses(saveDoc, gameData) {
  const cfg = gameData?.config?.SHINY_DEX || {};
  if (cfg.ON === false) return [];
  const steps = Number(cfg.STEPS) || 10;
  const max = Number.isFinite(Number(cfg.MAX)) ? Number(cfg.MAX) : 0.2;
  const quest = new Set(gameData?.config?.ONLINE_TRADE?.QUEST || []);
  const forms = formsByBase(gameData);
  const dex = saveDoc?.dex || saveDoc?.raw?.dex || {};
  const bonuses = [];
  for (const region of gameData?.regions || []) {
    const range = region?.dex;
    if (!Array.isArray(range) || range.length < 2) continue;
    const lo = Number(range[0]);
    const hi = Number(range[1]);
    const ids = (gameData.pokemon || [])
      .filter(
        (poke) =>
          poke.id >= lo &&
          poke.id <= hi &&
          !poke.legendary &&
          !poke.mythical &&
          !quest.has(poke.id),
      )
      .map((poke) => poke.id);
    const total = ids.length;
    if (!total) continue;
    const have = ids.filter((id) => shinyGot(dex, id, forms)).length;
    const step = Math.min(steps, Math.floor((have * steps) / total));
    bonuses.push({
      region: REGION_ZH[region.key] || region.key,
      have,
      total,
      bonus: step * (max / steps),
    });
  }
  return bonuses;
}

export function tasteFromMon(mon) {
  const raw = mon?.taste;
  if (!raw || typeof raw !== 'object') return null;
  const h = typeof raw.h === 'string' && TASTE_STATS.has(raw.h) ? raw.h : '';
  const up = {};
  if (raw.up && typeof raw.up === 'object') {
    for (const [key, value] of Object.entries(raw.up)) {
      const n = Number(value);
      if (TASTE_STATS.has(key) && key !== h && Number.isFinite(n) && n > 0) up[key] = n;
    }
  }
  if (!h && !Object.keys(up).length) return null;
  return { h, up };
}

function likedStat(taste) {
  if (!taste?.up) return '';
  let best = '';
  let bestVal = 0;
  for (const [stat, value] of Object.entries(taste.up)) {
    const n = Number(value) || 0;
    if (n > bestVal) {
      best = stat;
      bestVal = n;
    }
  }
  return best;
}

/** uid → true for daycare / underground expedition / trade, matching live awayMap. */
export function awayUidsFromSave(save) {
  const set = new Set();
  const put = (mon) => {
    if (mon?.uid) set.add(String(mon.uid));
  };
  for (const slot of save?.pension?.mons || []) put(slot?.mon);
  for (const slot of save?.under?.slots || []) {
    for (const mon of slot?.mons || []) put(mon);
  }
  put(save?.tradeOut?.mon);
  put(save?.tradeIn?.mon);
  for (const slot of save?.mktOut || []) put(slot?.mon);
  return set;
}

function ensurePokeIndex(gameData) {
  if (!gameData._pokeById) {
    gameData._pokeById = new Map((gameData.pokemon || []).map((p) => [p.id, p]));
  }
}

/**
 * Build a BOX-shaped document from save.mons (keeps game uids for eventTeams).
 * Taste strength, move bans, away status, and shiny-dex bonuses come from the save.
 * @param {ReturnType<typeof parseSaveDocument>} saveDoc
 * @param {object} gameData
 */
export function boxDocFromSave(saveDoc, gameData) {
  ensurePokeIndex(gameData);
  const away = awayUidsFromSave(saveDoc.raw);
  const rows = [];
  const errors = [];
  const warnings = [
    'BOX 由存档 mons[] 生成（保留 uid，便于对齐专属队）',
    '口味强度、禁招、外出状态与异色图鉴加成已从存档读取；超级石持有仍未知',
  ];
  let line = 0;
  for (const mon of saveDoc.raw?.mons || []) {
    line += 1;
    const id = Number(mon?.id);
    if (!Number.isFinite(id) || !gameData._pokeById.has(id)) {
      errors.push({ line, reason: `存档个体无法识别：id=${mon?.id}` });
      continue;
    }
    const poke = gameData._pokeById.get(id);
    const code = formatSpeciesCode(gameData, id);
    const level = Number(mon.level) || 1;
    const rank = Number(mon.rank) || 0;
    if (level < 1 || level > 100 || rank < 0 || rank > 5) {
      errors.push({ line, reason: `练度无效 Lv.${level} R${rank}` });
      continue;
    }
    const taste = tasteFromMon(mon);
    const uid = String(mon.uid || `save${line}`);
    rows.push({
      line,
      uid,
      code,
      name: poke.name || code,
      id,
      level,
      rank,
      shiny: !!mon.shiny,
      cube: !!taste,
      up: likedStat(taste),
      down: taste?.h || '',
      taste,
      ban: Array.isArray(mon.ban) ? mon.ban.map(String).filter(Boolean) : [],
      away: away.has(uid),
      fromSave: true,
    });
  }
  if (!rows.length) warnings.push('存档 mons[] 未能生成任何 BOX 行');
  const bonuses = shinyDexBonuses(saveDoc, gameData);
  if (!bonuses.length) warnings.push('异色图鉴加成未知');
  return {
    rows,
    total: line,
    errors,
    warnings,
    progress: [],
    stones: [],
    bonuses,
    source: 'save',
  };
}

function asObject(raw) {
  if (raw == null) throw new Error('缺少存档 JSON');
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error('存档 JSON 无法解析');
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  throw new Error('存档必须是 JSON 对象');
}

/**
 * @param {string|object} raw
 * @returns {{
 *   raw: object,
 *   monsByUid: Map<string, object>,
 *   elite: Record<string, object>,
 *   eliteLeague: Record<string, object>,
 *   eventTeams: Record<string, string[]>,
 *   dex: object,
 *   zoneWins: object,
 *   report: { mons: number, eliteProgress: number, leagueProgress: number, eventTeamFights: number, warnings: string[] }
 * }}
 */
export function parseSaveDocument(raw) {
  const save = unpackSave(asObject(raw));
  const warnings = [];
  if (save.v == null) warnings.push('存档缺少版本字段 v，仍尝试读取进度');

  const mons = Array.isArray(save.mons) ? save.mons : [];
  if (!mons.length) warnings.push('存档 mons[] 为空：无法用 uid 对齐专属队身份');

  const monsByUid = new Map();
  for (const mon of mons) {
    if (mon?.uid) monsByUid.set(String(mon.uid), mon);
  }

  const elite = save.elite && typeof save.elite === 'object' ? save.elite : {};
  const eliteLeague =
    save.eliteLeague && typeof save.eliteLeague === 'object' ? save.eliteLeague : {};
  const eventTeams =
    save.eventTeams && typeof save.eventTeams === 'object' ? save.eventTeams : {};
  const dex = save.dex && typeof save.dex === 'object' ? save.dex : {};
  const zoneWins =
    save.zoneWins && typeof save.zoneWins === 'object' ? save.zoneWins : {};

  let eventTeamFights = 0;
  for (const [key, uids] of Object.entries(eventTeams)) {
    if (!key.startsWith('zone:') && !key.startsWith('league:')) continue;
    if (Array.isArray(uids) && uids.length) eventTeamFights += 1;
  }

  return {
    raw: save,
    monsByUid,
    elite,
    eliteLeague,
    eventTeams,
    dex,
    zoneWins,
    report: {
      mons: mons.length,
      eliteProgress: Object.keys(elite).length,
      leagueProgress: Object.keys(eliteLeague).length,
      eventTeamFights,
      warnings,
    },
  };
}

/** Cleared elite tier for a legend id (0 if never started). */
export function eliteClearedTier(saveDoc, id) {
  const rec = saveDoc.elite?.[String(id)] ?? saveDoc.elite?.[id];
  if (!rec) return 0;
  const t = Number(rec.t ?? rec.r?.t ?? 0);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

/** Cleared elite-league tier for a region key (0 if never). */
export function leagueClearedTier(saveDoc, reg) {
  const rec = saveDoc.eliteLeague?.[reg];
  if (!rec) return 0;
  const t = Number(rec.t ?? 0);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

/** Whether the player has caught / beaten this legend zone enough to show elite I. */
export function legendUnlocked(saveDoc, id) {
  if (eliteClearedTier(saveDoc, id) > 0) return true;
  const key = String(id);
  if (saveDoc.zoneWins?.[key] != null || saveDoc.zoneWins?.[id] != null) return true;
  const d = saveDoc.dex?.[key] ?? saveDoc.dex?.[id];
  if (d && (d.caught || d.shiny)) return true;
  return false;
}

export function regionKeysFromSave(saveDoc, gameData) {
  const fromGd = (gameData?.regions || [])
    .map((r) => (typeof r === 'string' ? r : r?.key))
    .filter(Boolean);
  const keys = fromGd.length ? fromGd : REGION_KEYS;
  // Prefer regions that appear in eliteLeague or eventTeams; still list all known.
  return keys;
}

export { REGION_KEYS };
