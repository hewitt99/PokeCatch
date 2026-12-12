(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
  /** Past Elite V: shiny chase (game numbers it as tier 6). */
  const CHROMA = 6;

  function zoneFoe(z) {
    const N = PCWR.bridge.ns();
    if (z.boss != null) return z.boss;
    if (!z.forms) return z.id;
    const S = N.Game.S;
    const left = z.forms.filter((f) => !S.dex?.[f]);
    try {
      if (S.aurora?.week === N.Tower?.weekKey?.()) return S.aurora.id;
    } catch {}
    if (!left.length) return z.id;
    return left.includes(z.forms[0]) ? z.forms[0] : left.length === 1 ? left[0] : null;
  }

  function zoneRead(fn) {
    const G = PCWR.bridge.ns().Game;
    const S = G.S;
    return G.sandbox(
      { ...S, adv: S.adv && { ...S.adv, questFrom: { ...S.adv.questFrom } } },
      fn,
    );
  }

  /** Next Elite legend tier for a zone, or 0 when none left. */
  function eliteTierOf(z) {
    const N = PCWR.bridge.ns();
    const LZ = N.LegendZones;
    const tier = (LZ.eliteBest?.(z.id) || 0) + 1;
    if ((N.CONFIG?.ELITE?.TIERS || []).includes(tier)) return tier;
    try {
      const st = LZ.chromaStage?.(z.id);
      if (st === 1 || st === 2) return CHROMA;
    } catch {}
    return 0;
  }

  function eliteTierLabel(tier, chroma) {
    if (tier === CHROMA) {
      return chroma === 2 ? '精英 ✦ · 捕获' : '精英 ✦';
    }
    return `精英 ${ROMAN[tier - 1] || tier}`;
  }

  /**
   * Catchable legend zones + next Elite legend for each area.
   * Order matches the in-game map: STORY.REGIONS, then LegendZones.ZONES / ROAM_ZONES.
   */
  function listZones() {
    const N = PCWR.bridge.ns();
    const LZ = N.LegendZones;
    if (!LZ) return [];
    const list = [];
    try {
      zoneRead(() => {
        const zones = [...(LZ.ZONES || []), ...(LZ.ROAM_ZONES || [])];
        const regRank = new Map(
          (N.STORY?.REGIONS || []).map((r, i) => [r.key, i]),
        );
        const zoneRank = new Map(zones.map((z, i) => [z.id, i]));

        for (const z of zones) {
          if (z.wb) continue;
          try {
            if (!PCWR.bridge.regionOpen(z.region)) continue;
            const place = PCWR.bridge.t(z.zone || '') || '';
            const where = PCWR.place.formatWhere({
              reg: z.region,
              gym: place,
            });

            // Still to catch (roamers are elite-only once caught elsewhere).
            if (!z.roam) {
              const st = LZ.state(z);
              if (st === 'open' || st === 'closed' || st === 'sealed') {
                const foe = zoneFoe(z) ?? z.id;
                list.push({
                  kind: 'zone',
                  key: `zone:${z.id}`,
                  id: z.id,
                  reg: z.region,
                  foe,
                  state: st,
                  team: `zone:${z.id}`,
                  title: PCWR.bridge.monName(foe),
                  subtitle:
                    st === 'sealed'
                      ? `${where} · 封印未解`
                      : st === 'open'
                        ? `${where} · 开放中`
                        : where,
                });
              }
            }

            const tier = eliteTierOf(z);
            if (tier && LZ.eliteShown?.(z)) {
              const chroma = tier === CHROMA ? LZ.chromaStage?.(z.id) || 0 : 0;
              const foe = LZ.eliteFoe?.(z) ?? z.id;
              const shut = !LZ.eliteOpen?.(z);
              list.push({
                kind: 'elite',
                key: `elite:${z.id}:${tier === CHROMA ? `c${chroma}` : tier}`,
                id: z.id,
                reg: z.region,
                foe,
                tier,
                chroma,
                shut,
                team: `zone:${z.id}`,
                title: PCWR.bridge.monName(foe),
                subtitle: `${where} · ${eliteTierLabel(tier, chroma)}${
                  shut ? ' · 暂未开放' : ''
                }`,
              });
            }
          } catch {}
        }

        list.sort((a, b) => {
          const ra = regRank.has(a.reg) ? regRank.get(a.reg) : 999;
          const rb = regRank.has(b.reg) ? regRank.get(b.reg) : 999;
          if (ra !== rb) return ra - rb;
          const za = zoneRank.has(a.id) ? zoneRank.get(a.id) : 999;
          const zb = zoneRank.has(b.id) ? zoneRank.get(b.id) : 999;
          if (za !== zb) return za - zb;
          return (a.kind === 'zone' ? 0 : 1) - (b.kind === 'zone' ? 0 : 1);
        });
      });
    } catch {}
    return list;
  }

  function gymOf(ch) {
    const CH = PCWR.bridge.ns().STORY.CHAPTERS || [];
    return CH[ch]?.steps?.find((s) => s.kind === 'gym') || null;
  }

  function leagueOf(ch) {
    try {
      return PCWR.bridge.ns().STORY.leagueOf(ch) || null;
    } catch {
      return null;
    }
  }

  /**
   * Story league members for the current frontier (Elite Four + Champion chapters).
   * Empty when the player has not reached a league, or the region league is already done.
   */
  function listStoryLeague() {
    const N = PCWR.bridge.ns();
    const adv = PCWR.bridge.adv();
    if (!adv) return [];
    const CH = N.STORY.CHAPTERS || [];
    const top = adv.unlocked | 0;
    const reg = PCWR.bridge.regionOfCh(top);
    if (!reg || !PCWR.bridge.regionOpen(reg)) return [];

    let lg = leagueOf(top);
    try {
      if (lg && N.Game.regionDone(reg)) lg = null;
    } catch {}
    if (!lg?.length) return [];

    const from = lg[0];
    const out = [];
    for (const ch of lg) {
      const gym = gymOf(ch);
      if (!gym && !CH[ch]?.league) continue;
      let label = gym?.name || gym?.leader || `第 ${ch} 章`;
      try {
        if (gym?.leader) label = PCWR.bridge.t(String(gym.leader));
        else if (gym?.name) label = PCWR.bridge.t(String(gym.name));
      } catch {}
      out.push({
        kind: 'gym',
        key: `gym:${ch}`,
        ch,
        from,
        reg,
        gym,
        boss: null,
        team: null,
        title: label,
        subtitle: PCWR.place.formatWhere({ ch, reg }),
        here: (adv.chapter | 0) === ch,
      });
    }
    return out;
  }

  /** Elite leagues (I–V) open for regions whose story league is cleared. */
  function listEliteLeagues() {
    const N = PCWR.bridge.ns();
    const LZ = N.LegendZones;
    if (!LZ?.leagueBest || !LZ?.leagueOpen) return [];
    const tiers = N.CONFIG?.ELITE?.TIERS || [1, 2, 3, 4, 5];
    const out = [];
    for (const r of N.STORY.REGIONS || []) {
      if (!r?.key || !PCWR.bridge.regionOpen(r.key)) continue;
      try {
        const tier = (LZ.leagueBest(r.key) || 0) + 1;
        if (!tiers.includes(tier) || !LZ.leagueOpen(r.key)) continue;
        const roman = ROMAN[tier - 1] || String(tier);
        out.push({
          kind: 'league',
          key: `league:${r.key}:${tier}`,
          reg: r.key,
          tier,
          team: `league:${r.key}`,
          title: `${PCWR.bridge.regionName(r.key)} · 宝可梦联盟 · 精英 ${roman}`,
          subtitle: PCWR.place.formatWhere({
            reg: r.key,
            gym: '宝可梦联盟',
            extra: [`精英 ${roman}`, '下一档'],
          }),
        });
      } catch {}
    }
    return out;
  }

  /** Story members first (if any), then elite leagues. */
  function listLeague() {
    return [...listStoryLeague(), ...listEliteLeagues()];
  }

  /** Whether today's raid bosses are loaded from Cloud (Raids.ready). */
  function raidsReady() {
    try {
      const RD = PCWR.bridge.ns()?.Raids;
      return !!RD?.ready?.();
    } catch {
      return false;
    }
  }

  /** Raids unlocked but Cloud day not synced yet → would spam「今日首领未就绪」. */
  function raidsPending() {
    try {
      const N = PCWR.bridge.ns();
      const C = N.CONFIG?.RAID;
      const S = N.Game?.S;
      const RD = N.Raids;
      if (!RD || !C || !S) return false;
      if (!(S.adv?.badges?.includes(C.UNLOCK) || S.raids?.ignoreLock)) return false;
      return !raidsReady();
    } catch {
      return false;
    }
  }

  /**
   * Pull today's raid draw from Cloud (same as opening the in-game Events page).
   * Safe to call often; no-ops when already ready or offline/unsigned.
   */
  async function syncRaids() {
    const RD = PCWR.bridge.ns()?.Raids;
    if (!RD?.sync || raidsReady()) return raidsReady();
    try {
      await RD.sync();
    } catch {}
    return raidsReady();
  }

  /** Today's regional shiny raids. Only lists regions with a loaded boss (drawn day). */
  function listRaids() {
    const N = PCWR.bridge.ns();
    const G = N.Game;
    const RD = N.Raids;
    const C = N.CONFIG?.RAID;
    const S = G.S;
    if (!RD?.regions || !C) return [];
    if (!(S.adv?.badges?.includes(C.UNLOCK) || S.raids?.ignoreLock)) return [];
    // Without Cloud sync, regions() lists every cleared League as「未就绪」— hide those.
    if (!RD.ready?.()) return [];
    try {
      return (
        G.sandbox(JSON.parse(JSON.stringify(S)), () => {
          const date = RD.dateKey();
          return RD.regions()
            .map((r) => {
              const reg = r.key;
              const boss = RD.bossOn(reg) ?? null;
              if (boss == null) return null;
              const drawn =
                S.raids?.botsV === 3 && (S.raids.bots?.[reg]?.length || 0) >= C.BOTS;
              const form = RD.formOf?.(boss, reg, date) ?? boss;
              const done = RD.done(reg);
              const offers = drawn
                ? RD.offers(reg).map((o) => ({
                    key: o.key,
                    name: o.name,
                    friend: !!o.friend,
                    mons: o.mons.map((m) => ({ ...m })),
                  }))
                : [];
              return {
                kind: 'raid',
                key: `raid:${reg}:${date}`,
                reg,
                date,
                boss,
                form,
                team: RD.teamKey(reg),
                ready: true,
                drawn,
                done,
                offers,
                title: `${PCWR.bridge.regionName(reg)} · 团体战`,
                subtitle: PCWR.place.formatWhere({
                  reg,
                  gym: '团体战',
                  extra: [
                    done
                      ? '已捕获'
                      : !drawn
                        ? '等待同伴'
                        : '',
                    PCWR.bridge.monName(form ?? boss),
                  ],
                }),
                foe: form ?? boss,
              };
            })
            .filter(Boolean);
        }) || []
      );
    } catch {
      return [];
    }
  }

  /** Live mega-chapter raids (超级团体战) while the weather window is open. */
  function listMegaRaids() {
    const N = PCWR.bridge.ns();
    const MC = N.MegaChapters;
    const G = N.Game;
    if (!MC?.RAIDS || !MC.open?.()) return [];
    const out = [];
    const WHEN = {
      rain: '下雨',
      storm: '暴风雨',
      blizzard: '暴风雪',
      snow: '下雪',
      gale: '大风',
      sun: '大晴天',
      fog: '起雾',
    };
    try {
      for (const r of MC.RAIDS) {
        if (!r?.key || !MC.active?.(r.key)) continue;
        let ch = -1;
        try {
          ch = MC.chapterOf?.(r.key);
        } catch {
          ch = -1;
        }
        const here = Number.isInteger(ch) && ch >= 0 ? MC.here?.(ch) : null;
        const foe = MC.foe?.(r.key) || { id: r.mega, level: N.CONFIG?.MAX_LEVEL || 100 };
        const id = MC.zoneId?.(r.key);
        const until = here?.until || MC.here?.(ch)?.until;
        let left = '';
        if (until) {
          const ms = Math.max(0, until - (G.now?.() || Date.now()));
          const m = Math.floor(ms / 60000);
          const s = Math.floor((ms % 60000) / 1000);
          left = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        }
        const chName = r.chapter ? PCWR.bridge.t(r.chapter) || r.chapter : '';
        const whenLab = WHEN[r.when] || r.when || '';
        const where = PCWR.place.formatWhere({
          ch: Number.isInteger(ch) && ch >= 0 ? ch : undefined,
          reg: r.reg,
          gym: chName,
          extra: [whenLab, left ? `剩余 ${left}` : ''],
        });
        out.push({
          kind: 'mega',
          key: `mega:${r.key}:${until || 'now'}`,
          id,
          mch: r.key,
          foe: foe.id || r.mega,
          shiny: !!(foe.shiny || r.shiny),
          reg: r.reg,
          when: r.when || null,
          until: until || 0,
          title: `超级团体战 · ${PCWR.bridge.monName(foe.id || r.mega)}`,
          subtitle: where,
        });
      }
    } catch {
      return [];
    }
    return out;
  }

  /** Arceus world boss while shield/capture is open. */
  function listWorldBoss() {
    const N = PCWR.bridge.ns();
    const WB = N.WorldBoss;
    const C = N.CONFIG?.WORLDBOSS;
    const S = N.Game.S;
    if (!WB?.state || !C || !WB.open?.()) return [];
    let st;
    try {
      st = WB.state();
    } catch {
      return [];
    }
    if (st.phase !== 'shield' && st.phase !== 'capture') return [];
    const wb = S.wb || {};
    const today = st.phase === 'shield' && wb.ed === st.n && wb.day === st.day;
    const left =
      st.phase === 'shield'
        ? Math.max(0, C.PER_DAY - (today ? +wb.n || 0 : 0))
        : 0;
    const phaseLabel = st.phase === 'shield' ? '护盾' : '捕获';
    return [
      {
        kind: 'wb',
        key: `wb:${st.n}:${st.phase === 'shield' ? st.day : 'capture'}`,
        // Shield picker key is "wb"; capture uses goZone(493) → eventTeams["zone:493"].
        team: st.phase === 'capture' ? `zone:${C.ID || 493}` : 'wb',
        // Capture fight is legend zone 493 (Hall of Origin); shield is damage-only.
        id: C.ID || 493,
        reg: C.UNLOCK || 'sinnoh',
        st,
        left,
        used: today ? Object.keys(wb.used || {}) : [],
        title: '世界首领 · 阿尔宙斯',
        subtitle: PCWR.place.formatWhere({
          reg: C.UNLOCK || 'sinnoh',
          gym: '阿尔宙斯',
          extra:
            st.phase === 'shield'
              ? [phaseLabel, `今日剩余 ${left} 次`]
              : [phaseLabel, '先击倒再 1% 球'],
        }),
        foe: C.ID || 493,
      },
    ];
  }

  function listEvents() {
    return [...listMegaRaids(), ...listWorldBoss(), ...listRaids()];
  }

  function findFight(key) {
    return (
      listZones().find((f) => f.key === key) ||
      listLeague().find((f) => f.key === key) ||
      listEvents().find((f) => f.key === key) ||
      null
    );
  }

  PCWR.fights = {
    zoneFoe,
    listZones,
    listStoryLeague,
    listEliteLeagues,
    listLeague,
    listRaids,
    listMegaRaids,
    listWorldBoss,
    listEvents,
    findFight,
    leagueOf,
    gymOf,
    raidsReady,
    raidsPending,
    syncRaids,
  };
})();
