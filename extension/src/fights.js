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

  /** Today's regional shiny raids. Game regions() is the drawn lane (no dupes). */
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

  /** Week boss synced for Tuesday Legendary Mega Raid (a.MegaRaid). */
  function legMegaReady() {
    try {
      const MR = PCWR.bridge.ns()?.MegaRaid;
      if (!MR?.on?.()) return false;
      const w = MR.week?.();
      return !!(w && w.boss != null);
    } catch {
      return false;
    }
  }

  /** Unlocked Tuesday window but Cloud week not synced yet. */
  function legMegaPending() {
    try {
      const MR = PCWR.bridge.ns()?.MegaRaid;
      if (!MR?.on?.() || !MR.unlocked?.()) return false;
      if (legMegaReady()) return false;
      if (MR.closed?.() && !MR.isLocal?.()) return false;
      return !!(MR.today?.() || MR.isLocal?.());
    } catch {
      return false;
    }
  }

  /**
   * Pull this week's MegaRaid boss from Cloud (same as opening Events).
   * Safe to call often; no-ops when already ready.
   */
  async function syncLegMega() {
    const MR = PCWR.bridge.ns()?.MegaRaid;
    if (!MR || legMegaReady()) return legMegaReady();
    try {
      if (typeof MR.loadWeek === 'function') await MR.loadWeek();
    } catch {}
    return legMegaReady();
  }

  function legMegaLeftLabel(MR, G) {
    try {
      const until = MR.weekEnds?.();
      if (!until) return '';
      const ms = Math.max(0, until - (G.now?.() || Date.now()));
      const h = Math.floor(ms / 3600000);
      const m = Math.floor((ms % 3600000) / 60000);
      if (h > 0) return `还剩 ${h} 小时 ${m} 分钟`;
      return `还剩 ${m} 分钟`;
    } catch {
      return '';
    }
  }

  function legMegaStageLabel(step, chroma) {
    if (step === 7) return '捕捉';
    if (step === 6) return chroma === 2 ? '异色捕捉' : '异色';
    if (step >= 1 && step <= 5) return eliteTierLabel(step, 0);
    if (step === 0) return '本周已完成';
    return '';
  }

  /**
   * Tuesday Legendary Mega Raid (传说超级团体战).
   * One card for the current nextStep; sim maps like elite (7→I, 6→✦).
   */
  function listLegMegaRaids() {
    const N = PCWR.bridge.ns();
    const MR = N.MegaRaid;
    const G = N.Game;
    const LZ = N.LegendZones;
    if (!MR?.on?.()) return [];

    let unlocked = false;
    let shown = false;
    try {
      unlocked = !!MR.unlocked?.();
    } catch {
      unlocked = false;
    }
    try {
      shown = !!MR.shown?.();
    } catch {
      shown = unlocked;
    }

    if (!unlocked) {
      if (!shown) return [];
      return [
        {
          kind: 'legmega',
          key: 'legmega:locked',
          team: null,
          locked: true,
          off: true,
          title: '传说超级团体战',
          subtitle: '未解锁（需卡洛斯通关）',
        },
      ];
    }

    if (!legMegaReady()) return [];

    try {
      const week = MR.week?.();
      const bossId = week?.boss;
      if (bossId == null) return [];
      const z = MR.zone?.(bossId) || LZ?.get?.(bossId);
      const reg = z?.region || 'kalos';
      const place = PCWR.bridge.t(z?.zone || '') || '';
      const foe = LZ?.eliteFoe?.(z || { id: bossId }) ?? bossId;
      const name = PCWR.bridge.monName(foe);
      const left = legMegaLeftLabel(MR, G);
      const step = +MR.nextStep?.(bossId) || 0;
      const team = `zone:${bossId}`;
      const where = PCWR.place.formatWhere({
        reg,
        gym: place || '传说超级团体战',
        extra: [left],
      });

      if (step === 0) {
        return [
          {
            kind: 'legmega',
            key: `legmega:${bossId}:done`,
            id: bossId,
            reg,
            foe,
            team,
            step: 0,
            done: true,
            off: true,
            title: `传说超级团体战 · ${name}`,
            subtitle: `${where} · ${legMegaStageLabel(0)}`,
          },
        ];
      }

      let ready = true;
      let needs = null;
      try {
        ready = !!MR.ready?.(bossId);
      } catch {
        ready = true;
      }
      try {
        needs = MR.needs?.(bossId) || null;
      } catch {
        needs = null;
      }
      if (!ready) {
        const needName = needs != null ? PCWR.bridge.monName(needs) : '基础形态';
        return [
          {
            kind: 'legmega',
            key: `legmega:${bossId}:base`,
            id: bossId,
            reg,
            foe,
            team,
            step,
            why: 'base',
            off: true,
            title: `传说超级团体战 · ${name}`,
            subtitle: `${where} · 需持有 ${needName}`,
          },
        ];
      }

      let tier = step;
      let chroma = 0;
      if (step === 7) {
        // Game remaps capture → elite I + mcap; win-rate = beat only.
        tier = 1;
        chroma = 0;
      } else if (step === 6) {
        tier = 6;
        try {
          chroma = LZ?.chromaStage?.(bossId) || 2;
        } catch {
          chroma = 2;
        }
      }

      const stageLab = legMegaStageLabel(step, chroma);
      return [
        {
          kind: 'legmega',
          key: `legmega:${bossId}:${step}`,
          id: bossId,
          reg,
          foe,
          team,
          step,
          tier,
          chroma,
          mcap: step === 7 || step === 6,
          title: `传说超级团体战 · ${name}`,
          subtitle: `${where} · ${stageLab}`,
        },
      ];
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

  const CANDY_TYPES = [
    'normal',
    'fire',
    'water',
    'grass',
    'electric',
    'ice',
    'fighting',
    'poison',
    'ground',
    'flying',
    'psychic',
    'bug',
    'rock',
    'ghost',
    'dragon',
    'dark',
    'steel',
    'fairy',
  ];

  /** Manual override when Cloud day type is missing or wrong. Cleared on day change. */
  let candyTypePick = null;
  let candyTypePickDay = null;

  function candyTypes() {
    try {
      const list = PCWR.bridge.ns()?.CandyRun?.TYPES;
      if (Array.isArray(list) && list.length) return list.filter((t) => typeof t === 'string');
    } catch {}
    return CANDY_TYPES.slice();
  }

  function isCandyType(type) {
    return !!type && candyTypes().includes(type);
  }

  function syncedCandyToday() {
    try {
      const t = PCWR.bridge.ns()?.CandyRun?.today?.();
      if (t && isCandyType(t.type)) return t;
    } catch {}
    return null;
  }

  function setCandyTypePick(type) {
    if (type == null || type === '') {
      candyTypePick = null;
      return null;
    }
    if (!isCandyType(type)) return candyTypePick;
    candyTypePick = type;
    try {
      candyTypePickDay =
        PCWR.bridge.ns()?.CandyRun?.dayKey?.() ||
        syncedCandyToday()?.day ||
        candyTypePickDay;
    } catch {}
    return candyTypePick;
  }

  function candyTypePickOf() {
    const day =
      PCWR.bridge.ns()?.CandyRun?.dayKey?.() || syncedCandyToday()?.day || '';
    if (candyTypePick && candyTypePickDay && day && candyTypePickDay !== day) {
      candyTypePick = null;
      candyTypePickDay = null;
    }
    return isCandyType(candyTypePick) ? candyTypePick : null;
  }

  /** Effective day type: manual pick wins, else Cloud sync. Never invent a default. */
  function effectiveCandyType() {
    return candyTypePickOf() || syncedCandyToday()?.type || null;
  }

  /** Candy Factory day type ready (Cloud.candy / CandyRun.today). */
  function candyReady() {
    return !!syncedCandyToday();
  }

  /** Unlocked but day type not synced yet. */
  function candyPending() {
    try {
      const N = PCWR.bridge.ns();
      const CR = N.CandyRun;
      if (!CR?.unlocked?.()) return false;
      return !candyReady();
    } catch {
      return false;
    }
  }

  /**
   * Pull today's candy type from Cloud (same as opening the in-game Events page).
   * Safe to call often; no-ops when already ready.
   */
  async function syncCandy() {
    const N = PCWR.bridge.ns();
    const CR = N?.CandyRun;
    if (!CR || candyReady()) return candyReady();
    try {
      if (typeof CR.loadDay === 'function') await CR.loadDay();
      else if (N.Cloud?.candy?.sync) await N.Cloud.candy.sync();
      else if (N.Cloud?.candy?.day) await N.Cloud.candy.day();
    } catch {}
    return candyReady();
  }

  function typeLabel(type) {
    if (!type) return '';
    try {
      const t = PCWR.bridge.t?.(type);
      if (t && t !== type) return t;
    } catch {}
    const ZH = {
      normal: '一般',
      fire: '火',
      water: '水',
      grass: '草',
      electric: '电',
      ice: '冰',
      fighting: '格斗',
      poison: '毒',
      ground: '地面',
      flying: '飞行',
      psychic: '超能力',
      bug: '虫',
      rock: '岩石',
      ghost: '幽灵',
      dragon: '龙',
      dark: '恶',
      steel: '钢',
      fairy: '妖精',
    };
    return ZH[type] || type;
  }

  /** Card / pill reminder: 「今日火系」. */
  function typeDayLabel(type) {
    const zh = typeLabel(type);
    return zh ? `今日${zh}系` : '';
  }

  const UNDER_THEME_ZH = {
    flooded: '水淹',
    volcanic: '火山',
    crystal: '水晶',
    dark: '幽暗',
    ancient: '远古',
    galleries: '坑道',
  };

  /** Underground expeditions (Souterrain) — one card per available theme. */
  function listUnderground() {
    const N = PCWR.bridge.ns();
    const U = N.Underground;
    const C = N.CONFIG?.UNDERGROUND;
    if (!U || !C?.THEMES?.length) return [];
    let unlocked = false;
    try {
      unlocked = !!U.unlocked?.();
    } catch {
      unlocked = false;
    }
    if (!unlocked) {
      return [
        {
          kind: 'underground',
          key: 'underground:locked',
          team: 'underground',
          locked: true,
          off: true,
          title: '地下通道',
          subtitle: '未解锁（需森林徽章）',
        },
      ];
    }
    let best = 0;
    try {
      best = +U.best?.() || 0;
    } catch {
      best = 0;
    }
    const starts = typeof U.starts === 'function' ? U.starts() : [1];
    const startList = (starts?.length ? starts : [1]).map((x) => Math.floor(+x || 1));
    const start = Math.max(...startList);
    let themeKey = null;
    try {
      themeKey = U.theme?.(0)?.key || C.THEMES[0].key;
    } catch {
      themeKey = C.THEMES[0].key;
    }
    const th = C.THEMES.find((t) => t.key === themeKey) || C.THEMES[0];
    const zh = UNDER_THEME_ZH[th.key] || th.name || th.key;
    return [
      {
        kind: 'underground',
        key: `underground:${th.key}:${start}`,
        team: 'underground',
        theme: th.key,
        start,
        starts: startList,
        best,
        types: th.types || [],
        off: false,
        title: '地下通道',
        subtitle: PCWR.place.formatWhere({
          gym: '地下通道',
          extra: [
            `主题 ${zh}`,
            `最高出发 ${start}`,
            best ? `纪录 ${best}` : '尚无纪录',
          ],
        }),
      },
    ];
  }

  /** Daily Candy Factory run (Fabrique de Bonbons). */
  function listCandyFactory() {
    const N = PCWR.bridge.ns();
    const CR = N.CandyRun;
    const C = N.CONFIG?.CANDY_RUN;
    if (!CR || !C) return [];
    let unlocked = false;
    try {
      unlocked = !!CR.unlocked?.();
    } catch {
      unlocked = false;
    }
    if (!unlocked) {
      return [
        {
          kind: 'candy',
          key: 'candy:locked',
          team: 'candy',
          locked: true,
          off: true,
          title: '糖果工厂',
          subtitle: '未解锁（需丰缘大师徽章）',
        },
      ];
    }
    try {
      const synced = syncedCandyToday();
      const day = CR.dayKey?.() || synced?.day || '';
      const pick = candyTypePickOf();
      const type = pick || synced?.type || '';
      const needType = !type;
      const best = +CR.best?.() || 0;
      const starts = typeof CR.starts === 'function' ? CR.starts() : [1];
      const start = Math.min(...(starts?.length ? starts : [1]));
      const done = !!CR.playedToday?.();
      const typeZh = typeLabel(type);
      const typeDay = typeDayLabel(type);
      const typeSource = pick ? 'manual' : synced ? 'sync' : 'none';
      return [
        {
          kind: 'candy',
          key: type
            ? `candy:${day}:${type}:${start}`
            : `candy:${day || 'pending'}:need-type`,
          team: 'candy',
          day,
          type: type || null,
          typeZh,
          typeDay,
          typeSource,
          needType,
          syncedType: synced?.type || null,
          start,
          best,
          done,
          off: needType,
          title: typeDay ? `糖果工厂 · ${typeDay}` : '糖果工厂 · 请选日属性',
          subtitle: PCWR.place.formatWhere({
            gym: '糖果工厂',
            extra: [
              needType
                ? '无法同步今日属性，请手动选择后再计算'
                : typeSource === 'manual'
                  ? `手动 ${typeDay}`
                  : `同步 ${typeDay}`,
              best ? `最佳 ${best} 层` : '尚无记录',
              done ? '今日已打' : '可挑战',
            ],
          }),
        },
      ];
    } catch {
      return [];
    }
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
    return [
      ...listLegMegaRaids(),
      ...listMegaRaids(),
      ...listWorldBoss(),
      ...listUnderground(),
      ...listCandyFactory(),
      ...listRaids(),
    ];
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
    listLegMegaRaids,
    listMegaRaids,
    listWorldBoss,
    listUnderground,
    listCandyFactory,
    listEvents,
    findFight,
    leagueOf,
    gymOf,
    raidsReady,
    raidsPending,
    syncRaids,
    candyReady,
    candyPending,
    syncCandy,
    candyTypes,
    typeLabel,
    typeDayLabel,
    effectiveCandyType,
    setCandyTypePick,
    candyTypePickOf,
    legMegaReady,
    legMegaPending,
    syncLegMega,
  };
})();
