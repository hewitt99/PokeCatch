/**
 * Browser-side BOX import — same ## BOX markdown contract as scripts/engine/box.mjs.
 * Species ids are resolved against the loaded game_data.json (forms_tags + pokemon).
 */
import { parseBoxDocument } from '/js/box.mjs';

export function resolveSpeciesId(gameData, code) {
  const m = /^#(\d+)(?:-([a-z0-9]+))?$/i.exec(String(code || '').trim());
  if (!m) return null;
  const base = Number(m[1]);
  const tag = m[2]?.toUpperCase();
  const byId = gameData._pokeById || buildPokeById(gameData);
  if (!base || !byId.has(base)) return null;
  if (!tag) return base;
  const form = (gameData.forms_tags || []).find(
    (f) =>
      f.base === base &&
      (/^\d{2}$/.test(tag) ? f.id === base * 100 + Number(tag) : f.tag?.toUpperCase() === tag),
  );
  const id = form?.id ?? (base === 201 && /^\d{2}$/.test(tag) ? 20100 + Number(tag) : null);
  return id && byId.has(id) ? id : null;
}

function buildPokeById(gameData) {
  const map = new Map();
  for (const p of gameData.pokemon || []) map.set(p.id, p);
  gameData._pokeById = map;
  return map;
}

/** Parse + map species ids. Mutates doc.rows to successful rows only; rejected → errors. */
export function importBoxWithData(gameData, text) {
  if (!gameData._pokeById) buildPokeById(gameData);
  const doc = parseBoxDocument(text);
  const names = new Map();
  doc.rows = doc.rows.filter((row) => {
    row.id = resolveSpeciesId(gameData, row.code);
    if (!row.id) {
      doc.errors.push({ line: row.line, reason: `该版本无此编号或形态：${row.code}` });
      return false;
    }
    if (names.has(row.id) && names.get(row.id) !== row.name) {
      doc.warnings.push(`第 ${row.line} 行 ${row.code} 名称不一致，按编号计算`);
    }
    names.set(row.id, row.name);
    return true;
  });
  return doc;
}

/**
 * Convert imported BOX rows into flat PoolEntry JSON for WASM `search_box` / `search_target`.
 * @param {object[]} rows
 * @param {{ maxLevel?: boolean, maxLv?: number }} [opts]
 */
export function rowsToPoolEntries(rows, opts = {}) {
  const maxLevel = opts.maxLevel !== false;
  const maxLv = opts.maxLv || 100;
  return (rows || []).map((row) => ({
    uid: row.uid,
    id: row.id,
    level: maxLevel ? maxLv : row.level,
    rank: row.rank || 0,
    shiny: !!row.shiny,
    taste: null,
    ban: [],
    away: false,
  }));
}

/** Variant display tag: 异色 | Mega | 异色Mega | '' */
export function variantTag(mon) {
  const mega = !!mon?.is_mega;
  const shiny = !!mon?.shiny;
  if (mega && shiny) return '异色Mega';
  if (mega) return 'Mega';
  if (shiny) return '异色';
  return '';
}

export function banKey(id, shiny) {
  return `${Number(id)}:${shiny ? 1 : 0}`;
}

export function parseBanKey(key) {
  const [idPart, shinyPart] = String(key).split(':');
  return { id: Number(idPart), shiny: shinyPart === '1' };
}
