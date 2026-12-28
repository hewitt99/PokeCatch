/**
 * Shared pure logic for single-slot substitute / rank-ladder equivalence (R0–R5).
 * Used by both offline web (`/js/substitute.mjs`) and Node CLI (`scripts/engine/wasm-service.mjs`).
 */

export const REGION_ZH = Object.freeze({
  关都: 'kanto',
  城都: 'johto',
  丰缘: 'hoenn',
  神奥: 'sinnoh',
  合众: 'unova',
  卡洛斯: 'kalos',
});

export const REGION_LABEL = Object.freeze({
  kanto: '关都',
  johto: '城都',
  hoenn: '丰缘',
  sinnoh: '神奥',
  unova: '合众',
  kalos: '卡洛斯',
});

const SUPPORTED_KINDS = new Set(['zone', 'elite', 'league', 'legmega', 'mega', 'wb', 'raid', 'gym']);
const ELITE_KINDS = new Set(['elite', 'league', 'legmega']);
const OPEN_EVERYWHERE_KINDS = new Set([
  'raid',
  'wb',
  'candy',
  'underground',
  'legmega',
  'mega',
  'elite',
  'league',
]);

export function isSubstituteSupported(entry) {
  if (!entry || !entry.kind) return false;
  if (!SUPPORTED_KINDS.has(entry.kind)) return false;
  if (entry.kind === 'wb' && (entry.phase === 'shield' || entry.key === 'wb:shield')) return false;
  return true;
}

export function isEliteFight(entry) {
  return ELITE_KINDS.has(entry?.kind);
}

export function softCapFor(entry) {
  if (!isEliteFight(entry)) return null;
  const tier = Number(entry?.tier || 0);
  return Number.isInteger(tier) && tier > 0 ? tier : null;
}

export function sourceUidOf(mon) {
  if (!mon) return '';
  if (mon.source_uid) return String(mon.source_uid);
  if (mon.sourceUid) return String(mon.sourceUid);
  const uid = String(mon.uid || '');
  const m = /^up:(box\d+):/.exec(uid);
  return m ? m[1] : uid;
}

export function parseRankRange(raw, rankMax = 5) {
  const max = Math.max(0, Math.floor(Number(rankMax) || 5));
  if (raw == null || raw === '') {
    return Array.from({ length: max + 1 }, (_, i) => i);
  }
  const s = String(raw).trim();
  const range = /^(\d+)\.\.(\d+)$/.exec(s);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    if (b < a || a < 0 || b > max) throw new Error(`无效的 --ranks 范围（应为 0..${max}）：${s}`);
    return Array.from({ length: b - a + 1 }, (_, i) => a + i);
  }
  const list = [...new Set(s.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n)))].sort(
    (a, b) => a - b,
  );
  if (!list.length || list.some((n) => n < 0 || n > max)) {
    throw new Error(`无效的 --ranks 列表（应为 0–${max}）：${s}`);
  }
  return list;
}

function pokeMapOf(gameData) {
  if (gameData instanceof Map) return gameData;
  if (gameData?._pokeById instanceof Map) return gameData._pokeById;
  const map = new Map();
  for (const p of gameData?.pokemon || []) map.set(p.id, p);
  if (gameData && typeof gameData === 'object') gameData._pokeById = map;
  return map;
}

function canEnterRegion(entry, poke, gameData) {
  if (OPEN_EVERYWHERE_KINDS.has(entry.kind)) return true;
  if (!entry.reg) return true;
  const regions = gameData?.regions;
  if (!Array.isArray(regions) || !regions.length) return true;
  const reg = regions.find((r) => r.key === entry.reg);
  if (!reg) return true;
  if (reg.open) return true;
  if (Array.isArray(reg.allow) && reg.allow.length) {
    return !poke.region || reg.allow.includes(poke.region) || poke.region === entry.reg;
  }
  return true;
}

/**
 * Validate whether `replacementId` can legally occupy `slotIdx` in `baseTeam` for `entry`.
 * Returns `{ ok: true }` or `{ ok: false, reason: string }`.
 */
