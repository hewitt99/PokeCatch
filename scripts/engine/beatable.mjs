/**
 * Offline «可打过» elite / elite-league catalog + BOX alignment.
 * Dual import: full save JSON (progress + eventTeams) + BOX (training data).
 */
import {
  parseSaveDocument,
  boxDocFromSave,
  eliteClearedTier,
  leagueClearedTier,
  legendUnlocked,
  regionKeysFromSave,
  tasteFromMon,
  awayUidsFromSave,
} from './save.mjs';
import { banListFrom, poolEntryFromRow } from './pool.mjs';

export const BEATABLE_PCT = 0.25;
export const BEATABLE_RUNS = 60;
export const BEATABLE_SEED_START = 1000;
export const TARGET_PCT = 0.9;

const TIERS = [1, 2, 3, 4, 5];
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V'];

/**
 * Match a save mon to one unused BOX row.
 * Prefer exact uid (save-derived BOX); else id+shiny+rank / unique id+shiny.
 */
export function matchBoxRow(boxRows, saveMon, usedUids) {
  if (!saveMon || saveMon.id == null) {
    return { ok: false, reason: '存档无此 uid' };
  }
  const uid = String(saveMon.uid || '');
  if (uid) {
    const byUid = (boxRows || []).find((r) => r.uid === uid && !usedUids.has(r.uid));
    if (byUid) return { ok: true, row: byUid, match: 'uid' };
  }
  const id = Number(saveMon.id);
  const shiny = !!saveMon.shiny;
  const rank = Number(saveMon.rank || 0);
  const free = (boxRows || []).filter((r) => !usedUids.has(r.uid));
  const exact = free.filter(
    (r) => Number(r.id) === id && !!r.shiny === shiny && Number(r.rank || 0) === rank,
  );
  if (exact.length === 1) {
    return { ok: true, row: exact[0], match: 'id+shiny+rank' };
  }
  if (exact.length > 1) {
    // Stable: lowest line number.
    const row = [...exact].sort((a, b) => a.line - b.line)[0];
    return { ok: true, row, match: 'id+shiny+rank*', note: `同练度 ${exact.length} 只，取行 ${row.line}` };
  }
  const soft = free.filter((r) => Number(r.id) === id && !!r.shiny === shiny);
  if (soft.length === 1) {
    return {
      ok: true,
      row: soft[0],
      match: 'id+shiny',
      note: soft[0].rank !== rank ? `BOX 等阶 ${soft[0].rank} ≠ 存档 ${rank}` : undefined,
    };
  }
  if (soft.length > 1) {
    return {
      ok: false,
      reason: `BOX 中 #${id}${shiny ? ' 异色' : ''} 有 ${soft.length} 只且等阶对不上 R${rank}`,
    };
  }
  return {
    ok: false,
    reason: `BOX 中找不到 #${id}${shiny ? ' 异色' : ''}（存档 uid ${saveMon.uid}）`,
  };
}

/**
 * Resolve eventTeams[teamKey] → BOX pool entries (level/rank from BOX).
 * @returns {{ ok: boolean, status: 'ready'|'empty'|'missing'|'partial', team: object[], gaps: string[], notes: string[] }}
 */
export function resolveEventTeam(saveDoc, boxRows, teamKey, { levelMode = 'real', maxLv = 100 } = {}) {
  const uids = saveDoc.eventTeams?.[teamKey];
  const gaps = [];
  const notes = [];
  if (!Array.isArray(uids) || !uids.length) {
    return { ok: false, status: 'empty', team: [], gaps: ['无专属队'], notes };
  }
  const used = new Set();
  const team = [];
  const away = awayUidsFromSave(saveDoc.raw);
  for (const uid of uids) {
    const saveMon = saveDoc.monsByUid.get(String(uid));
    if (!saveMon) {
      gaps.push(`缺员：存档无 uid ${uid}`);
      continue;
    }
    const hit = matchBoxRow(boxRows, saveMon, used);
    if (!hit.ok) {
      gaps.push(`缺员：${hit.reason}`);
      continue;
    }
    used.add(hit.row.uid);
    if (hit.note) notes.push(`${hit.row.uid}: ${hit.note}`);
    const saveTaste = tasteFromMon(saveMon);
    const entry = poolEntryFromRow(
      {
        ...hit.row,
        taste: saveTaste || hit.row.taste,
        ban: Array.isArray(saveMon.ban) ? saveMon.ban : hit.row.ban,
        away: away.has(String(uid)) || !!hit.row.away,
      },
      { maxLevel: levelMode === 'max', maxLv },
    );
    team.push({
      ...entry,
      saveUid: String(uid),
      name: hit.row.name,
      code: hit.row.code,
      match: hit.match,
      ban: banListFrom(entry.ban),
    });
  }
  if (!team.length) return { ok: false, status: 'missing', team: [], gaps, notes };
  if (gaps.length) return { ok: false, status: 'partial', team, gaps, notes };
  return { ok: true, status: 'ready', team, gaps, notes };
}

function fightByKey(gameData, key) {
  return gameData._fightByKey?.get(key) || (gameData.fights || []).find((f) => f.key === key);
}

/**
 * Next-tier elite legends + elite leagues from save progress.
 * Offline assumes the next tier is open (annotated).
 */
