(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const FINAL_RUNS = 60;
  const SCREEN = 12;
  const CONFIRM = 36;
  const CANDS = 80;
  const KEEP = 3;
  const ROUNDS = 8;
  const CAP_MS = 180000;
  const SWAP_BATCH = 160;
  const FASTER = 0.97;
  const WAY = new Set(['wild', 'trainer', 'static', 'heal', 'gym']);

  let job = null;

  /** Offline host skips setTimeout churn; extension keeps a UI breathe. */
  const yield0 = () =>
    PCWR.host?.offline
      ? Promise.resolve()
      : new Promise((r) => setTimeout(r, 0));

  function cloneState(value) {
    try {
      return structuredClone(value);
    } catch {
      return JSON.parse(JSON.stringify(value));
    }
  }

  /** Run seeds sequentially on this heap. Host mapTrials may call this on workers. */
  function runTrials(f, state, seeds, when = null) {
    const base = typeof state === 'string' ? JSON.parse(state) : state;
    return (seeds || []).map((seed) => {
      const r = trial(f, cloneState(base), seed, when);
      return { seed, ...r };
    });
  }

  function clipErr(e) {
    const msg = String(e?.message || e || 'step failed')
      .replace(/\s+/g, ' ')
      .trim();
    return msg.slice(0, 180);
  }

  function trialMeta(rs) {
    const list = rs || [];
    const bad = list.filter((r) => r && (r.err || r.empty || r.off));
    const first = bad.find((r) => r.error) || bad[0];
    const stepped = list.filter((r) => r && +r.steps > 0);
    const stepMean = stepped.length
      ? stepped.reduce((s, r) => s + (+r.steps || 0), 0) / stepped.length
      : 0;
    let error = '';
    if (first?.error) error = String(first.error);
    else if (first?.empty) error = '队伍为空';
    else if (first?.off) error = '战斗未开始';
    return {
      errN: bad.length,
      error,
      empty: bad.some((r) => r.empty),
      off: bad.some((r) => r.off),
      stepMean,
    };
  }

  /** Swap candidates: whole pool up to n, else value-tops union stat-tops capped at n. */
  function swapCands(pool, n, statOf) {
    const cap = Math.min(pool.length, n);
    if (!cap) return [];
    if (pool.length <= n) {
      return pool.map((p) => p.uid || p.mon?.uid).filter(Boolean);
    }
    return PCWR.chance
      .pickCandidates(pool, Math.ceil(n / 2), statOf)
      .slice(0, cap);
  }

  function isZone(f) {
    return f.kind === 'zone';
  }

  function isEliteLegend(f) {
    return f.kind === 'elite';
  }

  /** Tuesday Legendary Mega Raid (a.MegaRaid) — elite-like zone fight. */
  function isLegMega(f) {
    return f.kind === 'legmega';
  }

  /** Catchable legend zone, Elite legend, or Tuesday leg mega. */
  function isLegendArea(f) {
    return isZone(f) || isEliteLegend(f) || isLegMega(f);
  }

  function isEliteLeague(f) {
    return f.kind === 'league';
  }

  /** Elite fights use one-legendary / mega rules like elite leagues. */
  function isEliteRules(f) {
    return isEliteLeague(f) || isEliteLegend(f) || isLegMega(f);
  }

  function isWbCapture(f) {
    return f.kind === 'wb' && f.st?.phase === 'capture';
  }

  function isWbShield(f) {
    return f.kind === 'wb' && f.st?.phase === 'shield';
  }

  /** Weather-window MegaChapters (超级团体战). Not a.MegaRaid. */
  function isWeatherMega(f) {
    return f.kind === 'mega';
  }

  /** @deprecated Use isWeatherMega — name collided with game a.MegaRaid. */
  function isMegaRaid(f) {
    return isWeatherMega(f);
  }

  /** Elite-style static boss (elite legend or Tuesday leg mega). */
  function isEliteStyleBoss(f) {
    return isEliteLegend(f) || isLegMega(f);
  }

  /** Elite ✦ is fought as tier V vs shiny. */
  function eliteFightTier(f) {
    return f.tier === 6 ? 5 : f.tier;
  }

  function stage(f, adv, ch = null) {
    const N = PCWR.bridge.ns();
    const C = N.CONFIG;
    const LZ = N.LegendZones;
    const ST = N.STORY;

    // World boss capture = legend zone 493 (wb:!0, hp 3.9). Shield phase uses damage plan.
    if (isWbCapture(f) || isLegendArea(f)) {
      const z = LZ.get(isWbCapture(f) ? f.id || f.foe || 493 : f.id);
      if (!z) {
        if (!isWbCapture(f)) throw new Error('no zone');
        const id = f.foe || C.WORLDBOSS?.ID || 493;
        const level = C.MAX_LEVEL || 100;
        adv.zone = { id, foe: id, level, back: adv.chapter };
        adv.nodes = [
          {
            name: 'Arceus',
            type: 'static',
            id,
            level,
            zone: id,
            bg: 'mountain',
            ch: adv.chapter,
            chapterBoss: true,
          },
        ];
        return { from: 0, to: 0 };
      }
      const elite = isEliteStyleBoss(f) ? eliteFightTier(f) : null;
      const chroma = isEliteStyleBoss(f) && f.tier === 6 ? 1 : 0;
      const level = elite ? C.MAX_LEVEL || 100 : z.level;
      const J = C.LEGEND_ZONE;
      const at = {
        name: z.zone,
        bg: z.bg,
        fallback: z.fallback,
        scene: z.scene,
        sky: z.sky,
        habitat: z.habitat,
        ch: adv.chapter,
        ...('weather' in z ? { weather: z.weather } : {}),
      };
      adv.zone = {
        id: z.id,
        foe: f.foe || z.id,
        level,
        back: adv.chapter,
        ...(elite ? { elite } : {}),
        ...(chroma ? { chroma } : {}),
      };
      // Elite / WB capture: boss only. Catchable zones keep wild path.
      const way =
        !elite &&
        !isWbCapture(f) &&
        z.areas?.length &&
        J
          ? Array.from({ length: J.WILD || 4 }, () => ({
              ...at,
              type: 'wild',
              way: true,
              dexCh: ST.firstChapterOf(z.region),
              dex: [1, z.dex[1]],
              areas: z.areas,
              lv: [z.level - J.WILD_LV[0], z.level - J.WILD_LV[1]],
            }))
          : [];
      adv.nodes = [
        ...way,
        {
          ...at,
          type: 'static',
          id: f.foe || z.id,
          level,
          zone: z.id,
          ...(elite ? { elite } : {}),
          ...(chroma ? { chroma, shiny: true } : {}),
          ...(z.mega ? { where: N.MegaRaid?.PLACE } : {}),
        },
      ];
      return { from: 0, to: adv.nodes.length - 1 };
    }

    if (isEliteLeague(f)) {
      // Elite league: each member at max level, with Pokémon Center heals between.
      const nodes = [];
      const chapters = ST.chaptersOf?.(f.reg) || [];
      for (const c of chapters) {
        if (!ST.CHAPTERS[c]?.league) continue;
        const steps = ST.CHAPTERS[c].steps || [];
        const heal = steps.find((s) => s.kind === 'heal');
        let g = steps.find((s) => s.kind === 'gym');
        if (!g) continue;
        try {
          if (g.atNight && N.DAYTIME?.phase?.().key === 'night') g = { ...g, ...g.atNight };
        } catch {}
        const at = { name: g.name, bg: g.bg, fallback: g.fallback, scene: g.scene, ch: c };
        if (heal) {
          nodes.push({
            ...at,
            name: heal.name,
            type: 'heal',
            bg: 'pokecenter',
            fallback: heal.bg,
          });
        }
        const power =
          (g.power || 1) * (C.ELITE?.LEAGUE?.POWER?.[f.tier] ?? 1);
        nodes.push({
          ...at,
          type: 'gym',
          gym: { ...g, badge: null, keep: false, power },
          leagueElite: f.tier,
          team: (g.team || []).map(([id]) => [id, C.MAX_LEVEL]),
        });
      }
      adv.league = { reg: f.reg, tier: f.tier, back: adv.chapter, tries: 1 };
      adv.nodes = nodes;
      return { from: 0, to: Math.max(0, nodes.length - 1) };
    }

    // Story gym / league member: build one chapter of the path.
    adv.chapter = ch;
    N.Adventure.buildChapter(ch);
    let nodes = adv.nodes
      .filter((n) => WAY.has(n.type))
      .map((n) => {
        const x = { ...n };
        delete x.roamer;
        delete x.reward;
        return x;
      });
    if (ch === f.ch) {
      if (f.routeGrind) {
        const hasBattle = nodes.some(
          (n) =>
            n.type === 'wild' ||
            n.type === 'trainer' ||
            n.type === 'static' ||
            n.type === 'gym',
        );
        if (!hasBattle) throw new Error('no route');
      } else {
        const boss = nodes.findIndex((n) => n.chapterBoss);
        const to = f.gym
          ? nodes.findIndex((n) => n.type === 'gym')
          : boss >= 0
            ? boss
            : nodes.findLastIndex(
                (n) => n.type === 'trainer' || n.type === 'static',
              );
        if (to < 0) throw new Error('no gym');
        nodes = nodes.slice(0, to + 1);
      }
    }
    adv.nodes = nodes;
    return { from: 0, to: nodes.length - 1 };
  }

  function wayChapters(f) {
    return Array.from({ length: f.ch - f.from + 1 }, (_, i) => f.from + i);
  }

  function whenOpen(f) {
    if (isWeatherMega(f) || isLegMega(f)) return null;
    if (!isLegendArea(f)) return null;
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const LZ = N.LegendZones;
    if (!LZ.shut(f.id)) return null;
    const HOUR = 3600000;
    const t0 = G.now();
    try {
      for (let h = 1; h <= 24 * 32; h++) {
        G.setClock(t0 + h * HOUR);
        if (!LZ.shut(f.id)) return t0 + h * HOUR;
      }
    } finally {
      G.setClock(null);
    }
    return NaN;
  }

  /**
   * Run one fight against the current sandboxed G.S.
   * Must be called inside Game.sandbox (game refuses nested sandboxes).
   */
  function trialMegaInSandbox(f, seed, when = null) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const A = N.Adventure;
    let r = { win: false, prog: 0 };
    let steps = 0;
    G.setDice(G.awayDice(`pcwr|${f.key}|${seed}`));
    if (when != null) G.setClock(when);
    try {
      const S = G.S;
      const adv = A.ensure();
      const team = [...S.team];
      Object.assign(adv, {
        event: null,
        tower: null,
        league: null,
        zone: null,
        battle: null,
        pending: null,
      });
      if (f.reg) G.enterRegion(f.reg);
      Object.assign(S, { team, road: null });
      // Super raid: Adventure.startZone + current S.team of 6 (lib/fight-kind.mjs).
      if (!A.startZone(f.id)) {
        return { win: false, prog: 0, off: true, error: 'startZone 未开始' };
      }
      const nodes = adv.nodes;
      for (let i = 0; i < 20000; i++) {
        const b = adv.battle;
        if (b) {
          b.rate = 0;
          for (const e of b.enemies || []) e.nocatch = true;
        }
        let ev = [];
        try {
          ev = A.step() || [];
        } catch (e) {
          return { win: false, prog: 0, steps, err: true, error: clipErr(e) };
        }
        steps++;
        const has = (t) => ev.some((e) => e?.type === t);
        if (
          has('victory') ||
          ev.some((e) => e?.type === 'fled' && (e.calm || e.spirit))
        ) {
          return { win: true, prog: 1, steps };
        }
        if (
          has('defeat') ||
          has('fled') ||
          has('megaRaidGone') ||
          adv.nodes !== nodes
        ) {
          const foes = b?.enemies || [];
          const all = foes.reduce((s, e) => s + (+G.maxHp(e) || 0), 0);
          const left = foes.reduce((s, e) => s + Math.max(0, +e.hp || 0), 0);
          return {
            win: false,
            prog: all ? Math.min(1, Math.max(0, 1 - left / all)) : 0,
            steps,
          };
        }
      }
    } finally {
      G.setDice(null);
      if (when != null) G.setClock(null);
    }
    return r;
  }

  function trialInSandbox(f, seed, when = null) {
    if (isWeatherMega(f)) return trialMegaInSandbox(f, seed, when);
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const A = N.Adventure;
    let r = { win: false, prog: 0 };
    let steps = 0;
    G.setDice(G.awayDice(`pcwr|${f.key}|${seed}`));
    if (when != null) G.setClock(when);
    try {
      const S = G.S;
      const adv = A.ensure();
      const team = [...S.team];
      Object.assign(adv, {
        event: null,
        tower: null,
        league: null,
        zone: null,
        battle: null,
        pending: null,
      });
      G.enterRegion(f.reg);
      // League / zone / elite keep their event team key; clearing it makes
      // activeTeam() empty on some builds and every trial ends 0%.
      Object.assign(S, {
        team,
        road: null,
        eventTeams: f.team ? { [f.team]: [...team] } : {},
      });
      // Elite rewards only fire for unbeaten tiers. Regular elite: mark all
      // beaten. Legendary Mega Raid (v0.6.245+): ends a fight whose step it is
      // not at — mark capture done, prior tiers beaten, every reward got
      // (matches upstream btTrial mraid branch).
      if (isEliteStyleBoss(f)) {
        const id = f.id;
        const LZ = N.LegendZones;
        const rec = S.elite?.[id];
        const tiers = N.CONFIG?.ELITE?.TIERS || [];
        if (isLegMega(f) && f.tier !== 6) {
          const fight = eliteFightTier(f);
          (S.elite ||= {})[id] = {
            ...rec,
            mc: { ...rec?.mc, caught: rec?.mc?.caught || 1 },
            r: { t: Math.max(0, fight - 1), ats: {} },
            got: Object.fromEntries(
              tiers.map((x) => [x, LZ?.eliteReward?.(x, id)]),
            ),
          };
        } else {
          (S.elite ||= {})[id] = {
            ...rec,
            r: { t: Math.max(5, ...tiers), ats: {} },
          };
        }
      }
      const legs = f.kind === 'gym' ? wayChapters(f) : [null];
      for (const [k, ch] of legs.entries()) {
        const span = stage(f, adv, ch);
        let nodes = adv.nodes;
        let to = span.to;
        const from = span.from;
        const last = k === legs.length - 1;
        adv.node = from;
        G.healTeam();
        if (adv.league) {
          let active = [];
          try {
            active = [...(G.activeTeam() || [])];
          } catch {}
          if (!active.length) active = [...(S.team || [])].filter((u) => G.getMon(u));
          adv.league.team = active;
          if (!active.length) {
            return { win: false, prog: 0, steps, empty: true, error: '队伍为空' };
          }
        }
        for (let i = 0; last || adv.node <= to; i++) {
          if (i >= 20000) return r;
          const b = adv.battle;
          if (
            b &&
            (isLegendArea(f) || isWbCapture(f)
              ? adv.node === to
              : f.kind === 'gym' && (b.kind === 'wild' || b.kind === 'static'))
          ) {
            b.rate = 0;
          }
          const at = adv.node;
          let ev = [];
          try {
            ev = A.step() || [];
          } catch (e) {
            return { win: false, prog: 0, steps, err: true, error: clipErr(e) };
          }
          const has = (t) => ev.some((e) => e?.type === t);
          steps++;
          if (
            last &&
            at === to &&
            (has('victory') ||
              ev.some((e) => e?.type === 'fled' && (e.calm || e.spirit)) ||
              (f.routeGrind && !has('defeat')))
          ) {
            return { win: true, prog: 1, steps };
          }
          // League mid-run may replace the nodes array after a gym; stay on the
          // same league as long as the index is still in range.
          if (
            isEliteLeague(f) &&
            adv.league &&
            adv.nodes !== nodes &&
            !has('defeat') &&
            Array.isArray(adv.nodes) &&
            adv.node < adv.nodes.length
          ) {
            nodes = adv.nodes;
            to = nodes.length - 1;
            continue;
          }
          if (
            has('defeat') ||
            (last && at === to && has('fled')) ||
            adv.nodes !== nodes ||
            adv.node > to + (last ? 0 : 1)
          ) {
            if (f.routeGrind && last && !has('defeat') && !has('fled')) {
              return { win: true, prog: 1, steps };
            }
            const foes = b?.enemies || [];
            const all = foes.reduce((s, e) => s + (+G.maxHp(e) || 0), 0);
            const left = foes.reduce((s, e) => s + Math.max(0, +e.hp || 0), 0);
            return {
              win: false,
              prog: Math.min(
                1,
                Math.max(
                  0,
                  (k +
                    (at - from + (all ? 1 - left / all : 0)) /
                      (to - from + 1)) /
                    legs.length,
                ),
              ),
              steps,
            };
          }
        }
      }
    } finally {
      G.setDice(null);
      if (when != null) G.setClock(null);
    }
    return r;
  }

  function trial(f, state, seed, when = null) {
    let r = { win: false, prog: 0 };
    try {
      PCWR.bridge.ns().Game.sandbox(state, () => {
        r = trialInSandbox(f, seed, when);
      });
    } catch (e) {
      r = { win: false, prog: 0, steps: 0, err: true, error: clipErr(e) };
    }
    return r;
  }

  function foesOf(f) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const C = N.CONFIG;
    if (f.kind === 'candy') {
      try {
        return PCWR.candyRun?.candyFoes?.(f) || [];
      } catch {
        return [];
      }
    }
    if (f.kind === 'raid') {
      return [
        {
          id: f.form ?? f.boss,
          level: C.RAID?.LEVEL || 100,
          boss: true,
        },
      ];
    }
    if (isWeatherMega(f)) {
      let id = f.foe;
      let level = C.MAX_LEVEL || 100;
      let shiny = !!f.shiny;
      try {
        const m = N.MegaChapters?.foe?.(f.mch);
        if (m?.id) {
          id = m.id;
          if (m.level) level = m.level;
          if (m.shiny) shiny = true;
        }
      } catch {}
      return [{ id, level, boss: true, shiny }];
    }
    if (isWbCapture(f) || f.kind === 'wb') {
      const z = N.LegendZones.get(f.id || f.foe || 493);
      return [
        {
          id: f.foe || z?.id || C.WORLDBOSS?.ID || 493,
          level: z?.level || C.MAX_LEVEL || 100,
          boss: true,
        },
      ];
    }
    if (isLegendArea(f)) {
      const z = N.LegendZones.get(f.id);
      const e = isEliteStyleBoss(f) ? eliteFightTier(f) : 0;
      return [
        {
          id: f.foe,
          level: e ? C.MAX_LEVEL || 100 : z?.level || C.MAX_LEVEL,
          boss: true,
          ...(e ? { rank: e, elite: e } : {}),
          ...(isEliteStyleBoss(f) && f.tier === 6 ? { shiny: true } : {}),
        },
      ];
    }
    const seen = new Map();
    const chapters = f.kind === 'gym' ? wayChapters(f) : [null];
    G.sandbox(JSON.parse(JSON.stringify(G.S)), () => {
      const adv = N.Adventure.ensure();
      for (const ch of chapters) {
        const span = stage(f, adv, ch);
        for (const n of adv.nodes.slice(span.from, span.to + 1)) {
          for (const [id, level] of n.team ||
            n.gym?.team ||
            (n.type === 'static' ? [[n.id, n.level]] : (n.pool || []).map((p) => [p.id, p.max]))) {
            if (id && !seen.has(id)) {
              seen.set(id, { id, level: level || C.MAX_LEVEL, boss: false });
            }
          }
        }
      }
    });
    return [...seen.values()];
  }

  function parts(mon, foes) {
    const A = PCWR.bridge.ns().Adventure;
    try {
      if (foes.length === 1) return A.counterParts(mon, foes[0]);
      const value =
        foes.reduce((s, x) => s + (+A.counterParts(mon, x).value || 0), 0) /
        Math.max(1, foes.length);
      return { value };
    } catch {
      return {};
    }
  }

  function battleCapLevel() {
    try {
      return PCWR.bridge.ns().CONFIG?.MAX_LEVEL || 100;
    } catch {
      return 100;
    }
  }

  /**
   * Mons for a sandbox fight. Win-rate / 阵容 / 目标 default to MAX_LEVEL (100);
   * UI still shows real box levels via describeUids. Pass atCap:false for练级.
   */
  function teamMons(base, mons, team, opts = {}) {
    const atCap = opts.atCap !== false;
    const cap = battleCapLevel();
    const megas = PCWR.bridge.ns().Mega?.byMega || {};
    return [
      ...team
        .map((u) => mons.get(u))
        .filter(Boolean)
        .map((src) => {
          const m = { ...src };
          delete m.hp;
          delete m.status;
          // Hypos must not carry an empty moves[] from older makeMon copies.
          if (m.hypo) delete m.moves;
          if (atCap) {
            m.level = cap;
            m.xp = 0;
            if (Array.isArray(m.moves) && m.moves.length === 0) delete m.moves;
          }
          return m;
        }),
      ...(base.mons || []).filter((m) => m && megas[m.id] && !team.includes(m.uid)),
    ];
  }

  function makePlayer(f, currentJob, base, when, opts = {}) {
    const { chance } = PCWR;
    const atCap = opts.atCap !== false;
    const mons = new Map(
      [...(base.mons || [])].filter(Boolean).map((m) => [m.uid, m]),
    );
    const runs = new Map();
    let slice = Date.now();

    const at = async (team, seeds) => {
      const key = team.join();
      const rs = runs.get(key) || runs.set(key, []).get(key);
      const missing = seeds.filter((i) => rs[i] == null);
      if (!missing.length) return seeds.map((i) => rs[i]);
      if (currentJob.stop) throw new Error('stopped');
      const stateObj = {
        ...base,
        mons: teamMons(base, mons, team, { atCap }),
        team,
        road: null,
        muted: true,
        eventTeams: f.team ? { [f.team]: [...team] } : {},
      };
      // Host fans seeds to other Chromium heaps; never evaluate back on this page.
      // Weather megas need WEATHER.force; world-boss capture needs
      // WorldBoss.useSource; Tuesday legmega needs MegaRaid.force + Clock.now.
      // Those hooks live on the page that loaded the scenario, so those
      // trials stay on this heap (workers otherwise report false 0%).
      const shardOk = !isWeatherMega(f) && !isWbCapture(f) && !isLegMega(f);
      if (
        typeof PCWR.host?.mapTrials === 'function' &&
        missing.length > 1 &&
        shardOk
      ) {
        const rows = await PCWR.host.mapTrials({
          fight: JSON.parse(JSON.stringify(f)),
          state: JSON.stringify(stateObj),
          seeds: missing,
          when,
        });
        if (currentJob.stop) throw new Error('stopped');
        for (const row of rows || []) {
          const seed = row.seed;
          const { seed: _s, ...result } = row;
          rs[seed] = result;
          currentJob.runs++;
        }
        for (const i of missing) {
          if (rs[i] == null) {
            throw new Error(`并行试跑缺少种子 ${i}`);
          }
        }
        return seeds.map((i) => rs[i]);
      }
      for (const i of missing) {
        if (currentJob.stop) throw new Error('stopped');
        rs[i] = trial(f, cloneState(stateObj), i, when);
        currentJob.runs++;
        if (Date.now() - slice > 30) {
          await yield0();
          slice = Date.now();
        }
      }
      return seeds.map((i) => rs[i]);
    };

    const play = (team, from, n) => at(team, chance.seq(from, n));
    play.at = at;
    play.final = async (team, nf) => {
      const rs = await play(team, 1000, nf);
      const wins = chance.countWins(rs);
      return {
        uids: team,
        wins,
        n: nf,
        prog: chance.avgProg(rs),
        steps: chance.avgWonSteps(rs),
        pct: chance.pct(wins, nf),
        ...trialMeta(rs),
      };
    };
    const score = async (team, from, n) => {
      const rs = await play(team, from, n);
      return {
        s: rs.reduce((s, r) => s + (r.win ? 1 : r.prog / 2), 0) / n,
        steps: chance.avgWonSteps(rs),
      };
    };
    return { play, score, final: play.final };
  }

  /**
   * @param {{ includeAway?: boolean }} [opts]
   * includeAway: also daycare / Underground / trade (召回或等探险回来后可上场).
   */
  async function buildPool(f, foes, currentJob, opts = {}) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const includeAway = !!opts.includeAway;
    const kindOf = (p) => {
      try {
        if (isEliteRules(f) && G.speciesOf) return G.speciesOf(p.mon);
        return G.beingOf(p.mon);
      } catch {
        return p.mon.id;
      }
    };
    const list = includeAway
      ? PCWR.team.allOwnedMons()
      : PCWR.team.allBoxMons({ availableOnly: true });
    const raw = [];
    let slice = Date.now();
    for (const m of list) {
      if (currentJob.stop) throw new Error('stopped');
      if (!m || !PCWR.team.canFight(f, m)) continue;
      if (!includeAway && !PCWR.team.isAvailable(m)) continue;
      const p = parts(m, foes);
      raw.push({
        mon: m,
        uid: m.uid,
        value: +p.value || 0,
        out: !PCWR.team.isAvailable(m),
      });
      if (Date.now() - slice > 30) {
        await yield0();
        slice = Date.now();
      }
    }
    // One row per build (kind + rank + shiny + taste). Away copies stay separate.
    const keyOf = (p) => {
      try {
        const k = kindOf(p);
        const spec = PCWR.team.specimenKey(p.mon, k);
        if (!spec) return p.uid;
        return includeAway ? `${spec}|${p.out ? 'out' : 'home'}` : spec;
      } catch {
        return p.uid;
      }
    };
    raw.sort((a, b) => b.value - a.value);
    const keep = new Map();
    for (const p of raw) {
      const key = keyOf(p) || p.uid;
      if (!keep.has(key)) keep.set(key, p);
    }
    return [...keep.values()].sort((a, b) => b.value - a.value);
  }

  /** Clone save and inject away mons so sandbox getMon / fits work. */
  function baseWithPool(pool) {
    const G = PCWR.bridge.ns().Game;
    const base = JSON.parse(JSON.stringify(G.S));
    base.mons = base.mons || [];
    for (const p of pool) {
      if (!p?.mon) continue;
      if (!base.mons.some((m) => m && m.uid === p.uid)) base.mons.push(p.mon);
    }
    return base;
  }

  function fitsInBase(f, uids, base) {
    let ok = false;
    try {
      PCWR.bridge.ns().Game.sandbox({ ...base, muted: true, road: null }, () => {
        ok = PCWR.team.fits(f, uids);
      });
    } catch {
      ok = false;
    }
    return ok;
  }

  function fillTeamInBase(f, uids, pool, base) {
    const size = PCWR.team.teamSize(f);
    const out = [...uids];
    for (const p of pool) {
      if (out.length >= size) break;
      if (out.includes(p.uid)) continue;
      const next = [...out, p.uid];
      if (fitsInBase(f, next, base) && PCWR.team.canFight(f, p.mon)) out.push(p.uid);
    }
    return out.slice(0, size);
  }

  function annotateAway(team) {
    if (!team?.uids) return team;
    const marks = {};
    let awayN = 0;
    for (const u of team.uids) {
      const w = PCWR.team.awayWhere(u);
      if (w) {
        marks[u] = w;
        awayN++;
      }
    }
    return { ...team, awayMarks: marks, awayN };
  }

  function statsMap(pool, f) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const S = G.S;
    const C = N.CONFIG;
    const adv = { ...S.adv, zone: null, league: null, event: null, tower: null };
    if (isLegendArea(f)) {
      const z = N.LegendZones.get(f.id);
      const e = isEliteStyleBoss(f) ? eliteFightTier(f) : 0;
      adv.zone = {
        id: f.id,
        foe: f.foe,
        level: e ? C.MAX_LEVEL || 100 : z?.level,
        ...(e ? { elite: e } : {}),
        ...(isEliteStyleBoss(f) && f.tier === 6 ? { chroma: 1 } : {}),
      };
    } else if (isWbCapture(f)) {
      const z = N.LegendZones.get(f.id || f.foe || 493);
      adv.zone = {
        id: z?.id || f.foe || 493,
        foe: f.foe || z?.id || 493,
        level: z?.level || C.MAX_LEVEL || 100,
      };
    } else if (isEliteLeague(f)) {
      adv.league = { reg: f.reg, tier: f.tier };
    }
    const stat = new Map();
    try {
      G.sandbox({ ...S, adv }, () => {
        for (const p of pool) {
          let v = 0;
          try {
            // Battle stats (lvl + fightRank). Cards use statsOf(mon, true) / cardStats.
            const s = G.statsOf(p.mon);
            v = s.hp + s.atk + s.def + s.spa + s.spd + s.spe;
          } catch {}
          stat.set(p.mon.uid, v || 0);
        }
      });
    } catch {}
    return stat;
  }

  function fillTeam(f, uids, pool) {
    const size = PCWR.team.teamSize(f);
    const out = [...uids];
    for (const p of pool) {
      if (out.length >= size) break;
      if (out.includes(p.uid)) continue;
      const next = [...out, p.uid];
      if (PCWR.team.fits(f, next) && PCWR.team.canFight(f, p.mon)) out.push(p.uid);
    }
    return out.slice(0, size);
  }

  function raidTrial(f, state, seed) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const A = N.Adventure;
    let r = null;
    G.sandbox(state, () => {
      G.setDice(G.awayDice(`pcwr|${f.key}|${seed}`));
      try {
        const S = G.S;
        const adv = A.ensure();
        Object.assign(adv, {
          event: null,
          tower: null,
          league: null,
          zone: null,
          battle: null,
          pending: null,
        });
        if (S.raids?.pity) delete S.raids.pity[f.reg];
        if (!A.startRaid(f.reg)) return;
        const nodes = adv.nodes;
        r = { win: false, prog: 0, turns: 0 };
        for (let i = 0; i < 5000; i++) {
          for (const n of adv.nodes || []) {
            if (n?.raid) Object.assign(n, { rate: 0, nocatch: true });
          }
          if (adv.battle) {
            adv.battle.rate = 0;
            for (const e of adv.battle.enemies || []) e.nocatch = true;
          }
          const b = adv.battle;
          const ev = A.step() || [];
          const has = (t) => ev.some((e) => e?.type === t);
          if (has('victory') || ev.some((e) => e?.type === 'fled' && e.calm)) {
            r = { win: true, prog: 1, turns: +b?.turn || 0 };
            return;
          }
          if (
            has('defeat') ||
            has('fled') ||
            has('raidOver') ||
            has('raidDone') ||
            adv.nodes !== nodes
          ) {
            const foes = b?.enemies || [];
            const all = foes.reduce((s, e) => s + (+G.maxHp(e) || 0), 0);
            const left = foes.reduce((s, e) => s + Math.max(0, +e.hp || 0), 0);
            r = {
              win: false,
              prog: all ? Math.min(1, Math.max(0, 1 - left / all)) : 0,
              turns: 0,
            };
            return;
          }
        }
      } finally {
        G.setDice(null);
      }
    });
    return r;
  }

  async function raidEvaluate(f, opts = {}) {
    const { chance } = PCWR;
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const C = N.CONFIG.RAID;
    if (!f.ready || !f.drawn || f.done) {
      return { off: true, at: Date.now() };
    }
    const currentJob = {
      stop: false,
      runs: 0,
      total: FINAL_RUNS * 2,
      key: f.key,
    };
    job = currentJob;
    const onProgress = opts.onProgress || (() => {});
    const tick = () =>
      onProgress({
        runs: currentJob.runs,
        total: currentJob.total,
        pct: currentJob.total
          ? Math.min(99, Math.round((100 * currentJob.runs) / currentJob.total))
          : 0,
      });

    try {
      const mineN = C?.MINE || 2;
      const allyN = C?.ALLIES || 2;
      const foes = foesOf(f);
      const offers = f.offers || [];
      const homePool = await buildPool(f, foes, currentJob, { includeAway: false });
      if (homePool.length < mineN || offers.length < allyN) {
        return { none: true, at: Date.now() };
      }

      const ov = new Map(
        offers.map((o) => [
          o.key,
          o.mons.reduce((s, m) => {
            try {
              return s + (+N.Adventure.counterParts(m, foes[0]).value || 0);
            } catch {
              return s;
            }
          }, 0),
        ]),
      );
      const ranked = [...offers]
        .sort(
          (a, b) =>
            ov.get(b.key) - ov.get(a.key) || (b.friend ? 1 : 0) - (a.friend ? 1 : 0),
        )
        .map((o) => o.key);

      const makeRaidPlay = (pool) => {
        const base = baseWithPool(pool);
        const mons = new Map(
          [...(base.mons || [])].filter(Boolean).map((m) => [m.uid, m]),
        );
        const runs = new Map();
        let slice = Date.now();
        const play = async (t, from, n) => {
          const key = `${t.mine.join()}|${t.allies.join()}`;
          const rs = runs.get(key) || runs.set(key, []).get(key);
          let state = null;
          for (let i = from; i < from + n; i++) {
            if (rs[i]) continue;
            if (currentJob.stop) throw new Error('stopped');
            state ||= JSON.stringify({
              ...base,
              mons: teamMons(base, mons, t.mine, { atCap: true }),
              team: [...t.mine],
              road: null,
              muted: true,
              eventTeams: { [f.team]: [...t.mine] },
              raids: {
                ...base.raids,
                pick: { ...base.raids?.pick, [f.reg]: [...t.allies] },
              },
            });
            rs[i] = raidTrial(f, JSON.parse(state), i);
            if (!rs[i]) throw new Error('raid would not start');
            currentJob.runs++;
            if (Date.now() - slice > 30) {
              await yield0();
              slice = Date.now();
            }
          }
          return rs.slice(from, from + n);
        };
        const final = async (t) => {
          const rs = await play(t, 1000, FINAL_RUNS);
          const won = rs.filter((r) => r.win);
          return annotateAway({
            uids: t.mine,
            allies: t.allies,
            wins: won.length,
            n: FINAL_RUNS,
            prog: chance.avgProg(rs),
            turns: won.length
              ? won.reduce((s, r) => s + r.turns, 0) / won.length
              : 0,
            pct: chance.pct(won.length, FINAL_RUNS),
            held: t.mine,
          });
        };
        const fillMine = (start) => {
          const team = [];
          for (const u of [...start, ...pool.map((p) => p.uid)]) {
            if (team.length >= mineN) break;
            if (!team.includes(u) && fitsInBase(f, [...team, u], base)) team.push(u);
          }
          return team;
        };
        return { base, final, fillMine };
      };

      const fillAllies = (start) =>
        [...new Set([...start, ...ranked])].slice(0, allyN);
      const home = makeRaidPlay(homePool);
      const held = PCWR.team.heldUids(f).filter((u) =>
        homePool.some((p) => p.uid === u),
      );
      const picked = [...new Set(G.S.raids?.pick?.[f.reg] || [])].filter((k) =>
        ov.has(k),
      );
      const cur =
        held.length === mineN && picked.length === allyN
          ? { mine: held, allies: picked }
          : null;

      const tickL = (label) =>
        onProgress({
          runs: currentJob.runs,
          total: currentJob.total,
          pct: currentJob.total
            ? Math.min(99, Math.round((100 * currentJob.runs) / currentJob.total))
            : 0,
          label,
        });

      if (opts.currentOnly) {
        if (!cur) return { empty: true, at: Date.now() };
        currentJob.total = FINAL_RUNS;
        const now = await home.final(cur);
        tickL('当前');
        return { now, best: now, available: now, same: true, at: Date.now(), mode: 'raid' };
      }

      const bestAllies = fillAllies([]);
      currentJob.total = FINAL_RUNS * 4;
      tickL('当前');
      const now = cur ? await home.final(cur) : null;
      tickL('可用最优');
      const availMine = home.fillMine([]);
      if (availMine.length < mineN || bestAllies.length < allyN) {
        return { none: true, at: Date.now() };
      }
      let available = await home.final({ mine: availMine, allies: bestAllies });
      tickL('已有最优');
      const ownedPool = await buildPool(f, foes, currentJob, { includeAway: true });
      const ownedPlay = makeRaidPlay(ownedPool);
      const ownedMine = ownedPlay.fillMine([]);
      let owned =
        ownedMine.length >= mineN
          ? await ownedPlay.final({ mine: ownedMine, allies: bestAllies })
          : available;

      const better = (a, b) =>
        a &&
        b &&
        (a.wins > b.wins ||
          (a.wins && a.wins === b.wins && a.turns < b.turns * FASTER) ||
          (!a.wins && !b.wins && a.prog > b.prog));
      if (now && !better(available, now)) available = now;
      if (!better(owned, available)) owned = { ...available };

      const sameAvail =
        now &&
        available.uids.every((u, i) => u === now.uids[i]) &&
        available.allies.every((a, i) => a === now.allies[i]);
      const ownedDiffers =
        owned.uids.length !== available.uids.length ||
        owned.uids.some((u, i) => u !== available.uids[i]);
      const who = Object.fromEntries(
        [
          ...new Set([
            ...(now?.allies || []),
            ...available.allies,
            ...owned.allies,
          ]),
        ].map((k) => [k, offers.find((o) => o.key === k)]),
      );
      return {
        now,
        available,
        owned,
        best: available,
        same: !!sameAvail,
        sameAvail: !!sameAvail,
        ownedDiffers,
        dual: true,
        allies: who,
        at: Date.now(),
        mode: 'raid',
      };
    } finally {
      if (job === currentJob) job = null;
    }
  }

  function wbEvaluate(f, opts = {}) {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const WB = N.WorldBoss;
    const C = N.CONFIG.WORLDBOSS;
    const S = G.S;
    // Capture phase uses battle Monte Carlo via search(); shield needs remaining hits.
    if (!isWbShield(f) || !f.left) {
      return { off: true, at: Date.now() };
    }
    const boost = f.st.boost || 1;
    const used = new Set(f.used || []);
    const planFrom = (box) => {
      const pw = new Map(box.map((m) => [m.uid, +WB.power(m) || 0]));
      const sorted = [...box].sort((a, b) => pw.get(b.uid) - pw.get(a.uid));
      const dmg = (t) => (t.length ? WB.plan(t, boost, 0.5).dmg : 0);
      const ok = (t) =>
        t.every((m, i) =>
          t
            .slice(0, i)
            .every(
              (x) => G.beingOf(x) !== G.beingOf(m) && !G.teamApart(m, x),
            ),
        );
      const gamePick = (skip) => {
        const beings = new Set();
        const team = [];
        for (const m of sorted) {
          if (team.length >= (C.TEAM || 6)) break;
          const b = G.beingOf(m);
          if (skip.has(m.uid) || beings.has(b) || team.some((x) => G.teamApart(m, x)))
            continue;
          beings.add(b);
          team.push(m);
        }
        return team;
      };
      const game = [];
      const taken = new Set();
      for (let k = 0; k < f.left; k++) {
        const t = gamePick(taken);
        if (!t.length) break;
        t.forEach((m) => taken.add(m.uid));
        game.push(t);
      }
      if (!game.length) return null;
      const plan = game.map((t) => [...t]);
      if (!opts.currentOnly) {
        for (let pass = 0; pass < 50; pass++) {
          let moved = false;
          for (let i = 0; i < plan.length; i++) {
            for (let j = i + 1; j < plan.length; j++) {
              for (let a = 0; a < plan[i].length; a++) {
                for (let b = 0; b < plan[j].length; b++) {
                  const ti = plan[i].map((m, x) => (x === a ? plan[j][b] : m));
                  const tj = plan[j].map((m, x) => (x === b ? plan[i][a] : m));
                  if (
                    ok(ti) &&
                    ok(tj) &&
                    dmg(ti) + dmg(tj) > dmg(plan[i]) + dmg(plan[j])
                  ) {
                    plan[i] = ti;
                    plan[j] = tj;
                    moved = true;
                  }
                }
              }
            }
          }
          if (!moved) break;
        }
        plan.sort((a, b) => dmg(b) - dmg(a));
      }
      return { plan, dmg, game };
    };

    const homeBox = (S.mons || []).filter(
      (m) => m && !used.has(m.uid) && PCWR.team.isAvailable(m),
    );
    const ownedBox = PCWR.team
      .allOwnedMons()
      .filter((m) => m && !used.has(m.uid));
    const home = planFrom(homeBox);
    if (!home) return { none: true, at: Date.now() };
    const ownedPlan = planFrom(ownedBox) || home;

    const held = (S.eventTeams?.wb || []).map((u) => G.getMon(u)).filter(Boolean);
    const keeps =
      S.wb?.pick === `${f.st.n}:${f.st.day}` &&
      held.length > 0 &&
      !held.some((m) => used.has(m.uid));
    const row = (t, dmgFn) =>
      annotateAway({
        uids: t.map((m) => m.uid),
        held: t.map((m) => m.uid),
        dmg: Math.round(dmgFn(t)),
        lo: Math.round(WB.plan(t, boost, 0).dmg),
        hi: Math.round(WB.plan(t, boost, 1).dmg),
        secs: Math.round(WB.duration(t)),
        pct: null,
        wins: null,
        n: null,
        mode: 'wb',
      });
    const nowTeam = keeps ? held : home.game[0];
    const now = { ...row(nowTeam, home.dmg), game: !keeps };
    const available = row(home.plan[0], home.dmg);
    const owned = row(ownedPlan.plan[0], ownedPlan.dmg);
    const sameAvail =
      now.uids.length === available.uids.length &&
      now.uids.every((u, i) => u === available.uids[i]);
    const ownedDiffers =
      owned.uids.length !== available.uids.length ||
      owned.uids.some((u, i) => u !== available.uids[i]);
    return {
      now,
      available,
      owned,
      best: available,
      same: sameAvail,
      sameAvail,
      ownedDiffers,
      dual: true,
      later: home.plan.slice(1).map((t) => row(t, home.dmg)),
      total: Math.round(home.plan.reduce((s, t) => s + home.dmg(t), 0)),
      at: Date.now(),
      mode: 'wb',
    };
  }

  async function findBestFromPool(f, currentJob, tick, when, pool, seedUids) {
    const { chance } = PCWR;
    const G = PCWR.bridge.ns().Game;
    if (!pool.length) return null;
    const base = baseWithPool(pool);
    const player = makePlayer(f, currentJob, base, when);
    const fill = (start) => fillTeamInBase(f, start, pool, base);
    const fits = (t) => fitsInBase(f, t, base);
    const full = fill(seedUids || []);
    const stat = statsMap(pool, f);
    const cands = swapCands(pool, CANDS, (p) => stat.get(p.uid) || 0);

    let opt = [];
    try {
      const legendCap = isEliteRules(f)
        ? PCWR.bridge.ns().CONFIG?.ELITE?.LEGENDS ?? 1
        : Infinity;
      opt =
        PCWR.bridge.ns().Adventure.counterTeam(
          pool.map((p) => ({
            uid: p.uid,
            value: p.value,
            legend: !!G.isLegend?.(p.mon.id),
          })),
          PCWR.team.teamSize(f),
          legendCap,
        ) || [];
    } catch {}

    const starts = [
      full.length ? full : null,
      opt.length ? opt : null,
      fill([]),
      pool.slice(0, 1).map((p) => p.uid),
    ].filter((t) => t && t.length && fits(t));

    const unique = [];
    const seen = new Set();
    for (const t of starts) {
      const k = t.join();
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push(t);
    }
    if (!unique.length) return null;

    currentJob.total = currentJob.runs + unique.length * (SCREEN + CONFIRM) + FINAL_RUNS + 40;
    tick();

    const before = (a, b) =>
      a.s > b.s || (a.s === b.s && a.s > 0 && a.steps < b.steps * FASTER);
    const few = [];
    for (const team of unique) {
      if (currentJob.stop) throw new Error('stopped');
      few.push({ team, ...(await player.score(team, 0, SCREEN)) });
      tick();
    }
    few.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0)).splice(KEEP);
    for (let i = 0; i < few.length; i++) {
      few[i] = {
        team: few[i].team,
        ...(await player.score(few[i].team, 100, CONFIRM)),
      };
      tick();
    }
    few.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
    let best = { team: few[0]?.team || full };

    const t0 = Date.now();
    for (let r = 0; r < ROUNDS && Date.now() - t0 < CAP_MS; r++) {
      if (currentJob.stop) throw new Error('stopped');
      const next = [];
      for (let i = 0; i < best.team.length; i++) {
        for (const u of cands) {
          if (best.team.includes(u)) continue;
          const team = best.team.map((x, j) => (j === i ? u : x));
          if (fits(team)) next.push(team);
        }
      }
      currentJob.total = currentJob.runs + next.length * SCREEN + FINAL_RUNS;
      const scored = [];
      for (const team of next.slice(0, SWAP_BATCH)) {
        scored.push({ team, ...(await player.score(team, 0, SCREEN)) });
        tick();
      }
      scored.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
      let lead = null;
      for (const x of scored.slice(0, KEEP)) {
        const s = await player.score(x.team, 100, CONFIRM);
        if (!lead || before(s, lead)) lead = { team: x.team, ...s };
        tick();
      }
      const curScore = await player.score(best.team, 100, CONFIRM);
      tick();
      if (!lead || !before(lead, curScore)) break;
      best = { team: lead.team };
    }

    currentJob.total = currentJob.runs + FINAL_RUNS;
    const top = annotateAway(await player.final(best.team, FINAL_RUNS));
    tick();
    return top;
  }

  async function search(f, opts = {}) {
    if (f.kind === 'candy') return PCWR.candyRun.searchCandy(f, opts);
    if (f.kind === 'raid') return raidEvaluate(f, opts);
    if (isWbShield(f)) return wbEvaluate(f, opts);
    if (f.kind === 'wb' && !isWbCapture(f)) return { off: true, at: Date.now() };
    if (isLegMega(f) && (f.off || f.locked || f.done)) {
      return { off: true, at: Date.now() };
    }

    const { chance } = PCWR;
    const when = whenOpen(f);
    if (Number.isNaN(when)) return { shut: true, at: Date.now() };

    const currentJob = {
      stop: false,
      runs: 0,
      total: FINAL_RUNS * 4,
      key: f.key,
    };
    job = currentJob;

    const onProgress = opts.onProgress || (() => {});
    const tick = (label) =>
      onProgress({
        runs: currentJob.runs,
        total: currentJob.total,
        pct: currentJob.total
          ? Math.min(99, Math.round((100 * currentJob.runs) / currentJob.total))
          : 0,
        label,
      });

    try {
      const foes = foesOf(f);
      const held = PCWR.team.heldUids(f);
      const nowUids = PCWR.team.teamNow(f);

      // —— 当前（仅可用池）——
      tick('当前');
      const homePool = await buildPool(f, foes, currentJob, { includeAway: false });
      if (!homePool.length && !nowUids.length) return { none: true, at: Date.now() };
      const homeBase = baseWithPool(homePool);
      const homePlayer = makePlayer(f, currentJob, homeBase, when);
      const fullHome = fillTeamInBase(f, nowUids, homePool, homeBase);

      let cur = null;
      if (nowUids.length && !opts.skipCurrent) {
        currentJob.total = Math.max(currentJob.total, currentJob.runs + FINAL_RUNS * 3);
        cur = await homePlayer.final(
          nowUids.length < fullHome.length ? fullHome : nowUids,
          FINAL_RUNS,
        );
        if (nowUids.length < fullHome.length) {
          const asIs = await homePlayer.final(nowUids, FINAL_RUNS);
          if (chance.beats(asIs, cur, FASTER)) Object.assign(cur, asIs, { held });
          else cur.held = held;
        } else cur.held = held;
        tick('当前');
      }

      // —— 可用最优 ——
      tick('可用最优');
      currentJob.runs = cur ? FINAL_RUNS : 0;
      let available = await findBestFromPool(
        f,
        currentJob,
        () => tick('可用最优'),
        when,
        homePool,
        nowUids,
      );
      if (available && cur) {
        let bar = cur;
        if (fullHome.length > nowUids.length) {
          const filled = await homePlayer.final(fullHome, FINAL_RUNS);
          if (!chance.beats(cur, filled, FASTER)) bar = filled;
        }
        if (bar && !chance.beats(available, bar, FASTER)) available = annotateAway(bar);
      }

      // —— 已有最优（含培育屋 / 地下 / 交换，召回或等回来后可上）——
      tick('已有最优');
      const ownedPool = await buildPool(f, foes, currentJob, { includeAway: true });
      let owned = await findBestFromPool(
        f,
        currentJob,
        () => tick('已有最优'),
        when,
        ownedPool,
        nowUids,
      );
      if (owned && available && !chance.beats(owned, available, FASTER)) {
        owned = { ...available };
      }

      const sameAs = (a, b) =>
        a &&
        b &&
        a.uids.length === (b.held || b.uids).length &&
        a.uids.every((u, i) => u === (b.held || b.uids)[i]);

      const sameAvail = sameAs(available, cur);
      const sameOwned = sameAs(owned, cur);
      const ownedDiffers =
        owned &&
        available &&
        (owned.uids.length !== available.uids.length ||
          owned.uids.some((u, i) => u !== available.uids[i]));

      return {
        now: cur,
        available,
        owned,
        best: available,
        same: !!sameAvail,
        sameAvail: !!sameAvail,
        sameOwned: !!sameOwned,
        ownedDiffers: !!ownedDiffers,
        dual: true,
        pool: homePool.length,
        poolOwned: ownedPool.length,
        at: Date.now(),
        when,
      };
    } finally {
      if (job === currentJob) job = null;
    }
  }

  function stop() {
    if (job) job.stop = true;
    try {
      PCWR.train?.stop?.();
    } catch {}
  }

  function busy() {
    try {
      if (PCWR.train?.busy?.()) return true;
    } catch {}
    return !!job;
  }

  /** Evaluate only the current team (faster). */
  async function chanceOnly(f, opts = {}) {
    if (f.kind === 'candy') return PCWR.candyRun.depthCandy(f, opts);
    if (f.kind === 'raid') return raidEvaluate(f, { ...opts, currentOnly: true });
    if (isWbShield(f)) return wbEvaluate(f, { ...opts, currentOnly: true });
    if (f.kind === 'wb' && !isWbCapture(f)) return { off: true, at: Date.now() };
    if (isLegMega(f) && (f.off || f.locked || f.done)) {
      return { off: true, at: Date.now() };
    }

    const G = PCWR.bridge.ns().Game;
    const when = whenOpen(f);
    if (Number.isNaN(when)) return { shut: true, at: Date.now() };
    const currentJob = {
      stop: false,
      runs: 0,
      total: FINAL_RUNS,
      key: f.key,
    };
    job = currentJob;
    const onProgress = opts.onProgress || (() => {});
    try {
      const base = JSON.parse(JSON.stringify(G.S));
      const nowUids = PCWR.team.teamNow(f);
      if (!nowUids.length) return { empty: true, at: Date.now() };
      const player = makePlayer(f, currentJob, base, when);
      const now = await player.final(nowUids, FINAL_RUNS);
      now.held = PCWR.team.heldUids(f);
      onProgress({ runs: FINAL_RUNS, total: FINAL_RUNS, pct: 100 });
      return { now, best: now, same: true, at: Date.now(), when };
    } finally {
      if (job === currentJob) job = null;
    }
  }

  PCWR.sim = {
    FINAL_RUNS,
    CANDS,
    trialMeta,
    trial,
    trialInSandbox,
    search,
    chanceOnly,
    stop,
    busy,
    foesOf,
    whenOpen,
    parts,
    fillTeam,
    teamMons,
    makePlayer,
    runTrials,
    raidTrial,
    buildPool,
    annotateAway,
    baseWithPool,
    isWbShield,
    isWbCapture,
    isWeatherMega,
    isMegaRaid,
    isLegMega,
    isEliteRules,
    _setJob: (j) => {
      job = j;
    },
    _getJob: () => job,
  };
})();
