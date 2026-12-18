/**
 * Parse a full game save JSON for offline elite beatable scans.
 * Progress / eventTeams come from the save; BOX can be synthesized from mons[]
 * (uid-preserving) or supplied separately as the usual eight-column export.
 */

const REGION_KEYS = ['kanto', 'johto', 'hoenn', 'sinnoh', 'unova', 'kalos'];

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

/**
 * Build a BOX-shaped document from save.mons (keeps game uids for eventTeams).
 * @param {ReturnType<typeof parseSaveDocument>} saveDoc
 * @param {object} gameData
 */
export function boxDocFromSave(saveDoc, gameData) {
  if (!gameData._pokeById) {
    gameData._pokeById = new Map((gameData.pokemon || []).map((p) => [p.id, p]));
  }
  const rows = [];
  const errors = [];
  const warnings = [
    'BOX 由存档 mons[] 生成（保留 uid，便于对齐专属队）',
    '存档未导出口味 / 超级石时按无加成、石未知假设',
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
    rows.push({
      line,
      uid: String(mon.uid || `save${line}`),
      code,
      name: poke.name || code,
      id,
      level,
      rank,
      shiny: !!mon.shiny,
      cube: false,
      up: '',
      down: '',
      fromSave: true,
    });
  }
  if (!rows.length) warnings.push('存档 mons[] 未能生成任何 BOX 行');
  return {
    rows,
    total: line,
    errors,
    warnings,
    progress: [],
    stones: [],
    bonuses: [],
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
  const save = asObject(raw);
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