export function validateSubstitute(entry, baseTeam, slotIdx, replacementId, gameData, opts = {}) {
  if (!isSubstituteSupported(entry)) {
    return { ok: false, reason: '该场次（护盾/糖果/地下通道等非胜率口径）暂不支持单槽位平替' };
  }
  if (!Array.isArray(baseTeam) || !baseTeam.length) {
    return { ok: false, reason: '基准队伍为空' };
  }
  if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= baseTeam.length) {
    return { ok: false, reason: `槽位序号无效（应为 1–${baseTeam.length}）` };
  }
  const byId = pokeMapOf(gameData);
  const cand = byId.get(Number(replacementId));
  if (!cand || cand.is_art) {
    return { ok: false, reason: `未知或不可参战的宝可梦：#${replacementId}` };
  }
  if (!canEnterRegion(entry, cand, gameData)) {
    const label = REGION_LABEL[entry.reg] || entry.reg;
    return { ok: false, reason: `${cand.name} 无法参加 ${label} 地区场次` };
  }
  const elite = isEliteFight(entry);
  const legendCap = Number(gameData?.config?.ELITE?.LEGENDS ?? 1);
  let legends = cand.is_legend ? 1 : 0;
  const candSrc = opts.sourceUid ? String(opts.sourceUid) : '';

  for (let i = 0; i < baseTeam.length; i++) {
    if (i === slotIdx) continue;
    const raw = baseTeam[i]?.mon || baseTeam[i];
    if (!raw) continue;
    if (candSrc && sourceUidOf(raw) === candSrc) {
      return { ok: false, reason: `个体 ${candSrc} 已在队友槽位 #${i + 1} 中` };
    }
    const mp = byId.get(Number(raw.id));
    if (!mp) continue;
    if (cand.single_group && mp.single_group && cand.single_group === mp.single_group) {
      return { ok: false, reason: `${cand.name} 与 #${i + 1} ${mp.name} 同属互斥形态组` };
    }
    if (elite) {
      const cSpec = cand.species_id ?? cand.id;
      const mSpec = mp.species_id ?? mp.id;
      if (cSpec === mSpec) {
        return { ok: false, reason: `精英规则下不能与 #${i + 1} ${mp.name} 重复同种` };
      }
      if (mp.is_legend) legends += 1;
    } else {
      const cBeing = cand.being_id ?? cand.base_id ?? cand.id;
      const mBeing = mp.being_id ?? mp.base_id ?? mp.id;
      if (cBeing === mBeing) {
        return { ok: false, reason: `不能与 #${i + 1} ${mp.name} 重复同一宝可梦` };
      }
    }
  }
  if (elite && legends > legendCap) {
    return { ok: false, reason: `超出精英规则传说上限（最多 ${legendCap} 只）` };
  }
  return { ok: true };
}

/**
 * Find the highest rank of an owned BOX specimen matching exact `(id, shiny)`,
 * excluding specimens whose `sourceUid` is already occupied by remaining teammates.
 */
export function findOwnedRank(boxRows, id, shiny, baseTeam = [], slotIdx = -1) {
  if (!Array.isArray(boxRows) || !boxRows.length) return null;
  const used = new Set();
  for (let i = 0; i < baseTeam.length; i++) {
    if (i === slotIdx) continue;
    const raw = baseTeam[i]?.mon || baseTeam[i];
    const src = sourceUidOf(raw);
    if (src) used.add(src);
  }
  let best = null;
  const targetId = Number(id);
  const targetShiny = Boolean(shiny);
  for (const r of boxRows) {
    const raw = r?.mon || r;
    if (!raw) continue;
    if (Number(raw.id) !== targetId || Boolean(raw.shiny) !== targetShiny) continue;
    const src = sourceUidOf(raw);
    if (src && used.has(src)) continue;
    const rank = Number(raw.rank || 0);
    if (best === null || rank > best) best = rank;
  }
  return best;
}

export function normalizeMonInput(m, idx, { levelMode = 'keep', maxLv = 100 } = {}) {
  const raw = m?.mon || m;
  const lv = levelMode === 'max' ? maxLv : Number(raw.level || maxLv);
  return {
    uid: String(raw.uid || `sub_m${idx + 1}`),
    id: Number(raw.id),
    level: lv,
    xp: 0,
    rank: Number(raw.rank || 0),
    shiny: Boolean(raw.shiny),
    taste: raw.taste ?? null,
    ban: Array.isArray(raw.ban) ? raw.ban : [],
  };
}

export function buildSubstituteTeams(baseTeam, slotIdx, replacement, ranks, opts = {}) {
  const maxLv = opts.maxLv || 100;
  const levelMode = opts.levelMode || 'keep';
  const baselineTeam = baseTeam.map((m, i) => normalizeMonInput(m, i, { levelMode, maxLv }));
  const repLevel =
    replacement.level != null && levelMode === 'real' ? Number(replacement.level) : maxLv;
  const variants = ranks.map((rank) => {
    const team = baselineTeam.slice();
    team[slotIdx] = {
      uid: `sub:${replacement.id}:${replacement.shiny ? 's' : 'n'}:r${rank}`,
      id: Number(replacement.id),
      level: repLevel,
      xp: 0,
      rank: Number(rank),
      shiny: Boolean(replacement.shiny),
      taste: replacement.taste ?? null,
      ban: [],
    };
    return { rank, team };
  });
  return { baselineTeam, variants };
}

