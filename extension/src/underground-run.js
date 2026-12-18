(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  function isUnder(f) {
    return f?.kind === 'underground';
  }

  function themeOf(f) {
    const N = PCWR.bridge.ns();
    const themes = N.CONFIG?.UNDERGROUND?.THEMES || [];
    const key = f?.theme || f?.under_theme || themes[0]?.key;
    return themes.find((t) => t.key === key) || themes[0] || null;
  }

  function prepareState(base, teamUids) {
    const state = JSON.parse(JSON.stringify(base));
    state.muted = true;
    state.road = null;
    if (!state.trainer || state.trainer.since != null || state.trainer.id != null) {
      // Match WASM default trainer_key ":" (no since/id)
      state.trainer = { name: state.trainer?.name || 'BOX' };
    }
    state.eventTeams = { ...(state.eventTeams || {}), underground: [...teamUids] };
    try {
      const cap = PCWR.bridge.ns().CONFIG?.MAX_LEVEL || 100;
      const want = new Set(teamUids || []);
      for (const m of state.mons || []) {
        if (!m || !want.has(m.uid)) continue;
        m.level = cap;
        m.xp = 0;
      }
    } catch {}
    if (state.adv) {
      const nodes = Array.isArray(state.adv.nodes) ? state.adv.nodes : [];
      state.adv = {
        ...state.adv,
        tower: null,
        event: null,
        zone: null,
        league: null,
        battle: null,
        pending: null,
        nodes,
        node: 0,
      };
    }
    return state;
  }

  function teamMons(state, teamUids) {
    return (teamUids || [])
      .map((uid) => (state.mons || []).find((m) => m.uid === uid))
      .filter(Boolean)
      .map((m) => {
        const copy = JSON.parse(JSON.stringify(m));
        delete copy.hp;
        delete copy.status;
        return copy;
      });
  }

  /**
   * Full underground expedition via game `Underground.simulate`.
   * runId must match WASM: `pcwr|under|<seed>`.
   *
   * Do NOT wrap in `Game.sandbox` — simulate nests its own sandbox and throws on re-entry.
   * Overlay trainer / regionDone / feats / badges onto live `G.S` so `Z()` (dex pool)
   * and `awayDice` salt match the prepared save (and WASM `trainer_key` / dex_max).
   */
  async function trialUnderRun(f, state, seed, teamUids) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const U = N.Underground;
    const theme = themeOf(f);
    if (!U?.simulate || !theme) {
      return { floor: 0, wipe: true, steps: 0, off: true };
    }
    const start = Math.max(1, +f.start || +f.under_start || 1);
    const runId = `pcwr|under|${seed}`;
    const mons = teamMons(state, teamUids);
    if (mons.length < (N.CONFIG?.UNDERGROUND?.TEAM || 3)) {
      return { floor: 0, wipe: true, steps: 0, err: '队伍不足' };
    }

    const S = G.S;
    const prev = S
      ? {
          trainer: S.trainer,
          adv: S.adv,
          feats: S.feats,
          badges: S.badges,
        }
      : null;
    try {
      if (S && state) {
        if (state.trainer) S.trainer = state.trainer;
        if (state.adv) S.adv = state.adv;
        if (state.feats) S.feats = state.feats;
        if (state.badges) S.badges = state.badges;
      }
      const res = await U.simulate(mons, theme, start, runId);
      return {
        floor: Math.max(0, +res?.floors || 0),
        wipe: !!res?.lost,
        steps: Math.max(0, +res?.steps || 0),
        lost: res?.lost || null,
      };
    } catch (err) {
      return { floor: 0, wipe: true, steps: 0, err: String(err?.message || err) };
    } finally {
      if (S && prev) {
        S.trainer = prev.trainer;
        S.adv = prev.adv;
        S.feats = prev.feats;
        S.badges = prev.badges;
      }
    }
  }

  /** Probe: whether the run reached `probeFloor`. */
  async function trialUnderFloor(f, state, seed, teamUids, probeFloor) {
    const r = await trialUnderRun(f, state, seed, teamUids);
    const probe = Math.max(1, +probeFloor || 1);
    const win = !r.off && !r.err && (r.floor || 0) >= probe;
    return {
      win,
      prog: win ? 1 : Math.min(1, (r.floor || 0) / probe),
      steps: r.steps || 0,
      floor: r.floor || 0,
      err: r.err,
      off: r.off,
    };
  }

  PCWR.undergroundRun = {
    isUnder,
    themeOf,
    prepareState,
    trialUnderRun,
    trialUnderFloor,
  };
})();
