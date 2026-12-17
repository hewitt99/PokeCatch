(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  function G() {
    return PCWR.bridge.ns().Game;
  }

  function teamSize(fight) {
    const N = PCWR.bridge.ns();
    try {
      if (fight?.kind === 'raid') return N.CONFIG?.RAID?.MINE || 2;
      // mega: current 6 (lib/fight-kind.mjs MEGA_RAID.teamSize)
      if (fight?.kind === 'wb' || fight?.kind === 'mega')
        return N.CONFIG?.WORLDBOSS?.TEAM || N.CONFIG?.TEAM_SIZE || 6;
      // candy: CANDY_RUN.TEAM (lib/fight-kind.mjs CANDY_FACTORY.teamSize)
      if (fight?.kind === 'candy')
        return N.CONFIG?.CANDY_RUN?.TEAM || N.CONFIG?.TEAM_SIZE || 6;
      if (fight?.kind === 'underground')
        return N.CONFIG?.UNDERGROUND?.TEAM || 3;
      // legmega: TEAM_SIZE 6 (lib/fight-kind.mjs LEG_MEGA_RAID.teamSize)
      return N.CONFIG?.TEAM_SIZE || 6;
    } catch {
      return 6;
    }
  }

  function isEliteRules(fight) {
    return (
      fight?.kind === 'league' ||
      fight?.kind === 'elite' ||
      fight?.kind === 'legmega'
    );
  }

  function canFight(fight, mon) {
    if (!mon) return false;
    if (
      fight?.kind === 'raid' ||
      fight?.kind === 'wb' ||
      fight?.kind === 'mega' ||
      fight?.kind === 'candy'
    )
      return true;
    const N = PCWR.bridge.ns();
    try {
      if (
        fight.kind === 'zone' ||
        fight.kind === 'elite' ||
        fight.kind === 'legmega'
      ) {
        return N.Game.can(mon, 'zone', fight.id) == null;
      }
      return N.Game.can(mon, 'region', fight.reg) == null;
    } catch {
      // Hypothetical mons may lack save-linked fields; fall back to region unlock.
      if (mon.hypo) {
        try {
          const reg =
            N.FORMS?.regionOf?.(mon.id) || N.Game.DEX?.[mon.id]?.region;
          return !reg || !!PCWR.bridge.regionOpen(reg);
        } catch {
          return true;
        }
      }
      return false;
    }
  }

  function fits(fight, uids) {
    const Game = G();
    try {
      if (isEliteRules(fight)) {
        return Game.eliteTeam(uids).length === uids.length;
      }
      if (
        fight?.kind === 'raid' ||
        fight?.kind === 'wb' ||
        fight?.kind === 'mega' ||
        fight?.kind === 'candy'
      ) {
        return uids.every((u, i) => !Game.holdsOne(uids.slice(0, i), Game.getMon(u)));
      }
      return uids.every((u, i) => !Game.holdsOne(uids.slice(0, i), Game.getMon(u)));
    } catch {
      return true;
    }
  }

  function heldUids(fight) {
    const Game = G();
    const S = Game.S;
    const has = (u) => !!Game.getMon(u);
    const size = teamSize(fight);
    if (
      fight.kind === 'raid' ||
      fight.kind === 'wb' ||
      fight.kind === 'candy' ||
      fight.kind === 'underground'
    ) {
      return (S.eventTeams?.[fight.team] || [])
        .filter((u) => has(u) && canFight(fight, Game.getMon(u)))
        .slice(0, size);
    }
    if (fight.kind === 'mega') {
      return (S.team || [])
        .filter((u) => has(u) && canFight(fight, Game.getMon(u)))
        .slice(0, size);
    }
    if (
      fight.kind === 'zone' ||
      fight.kind === 'elite' ||
      fight.kind === 'legmega' ||
      fight.kind === 'league'
    ) {
      const own = (S.eventTeams?.[fight.team] || []).filter(
        (u) => has(u) && canFight(fight, Game.getMon(u)),
      );
      if (own.length) return own;
    }
    return (S.team || []).filter(has);
  }

  function teamNow(fight) {
    const Game = G();
    let list = heldUids(fight).filter((u) => canFight(fight, Game.getMon(u)));
    if (isEliteRules(fight)) {
      try {
        list = Game.eliteTeam(list);
      } catch {}
    }
    return list.slice(0, teamSize(fight));
  }

  function isMegaId(id) {
    try {
      const N = PCWR.bridge.ns();
      if (N.FORMS?.isMega?.(id)) return true;
      if (N.Mega?.byMega?.[id]) return true;
      return false;
    } catch {
      return false;
    }
  }

  const RANK_ROMAN = ['', 'I', 'II', 'III', 'IV', 'V'];

  /** Underground / box rank 0–5 (Game.rankOf). Cards/PC use this; xpForNext uses RANK_XP. */
  function rankOf(mon) {
    if (!mon) return 0;
    const Game = G();
    try {
      const live = mon.uid ? Game.getMon?.(mon.uid) : null;
      const n = Math.floor(+Game.rankOf?.(live || mon) || 0);
      if (n > 0) return Math.min(5, n);
    } catch {}
    const raw = Math.floor(+mon.rank || 0);
    return raw > 0 ? Math.min(5, raw) : 0;
  }

  /**
   * Battle rank (Game.fightRank). Elite/league caps rank above the tier
   * via ELITE.OVER; display still uses rankOf. Battles did not change in 0.6.231.
   */
  function fightRank(mon) {
    if (!mon) return 0;
    const Game = G();
    try {
      const live = mon.uid ? Game.getMon?.(mon.uid) : null;
      const n = +Game.fightRank?.(live || mon);
      if (Number.isFinite(n) && n > 0) return n;
    } catch {}
    return rankOf(mon);
  }

  function rankLabel(rank) {
    const r = Math.max(0, Math.floor(+rank || 0));
    return RANK_ROMAN[r] || (r > 0 ? String(r) : '');
  }

  /** Pokéblock / taste identity. Unknown shapes stringify so distinct builds stay apart. */
  function tasteKey(mon) {
    if (!mon) return '';
    const raw = mon.taste ?? mon.flavor ?? mon.flav ?? null;
    let taste = '';
    if (raw && typeof raw === 'object') {
      taste = Object.keys(raw)
        .sort()
        .map((k) => `${k}:${raw[k]}`)
        .join(',');
    } else if (raw != null && raw !== '') {
      taste = String(raw);
    }
    const up = mon.up ?? mon.plus ?? mon.boost ?? '';
    const down = mon.down ?? mon.minus ?? mon.nerf ?? '';
    return `${taste}|${up}|${down}`;
  }

  /**
   * One box row per species-build: kind + rank + shiny + taste.
   * Identical clones collapse; a higher rank or different taste stays.
   */
  function specimenKey(mon, kind) {
    const k = kind != null ? kind : mon?.id;
    const rank = rankOf(mon);
    const shiny = mon?.shiny ? 1 : 0;
    return `${k}|r${rank}|s${shiny}|${tasteKey(mon)}`;
  }

  function describeUids(uids) {
    const Game = G();
    const owned = new Map(allOwnedMons().map((m) => [m.uid, m]));
    const away = awayMap();
    return (uids || [])
      .map((u) => {
        const m = Game.getMon(u) || owned.get(u);
        if (!m) return null;
        const mega = isMegaId(m.id);
        const where = away.get(u) || null;
        const rank = rankOf(m);
        return {
          uid: u,
          id: m.id,
          level: m.level,
          rank,
          rankLabel: rankLabel(rank),
          shiny: !!m.shiny,
          mega,
          away: where,
          name: PCWR.bridge.monName(m.id),
          sprite: PCWR.bridge.spriteUrl(m.id, !!m.shiny),
        };
      })
      .filter(Boolean);
  }

  function describeMons(mons) {
    return (mons || [])
      .filter(Boolean)
      .map((m) => {
        const mega = isMegaId(m.id);
        const rank = rankOf(m);
        return {
          uid: m.uid,
          id: m.id,
          level: m.level,
          rank,
          rankLabel: rankLabel(rank),
          shiny: !!m.shiny,
          mega,
          name: PCWR.bridge.monName(m.id),
          sprite: PCWR.bridge.spriteUrl(m.id, !!m.shiny),
        };
      });
  }

  /** uid → daycare | under | trade — mons that cannot be fielded right now. */
  function awayMap() {
    const Game = G();
    const S = Game.S || {};
    const map = new Map();
    const put = (m, where) => {
      if (m?.uid && !map.has(m.uid)) map.set(m.uid, where);
    };
    try {
      for (const x of S.pension?.mons || []) put(x?.mon, 'daycare');
    } catch {}
    try {
      for (const m of Game.underMons?.() || []) put(m, 'under');
    } catch {}
    try {
      for (const slot of S.under?.slots || []) {
        for (const m of slot?.mons || []) put(m, 'under');
      }
    } catch {}
    try {
      put(S.tradeOut?.mon, 'trade');
      put(S.tradeIn?.mon, 'trade');
      for (const x of S.mktOut || []) put(x?.mon, 'trade');
    } catch {}
    return map;
  }

  function awayWhere(monOrUid) {
    const uid = typeof monOrUid === 'object' ? monOrUid?.uid : monOrUid;
    if (!uid) return null;
    return awayMap().get(uid) || null;
  }

  function isAvailable(mon) {
    if (!mon?.uid) return false;
    if (mon.hypo) return true;
    return !awayWhere(mon);
  }

  /**
   * PC box for searches.
   * @param {{ availableOnly?: boolean }} [opts] default availableOnly=true:
   *   skip daycare / Underground expedition / trade (cannot field now).
   */
  function allBoxMons(opts = {}) {
    const availableOnly = opts.availableOnly !== false;
    const Game = G();
    let list;
    try {
      list = [...(Game.allMons?.() || Game.S.mons || [])];
    } catch {
      list = [...(Game.S.mons || [])];
    }
    if (!availableOnly) return list.filter(Boolean);
    const away = awayMap();
    return list.filter((m) => m && !away.has(m.uid));
  }

  /** Every owned specimen, including daycare / Underground / trade. */
  function allOwnedMons() {
    const Game = G();
    const S = Game.S || {};
    const byUid = new Map();
    const put = (m) => {
      if (m?.uid) byUid.set(m.uid, m);
    };
    for (const m of allBoxMons({ availableOnly: false })) put(m);
    try {
      for (const x of S.pension?.mons || []) put(x?.mon);
    } catch {}
    try {
      for (const m of Game.underMons?.() || []) put(m);
    } catch {}
    try {
      for (const slot of S.under?.slots || []) {
        for (const m of slot?.mons || []) put(m);
      }
    } catch {}
    try {
      put(S.tradeOut?.mon);
      put(S.tradeIn?.mon);
      for (const x of S.mktOut || []) put(x?.mon);
    } catch {}
    return [...byUid.values()];
  }

  function raidAllies(fight) {
    if (fight?.kind !== 'raid') return [];
    const picked = PCWR.bridge.ns().Game.S.raids?.pick?.[fight.reg] || [];
    const byKey = new Map((fight.offers || []).map((o) => [o.key, o]));
    return picked.map((k) => byKey.get(k)).filter(Boolean);
  }

  // Read-only tool: never write the live save.
  function applyTeam() {
    return false;
  }

  function swapSlot() {
    return false;
  }

  PCWR.team = {
    teamSize,
    canFight,
    fits,
    heldUids,
    teamNow,
    describeUids,
    describeMons,
    isMegaId,
    rankOf,
    fightRank,
    rankLabel,
    tasteKey,
    specimenKey,
    RANK_ROMAN,
    awayMap,
    awayWhere,
    isAvailable,
    allBoxMons,
    allOwnedMons,
    raidAllies,
    applyTeam,
    swapSlot,
  };
})();