/** Matches `extension/src/chance.js` and `engine-wasm/src/search.rs` beats comparator. */
export function beats(a, b) {
  const aw = Number(a?.wins || 0);
  const bw = Number(b?.wins || 0);
  if (aw !== bw) return aw > bw;
  const as = Number(a?.steps_avg ?? a?.stepsAvg ?? 0);
  const bs = Number(b?.steps_avg ?? b?.stepsAvg ?? 0);
  if (aw > 0 && as > 0 && bs > 0) {
    return as < bs * 0.97;
  }
  return Number(a?.prog || 0) > Number(b?.prog || 0) + 1e-9;
}

/** Whether `row` matches or beats `base` (i.e. `!beats(base, row)`). */
export function meetsParity(row, base) {
  return !beats(base, row);
}

export function meetsTarget(row, targetPct = 0.9) {
  const n = Number(row?.n || 0);
  const wins = Number(row?.wins || 0);
  if (n <= 0) return false;
  if (targetPct === 0.9) return wins * 10 >= n * 9;
  return wins / n >= targetPct - 1e-12;
}

export function formatShinyBonusNote(replacedPoke, replacementPoke, shinyBonuses = {}, gameData) {
  const byId = gameData ? pokeMapOf(gameData) : null;
  const fmt = (p) => {
    if (!p) return '未知';
    const base = p.is_mega && byId ? byId.get(Number(p.base_id)) : null;
    const reg = (base && base.region) || p.region || '';
    const zh = REGION_LABEL[reg] || reg || '未知';
    const pct = Math.round((Number(shinyBonuses?.[reg] || 0)) * 100);
    return `${p.name}（${zh} +${pct}%）`;
  };
  return `异色图鉴地区加成：${fmt(replacedPoke)} → ${fmt(replacementPoke)}`;
}

export function buildQuickCandidates(baseTeam, slotIdx, boxRows, gameData, entry) {
  const byId = pokeMapOf(gameData);
  const replaced = baseTeam[slotIdx]?.mon || baseTeam[slotIdx];
  const repPoke = replaced ? byId.get(Number(replaced.id)) : null;
  if (!repPoke) return [];

  const seen = new Set();
  const out = [];
  const push = (id, shiny, reason) => {
    const k = `${id}:${shiny ? 1 : 0}`;
    if (seen.has(k)) return;
    if (Number(id) === Number(replaced.id) && Boolean(shiny) === Boolean(replaced.shiny)) return;
    const p = byId.get(Number(id));
    if (!p || p.is_art) return;
    const check = validateSubstitute(entry, baseTeam, slotIdx, id, gameData);
    if (!check.ok) return;
    seen.add(k);
    const ownedRank = findOwnedRank(boxRows, id, shiny, baseTeam, slotIdx);
    out.push({ id: Number(id), name: p.name, shiny: Boolean(shiny), is_mega: !!p.is_mega, reason, ownedRank });
  };

  // 1. If replaced is Mega, prioritize its base species (shiny first if owned)
  if (repPoke.is_mega && repPoke.base_id) {
    const hasShinyBase = findOwnedRank(boxRows, repPoke.base_id, true, baseTeam, slotIdx) !== null;
    if (hasShinyBase) {
      push(repPoke.base_id, true, '基础种 · 盒内异色');
      push(repPoke.base_id, false, '基础种');
    } else {
      push(repPoke.base_id, false, '基础种');
      push(repPoke.base_id, true, '基础种 · 异色');
    }
  }
  // 2. Opposite shiny variant of the same species
  push(repPoke.id, !replaced.shiny, replaced.shiny ? '同种普通' : '同种异色');

  // 3. Same-base other forms / Megas
  for (const p of byId.values()) {
    if (p.base_id === repPoke.base_id && p.id !== repPoke.id && !p.is_art) {
      if (findOwnedRank(boxRows, p.id, true, baseTeam, slotIdx) !== null) push(p.id, true, '同系形态');
      if (findOwnedRank(boxRows, p.id, false, baseTeam, slotIdx) !== null) push(p.id, false, '同系形态');
    }
    if (out.length >= 6) break;
  }

  // 4. Owned BOX mons sharing the primary type (highest rank / shiny first)
  if (Array.isArray(boxRows) && boxRows.length && repPoke.types?.length && out.length < 8) {
    const primaryType = repPoke.types[0];
    const sorted = boxRows
      .filter((r) => {
        const p = byId.get(Number(r.id));
        return p && !p.is_art && p.types?.includes(primaryType);
      })
      .sort((a, b) => (b.rank || 0) - (a.rank || 0) || Number(!!b.shiny) - Number(!!a.shiny));
    for (const r of sorted) {
      if (out.length >= 8) break;
      push(r.id, !!r.shiny, `同属性(${primaryType})`);
    }
  }
  return out;
}

