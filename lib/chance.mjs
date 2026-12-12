/** Pure helpers for win-rate math (Node tests + mirrored in extension/src/chance.js). */

export function winRate(wins, n) {
  if (!n) return 0;
  return wins / n;
}

export function pct(wins, n) {
  return Math.round(winRate(wins, n) * 1000) / 10;
}

export function countWins(results) {
  return (results || []).filter((r) => r && r.win).length;
}

export function avgProg(results) {
  const list = results || [];
  if (!list.length) return 0;
  return list.reduce((s, r) => s + (+r.prog || 0), 0) / list.length;
}

export function avgWonSteps(results) {
  const won = (results || []).filter((r) => r && r.win && r.steps > 0);
  if (!won.length) return Infinity;
  return won.reduce((s, r) => s + r.steps, 0) / won.length;
}

/** Whether result A beats B (more wins, or same wins but faster). */
export function beats(a, b, faster = 0.97) {
  if (!a) return false;
  if (!b) return true;
  if (a.wins > b.wins) return true;
  if (a.wins > 0 && a.wins === b.wins && a.steps < b.steps * faster) return true;
  if (!a.wins && !b.wins && a.prog > b.prog) return true;
  return false;
}

/** Keep live/current-team result when it beats the search result. */
export function pickFloor(search, live, faster = 0.97) {
  return beats(live, search, faster) ? live : search;
}

export function seq(from, n) {
  return Array.from({ length: n }, (_, k) => from + k);
}

/** Keep strongest of each kind by value; optional cost tie-break. */
export function dedupeByKind(pool, kindOf, costOf = null) {
  const keep = new Map();
  const sorted = [...pool].sort((a, b) => (b.value || 0) - (a.value || 0));
  for (const p of sorted) {
    const key = kindOf(p);
    if (!key) continue;
    const top = keep.get(key);
    if (
      !top ||
      (costOf &&
        p.value === top.value &&
        (costOf(p) || 0) < (costOf(top) || 0))
    ) {
      keep.set(key, p);
    }
  }
  return sorted.filter((p) => {
    const key = kindOf(p);
    return !key || keep.get(key) === p;
  });
}

/** Top-n by matchup value plus top-n by stats. */
export function pickCandidates(pool, n, statOf) {
  const byStat = [...pool].sort((a, b) => (statOf(b) || 0) - (statOf(a) || 0));
  return [
    ...new Set([
      ...pool.slice(0, n).map((p) => p.uid || p.mon?.uid),
      ...byStat.slice(0, n).map((p) => p.uid || p.mon?.uid),
    ]),
  ].filter(Boolean);
}