export function buildNextTierCatalog(saveDoc, gameData) {
  const tiers = gameData?.config?.ELITE?.TIERS || TIERS;
  const items = [];
  const seenElite = new Set();

  // From explicit elite progress + unlocked legends → next I–V.
  const candidateIds = new Set();
  for (const id of Object.keys(saveDoc.elite || {})) candidateIds.add(Number(id));
  for (const f of gameData.fights || []) {
    if (f.kind !== 'elite' || (f.chroma | 0) !== 0) continue;
    if (legendUnlocked(saveDoc, f.id)) candidateIds.add(Number(f.id));
  }

  for (const id of [...candidateIds].sort((a, b) => a - b)) {
    const cleared = eliteClearedTier(saveDoc, id);
    const next = cleared + 1;
    if (!tiers.includes(next)) continue;
    const key = `elite:${id}:${next}`;
    const entry = fightByKey(gameData, key);
    if (!entry) continue;
    seenElite.add(id);
    items.push({
      kind: 'elite',
      key,
      id,
      reg: entry.reg,
      tier: next,
      teamKey: entry.team || `zone:${id}`,
      title: entry.title,
      subtitle: entry.subtitle,
      openAssumed: true,
      cleared,
    });
  }

  // Chroma after V (optional next after clearing 5).
  for (const id of seenElite) {
    const cleared = eliteClearedTier(saveDoc, id);
    if (cleared < 5) continue;
    for (const step of ['c1', 'c2']) {
      const key = `elite:${id}:${step}`;
      const entry = fightByKey(gameData, key);
      if (!entry) continue;
      items.push({
        kind: 'elite',
        key,
        id,
        reg: entry.reg,
        tier: entry.tier || 6,
        chroma: entry.chroma || (step === 'c2' ? 2 : 1),
        teamKey: entry.team || `zone:${id}`,
        title: entry.title,
        subtitle: entry.subtitle,
        openAssumed: true,
        cleared,
      });
      break; // only the next chroma stage
    }
  }

  for (const reg of regionKeysFromSave(saveDoc, gameData)) {
    const cleared = leagueClearedTier(saveDoc, reg);
    const next = cleared + 1;
    if (!tiers.includes(next)) continue;
    const key = `league:${reg}:${next}`;
    const entry = fightByKey(gameData, key);
    if (!entry) continue;
    items.push({
      kind: 'league',
      key,
      reg,
      tier: next,
      teamKey: entry.team || `league:${reg}`,
      title: entry.title || `${reg} · 精英联盟 ${ROMAN[next] || next}`,
      subtitle: entry.subtitle || '离线假设开放',
      openAssumed: true,
      cleared,
    });
  }

  items.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'elite' ? -1 : 1;
    if (a.reg !== b.reg) return String(a.reg).localeCompare(String(b.reg));
    return (a.id || 0) - (b.id || 0) || a.tier - b.tier;
  });

  return items;
}

/**
 * Attach resolved BOX teams to each catalog row.
 */
export function catalogWithTeams(saveDoc, boxRows, gameData, opts = {}) {
  const catalog = buildNextTierCatalog(saveDoc, gameData);
  return catalog.map((row) => {
    const resolved = resolveEventTeam(saveDoc, boxRows, row.teamKey, opts);
    const summary = resolved.ok
      ? resolved.team.map((m) => `${m.name || '#' + m.id}(R${m.rank})`).join(' → ')
      : resolved.status === 'empty'
        ? '无队'
        : '缺员';
    return {
      ...row,
      teamStatus: resolved.status,
      team: resolved.team,
      gaps: resolved.gaps,
      notes: resolved.notes,
      teamSummary: summary,
      scannable: resolved.ok,
    };
  });
}

/**
 * Save is required. BOX may be omitted when save.mons can synthesize one.
 * Explicit BOX (file/paste) still wins when provided.
 */
export function prepareBeatableScan({ save, boxText, boxDoc, gameData, levelMode = 'real' }) {
  if (save == null) throw new Error('可打过扫描需要导入完整存档 JSON（--save）');
  const saveDoc = parseSaveDocument(save);
  const maxLv = gameData?.config?.MAX_LEVEL || 100;
  let doc = boxDoc;
  let derived = false;
  if (!doc?.rows?.length) {
    doc = boxDocFromSave(saveDoc, gameData);
    derived = true;
  }
  const rows = doc.rows;
  if (!rows.length) {
    throw new Error(
      derived
        ? '存档 mons[] 为空，无法生成 BOX；请改用正式 box.txt'
        : 'BOX 无成功行，无法对齐专属队',
    );
  }

  const catalog = catalogWithTeams(saveDoc, rows, gameData, { levelMode, maxLv });
  const scannable = catalog.filter((r) => r.scannable);
  const skipped = catalog.filter((r) => !r.scannable);

  return {
    saveDoc,
    boxDoc: doc,
    derivedBox: derived,
    catalog,
    scannable,
    skipped,
    importReport: {
      save: saveDoc.report,
      box: {
        total: doc.total ?? rows.length,
        ok: rows.length,
        rejected: (doc.errors || []).length,
        source: derived ? 'save' : doc.source || 'box',
      },
    },
    warnings: [
      ...saveDoc.report.warnings,
      ...(doc.warnings || []),
      '离线假设下一档开放（未核对游戏内 shut / 日程）',
      `达标线：定稿 ${BEATABLE_RUNS} 局胜率 ≥ ${BEATABLE_PCT * 100}% 视为可打过`,
    ],
  };
}

export function isBeatable(rate, threshold = BEATABLE_PCT) {
  return Number(rate) >= threshold;
}
