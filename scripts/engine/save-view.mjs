/**
 * Compact structured view of a full game save.
 * Drops dex, seen, casino boards and other bulk fields so a save can be
 * inspected without pasting the raw JSON.
 */

import { readFile } from 'node:fs/promises';
import {
  describeTaste,
  loadNames,
  parseSaveJson,
  resolveMon,
  tasteValid,
} from './taste.mjs';

const TASTE_ITEMS = [
  'mystery-candy',
  'taste-spicy',
  'taste-sour',
  'taste-dry',
  'taste-bitter',
  'taste-sweet',
];

function monName(mon, names) {
  return names.get(Number(mon?.id)) || `#${mon?.id ?? '?'}`;
}

function compactMon(mon, names) {
  if (!mon) return null;
  const taste = tasteValid(mon.taste) ? describeTaste(mon.taste) : null;
  const row = {
    uid: String(mon.uid),
    id: Number(mon.id),
    name: monName(mon, names),
    level: mon.level ?? null,
    shiny: !!mon.shiny,
  };
  if (mon.rank) row.rank = Number(mon.rank);
  if (Object.hasOwn(mon, 'td') || taste) row.td = Math.max(0, Math.floor(+mon.td || 0));
  if (taste) {
    row.dislike = `${taste.dislikeFlavor}/${taste.dislikeStat}`;
    row.liked = `${taste.likedFlavor}/${taste.likedStat}`;
    row.up = taste.up;
  }
  if (mon.ot) row.ot = String(mon.ot);
  return row;
}

function itemCounts(items) {
  const src = items && typeof items === 'object' ? items : {};
  const out = {};
  for (const key of TASTE_ITEMS) out[key] = Number(src[key] || 0);
  return out;
}

function resolveTeam(save, names) {
  const byUid = new Map((save.mons || []).map((mon) => [String(mon.uid), mon]));
  return (save.team || []).map((uid) => compactMon(byUid.get(String(uid)), names) || { uid: String(uid), missing: true });
}

/**
 * @param {object} save
 * @param {{ names?: Map<number, string>, mon?: string }} [opts]
 */
export function summarizeSave(save, opts = {}) {
  const unpacked = save;
  const names = opts.names || new Map();
  const mons = Array.isArray(unpacked.mons) ? unpacked.mons : [];
  const tasted = mons.filter((mon) => tasteValid(mon?.taste) || Object.hasOwn(mon || {}, 'td'));
  const summary = {
    mode: 'summary',
    v: unpacked.v ?? null,
    trainer: {
      id: unpacked.trainer?.id ?? null,
      name: unpacked.trainer?.name ?? null,
      since: unpacked.trainer?.since ?? null,
    },
    money: unpacked.money ?? null,
    counts: {
      mons: mons.length,
      shiny: mons.filter((mon) => mon?.shiny).length,
      tasted: tasted.length,
      team: Array.isArray(unpacked.team) ? unpacked.team.length : 0,
    },
    items: itemCounts(unpacked.items),
    team: resolveTeam(unpacked, names),
    tasted: tasted.map((mon) => compactMon(mon, names)),
    fields: {
      taste: mons.some((mon) => mon && Object.hasOwn(mon, 'taste')),
      td: mons.some((mon) => mon && Object.hasOwn(mon, 'td')),
    },
  };
  if (!summary.fields.taste && !summary.fields.td) {
    summary.warning = '这份存档没有 taste / td，不能用来预测彩虹口味';
  }
  const pensionMons = Array.isArray(unpacked.pension?.mons)
    ? unpacked.pension.mons.map((row) => compactMon(row?.mon, names)).filter(Boolean)
    : [];
  if (pensionMons.length) summary.pension = pensionMons;
  summary.activity = {
    chapter: unpacked.adv?.chapter ?? null,
    unlocked: unpacked.adv?.unlocked ?? null,
    candyBest: unpacked.candy?.best ?? null,
    candyFloor: unpacked.candy?.run?.floor ?? unpacked.candy?.last?.floor ?? null,
    blocBest: unpacked.bloc?.best ?? null,
    blocStep: unpacked.bloc?.last?.step ?? null,
    towerTop: unpacked.tower?.top ?? null,
    underBest: unpacked.under?.best ?? null,
  };
  if (unpacked.buddy?.uid) summary.buddy = String(unpacked.buddy.uid);
  if (Array.isArray(unpacked.road)) summary.road = unpacked.road.map(String);
  if (opts.mon) {
    try {
      summary.mon = compactMon(resolveMon(unpacked, opts.mon, names), names);
    } catch (err) {
      summary.mon = { query: String(opts.mon).trim(), missing: true, reason: err.message };
    }
  }
  return summary;
}

export async function summarizeSaveFile(savePath, opts = {}) {
  const save = parseSaveJson(await readFile(savePath, 'utf8'));
  const names = await loadNames();
  return summarizeSave(save, { ...opts, names });
}

export function formatSaveSummary(summary) {
  const trainer = summary.trainer || {};
  const lines = [
    `存档摘要 · ${trainer.name || '?'} #${trainer.id || '?'} · since ${trainer.since ?? '?'} · 金钱 ${summary.money ?? '?'}`,
    `个体 ${summary.counts.mons} · 异色 ${summary.counts.shiny} · 有口味/td ${summary.counts.tasted} · 队伍 ${summary.counts.team}`,
    `彩虹 ${summary.items['mystery-candy']} · 辣 ${summary.items['taste-spicy']} · 酸 ${summary.items['taste-sour']} · 涩 ${summary.items['taste-dry']} · 苦 ${summary.items['taste-bitter']} · 甜 ${summary.items['taste-sweet']}`,
  ];
  if (summary.warning) lines.push(summary.warning);
  const act = summary.activity || {};
  lines.push(
    `冒险 章 ${act.chapter ?? '?'} / 解锁 ${act.unlocked ?? '?'} · 糖果 ${act.candyFloor ?? '—'}/${act.candyBest ?? '—'} · 大块头 ${act.blocStep ?? '—'}/${act.blocBest ?? '—'} · 塔 ${act.towerTop ?? '—'} · 地下 ${act.underBest ?? '—'}`,
  );
  lines.push('队伍：');
  for (const mon of summary.team) {
    lines.push(`  ${formatMonLine(mon)}`);
  }
  lines.push('有口味或 td 的个体：');
  if (!summary.tasted.length) lines.push('  （无）');
  for (const mon of summary.tasted) lines.push(`  ${formatMonLine(mon)}`);
  if (summary.pension?.length) {
    lines.push('寄养：');
    for (const mon of summary.pension) lines.push(`  ${formatMonLine(mon)}`);
  }
  if (summary.mon) {
    lines.push('指定个体：');
    lines.push(`  ${summary.mon.missing ? `找不到 ${summary.mon.query}` : formatMonLine(summary.mon)}`);
  }
  return lines.join('\n');
}

function formatMonLine(mon) {
  if (mon.missing) return `${mon.uid}  （队伍里有 uid，mons[] 里没有）`;
  const bits = [
    mon.uid,
    `${mon.name} #${mon.id}`,
    `Lv.${mon.level ?? '?'}`,
  ];
  if (mon.shiny) bits.push('异色');
  if (mon.rank) bits.push(`R${mon.rank}`);
  if (mon.td != null) bits.push(`td ${mon.td}`);
  if (mon.dislike) bits.push(`讨厌${mon.dislike}`);
  if (mon.liked) bits.push(`喜欢${mon.liked}`);
  return bits.join('  ');
}
