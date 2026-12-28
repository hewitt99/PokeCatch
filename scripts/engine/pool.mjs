/**
 * BOX / save rows → WASM PoolEntry. Taste, ban, and away stay attached when known.
 * Markdown BOX still has no taste strength; callers must not invent a max feed.
 */

const TASTE_STATS = new Set(['atk', 'def', 'spa', 'spd', 'spe']);

export function tasteSpecFromRow(row, strength) {
  if (Number.isFinite(strength) && strength > 0 && row?.up && row?.down) {
    return { h: String(row.down), up: { [row.up]: strength } };
  }
  const raw = row?.taste;
  if (!raw || typeof raw !== 'object') return null;
  const h = typeof raw.h === 'string' && TASTE_STATS.has(raw.h) ? raw.h : String(row?.down || '');
  const up = {};
  if (raw.up && typeof raw.up === 'object') {
    for (const [key, value] of Object.entries(raw.up)) {
      const n = Number(value);
      if (TASTE_STATS.has(key) && Number.isFinite(n) && n > 0) up[key] = n;
    }
  }
  if (!TASTE_STATS.has(h) && !Object.keys(up).length) return null;
  return { h: TASTE_STATS.has(h) ? h : '', up };
}

export function banListFrom(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item)).filter(Boolean);
}

const AWAY_BOX_STATUS = new Set(['培育屋', '地下探险中']);

/** Dump BOX「当前状态」：培育屋 / 地下探险中视为外出；同行队伍仍可用。 */
export function awayFromBoxStatus(status) {
  return AWAY_BOX_STATUS.has(String(status || '').trim());
}

function moveNameIndex(gameData) {
  if (gameData._moveByName) return gameData._moveByName;
  const map = new Map();
  for (const [key, move] of Object.entries(gameData.moves || {})) {
    const name = String(move?.name || '').trim();
    if (!name) continue;
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(key);
  }
  gameData._moveByName = map;
  return map;
}

/** Resolve dump ban cells (move key or unique Chinese name) to WASM move keys. */
export function resolveBoxBanKeys(gameData, banText) {
  const parts = String(banText || '')
    .split(/[、,，;；/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const byName = moveNameIndex(gameData);
  const keys = [];
  const unresolved = [];
  for (const part of parts) {
    if (gameData.moves?.[part]) {
      keys.push(part);
      continue;
    }
    const hits = byName.get(part) || [];
    if (hits.length === 1) keys.push(hits[0]);
    else unresolved.push(part);
  }
  return { keys, unresolved };
}

/** Attach away / ban keys from optional dump BOX columns. */
export function applyBoxRowBattleFields(gameData, row, doc = null) {
  if (row?.status != null) row.away = awayFromBoxStatus(row.status);
  if (!row?.banText) return row;
  const { keys, unresolved } = resolveBoxBanKeys(gameData, row.banText);
  row.ban = keys;
  if (unresolved.length && doc?.warnings) {
    doc.warnings.push(`第 ${row.line} 行 ${row.code}：禁招未识别 ${unresolved.join('、')}`);
  }
  return row;
}

/**
 * @param {object} row
 * @param {{ maxLevel?: boolean, maxLv?: number, tasteStrength?: number, ban?: string[], away?: boolean }} [opts]
 */
export function poolEntryFromRow(row, opts = {}) {
  const maxLv = opts.maxLv || 100;
  const level = opts.maxLevel ? maxLv : row.level;
  return {
    uid: row.uid,
    id: row.id,
    level,
    xp: 0,
    rank: row.rank || 0,
    shiny: !!row.shiny,
    taste: tasteSpecFromRow(row, opts.tasteStrength),
    ban: opts.ban != null ? banListFrom(opts.ban) : banListFrom(row.ban),
    away: opts.away != null ? !!opts.away : !!row.away,
  };
}
