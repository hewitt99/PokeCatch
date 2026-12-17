#!/usr/bin/env node
/**
 * Extract structured game_data.json from local dist/app.<hash>.js + dist/i18n/zh-Hans.json
 * using the offline Playwright harness (runtime.mjs). Zero network calls.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEngine, versions } from '../engine/runtime.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_OUT = resolve(ROOT, 'offline/data/game_data.json');

function parseArgs(argv) {
  const opts = { version: null, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
  }
  return opts;
}

/** Extract the 4-word `fo=[a,b,c,d]` hash salt from the client bundle. */
function extractFo(source) {
  const m = /fo=\[(\d+),(\d+),(\d+),(\d+)\];function\s+[A-Za-z0-9_$]+\([A-Za-z0-9_$]+\)\{let\s+[A-Za-z0-9_$]+=1779033703\^\(fo\[0\]<<16\|fo\[1\]\)/.exec(source);
  if (!m) throw new Error('未能从客户端源码提取 fixedRoll 常量 fo');
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

export async function extractGameData({ version = null, out = DEFAULT_OUT } = {}) {
  const files = await versions();
  const file = version || (files.includes('app.0858e68d80.js') ? 'app.0858e68d80.js' : files[0]);
  if (!file) throw new Error('dist/ 下未找到 app.<hash>.js');
  const rawSource = await readFile(resolve(ROOT, 'dist', file), 'utf8');
  const fo = extractFo(rawSource);

  const engine = await openEngine(file);
  try {
    const { page, version: ver } = engine;
    const data = await page.evaluate(async ({ verInfo, foSalt }) => {
      const N = window.__pcwrNS;
      const G = N.Game;
      const C = N.CONFIG;
      const ST = N.STORY;
      const LZ = N.LegendZones;
      const MC = N.MegaChapters;
      const MR = N.MegaRaid;
      const { catalog } = await import('/scenarios.mjs');

      // Verify fixedRoll samples on a fresh state (trainer key ":")
      const probeState = G.freshState();
      probeState.trainer = {};
      const rngProbe = {};
      G.sandbox(probeState, () => {
        rngProbe.trainerKey = `${G.S.trainer?.since ?? ''}:${G.S.trainer?.id ?? ''}`;
        rngProbe.fixedRoll = [0, 1, 2, 3].map(i => G.fixedRoll('away', 'pcwr|zone:150|1000', i));
        const d = G.awayDice('pcwr|zone:150|1000');
        rngProbe.awayDice16 = Array.from({ length: 16 }, () => d());
      });

      const types = Object.keys(N.TYPE_CHART);
      const artSet = new Set(N.FORMS?.art || []);
      const megaMap = N.Mega?.byMega || {};
      // Precompute mega stone acquisition tier (1 easy / 2 mega-chapter / 3 hard) per megaId
      const asList = v => Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : []);
      const megaStoneTierOf = (megaId, gem) => {
        let best = Infinity;
        const note = t => { if (t < best) best = t; };
        const M = N.Mega || {};
        if (gem) {
          for (const c of asList(ST.CHAPTERS)) {
            for (const s of asList(c?.steps)) {
              const items = [...asList(s?.gift?.items), ...asList(s?.reward?.items)];
              if (items.includes(gem)) note(1);
            }
          }
          for (const d of asList(M.DROPS)) { if ([].concat(d?.gem).includes(gem)) note(1); }
          for (const s of asList(M.SPOTS)) { if ([].concat(s?.gem).includes(gem)) note(1); }
          for (const ch of [...asList(MC?.LIST), ...asList(MC?.RAIDS)]) { if (ch?.gem === gem || ch?.key === gem || ch?.mega === megaId) note(2); }
          for (const r of asList(M.RANK_GEMS)) { if ([].concat(r?.gem).includes(gem)) note(3); }
          if (M.TOWER_GEM === gem || (Array.isArray(M.TOWER_GEM) && M.TOWER_GEM.includes(gem))) note(3);
          for (const n of [...asList(M.NURSE), ...asList(M.NURSE_GEMS)]) { if (n === gem || n?.gem === gem) note(3); }
        }
        if ((N.MegaRaid?.BOSSES || []).includes(megaId)) note(3);
        return Number.isFinite(best) ? best : 2;
      };
      const raidBossSet = new Set(N.MegaRaid?.BOSSES || []);
      const pokemon = Object.values(G.DEX)
        .filter(p => p && Number.isInteger(p.id))
        .sort((a, b) => a.id - b.id)
        .map(p => {
          const fake = { id: p.id, uid: `p${p.id}`, level: 100, rank: 0, shiny: false };
          let baseId = p.id;
          try { baseId = N.FORMS?.baseOf?.(p.id) ?? p.id; } catch {}
          let beingId = p.id;
          try { beingId = G.beingOf(fake); } catch {}
          let speciesId = p.id;
          try { speciesId = G.speciesOf ? G.speciesOf(fake) : beingId; } catch {}
          let singleGroup = null;
          try { singleGroup = G.singleOf ? G.singleOf(p.id) : null; } catch {}
          let region = null;
          try {
            region = N.FORMS?.regionOf?.(p.id)
              || N.FORMS?.regionOf?.(baseId)
              || G.regionOfDex?.(baseId)
              || p.region
              || null;
          } catch {}
          const isMega = !!(N.FORMS?.isMega?.(p.id) || megaMap[p.id]);
          const megaInfo = megaMap[p.id] || null;
          const gemKey = megaInfo?.key || (N.MEGA_GEMS || []).find(g => g.mega === p.id)?.key || null;
          return {
            id: p.id,
            num: p.num ?? baseId,
            name: p.name || `#${p.id}`,
            types: Array.isArray(p.types) ? [...p.types] : [],
            stats: p.stats ? { ...p.stats } : { hp: 50, atk: 50, def: 50, spa: 50, spd: 50, spe: 50 },
            legendary: !!p.legendary,
            mythical: !!p.mythical,
            baby: !!p.baby,
            is_legend: !!(G.isLegend?.(p.id) || p.legendary || p.mythical),
            is_mega: isMega,
            is_art: artSet.has(p.id),
            mega_key: gemKey,
            mega_stone_tier: isMega ? megaStoneTierOf(p.id, gemKey) : 0,
            is_raid_capture: isMega && !gemKey && raidBossSet.has(p.id),
            base_id: baseId,
            being_id: beingId,
            species_id: speciesId,
            single_group: singleGroup,
            region,
            capture_rate: p.captureRate ?? 45,
            learn_all: Array.isArray(p.learnAll) ? p.learnAll.map(e => [e[0], e[1]]) : [],
          };
        });

      const moves = {};
      for (const [k, v] of Object.entries(N.MOVES || {})) {
        if (!v) continue;
        moves[k] = {
          name: v.name || k,
          type: v.type,
          cat: v.cat,
          power: v.power || 0,
          acc: v.acc ?? 100,
        };
      }

      const status = {
        moves: JSON.parse(JSON.stringify(N.STATUS?.MOVES || {})),
        immunities: {
          burn: ['fire'],
          poison: ['poison', 'steel'],
          freeze: ['ice'],
          paralysis: [],
          sleep: [],
          confusion: [],
        },
        caps: { status: 75, damaging: 30, signature: 75 },
        signature: ['spore', 'sacred-fire', 'nuzzle', 'zap-cannon', 'inferno', 'dynamic-punch'],
      };

      // Precompute LegendZones & exact knobs for all zones, forms, elite tiers, and chroma
      const seenZoneIds = new Set();
      const allZones = [];
      for (const z of [...(LZ.ZONES || []), ...(LZ.ROAM_ZONES || []), ...(LZ.MEGA_ZONES || []), LZ.get?.(493)].filter(Boolean)) {
        if (seenZoneIds.has(z.id)) continue;
        seenZoneIds.add(z.id);
        allZones.push(z);
      }
      const legendZones = allZones.map(z => {
        const foes = [...new Set([z.id, ...(z.forms || []), ...(z.boss ? [z.boss] : []), ...(z.foe ? [z.foe] : []), ...(z.mega ? [z.mega] : [])])];
        const knobs = {};
        const eliteKnobs = {};
        for (const foe of foes) {
          try {
            const k = LZ.knobs(z.id, foe) || {};
            knobs[String(foe)] = { hp: k.hp ?? C.LEGEND_ZONE.HP, power: k.power ?? C.LEGEND_ZONE.POWER };
          } catch {}
          eliteKnobs[String(foe)] = {};
          for (const tier of C.ELITE?.TIERS || [1, 2, 3, 4, 5]) {
            const normal = LZ.eliteKnobs(z.id, foe, tier, false);
            const chroma = LZ.eliteKnobs(z.id, foe, tier, true);
            eliteKnobs[String(foe)][`${tier}:0`] = { hp: normal.hp, power: normal.power };
            eliteKnobs[String(foe)][`${tier}:1`] = { hp: chroma.hp, power: chroma.power };
          }
        }
        // Resolve EXACT unmerged wild pool (`se()` + `k()` + `dex` filter) for day & night
        const buildRawWildPool = (nightMode) => {
          if (!z.areas?.length || z.wb || z.mega) return [];
          const W_RE = /gift|static|npc-trade|pokeflute|squirt-bottle|roaming|honey-tree|pokemon-ranger|feebas-tile/;
          const ch = ST.firstChapterOf(z.region);
          const lv = [z.level - C.LEGEND_ZONE.WILD_LV[0], z.level - C.LEGEND_ZONE.WILD_LV[1]];
          const dexMax = z.dex?.[1] || 9999;
          const out = [];
          // Align clock to daytime or nighttime hour
          const baseDay = Date.UTC(2026, 5, 15, nightMode ? 22 : 12, 0, 0);
          G.setClock(baseDay);
          try {
            const habKey = `${z.zone}|${(z.areas || []).join('+')}`;
            if (N.HABITATS?.[habKey]) {
              const stH = G.freshState();
              stH.adv = { chapter: ch, unlocked: 999, badges: [], nodes: [] };
              let hPool = [];
              G.sandbox(stH, () => {
                G.setClock(baseDay);
                const node = {
                  name: z.zone,
                  type: 'wild',
                  way: true,
                  bg: z.bg,
                  fallback: z.fallback,
                  scene: z.scene,
                  sky: z.sky,
                  habitat: z.habitat,
                  ch,
                  dexCh: ch,
                  dex: [1, dexMax],
                  areas: z.areas,
                  lv,
                  ...('weather' in z ? { weather: z.weather } : {}),
                };
                const zp = N.Adventure.zonePool?.(node, ch) || [];
                hPool = zp
                  .filter(e => e.w > 0)
                  .sort((a, b) => a.id - b.id)
                  .map(e => ({ id: e.id, min: e.min, max: e.max, w: e.w }));
              });
              return hPool;
            }
            for (const area of z.areas || []) {
              const rows = N.ENCOUNTERS?.[area] || [];
              const allStatic = rows.every(r => /static/.test(r[4]));
              for (let [xt, Dt, Ht, fs, os, cs] of rows) {
                if ((W_RE.test(os) && !/walk|surf|rod/.test(os) && !(allStatic && /static/.test(os))) || Ht >= 100) continue;
                let Pt = N.DAYTIME ? N.DAYTIME.weight(xt, fs, cs, area) : fs;
                if (!Pt) continue;
                const sn = /walk/.test(os);
                if (/rod/.test(os) && !sn && !/surf/.test(os)) { Pt *= 0.15; Ht = Math.min(Ht, Dt + 10); }
                else if (/surf/.test(os) && !sn) Pt *= 0.5;
                else if (/headbutt|rock-smash/.test(os) && !sn) Pt *= 0.25;
                if (!(G.isLegend(xt) || G.DEX[xt]?.baby)) {
                  out.push({ id: xt, min: lv[0], max: lv[1], w: Pt });
                }
              }
            }
            const rare = (z.areas || []).flatMap(area => ST.RARE_WILD?.[area] || []);
            if (out.length && rare.length) {
              const totalW = out.reduce((s, e) => s + e.w, 0);
              const mn = Math.min(...out.map(e => e.min));
              const mx = Math.max(...out.map(e => e.max));
              for (const entry of rare) {
                const { id: Ht, share: fs = ST.RARE_SHARE, final: os } = typeof entry === 'number' ? { id: entry } : entry;
                // Evolve for mid level without item
                let cs = Ht;
                const midLv = (lv[0] + lv[1]) / 2;
                while (true) {
                  const ev = (N.EVOLUTIONS?.[cs] || []).find(e => e.level != null && e.level <= midLv && (G.DEX[e.to]?.num ?? 9999) <= dexMax);
                  if (!ev) break;
                  cs = ev.to;
                }
                const Pt = os != null && cs !== Ht && !(N.EVOLUTIONS?.[cs] || []).length;
                out.push({ id: cs, min: mn, max: mx, w: totalW * (Pt ? os : fs) });
              }
            }
            // Apply `k(out)` pre-evolution split
            const seen = new Set(out.map(e => e.id));
            const extra = [];
            for (const e of out) {
              let pre = e.id;
              while (G.PREVO?.[pre] && !G.DEX[G.PREVO[pre].from]?.baby) pre = G.PREVO[pre].from;
              if (pre !== e.id && !seen.has(pre) && !G.isLegend(pre)) {
                seen.add(pre);
                e.w /= 2;
                extra.push({ ...e, id: pre });
              }
            }
            let combined = out.concat(extra);
            // Apply `le(u, node, ch)` weather encounter multipliers & conditional wild rules
            const node = {
              name: z.zone,
              type: 'wild',
              way: true,
              bg: z.bg,
              fallback: z.fallback,
              scene: z.scene,
              sky: z.sky,
              habitat: z.habitat,
              ch,
              dexCh: ch,
              dex: [1, dexMax],
              areas: z.areas,
              lv,
              ...('weather' in z ? { weather: z.weather } : {}),
            };
            if (N.WEATHER && combined.length) {
              combined = combined.map(e => ({ ...e, w: e.w * N.WEATHER.encounterMult(node, e.id) }));
              const cw = C.CONDITIONAL_WILD;
              if (cw && node.bg && !N.DAYTIME?.indoorNode?.(node)) {
                const conds = new Set([N.DAYTIME?.phase?.()?.key, N.WEATHER.current(node)].filter(Boolean));
                const totalW = combined.reduce((s, e) => s + e.w, 0);
                const mn = Math.min(...combined.map(e => e.min));
                const mx = Math.max(...combined.map(e => e.max));
                for (const rule of cw.RULES || []) {
                  const matchLoc = rule.area || rule.place
                    ? (rule.area ? (node.areas || []).includes(rule.area) : node.name === rule.place)
                    : (!rule.bg || rule.bg === node.bg);
                  if (!matchLoc) continue;
                  const active = (rule.when || []).every(k => conds.has(k));
                  if (active && rule.drop) {
                    combined = combined.map(e => rule.drop.includes(e.id) ? { ...e, w: e.w * cw.DROP } : e);
                  }
                  if (active && rule.add) {
                    for (const [spId, share] of rule.add) {
                      let cs = spId;
                      if (rule.evolve) {
                        const midLv = (mn + mx) / 2;
                        while (true) {
                          const ev = (N.EVOLUTIONS?.[cs] || []).find(e => e.level != null && e.level <= midLv && (G.DEX[e.to]?.num ?? 9999) <= dexMax);
                          if (!ev) break;
                          cs = ev.to;
                        }
                      }
                      const num = G.DEX[cs]?.num ?? cs;
                      if (num <= dexMax && !G.isLegend(cs) && !G.DEX[cs]?.baby) {
                        combined.push({ id: cs, min: mn, max: mx, w: totalW * share });
                      }
                    }
                  }
                }
              }
            }
            return combined.filter(e => {
              const num = G.DEX[e.id]?.num ?? e.id;
              return num >= 1 && num <= dexMax;
            });
          } finally {
            G.setClock(null);
          }
        };
        const wildPoolDay = buildRawWildPool(false);
        const wildPoolNight = buildRawWildPool(true);
        const wildPool = wildPoolDay;
        return {
          id: z.id,
          zone: z.zone || '',
          region: z.region || '',
          level: z.level || C.MAX_LEVEL || 100,
          boss: z.boss ?? null,
          forms: z.forms ? [...z.forms] : null,
          areas: z.areas ? [...z.areas] : null,
          dex: z.dex ? [...z.dex] : null,
          bg: z.bg || null,
          weather: 'weather' in z ? z.weather : undefined,
          burst: z.burst || null,
          counter: z.counter || null,
          wb: !!z.wb,
          mega: !!z.mega,
          roam: !!z.roam,
          no_elite: !!z.noElite,
          chroma_of: z.chromaOf ?? null,
          knobs,
          elite_knobs: eliteKnobs,
          wild_pool: wildPool,
          wild_pool_day: wildPoolDay,
          wild_pool_night: wildPoolNight,
        };
      });

      // Precompute MegaChapters (weather-window super mega raids)
      const megaChapters = (MC?.RAIDS || []).map(r => {
        const ch = MC.chapterOf(r.key);
        const zoneId = MC.zoneId(r.key);
        const foe = MC.foe(r.key);
        const knobs = MC.knobs(r.key);
        return {
          key: r.key,
          mega: r.mega,
          reg: r.reg,
          chapter: r.chapter,
          ch,
          zone_id: zoneId,
          when: r.when ?? null,
          trainer: r.trainer ?? null,
          shiny: !!r.shiny,
          foe: foe ? { id: foe.id, level: foe.level, shiny: !!foe.shiny } : { id: r.mega, level: C.MAX_LEVEL || 100, shiny: !!r.shiny },
          knobs: { hp: knobs.hp, power: knobs.power },
        };
      });

      // Precompute league chapters (both story gym chapters & elite league steps)
      const leagueChapters = {};
      const regions = (ST.REGIONS || []).filter(r => r?.key).map(r => ({
        key: r.key,
        name: r.name,
        dex: r.dex ? [...r.dex] : null,
        open: !!r.open,
        league_chapters: ST.chaptersOf(r.key).filter(c => ST.CHAPTERS[c]?.league),
        first_chapter: ST.firstChapterOf(r.key),
      }));

      // Build exact story chapter nodes for every league chapter (both day and night variants)
      const stBase = G.freshState();
      const allLeagueCh = regions.flatMap(r => r.league_chapters);
      G.sandbox(stBase, () => {
        const WAY = new Set(['wild', 'trainer', 'static', 'heal', 'gym']);
        for (const ch of allLeagueCh) {
          const chData = ST.CHAPTERS[ch];
          const steps = chData?.steps || [];
          const heal = steps.find(s => s.kind === 'heal');
          const gymStep = steps.find(s => s.kind === 'gym');
          const buildVariant = (phaseKey) => {
            try { N.DAYTIME?.force?.(phaseKey); } catch {}
            const adv = N.Adventure.ensure();
            adv.unlocked = 999;
            adv.chapter = ch;
            N.Adventure.buildChapter(ch);
            const nodes = adv.nodes
              .filter(n => WAY.has(n.type))
              .map(n => {
                const out = {
                  type: n.type,
                  name: n.name || '',
                  bg: n.bg || null,
                  ch,
                  indoor: !!N.DAYTIME?.indoorNode?.(n),
                  weather: 'weather' in n ? n.weather : undefined,
                  chapter_boss: !!n.chapterBoss,
                };
                if (n.type === 'gym' && n.gym) {
                  const gTeam = ST.gymTeam ? ST.gymTeam(ch, n.gym) : (n.gym.team || []);
                  out.gym = {
                    leader: n.gym.leader || n.name || '',
                    double: !!n.gym.double,
                    power: n.gym.power || 1,
                    team: gTeam.map(([id, lv]) => [id, lv]),
                  };
                } else if (n.type === 'trainer') {
                  out.trainer = {
                    name: n.trainer || '',
                    team: Array.isArray(n.team) ? n.team.map(e => [e[0], e[1], e[2] || 0]) : null,
                    power: n.power ?? null,
                    gym_trainer: !!n.gymTrainer,
                    league: !!n.league,
                    rank: n.rank || 0,
                    stat_mult: n.statMult || 1,
                  };
                } else if (n.type === 'static') {
                  out.static_foe = { id: n.id, level: n.level, shiny: !!n.shiny, power: n.power ?? null };
                }
                return out;
              });
            return nodes;
          };
          const dayNodes = buildVariant('day');
          const nightNodes = buildVariant('night');
          try { N.DAYTIME?.force?.(null); } catch {}
          leagueChapters[String(ch)] = {
            ch,
            reg: chData.reg || ST.regionOf(ch)?.key || 'kanto',
            has_heal: !!heal,
            gym_day: gymStep ? {
              name: gymStep.name || '',
              leader: gymStep.leader || gymStep.name || '',
              double: !!gymStep.double,
              power: gymStep.power || 1,
              team: (gymStep.team || []).map(([id, lv]) => [id, lv || C.MAX_LEVEL]),
            } : null,
            gym_night: gymStep?.atNight ? {
              name: gymStep.atNight.name || gymStep.name || '',
              leader: gymStep.atNight.leader || gymStep.leader || gymStep.name || '',
              double: !!(gymStep.atNight.double ?? gymStep.double),
              power: gymStep.atNight.power ?? gymStep.power ?? 1,
              team: (gymStep.atNight.team || gymStep.team || []).map(([id, lv]) => [id, lv || C.MAX_LEVEL]),
            } : null,
            story_nodes_day: dayNodes,
            story_nodes_night: nightNodes,
          };
        }
      });

      // Extract non-league story chapters (for XP grind routes & early story gyms)
      const storyChapters = {};
      const stStory = G.freshState();
      G.sandbox(stStory, () => {
        const W_RE = /gift|static|npc-trade|pokeflute|squirt-bottle|roaming|honey-tree|pokemon-ranger|feebas-tile/;
        const cleanPool = (arr) => (arr || [])
          .filter(e => e && e.w > 0)
          .map(e => ({ id: e.id, min: e.min, max: e.max, w: e.w }));
        const evolveLevelOnly = (id, lv, dexMax) => {
          let cs = id;
          while (true) {
            const ev = (N.EVOLUTIONS?.[cs] || []).find(
              e => e.level != null && e.level <= lv && (N.FORMS?.baseOf?.(e.to) ?? e.to) <= dexMax,
            );
            if (!ev) break;
            cs = ev.to;
          }
          return cs;
        };
        const applyK = (arr) => {
          const seen = new Set(arr.map(e => e.id));
          const extra = [];
          for (const e of arr) {
            let pre = e.id;
            while (G.PREVO?.[pre] && !G.DEX[G.PREVO[pre].from]?.baby) pre = G.PREVO[pre].from;
            if (pre !== e.id && !seen.has(pre) && !G.isLegend(pre)) {
              seen.add(pre);
              e.w /= 2;
              extra.push({ ...e, id: pre });
            }
          }
          return arr.concat(extra);
        };
        const rawSe = (areas, ch, lv) => {
          const out = [];
          for (const area of areas || []) {
            const rows = N.ENCOUNTERS?.[area] || [];
            const allStatic = rows.every(r => /static/.test(r[4]));
            for (let [xt, Dt, Ht, fs, os, cs] of rows) {
              if ((W_RE.test(os) && !/walk|surf|rod/.test(os) && !(allStatic && /static/.test(os))) || Ht >= 100) continue;
              let Pt = N.DAYTIME ? N.DAYTIME.weight(xt, fs, cs, area) : fs;
              if (!Pt) continue;
              const sn = /walk/.test(os);
              if (/rod/.test(os) && !sn && !/surf/.test(os)) { Pt *= 0.15; Ht = Math.min(Ht, Dt + 10); }
              else if (/surf/.test(os) && !sn) Pt *= 0.5;
              else if (/headbutt|rock-smash/.test(os) && !sn) Pt *= 0.25;
              if (!(G.isLegend(xt) || G.DEX[xt]?.baby)) {
                out.push(lv
                  ? { id: xt, min: lv[0], max: lv[1], w: Pt }
                  : { id: xt, min: ST.levelAt(ch, Dt), max: ST.levelAt(ch, Ht), w: Pt });
              }
            }
          }
          const rare = (areas || []).flatMap(area => ST.RARE_WILD?.[area] || []);
          const regDexMax = ST.regionOf(ch)?.dex?.[1] ?? 151;
          if (out.length && rare.length) {
            const totalW = out.reduce((s, e) => s + e.w, 0);
            const mn = Math.min(...out.map(e => e.min));
            const mx = Math.max(...out.map(e => e.max));
            for (const entry of rare) {
              const { id: Ht, share: fs = ST.RARE_SHARE, final: os } = typeof entry === 'number' ? { id: entry } : entry;
              const cs = lv ? evolveLevelOnly(Ht, (lv[0] + lv[1]) / 2, regDexMax) : Ht;
              const Pt = os != null && cs !== Ht && !(N.EVOLUTIONS?.[cs] || []).length;
              out.push({ id: cs, min: mn, max: mx, w: totalW * (Pt ? os : fs) });
            }
          }
          return applyK(out);
        };
        const rawMe = (node) => node.pool
          || (node.species && node.lv
            ? node.species.filter(x => !G.DEX[x]?.baby).map(x => ({ id: x, min: node.lv[0], max: node.lv[1], w: 1 }))
            : null);
        const seenUpToCache = new Map();
        const seenUpTo = (ch) => {
          if (seenUpToCache.has(ch)) return seenUpToCache.get(ch);
          const s = new Set();
          const first = Math.max(0, ST.firstChapterOf(ST.regionOf(ch)?.key || 'kanto'));
          for (let c = first; c <= ch; c++) {
            for (const st of ST.CHAPTERS[c]?.steps || []) {
              const list = rawMe(st) || (st.areas ? rawSe(st.areas, c, st.lv) : []);
              for (const e of list) s.add(e.id);
            }
          }
          seenUpToCache.set(ch, s);
          return s;
        };
        const applyLe = (arr, node, ch) => {
          if (!N.WEATHER || !arr.length) return arr;
          let out = arr.map(e => ({ ...e, w: e.w * N.WEATHER.encounterMult(node, e.id) }));
          if (!node?.bg) return out;
          const indoor = !!N.DAYTIME?.indoorNode?.(node);
          const cw = C.CONDITIONAL_WILD;
          if (!cw) return out;
          const conds = new Set([N.DAYTIME?.phase?.()?.key, N.WEATHER.current(node)].filter(Boolean));
          const dexMax = node.dex?.[1] ?? ST.regionOf(ch)?.dex?.[1] ?? 151;
          const seen = seenUpTo(ch);
          const totalW = out.reduce((s, e) => s + e.w, 0);
          const mn = Math.min(...out.map(e => e.min));
          const mx = Math.max(...out.map(e => e.max));
          for (const rule of cw.RULES || []) {
            const matchLoc = rule.area || rule.place
              ? (rule.area ? (node.areas || []).includes(rule.area) : node.name === rule.place)
              : (!indoor && (!rule.bg || rule.bg === node.bg));
            if (!matchLoc) continue;
            const active = (rule.when || []).every(k => conds.has(k));
            if (active && rule.drop) {
              out = out.map(e => rule.drop.includes(e.id) ? { ...e, w: e.w * cw.DROP } : e);
            }
            for (const [spId, share] of rule.add || []) {
              const qn = rule.evolve ? evolveLevelOnly(spId, (mn + mx) / 2, dexMax) : spId;
              if (qn <= dexMax && !G.isLegend(qn) && !G.DEX[qn]?.baby && (rule.only || seen.has(qn))) {
                out.push({ id: qn, min: mn, max: mx, w: totalW * share * (active ? 1 : (cw.OFF ?? 0)) });
              }
            }
          }
          return out;
        };
        const buildRawTe = (node, ch) => {
          const habKey = node?.habitat
            ? node.habitat
            : node?.areas?.length
              ? `${node.name}|${node.areas.join('+')}`
              : node?.species?.length
                ? `${node.name}|species`
                : null;
          let raw;
          if (habKey && N.HABITATS?.[habKey]) {
            raw = (N.Adventure.zonePool?.(node, ch) || [])
              .filter(e => e.w > 0)
              .sort((a, b) => a.id - b.id);
          } else if (rawMe(node)) {
            raw = applyLe(rawMe(node).map(e => ({ ...e })), node, ch);
          } else {
            const base = rawSe(node.areas, ch, node.lv);
            raw = base.length
              ? applyLe(base, node, ch)
              : rawSe(ST.CHAPTERS[ch].steps.flatMap(x => x.areas || []), ch, ST.bandOf?.(ch) || node.lv);
          }
          if (node?.dex) {
            raw = raw.filter(e => e.id >= node.dex[0] && e.id <= node.dex[1]);
          }
          return cleanPool(raw);
        };
        const buildClassPools = (ch, classesSpec, nodeObj, basePool, isGymTrainer) => {
          const clsList = ST.classesOf ? ST.classesOf(ch, classesSpec, nodeObj) : [];
          if (!clsList.length) {
            return [{ f: false, duo: false, pool: basePool }];
          }
          if (isGymTrainer && classesSpec?.length) {
            return clsList.map(c => ({ f: !!c.f, duo: !!c.duo, pool: basePool }));
          }
          const matched = [];
          for (const c of clsList) {
            const ct = ST.CLASS_TYPES?.[c.sprite];
            const sub = ct
              ? basePool.filter(e => (G.DEX[e.id]?.types || []).some(t => ct.includes(t)))
              : basePool;
            if (sub.length) matched.push({ f: !!c.f, duo: !!c.duo, pool: sub });
          }
          if (matched.length) return matched;
          return clsList.map(c => ({ f: !!c.f, duo: !!c.duo, pool: basePool }));
        };
        const buildStorySteps = (ch, phaseKey) => {
          const chData = ST.CHAPTERS[ch];
          if (!chData || chData.league) return null;
          try { N.DAYTIME?.force?.(phaseKey); } catch {}
          seenUpToCache.clear();
          const adv = N.Adventure.ensure();
          adv.unlocked = 999;
          adv.chapter = ch;
          N.Adventure.buildChapter(ch);
          // Collect materialized gymTrainer nodes for gym steps
          const gymTrainerNodes = adv.nodes.filter(n => n.type === 'trainer' && n.gymTrainer);
          let gtCursor = 0;
          const routeSteps = (chData.steps || []).filter(s => s.kind === 'route');
          const outSteps = [];
          for (const s of chData.steps || []) {
            if (s.kind === 'route' && (s.night || s.day) && N.DAYTIME && (phaseKey === 'night') !== !!s.night) {
              continue;
            }
            const sn = {
              name: s.name || '',
              bg: s.bg || null,
              fallback: s.fallback || null,
              scene: s.scene || null,
              indoor: !!s.indoor,
              climate: s.climate || null,
              habitat: s.habitat || null,
              ch,
              areas: s.areas || null,
              species: s.species || null,
              dex: s.dex || null,
            };
            const indoor = !!N.DAYTIME?.indoorNode?.(sn);
            const weather = 'weather' in s ? s.weather : undefined;
            if (s.kind === 'route') {
              const rIdx = routeSteps.indexOf(s);
              const lv = s.lv || (ST.routeBand ? ST.routeBand(ch, rIdx, routeSteps.length) : null);
              const probeNode = { ...sn, type: 'wild', lv, ...(s.pool && !s.wild ? { pool: s.pool } : {}) };
              let wildPool = [];
              try { wildPool = buildRawTe(probeNode, ch); } catch {}
              const tProbeNode = { ...sn, type: 'trainer', lv, ...(s.pool && !s.wild ? { pool: s.pool } : {}) };
              let tBasePool = wildPool;
              if (s.pool && !s.wild) {
                try { tBasePool = buildRawTe(tProbeNode, ch); } catch {}
              }
              const classPools = (s.trainers || 0) > 0
                ? buildClassPools(ch, s.classes, tProbeNode, tBasePool, false)
                : [];
              const regKey = ST.regionOf(ch)?.key || 'kanto';
              const phenomKind = C.PHENOMENA && s.wild && C.PHENOMENA.REGIONS?.includes(regKey)
                ? Object.entries(C.PHENOMENA.KINDS || {}).find(([, v]) => (v.bg || []).includes(s.bg))?.[0] ?? null
                : null;
              outSteps.push({
                kind: 'route',
                name: s.name || '',
                bg: s.bg || null,
                indoor,
                weather,
                wild: s.wild || 0,
                trainers: s.trainers || 0,
                tsize: Array.isArray(s.tsize) ? [s.tsize[0], s.tsize[1]] : null,
                item: !!s.item,
                candy: s.candy || null,
                quest_find_p: s.questFind?.p ?? null,
                has_lv: !!lv,
                dex: Array.isArray(s.dex) ? [s.dex[0], s.dex[1]] : null,
                wild_pool: wildPool,
                class_pools: classPools,
                has_phenom: !!phenomKind,
              });
            } else if (s.kind === 'heal') {
              outSteps.push({ kind: 'heal', name: s.name || '' });
            } else if (s.kind === 'trainer') {
              const team = ST.trainerTeam ? ST.trainerTeam(ch, s) : (s.team || []);
              outSteps.push({
                kind: 'trainer',
                name: s.name || '',
                weather,
                indoor,
                chapter_boss: !!s.chapterBoss,
                trainer: {
                  name: s.trainer || s.name || '',
                  team: team.map(e => [e[0], e[1], e[2] || 0]),
                  power: s.power ?? null,
                  gym_trainer: false,
                  league: false,
                  rank: s.rank || 0,
                  stat_mult: s.statMult || 1,
                },
              });
            } else if (s.kind === 'static') {
              if (s.night && phaseKey !== 'night') continue;
              if (s.day && phaseKey === 'night') continue;
              const lv = ST.staticLevel ? ST.staticLevel(ch, s) : (s.level || 50);
              outSteps.push({
                kind: 'static',
                name: s.name || '',
                weather,
                indoor,
                chapter_boss: !!s.chapterBoss,
                chance: s.chance ?? null,
                once: s.once || null,
                static_foe: { id: s.id, level: lv, shiny: !!s.shiny, power: s.power ?? null },
              });
            } else if (s.kind === 'gym') {
              const g = (phaseKey === 'night' && s.atNight) ? { ...s, ...s.atNight } : s;
              const gTeam = ST.gymTeam ? ST.gymTeam(ch, g) : (g.team || []);
              // Attach materialized gym trainers belonging to this gym step
              const gts = [];
              while (gtCursor < gymTrainerNodes.length && gymTrainerNodes[gtCursor].name === s.name) {
                const gn = gymTrainerNodes[gtCursor++];
                const pool = cleanPool(gn.pool || []);
                const cp = buildClassPools(ch, gn.classes, gn, pool, true);
                gts.push({
                  power: gn.power ?? null,
                  has_lv: !!gn.lv,
                  dex: Array.isArray(gn.dex) ? [gn.dex[0], gn.dex[1]] : null,
                  class_pools: cp,
                });
              }
              outSteps.push({
                kind: 'gym',
                name: g.name || '',
                weather,
                indoor,
                gym_trainers: gts,
                gym: {
                  leader: g.leader || g.name || '',
                  double: !!g.double,
                  power: g.power || 1,
                  team: gTeam.map(([id, lv]) => [id, lv]),
                },
              });
            }
          }
          return outSteps;
        };
        for (let ch = 0; ch < (ST.CHAPTERS || []).length; ch++) {
          const chData = ST.CHAPTERS[ch];
          if (!chData || chData.league) continue;
          const regObj = ST.regionOf(ch);
          const regKey = chData.reg || regObj?.key || 'kanto';
          const stepsDay = buildStorySteps(ch, 'day');
          const stepsNight = buildStorySteps(ch, 'night');
          try { N.DAYTIME?.force?.(null); } catch {}
          storyChapters[String(ch)] = {
            ch,
            reg: regKey,
            ace: ST.aceOf ? (ST.aceOf(ch) ?? C.MAX_LEVEL) : C.MAX_LEVEL,
            first_chapter: ST.firstChapterOf ? ST.firstChapterOf(regKey) : 0,
            mythical: regObj?.mythical
              ? { id: regObj.mythical.id, level: ST.levelAt ? ST.levelAt(ch, regObj.mythical.level) : 50 }
              : null,
            steps_day: stepsDay || [],
            steps_night: stepsNight || [],
          };
        }
      });

      // Extract BASE_EXP & XP growth config (for exact xp_trials parity)
      const baseExp = {};
      for (const [k, v] of Object.entries(N.BASE_EXP || {})) {
        const id = Number(k);
        const val = Number(v);
        if (Number.isInteger(id) && Number.isFinite(val)) baseExp[String(id)] = val;
      }
      const growthSegments = [
        { from: C.XP_GROWTH_FROM ?? 10, step: ST.REGIONS?.[0]?.ace?.[1] ?? 8 },
        ...(ST.REGIONS || [])
          .filter(r => r && r.base)
          .map(r => ({ from: r.base, step: r.ace?.[1] ?? 8 }))
          .sort((a, b) => a.from - b.from),
      ];
      const regionXp = {};
      for (const r of ST.REGIONS || []) {
        if (!r?.key) continue;
        regionXp[r.key] = C.REGION_XP?.[r.key] ?? r.xp ?? 1;
      }
      const diurnalIds = [];
      for (const p of pokemon) {
        try {
          if (N.DAYTIME?.diurnal?.(p.id)) diurnalIds.push(p.id);
        } catch {}
      }
      const rarityTiers = {};
      for (const p of pokemon) {
        try {
          const t = G.tierOf?.(p.id);
          if (t && typeof t.i === 'number') rarityTiers[String(p.id)] = t.i;
          else if (typeof t === 'number') rarityTiers[String(p.id)] = t;
        } catch {}
      }
      const xpConfig = {
        chapter_time_ratio: C.CHAPTER_TIME_RATIO ?? Math.pow((C.PACE?.lastMin ?? 400) / (C.PACE?.firstMin ?? 10), 1 / ((C.PACE?.chapters ?? 14) - 1)),
        xp_low_below: C.XP_LOW?.BELOW ?? 10,
        xp_low_max: C.XP_LOW?.MAX ?? 3,
        xp_wins_per_level: C.XP_WINS_PER_LEVEL ?? 15,
        xp_growth_from: C.XP_GROWTH_FROM ?? 10,
        xp_scale: C.XP_SCALE ?? 3,
        xp_growth_extra: C.XP_GROWTH_EXTRA ?? 1,
        xp_base_ref: C.XP_BASE_REF ?? 60,
        xp_active_bonus: C.XP_ACTIVE_BONUS ?? 1.1,
        buddy_xp_mult: C.BUDDY_XP_MULT ?? 1.3,
        offline_xp_mult: C.OFFLINE_XP_MULT ?? 1,
        rank_xp: C.UNDERGROUND?.RANK_XP ?? 1.5,
        candy_level_share: C.CANDY_LEVEL_SHARE ?? 0.5,
        buddy_kos: Array.isArray(C.BUDDY_KOS) ? [...C.BUDDY_KOS] : [10, 15, 25, 40, 60, 80],
        buddy_ramp_level: C.BUDDY_RAMP_LEVEL ?? 0,
        region_xp: regionXp,
        league_trainer_xp: { ...(C.LEAGUE_TRAINERS?.xp || {}) },
        growth_segments: growthSegments,
        stage_odds: Array.isArray(C.STAGE_ODDS) ? [...C.STAGE_ODDS] : [70, 25, 5],
        trainer_level_bonus: Array.isArray(C.TRAINER_LEVEL_BONUS) ? [...C.TRAINER_LEVEL_BONUS] : [0, 1],
        trainer_evolved_chance: C.TRAINER_EVOLVED_CHANCE ?? 0.75,
        trainer_item_evo_level: C.TRAINER_ITEM_EVO_LEVEL ?? 40,
        item_event_chance: C.ITEM_EVENT_CHANCE ?? 0.7,
        night_sleep: C.NIGHT_SLEEP ?? 0.35,
        mew_chance: ST.MEW_CHANCE ?? 3e-4,
        level_cap_margin: C.LEVEL_CAP_MARGIN ?? 5,
        phenom_chance: Array.isArray(C.PHENOMENA?.CHANCE) ? [...C.PHENOMENA.CHANCE] : [0.05, 0.1],
        phenom_item: C.PHENOMENA?.ITEM ?? 0.2,
        diurnal_ids: diurnalIds,
        rarity_tiers: rarityTiers,
      };

      const fights = catalog(N, verInfo);

      // Extract evolutions forward map (to identify final evolutions if needed)
      const evolutions = JSON.parse(JSON.stringify(N.EVOLUTIONS || {}));
      const config = JSON.parse(JSON.stringify(C));
      const megaGems = (N.MEGA_GEMS || []).map(g => ({
        key: g.key,
        mega: g.mega,
        base: g.base ?? (N.FORMS?.baseOf?.(g.mega) ?? g.mega),
        where: g.where || null,
        reg: g.reg || null,
        raid: !!g.raid,
      }));

      // CandyRun & WorldBoss static config helpers
      const candyTypes = [...(N.CandyRun?.TYPES || [])];
      const raidBosses = MR?.BOSSES ? [...MR.BOSSES] : [];
      const raidPlaces = JSON.parse(JSON.stringify(N.Raids?.PLACES || C.RAID?.PLACES || {}));
      const candyTrainerClasses = [
        ...(ST.TRAINER_CLASSES_HOENN || []),
        ...(ST.TRAINER_CLASSES_SINNOH || []),
      ].map(c => ({ f: !!c?.f, duo: !!c?.duo }));
      const trainerNamesLen = (ST.TRAINER_NAMES || []).length;
      const trainerNamesFLen = (ST.TRAINER_NAMES_F || []).length;
      const formsTags = (N.FORMS?.LIST || []).map(f => ({ id: f.id, base: f.base, tag: f.tag || null }));

      const resolvedBuild = verInfo.build
        || (verInfo.file && /^app\.([0-9a-f]+)\.js$/i.exec(verInfo.file)?.[1])
        || (verInfo.sha256 ? verInfo.sha256.slice(0, 10) : null);

      return {
        meta: {
          ...verInfo,
          build: resolvedBuild,
          fo: foSalt,
          extractedAt: new Date().toISOString(),
        },
        rng_probe: rngProbe,
        types,
        type_chart: JSON.parse(JSON.stringify(N.TYPE_CHART)),
        config,
        status,
        pokemon,
        moves,
        evolutions,
        mega_gems: megaGems,
        mega_raid_bosses: raidBosses,
        raid_places: raidPlaces,
        forms_tags: formsTags,
        candy_trainer_classes: candyTrainerClasses,
        trainer_names_len: trainerNamesLen,
        trainer_names_f_len: trainerNamesFLen,
        legend_zones: legendZones,
        mega_chapters: megaChapters,
        regions,
        league_chapters: leagueChapters,
        story_chapters: storyChapters,
        base_exp: baseExp,
        xp_config: xpConfig,
        candy_types: candyTypes,
        fights,
      };
    }, { verInfo: ver, foSalt: fo });

    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(data));
    return { out, meta: data.meta, counts: {
      pokemon: data.pokemon.length,
      moves: Object.keys(data.moves).length,
      legend_zones: data.legend_zones.length,
      mega_chapters: data.mega_chapters.length,
      fights: data.fights.length,
    } };
  } finally {
    await engine.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const res = await extractGameData(opts);
  console.log('Extracted game_data.json:', JSON.stringify(res, null, 2));
}