export function summarizeSubstitute({
  entry,
  baseTeam,
  slotIdx,
  replacement,
  baseStats,
  rankStats,
  ranks,
  boxRows = [],
  shinyBonuses = {},
  gameData,
}) {
  const byId = pokeMapOf(gameData);
  const replacedRaw = baseTeam[slotIdx]?.mon || baseTeam[slotIdx];
  const replacedPoke = byId.get(Number(replacedRaw?.id));
  const replacementPoke = byId.get(Number(replacement.id));
  const softCap = softCapFor(entry);
  const ownedRank = findOwnedRank(boxRows, replacement.id, replacement.shiny, baseTeam, slotIdx);

  const normStat = (s) => {
    const n = Number(s?.n || 0);
    const wins = Number(s?.wins || 0);
    const pct = n > 0 ? +((wins / n) * 100).toFixed(1) : 0;
    const stepsAvg = +Number(s?.steps_avg ?? s?.stepsAvg ?? 0).toFixed(1);
    return { n, wins, pct, prog: Number(s?.prog || 0), steps_avg: stepsAvg, stepsAvg };
  };

  const baseline = normStat(baseStats);
  let minTargetRank = null;
  let minParityRank = null;

  const rows = ranks.map((rank, i) => {
    const st = normStat(rankStats[i]);
    const isTarget = meetsTarget(st);
    const isParity = meetsParity(st, baseline);
    if (isTarget && minTargetRank === null) minTargetRank = rank;
    if (isParity && minParityRank === null) minParityRank = rank;
    return {
      rank,
      ...st,
      deltaWins: st.wins - baseline.wins,
      deltaPct: +(st.pct - baseline.pct).toFixed(1),
      isTarget,
      isParity,
      isOwned: ownedRank !== null && ownedRank === rank,
      isSoftCap: softCap !== null && softCap === rank,
    };
  });

  const repName = `${replacementPoke?.name || `#${replacement.id}`}${replacement.shiny ? '（异色）' : ''}`;
  const parts = [];
  if (minTargetRank !== null) {
    const r = rows.find((x) => x.rank === minTargetRank);
    parts.push(`R${minTargetRank} 达标 ${r.pct}%`);
  } else {
    parts.push('未达 90% 达标线');
  }
  if (minParityRank !== null) {
    const r = rows.find((x) => x.rank === minParityRank);
    parts.push(`R${minParityRank} 完全平替 ${r.pct}%`);
  } else {
    parts.push('无法完全平替基准');
  }
  if (ownedRank !== null) {
    const need =
      minTargetRank !== null
        ? Math.max(0, minTargetRank - ownedRank)
        : minParityRank !== null
          ? Math.max(0, minParityRank - ownedRank)
          : null;
    if (need === 0) parts.push(`盒内已有 R${ownedRank}，无需升阶`);
    else if (need != null) parts.push(`盒内已有 R${ownedRank}，至少需升 ${need} 阶`);
    else parts.push(`盒内已有 R${ownedRank}`);
  } else {
    parts.push('盒内暂无同变体可用个体');
  }
  if (softCap !== null) parts.push(`本场等阶软上限 R${softCap}`);

  return {
    slot: slotIdx + 1,
    replaced: {
      uid: replacedRaw?.uid || '',
      id: Number(replacedRaw?.id || 0),
      name: replacedPoke?.name || `#${replacedRaw?.id || 0}`,
      rank: Number(replacedRaw?.rank || 0),
      level: Number(replacedRaw?.level || 100),
      shiny: Boolean(replacedRaw?.shiny),
      is_mega: Boolean(replacedPoke?.is_mega),
    },
    replacement: {
      id: Number(replacement.id),
      name: replacementPoke?.name || `#${replacement.id}`,
      shiny: Boolean(replacement.shiny),
      is_mega: Boolean(replacementPoke?.is_mega),
    },
    baseline,
    rows,
    minTargetRank,
    minParityRank,
    softCap,
    ownedRank,
    shinyBonusNote: formatShinyBonusNote(replacedPoke, replacementPoke, shinyBonuses, gameData),
    summaryText: `${repName}：${parts.join('，')}`,
  };
}
