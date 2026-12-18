/**
 * Pure-frontend Web Worker pool for the Rust WASM battle & search engine.
 *
 * - Compiles `pokecatch_wasm_bg.wasm` once on the main thread and broadcasts the
 *   compiled `WebAssembly.Module` + `game_data.json` buffer to N workers.
 * - Shards candidate screening, 1-swap / 2-swap / Beam search,
 *   and 200/1000-run final evaluations across all CPU cores with live progress.
 * - Supports `search_box` / `search_target`, and exact `(id, shiny)` recommend bans.
 * - Supports instant `cancelAll()` (terminating busy workers and respawning clean ones).
 */

import {
  buildSubstituteTeams,
  summarizeSubstitute,
  validateSubstitute,
} from '/js/substitute.mjs';

export const TIER_CONFIG = {
  fast: {
    key: 'fast',
    label: '快速 · 200 局',
    screen: 24,
    confirm: 48,
    finalRuns: 200,
    swapRounds: 8,
    swapCands: 32,
    beamWidth: 2,
    twoSwap: true,
  },
  deep: {
    key: 'deep',
    label: '深度 · 1000 局',
    screen: 48,
    confirm: 120,
    finalRuns: 1000,
    swapRounds: 10,
    swapCands: 40,
    beamWidth: 3,
    twoSwap: true,
  },
};

function beats(a, b) {
  const EPS = 1e-9;
  if (Math.abs(a.rate - b.rate) > EPS) return a.rate > b.rate;
  return a.prog > b.prog + EPS;
}

function teamSig(team) {
  return team.map((m) => m.uid).sort().join(',');
}

/** Normalize UI/CLI exclude into precise `{ id, shiny }` list for WASM. */
export function normalizeExclude(raw) {
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  const push = (id, shiny) => {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return;
    const key = `${n}:${shiny ? 1 : 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: n, shiny: !!shiny });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object' && item.id != null) push(item.id, !!item.shiny);
      else if (typeof item === 'string' && item.includes(':')) {
        const [id, s] = item.split(':');
        push(id, s === '1' || s === 'true');
      } else push(item, false);
    }
  } else if (raw instanceof Set) {
    for (const item of raw) {
      if (typeof item === 'string' && item.includes(':')) {
        const [id, s] = item.split(':');
        push(id, s === '1');
      } else push(item, false);
    }
  }
  return out;
}

function fitsTeam(fight, team, cand, pokeMap, apartMap) {
  const elite = fight.kind === 'league' || fight.kind === 'elite' || fight.kind === 'legmega';
  const cp = pokeMap.get(cand.id);
  if (!cp) return false;
  let legends = cp.is_legend ? 1 : 0;
  for (const m of team) {
    if (m.uid === cand.uid) return false;
    if (apartMap.get(m.id)?.has(cand.id) || apartMap.get(cand.id)?.has(m.id)) return false;
    const mp = pokeMap.get(m.id);
    if (!mp) continue;
    if (elite) {
      if (mp.species_id === cp.species_id) return false;
      if (mp.is_legend) legends++;
    } else if (mp.being_id === cp.being_id) {
      return false;
    }
  }
  if (elite && legends > 1) return false;
  return true;
}

export class WasmPool {
  constructor(size) {
    const hw = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    this.size = Math.max(2, Math.min(size || hw, 12));
    this.wasmModule = null;
    this.dataBytes = null;
    this.gameData = null;
    this.meta = null;
    this.fights = [];
    this.pokemonList = [];
    this.pokeMap = new Map();
    this.apartMap = new Map();
    this.workers = [];
    this.nextId = 1;
    this.gen = 0;
    this.pending = new Map();
    this.queue = [];
    this.ready = false;
  }

  async init(onStatus) {
    onStatus?.('正在加载本地 WASM 引擎与游戏数据…');
    const [wasmResp, dataResp] = await Promise.all([
      fetch('/wasm/pokecatch_wasm_bg.wasm'),
      fetch('/data/game_data.json'),
    ]);
    if (!wasmResp.ok) throw new Error(`无法加载 WASM 引擎（HTTP ${wasmResp.status}），请先执行 npm run wasm:build`);
    if (!dataResp.ok) throw new Error(`无法加载 game_data.json（HTTP ${dataResp.status}），请先执行 npm run wasm:data`);

    const [wasmBuf, dataBuf] = await Promise.all([wasmResp.arrayBuffer(), dataResp.arrayBuffer()]);
    this.wasmModule = await WebAssembly.compile(wasmBuf);
    this.dataBytes = new Uint8Array(dataBuf);

    // Parse lightweight metadata on main thread for catalog, names, and teamApart rules
    const text = new TextDecoder('utf-8').decode(this.dataBytes);
    const parsed = JSON.parse(text);
    this.gameData = parsed;
    this.meta = parsed.meta || {};
    this.fights = parsed.fights || [];
    this.pokemonList = (parsed.pokemon || []).map((p) => ({
      id: p.id,
      num: p.num,
      name: p.name,
      types: p.types || [],
      is_mega: !!p.is_mega,
      is_legend: !!p.is_legend,
      is_art: !!p.is_art,
      base_id: p.base_id ?? p.id,
      being_id: p.being_id ?? p.id,
      species_id: p.species_id ?? p.id,
    }));
    this.pokeMap = new Map(this.pokemonList.map((p) => [p.id, p]));
    this.apartMap = new Map();
    for (const pair of parsed.config?.TEAM_APART || []) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const [id, list] = pair;
      if (!this.apartMap.has(id)) this.apartMap.set(id, new Set());
      for (const other of list || []) {
        this.apartMap.get(id).add(other);
        if (!this.apartMap.has(other)) this.apartMap.set(other, new Set());
        this.apartMap.get(other).add(id);
      }
    }

    onStatus?.(`正在启动 ${this.size} 核 Web Worker 池…`);
    await this._spawnAll();
    this.ready = true;
    return { meta: this.meta, fights: this.fights, cores: this.size, gameData: this.gameData };
  }

  async _spawnOne() {
    const w = new Worker('/js/wasm-worker.js', { type: 'module' });
    const slot = { worker: w, busy: false, ready: false, currentId: null };
    await new Promise((resolve, reject) => {
      const onMsg = (ev) => {
        const m = ev.data;
        if (m?.type === 'ready') {
          slot.ready = true;
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          resolve();
        } else if (m?.type === 'init-error') {
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          reject(new Error(m.message || 'Worker 初始化失败'));
        }
      };
      const onErr = (err) => {
        w.removeEventListener('message', onMsg);
        w.removeEventListener('error', onErr);
        reject(new Error(err?.message || 'Worker 启动异常'));
      };
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      w.postMessage({ type: 'init', wasmModule: this.wasmModule, dataBytes: this.dataBytes });
    });

    w.onmessage = (ev) => {
      const m = ev.data;
      if (!m || m.id == null) return;
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      slot.busy = false;
      slot.currentId = null;
      this._drain();
      if (!p) return;
      if (m.type === 'result') p.resolve(m.data);
      else p.reject(new Error(m.message || 'WASM 调用失败'));
    };
    w.onerror = (err) => {
      if (slot.currentId != null) {
        const p = this.pending.get(slot.currentId);
        this.pending.delete(slot.currentId);
        if (p) p.reject(new Error(err?.message || 'Worker 运行异常'));
      }
      slot.busy = false;
      slot.currentId = null;
      this._drain();
    };
    return slot;
  }

  async _spawnAll() {
    for (const s of this.workers) {
      try { s.worker.terminate(); } catch {}
    }
    this.workers = await Promise.all(Array.from({ length: this.size }, () => this._spawnOne()));
  }

  _drain() {
    while (this.queue.length) {
      const idle = this.workers.find((s) => s.ready && !s.busy);
      if (!idle) return;
      const task = this.queue.shift();
      if (task.gen !== this.gen) {
        task.reject(new DOMException('已取消', 'AbortError'));
        continue;
      }
      idle.busy = true;
      idle.currentId = task.id;
      this.pending.set(task.id, task);
      idle.worker.postMessage({ type: 'call', id: task.id, req: task.req });
    }
  }

  call(req, gen = this.gen) {
    if (gen !== this.gen) {
      return Promise.reject(new DOMException('已取消', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.queue.push({ id, req, resolve, reject, gen });
      this._drain();
    });
  }

  /** Immediately cancel all in-flight tasks by terminating busy workers & respawning replacements. */
  cancelAll() {
    this.gen++;
    const abortErr = new DOMException('已停止', 'AbortError');
    for (const task of this.queue) task.reject(abortErr);
    this.queue = [];
    for (const [, p] of this.pending) p.reject(abortErr);
    this.pending.clear();

    const busyIdxs = [];
    this.workers.forEach((s, idx) => {
      if (s.busy) {
        try { s.worker.terminate(); } catch {}
        s.ready = false;
        s.busy = false;
        busyIdxs.push(idx);
      }
    });
    if (busyIdxs.length) {
      Promise.all(
        busyIdxs.map(async (idx) => {
          const fresh = await this._spawnOne();
          this.workers[idx] = fresh;
          this._drain();
        }),
      ).catch(() => {});
    }
  }

  /** Parallel evaluation of `teams` across all workers, calling `onChunk` after each batch. */
  async scoreTeamsParallel(fight, teams, seedStart, count, gen, onChunk) {
    if (!teams.length) return [];
    const chunkSize = Math.max(1, Math.ceil(teams.length / (this.size * 2)));
    const chunks = [];
    for (let i = 0; i < teams.length; i += chunkSize) {
      chunks.push({ start: i, slice: teams.slice(i, i + chunkSize) });
    }
    const results = new Array(teams.length);
    await Promise.all(
      chunks.map(async ({ start, slice }) => {
        const res = await this.call(
          {
            op: 'score_teams',
            fight,
            teams: slice.map((t) => t.map((e) => e.mon || e)),
            seed_start: seedStart,
            count,
          },
          gen,
        );
        for (let k = 0; k < res.length; k++) results[start + k] = res[k];
        onChunk?.(slice.length * count);
      }),
    );
    return results;
  }

  /** Parallel final evaluation of 1 team over `finalRuns` seeds (`1000..1000+finalRuns-1`). */
  async runFinalParallel(fight, team, finalRuns, gen, onChunk) {
    const monTeam = team.map((e) => e.mon || e);
    const seedList = Array.from({ length: finalRuns }, (_, i) => 1000 + i);
    const chunkSize = Math.max(10, Math.ceil(finalRuns / (this.size * 2)));
    const chunks = [];
    for (let i = 0; i < seedList.length; i += chunkSize) {
      chunks.push(seedList.slice(i, i + chunkSize));
    }
    const parts = await Promise.all(
      chunks.map(async (seeds) => {
        const res = await this.call({ op: 'run_trials', fight, team: monTeam, seeds }, gen);
        onChunk?.(seeds.length);
        return res;
      }),
    );
    const trials = parts.flatMap((p) => p.trials || []);
    const wins = trials.filter((t) => t.win).length;
    const errors = trials.filter((t) => t.error).length;
    const progSum = trials.reduce((s, t) => s + (t.prog || 0), 0);
    const winSteps = trials.filter((t) => t.win).map((t) => t.steps || 0);
    const stepsAvg = winSteps.length
      ? winSteps.reduce((s, x) => s + x, 0) / winSteps.length
      : trials.length
        ? trials.reduce((s, t) => s + (t.steps || 0), 0) / trials.length
        : 0;
    return {
      n: trials.length,
      wins,
      rate: trials.length ? wins / trials.length : 0,
      pct: trials.length ? +((wins / trials.length) * 100).toFixed(1) : 0,
      prog: trials.length ? progSum / trials.length : 0,
      score: wins + 0.5 * progSum,
      stepsAvg,
      errors,
      trials,
    };
  }

  /**
   * Build standardized FightSpec for a catalog entry (applies static template fields for timed events).
   */
  buildFightSpec(entry, shinyBonuses = null) {
    const tpl = entry.template || {};
    const spec = {
      key: entry.key,
      kind: entry.kind,
      id: entry.id || 0,
      foe: entry.foe || tpl.boss || entry.id || 0,
      reg: entry.reg || '',
      tier: entry.tier || 0,
      chroma: entry.chroma || 0,
      step: entry.step || 0,
      ch: entry.ch || 0,
      from: entry.from || 0,
      mch: entry.mch || null,
      weather: tpl.weather || entry.weather || null,
      is_night: !!tpl.is_night,
      phase: entry.phase || null,
      shiny_bonuses: shinyBonuses || {},
    };
    if (entry.kind === 'raid') {
      spec.raid_boss = tpl.boss || entry.foe || entry.id || 150;
      const offers = tpl.offers || [];
      const picks = new Set(tpl.pick || offers.slice(0, 2).map((o) => o.key));
      spec.raid_allies = offers
        .filter((o) => picks.has(o.key))
        .flatMap((o) => o.mons || [])
        .map((m, i) => ({
          uid: `ra${i}`,
          id: m.id,
          level: m.level || 100,
          rank: m.rank || 0,
          shiny: !!m.shiny,
        }));
    }
    if (entry.kind === 'candy') {
      // Offline UI must pass an explicit day type; do not inherit stale catalog/snapshot type.
      const candyType = entry.type || '';
      if (!candyType) {
        throw new Error('糖果工厂缺少日属性：请先选择今日敌方属性（勿用默认值硬算）');
      }
      spec.candy_type = candyType;
      spec.candy_day = tpl.day || entry.day || '2026-01-01';
      spec.candy_start = Math.max(1, Math.floor(+(entry.start ?? tpl.start ?? 1)));
      spec.candy_dex_max = 493;
      spec.candy_max_floor = 200;
      spec.casino_ok = tpl.casinoOk != null ? !!tpl.casinoOk : true;
    }
    if (entry.kind === 'underground') {
      spec.under_theme = entry.theme || tpl.theme || 'volcanic';
      spec.under_start = tpl.start || 150;
      spec.under_best = tpl.best || 179;
      spec.under_dex_max = tpl.dexMax || 493;
      // Must match CONFIG.UNDERGROUND.FLOORS (1000). Hardcoding 300 capped strong teams at median 300.
      spec.under_max_floor = Math.max(
        1,
        Math.floor(+(this.gameData?.config?.UNDERGROUND?.FLOORS || tpl.maxFloor || 1000)),
      );
      spec.under_force_max_level = true;
      // Offline UI assumes progressed save (badges → Adventure `_t()` casino). Matches extension casinoOk.
      spec.casino_ok = tpl.casinoOk != null ? !!tpl.casinoOk : true;
    }
    if (entry.kind === 'wb' && entry.phase === 'shield') {
      spec.wb_boost = 1.0;
    }
    return spec;
  }

  /**
   * Full-dex parallel recommend search (`recommend` ladder 0..rankCap, stop at lowest 100% win rank).
   * Shards every search round + 200/1000 final evaluation across all Web Workers.
   */
  async runRecommend(entry, { tier = 'fast', exclude = [], excludeIds = [], shinyBonuses = null, onProgress } = {}) {
    const gen = this.gen;
    const t0 = performance.now();
    const cfg = TIER_CONFIG[tier] || TIER_CONFIG.fast;
    const fight = this.buildFightSpec(entry, shinyBonuses);
    const banned = normalizeExclude(exclude.length ? exclude : excludeIds);

    // Special case 1: WorldBoss Shield (deterministic damage planner over full dex at Lv.100 Rank 5)
    if (fight.kind === 'wb' && fight.phase === 'shield') {
      // Single-op path: no live trial counter — indeterminate footer (total=0).
      onProgress?.({ label: '计算世界首领护盾最高伤害阵容…', runs: 0, total: 0 });
      const poolResp = await this.call(
        { op: 'recommend_pool', fight, rank: 5, exclude: banned, limit: 120 },
        gen,
      );
      onProgress?.({ label: '护盾伤害排序…', runs: 0, total: 0 });
      const wb = await this.call(
        {
          op: 'wb_shield',
          pool: poolResp.pool.map((e) => e.mon || e),
          left: 3,
          boost: fight.wb_boost || 1.0,
        },
        gen,
      );
      const bestTeam = wb.teams?.[0]?.team || [];
      return {
        mode: 'wb-shield',
        fight: entry.key,
        title: entry.title,
        kind: entry.kind,
        tier: cfg.key,
        tierLabel: cfg.label,
        exclude: banned,
        excludeIds: banned.map((e) => e.id),
        rank: 5,
        stable: true,
        damage: wb.teams?.[0]?.expected || 0,
        low: wb.teams?.[0]?.low || 0,
        high: wb.teams?.[0]?.high || 0,
        totalDamage: wb.total_expected || 0,
        wbTeams: wb.teams || [],
        team: bestTeam.map((m) => this._enrichMon(m)),
        ladder: [],
        totalRuns: 0,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    // Underground: full-dex probe+swap search (never heuristic top-3 alone).
    if (fight.kind === 'underground') {
      onProgress?.({
        label: `地下通道全图鉴推荐 · ${cfg.label}（探针换人 + 深度 MC…）`,
        runs: 0,
        total: 0,
      });
      const res = await this.call(
        { op: 'search_under_recommend', fight, tier, exclude: banned },
        gen,
      );
      onProgress?.({ label: '地下通道推荐完成', runs: 0, total: 0 });
      return {
        mode: 'underground',
        fight: entry.key,
        title: entry.title,
        kind: entry.kind,
        tier: cfg.key,
        tierLabel: cfg.label,
        exclude: banned,
        excludeIds: banned.map((e) => e.id),
        rank: res.rank ?? 5,
        stable: false,
        depth: +Number(res.mean_floor || 0).toFixed(1),
        median: res.p50 || 0,
        reach: {
          f150: +((res.reach_150 || 0) * 100).toFixed(1),
          f200: +((res.reach_200 || 0) * 100).toFixed(1),
        },
        geodeLegend: +Number(res.geode_legend || 0).toFixed(2),
        geodeSupreme: +Number(res.geode_supreme || 0).toFixed(3),
        n: res.n || 0,
        team: (res.team || []).map((e) => this._enrichMon(e.mon || e)),
        rankTips: [],
        ladder: [],
        totalRuns: res.total_runs || 0,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    // Candy: full-dex probe+swap search (same bug class as underground).
    if (fight.kind === 'candy') {
      onProgress?.({
        label: `糖果工厂全图鉴推荐 · ${cfg.label}（探针换人 + 深度 MC…）`,
        runs: 0,
        total: 0,
      });
      const res = await this.call(
        { op: 'search_candy_recommend', fight, tier, exclude: banned },
        gen,
      );
      onProgress?.({ label: '糖果工厂推荐完成', runs: 0, total: 0 });
      return {
        mode: 'candy',
        fight: entry.key,
        title: entry.title,
        kind: entry.kind,
        tier: cfg.key,
        tierLabel: cfg.label,
        exclude: banned,
        excludeIds: banned.map((e) => e.id),
        rank: res.rank ?? 5,
        stable: false,
        depth: +Number(res.mean_floor || 0).toFixed(1),
        median: res.p50 || 0,
        reach: {
          f10: +((res.reach_10 || 0) * 100).toFixed(1),
          f20: +((res.reach_20 || 0) * 100).toFixed(1),
          f40: +((res.reach_40 || 0) * 100).toFixed(1),
        },
        n: res.n || 0,
        team: (res.team || []).map((e) => this._enrichMon(e.mon || e)),
        ladder: [],
        totalRuns: res.total_runs || 0,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    // Standard full-dex recommend rank ladder (`0..rankCap`, stop at lowest 100% win rank)
    const cap = (fight.kind === 'elite' || fight.kind === 'league') && fight.tier > 0 ? Math.min(5, fight.tier) : 5;
    let grandRuns = 0;
    const ladder = [];
    let bestOverall = null;

    for (let rank = 0; rank <= cap; rank++) {
      if (gen !== this.gen) throw new DOMException('已停止', 'AbortError');
      let rankRuns = 0;
      let rankEst = cfg.finalRuns + cfg.screen * 40 + cfg.confirm * 8;
      const emit = (phase) => {
        onProgress?.({
          label: `${rank} 阶 · ${phase}`,
          rank,
          runs: rankRuns,
          total: Math.max(rankRuns, rankEst),
        });
      };
      emit('生成候选池');

      const poolResp = await this.call(
        { op: 'recommend_pool', fight, rank, exclude: banned, limit: Math.max(72, cfg.swapCands + 24) },
        gen,
      );
      const pool = poolResp.pool || [];
      const seeds = poolResp.seeds || [];
      if (!seeds.length) continue;

      const screenCache = new Map();
      emit(`初筛 ${seeds.length} 组种子队`);
      const seedStats = await this.scoreTeamsParallel(fight, seeds, 0, cfg.screen, gen, (n) => {
        rankRuns += n;
        grandRuns += n;
        emit(`初筛种子队`);
      });
      const rankedSeeds = seeds.map((s, i) => {
        screenCache.set(teamSig(s.map((e) => e.mon || e)), seedStats[i]);
        return { team: s, stats: seedStats[i] };
      });
      rankedSeeds.sort((a, b) => (beats(a.stats, b.stats) ? -1 : beats(b.stats, a.stats) ? 1 : 0));

      const toConfirm = rankedSeeds.slice(0, Math.max(2, cfg.beamWidth)).map((x) => x.team);
      emit(`确认前 ${toConfirm.length} 组`);
      const confirmStats = await this.scoreTeamsParallel(fight, toConfirm, 100, cfg.confirm, gen, (n) => {
        rankRuns += n;
        grandRuns += n;
        emit(`确认种子队`);
      });
      let beam = toConfirm
        .map((t, i) => ({ team: t, stats: confirmStats[i] }))
        .sort((a, b) => (beats(a.stats, b.stats) ? -1 : beats(b.stats, a.stats) ? 1 : 0))
        .slice(0, cfg.beamWidth);

      // Iterative 1-swap hill climbing (Beam width 1 for Fast, 3 for Deep)
      const cands = pool.slice(0, cfg.swapCands);
      for (let round = 1; round <= cfg.swapRounds; round++) {
        if (beam[0].stats.wins === beam[0].stats.n && beam[0].stats.n > 0) break;

        const seen = new Set(beam.map((b) => teamSig(b.team.map((e) => e.mon || e))));
        const uncached = [];
        const cached = [];

        for (const bItem of beam) {
          const base = bItem.team;
          for (let slot = 0; slot < base.length; slot++) {
            const without = base.filter((_, idx) => idx !== slot);
            const withoutMons = without.map((e) => e.mon || e);
            for (const cand of cands) {
              const cm = cand.mon || cand;
              if (!fitsTeam(fight, withoutMons, cm, this.pokeMap, this.apartMap)) continue;
              const trial = [...without.slice(0, slot), cand, ...without.slice(slot)];
              const sig = teamSig(trial.map((e) => e.mon || e));
              if (seen.has(sig)) continue;
              seen.add(sig);
              const hit = screenCache.get(sig);
              if (hit) cached.push({ team: trial, stats: hit });
              else uncached.push({ team: trial, sig });
            }
          }
        }

        if (!uncached.length && !cached.length) break;
        rankEst = rankRuns + uncached.length * cfg.screen + cfg.confirm * 4 + cfg.finalRuns;
        emit(`第 ${round} 轮换人初筛 (${uncached.length} 组)`);

        const freshStats = await this.scoreTeamsParallel(
          fight,
          uncached.map((u) => u.team),
          0,
          cfg.screen,
          gen,
          (n) => {
            rankRuns += n;
            grandRuns += n;
            emit(`第 ${round} 轮换人初筛`);
          },
        );
        const allScreened = [...cached];
        for (let i = 0; i < uncached.length; i++) {
          screenCache.set(uncached[i].sig, freshStats[i]);
          allScreened.push({ team: uncached[i].team, stats: freshStats[i] });
        }
        allScreened.sort((a, b) => (beats(a.stats, b.stats) ? -1 : beats(b.stats, a.stats) ? 1 : 0));

        const topConfirm = allScreened.slice(0, Math.max(4, cfg.beamWidth * 3)).map((x) => x.team);
        emit(`第 ${round} 轮换人确认`);
        const cStats = await this.scoreTeamsParallel(fight, topConfirm, 100, cfg.confirm, gen, (n) => {
          rankRuns += n;
          grandRuns += n;
          emit(`第 ${round} 轮换人确认`);
        });

        const prevBest = beam[0].stats;
        let improved = false;
        const merged = [...beam];
        for (let i = 0; i < topConfirm.length; i++) {
          if (beats(cStats[i], prevBest)) improved = true;
          merged.push({ team: topConfirm[i], stats: cStats[i] });
        }
        merged.sort((a, b) => (beats(a.stats, b.stats) ? -1 : beats(b.stats, a.stats) ? 1 : 0));
        const dedup = [];
        const bSigs = new Set();
        for (const item of merged) {
          const s = teamSig(item.team.map((e) => e.mon || e));
          if (!bSigs.has(s)) {
            bSigs.add(s);
            dedup.push(item);
            if (dedup.length >= cfg.beamWidth) break;
          }
        }
        beam = dedup;
        if (!improved) break;
      }

      // Deep tier: 2-swap local-optimum escape if not yet 100% confirm win
      if (cfg.twoSwap && beam[0].stats.wins < beam[0].stats.n && beam[0].team.length >= 2) {
        const base = beam[0].team;
        const twoCands = pool.slice(0, 14);
        const seenTwo = new Set([teamSig(base.map((e) => e.mon || e))]);
        const twoBatch = [];
        for (let s1 = 0; s1 < base.length; s1++) {
          for (let s2 = s1 + 1; s2 < base.length; s2++) {
            const rem = base.filter((_, idx) => idx !== s1 && idx !== s2);
            const remMons = rem.map((e) => e.mon || e);
            for (let i = 0; i < twoCands.length; i++) {
              const c1 = twoCands[i];
              const m1 = c1.mon || c1;
              if (!fitsTeam(fight, remMons, m1, this.pokeMap, this.apartMap)) continue;
              const with1 = [...rem, c1];
              const with1Mons = [...remMons, m1];
              for (let j = i + 1; j < twoCands.length; j++) {
                const c2 = twoCands[j];
                const m2 = c2.mon || c2;
                if (!fitsTeam(fight, with1Mons, m2, this.pokeMap, this.apartMap)) continue;
                const candTeam = [...with1, c2];
                const sig = teamSig(candTeam.map((e) => e.mon || e));
                if (seenTwo.has(sig) || screenCache.has(sig)) continue;
                seenTwo.add(sig);
                twoBatch.push({ team: candTeam, sig });
              }
            }
          }
        }
        if (twoBatch.length) {
          rankEst = rankRuns + twoBatch.length * cfg.screen + cfg.confirm * 6 + cfg.finalRuns;
          emit(`深度 2-swap 搜索 (${twoBatch.length} 组)`);
          const tStats = await this.scoreTeamsParallel(
            fight,
            twoBatch.map((x) => x.team),
            0,
            cfg.screen,
            gen,
            (n) => {
              rankRuns += n;
              grandRuns += n;
              emit('深度 2-swap 搜索');
            },
          );
          const twoRanked = twoBatch
            .map((x, i) => ({ team: x.team, stats: tStats[i] }))
            .sort((a, b) => (beats(a.stats, b.stats) ? -1 : beats(b.stats, a.stats) ? 1 : 0));
          const topTwo = twoRanked.slice(0, 6).map((x) => x.team);
          const twoConf = await this.scoreTeamsParallel(fight, topTwo, 100, cfg.confirm, gen, (n) => {
            rankRuns += n;
            grandRuns += n;
            emit('深度 2-swap 确认');
          });
          for (let i = 0; i < topTwo.length; i++) {
            if (beats(twoConf[i], beam[0].stats)) {
              beam[0] = { team: topTwo[i], stats: twoConf[i] };
            }
          }
        }
      }

      // Final 200 / 1000 evaluation across all workers
      const bestTeam = beam[0].team;
      rankEst = rankRuns + cfg.finalRuns;
      emit(`定稿 ${cfg.finalRuns} 局验证`);
      const finalStats = await this.runFinalParallel(fight, bestTeam, cfg.finalRuns, gen, (n) => {
        rankRuns += n;
        grandRuns += n;
        emit(`定稿 ${cfg.finalRuns} 局验证`);
      });

      const stable = finalStats.n > 0 && finalStats.wins === finalStats.n;
      ladder.push({
        rank,
        wins: finalStats.wins,
        n: finalStats.n,
        pct: finalStats.pct,
        prog: finalStats.prog,
        stable,
      });

      if (!bestOverall || beats(finalStats, bestOverall.stats)) {
        bestOverall = { rank, team: bestTeam, stats: finalStats, stable };
      }
      if (stable) break;
    }

    if (!bestOverall) throw new Error('当前禁用条件下没有可用候选阵容，请减少禁用物种');

    return {
      mode: 'recommend',
      fight: entry.key,
      title: entry.title,
      kind: entry.kind,
      tier: cfg.key,
      tierLabel: cfg.label,
      exclude: banned,
      excludeIds: banned.map((e) => e.id),
      rank: bestOverall.rank,
      stable: bestOverall.stable,
      wins: bestOverall.stats.wins,
      n: bestOverall.stats.n,
      pct: bestOverall.stats.pct,
      prog: bestOverall.stats.prog,
      stepsAvg: +bestOverall.stats.stepsAvg.toFixed(1),
      errors: bestOverall.stats.errors,
      team: bestOverall.team.map((e) => this._enrichMon(e.mon || e)),
      ladder,
      totalRuns: grandRuns,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  /**
   * Multi-theme underground plans: uid-disjoint teams maximizing legend-geode EV sum.
   */
  async runUnderMulti(
    entry,
    boxMons,
    { themes = [], tier = 'fast', forceMaxLevel = true, shinyBonuses = null, onProgress } = {},
  ) {
    const gen = this.gen;
    const t0 = performance.now();
    const cfg = TIER_CONFIG[tier] || TIER_CONFIG.fast;
    const base = entry?.kind === 'underground' ? entry : { key: 'underground:multi', kind: 'underground', theme: 'flooded', template: { start: 150, best: 179 } };
    const fight = this.buildFightSpec(base, shinyBonuses);
    const themeList = (themes || []).filter(Boolean).slice(0, 4);
    // search_under_multi is one Worker op — no mid-flight trial count (show indeterminate).
    onProgress?.({
      label: `多通道配队 · ${themeList.length} 主题 · ${cfg.label}`,
      runs: 0,
      total: 0,
    });
    const res = await this.call(
      {
        op: 'search_under_multi',
        fight,
        themes: themeList,
        box_mons: boxMons,
        tier,
        force_max_level: forceMaxLevel,
      },
      gen,
    );
    onProgress?.({ label: '多通道配队完成', runs: 0, total: 0 });
    const plans = (res.plans || []).map((p) => ({
      theme: p.theme,
      depth: +Number(p.mean_floor || 0).toFixed(1),
      median: p.p50 || 0,
      reach: {
        f150: +((p.reach_150 || 0) * 100).toFixed(1),
        f200: +((p.reach_200 || 0) * 100).toFixed(1),
      },
      geodeLegend: +Number(p.geode_legend || 0).toFixed(2),
      geodeSupreme: +Number(p.geode_supreme || 0).toFixed(3),
      n: p.n || 0,
      team: (p.team || []).map((e) => this._enrichMon(e.mon || e)),
    }));
    return {
      mode: 'underground-multi',
      fight: 'underground:multi',
      title: '地下通道 · 多通道配队',
      kind: 'underground',
      tier: cfg.key,
      tierLabel: cfg.label,
      level: forceMaxLevel ? 'max' : 'real',
      themes: themeList,
      plans,
      skipped: res.skipped || [],
      totalGeodeLegend: +Number(res.total_geode_legend || 0).toFixed(2),
      totalGeodeSupreme: +Number(res.total_geode_supreme || 0).toFixed(3),
      totalRuns: res.total_runs || 0,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  /**
   * BOX auto-pair: WASM `search_box` (available / owned tracks).
   * Progress is indeterminate (single worker op); final_runs still match the selected tier.
   */
  async runSearchBox(entry, boxMons, { tier = 'fast', forceMaxLevel = true, shinyBonuses = null, onProgress } = {}) {
    const gen = this.gen;
    const t0 = performance.now();
    const cfg = TIER_CONFIG[tier] || TIER_CONFIG.fast;
    const fight = this.buildFightSpec(entry, shinyBonuses);
    onProgress?.({
      label: `盒内配对 · ${cfg.label}（整段搜索中…）`,
      runs: 0,
      total: 0,
    });
    const res = await this.call(
      {
        op: 'search_box',
        fight,
        box_mons: boxMons,
        current_team: [],
        tier: cfg.key,
        force_max_level: !!forceMaxLevel,
      },
      gen,
    );
    onProgress?.({ label: '盒内配对完成', runs: 0, total: 0 });

    const mapTrack = (track) => {
      if (!track?.team?.length) return null;
      const stats = track.stats || {};
      const n = stats.n || 0;
      const wins = stats.wins || 0;
      const rate = stats.rate != null ? stats.rate : n ? wins / n : 0;
      return {
        team: track.team.map((e) => this._enrichMon(e.mon || e)),
        wins,
        n,
        pct: +(rate * 100).toFixed(1),
        prog: stats.prog || 0,
        stepsAvg: +Number(stats.steps_avg || 0).toFixed(1),
        totalRuns: track.total_runs || 0,
      };
    };

    if (fight.kind === 'underground' && res.under_depth) {
      const d = res.under_depth;
      const team = (res.available?.team || []).map((e) => this._enrichMon(e.mon || e));
      if (!team.length) throw new Error('盒子中没有符合地下通道资格的候选个体');
      const tips = (res.under_rank_tips || []).map((t) => ({
        uid: t.uid,
        id: t.id,
        name: this.pokeMap.get(t.id)?.name || `#${t.id}`,
        fromRank: t.from_rank,
        toRank: t.to_rank,
        meanFloor: +Number(t.mean_floor || 0).toFixed(1),
        deltaFloor: +Number(t.delta_floor || 0).toFixed(1),
        geodeLegend: +Number(t.geode_legend || 0).toFixed(2),
        geodeSupreme: +Number(t.geode_supreme || 0).toFixed(3),
      }));
      return {
        mode: 'underground',
        fight: entry.key,
        title: entry.title,
        kind: entry.kind,
        tier: cfg.key,
        tierLabel: cfg.label,
        level: forceMaxLevel ? 'max' : 'real',
        depth: +Number(d.mean_floor || 0).toFixed(1),
        median: d.p50 || 0,
        reach: {
          f150: +((d.reach_150 || 0) * 100).toFixed(1),
          f200: +((d.reach_200 || 0) * 100).toFixed(1),
        },
        geodeLegend: +Number(d.geode_legend || 0).toFixed(2),
        geodeSupreme: +Number(d.geode_supreme || 0).toFixed(3),
        n: d.runs || 0,
        team,
        rankTips: tips,
        ladder: [],
        totalRuns: res.total_runs || 0,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    if (fight.kind === 'candy' && res.candy_depth) {
      const d = res.candy_depth;
      const team = (res.available?.team || []).map((e) => this._enrichMon(e.mon || e));
      if (!team.length) throw new Error('盒子中没有符合糖果工厂资格的候选个体');
      return {
        mode: 'candy',
        fight: entry.key,
        title: entry.title,
        kind: entry.kind,
        tier: cfg.key,
        tierLabel: cfg.label,
        level: forceMaxLevel ? 'max' : 'real',
        depth: +Number(d.mean_floor || 0).toFixed(1),
        median: d.p50 || 0,
        reach: {
          f10: +((d.reach_10 || 0) * 100).toFixed(1),
          f20: +((d.reach_20 || 0) * 100).toFixed(1),
          f40: +((d.reach_40 || 0) * 100).toFixed(1),
        },
        n: d.runs || 0,
        team,
        ladder: [],
        totalRuns: res.total_runs || 0,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    if (fight.kind === 'wb' && fight.phase === 'shield' && res.wb_shield) {
      const wb = res.wb_shield;
      const bestTeam = wb.teams?.[0]?.team || [];
      if (!bestTeam.length) throw new Error('盒子中没有符合护盾伤害资格的候选个体');
      return {
        mode: 'wb-shield',
        fight: entry.key,
        title: entry.title,
        kind: entry.kind,
        tier: cfg.key,
        tierLabel: cfg.label,
        level: forceMaxLevel ? 'max' : 'real',
        damage: wb.teams?.[0]?.expected || 0,
        low: wb.teams?.[0]?.low || 0,
        high: wb.teams?.[0]?.high || 0,
        totalDamage: wb.total_expected || 0,
        wbTeams: wb.teams || [],
        team: bestTeam.map((m) => this._enrichMon(m)),
        ladder: [],
        totalRuns: 0,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    const available = mapTrack(res.available);
    const owned = mapTrack(res.owned);
    const primary = available || owned;
    if (!primary) throw new Error('盒子中没有符合本场资格的候选个体');

    return {
      mode: 'search',
      fight: entry.key,
      title: entry.title,
      kind: entry.kind,
      tier: cfg.key,
      tierLabel: cfg.label,
      level: forceMaxLevel ? 'max' : 'real',
      available,
      owned,
      wins: primary.wins,
      n: primary.n,
      pct: typeof primary.pct === 'number' ? primary.pct : +(primary.pct || 0),
      prog: primary.prog,
      stepsAvg: primary.stepsAvg,
      team: primary.team,
      totalRuns: res.total_runs || 0,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  /**
   * Offline beatable scan: 60-run parity on each next-tier elite/league with a resolved event team.
   * Optional ceiling target-ref for rows below BEATABLE_PCT.
   */
  async runBeatableScan(rows, {
    shinyBonuses = null,
    wantRef = false,
    boxMons = [],
    threshold = 0.25,
    onProgress,
  } = {}) {
    const gen = this.gen;
    const t0 = performance.now();
    const results = [];
    const total = rows.length * 60 + (wantRef ? rows.length : 0);
    let done = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const entry = (this.fights || []).find((f) => f.key === row.key) || {
        key: row.key,
        kind: row.kind,
        id: row.id,
        reg: row.reg,
        tier: row.tier,
        chroma: row.chroma || 0,
        team: row.teamKey,
        title: row.title,
        foe: row.id,
      };
      const fight = this.buildFightSpec(entry, shinyBonuses);
      onProgress?.({
        label: `可打过 ${i + 1}/${rows.length} · ${row.title}`,
        runs: done,
        total: Math.max(total, rows.length * 60),
      });
      const stats = await this.runFinalParallel(fight, row.team, 60, gen, (n) => {
        done += n;
        onProgress?.({
          label: `可打过 ${i + 1}/${rows.length} · ${row.title}`,
          runs: done,
          total: Math.max(total, rows.length * 60),
        });
      });
      const team = row.team.map((m) => this._enrichMon(m));
      const beatable = stats.rate >= threshold;
      let targetRef = null;
      if (!beatable && wantRef && boxMons.length) {
        onProgress?.({
          label: `培养参考 · ${row.title}`,
          runs: done,
          total: Math.max(total, rows.length * 60),
        });
        const res = await this.call(
          { op: 'search_target', fight, box_mons: boxMons, tier: 'parity' },
          gen,
        );
        done += 1;
        const lanes = res.lanes || [];
        const ceiling =
          lanes.find((l) => l.lane === 'ceiling') || lanes[lanes.length - 1] || null;
        if (ceiling) {
          const st = ceiling.stats || {};
          const n = st.n || 0;
          const wins = st.wins || 0;
          const rate = st.rate != null ? st.rate : n ? wins / n : 0;
          targetRef = {
            lane: ceiling.lane,
            label: ceiling.label || '培养参考·天花板',
            gaps: ceiling.gaps || [],
            team: (ceiling.team || []).map((e) => this._enrichMon(e.mon || e)),
            wins,
            n,
            pct: +(rate * 100).toFixed(1),
            prog: st.prog || 0,
            stepsAvg: +Number(st.steps_avg || 0).toFixed(1),
          };
        }
      }
      results.push({
        key: row.key,
        kind: row.kind,
        title: row.title,
        subtitle: row.subtitle,
        tier: row.tier,
        teamKey: row.teamKey,
        beatable,
        threshold,
        wins: stats.wins,
        n: stats.n,
        pct: stats.pct,
        prog: stats.prog,
        stepsAvg: stats.stepsAvg,
        team,
        targetRef,
        gaps: row.gaps || [],
      });
    }
    const totalRuns = results.reduce((s, r) => s + (r.n || 0), 0);
    return {
      mode: 'beatable',
      fight: 'beatable:next-tier',
      title: '可打过的精英传说 / 精英联盟',
      kind: 'beatable',
      threshold,
      results,
      beatable: results.filter((r) => r.beatable),
      below: results.filter((r) => !r.beatable),
      totalRuns,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  /** Target 4-lane upgrade planner: WASM `search_target`. */
  async runSearchTarget(entry, boxMons, { tier = 'fast', shinyBonuses = null, onProgress } = {}) {
    const gen = this.gen;
    const t0 = performance.now();
    const cfg = TIER_CONFIG[tier] || TIER_CONFIG.fast;
    const fight = this.buildFightSpec(entry, shinyBonuses);
    // search_target is one Worker op — no mid-flight trial count (show indeterminate).
    onProgress?.({
      label: `目标四档 · ${cfg.label}（整段搜索中…）`,
      runs: 0,
      total: 0,
    });
    const res = await this.call(
      { op: 'search_target', fight, box_mons: boxMons, tier: cfg.key },
      gen,
    );
    onProgress?.({ label: '目标四档完成', runs: 0, total: 0 });

    const lanes = (res.lanes || []).map((lane) => {
      const stats = lane.stats || {};
      const n = stats.n || 0;
      const wins = stats.wins || 0;
      const rate = stats.rate != null ? stats.rate : n ? wins / n : 0;
      return {
        lane: lane.lane,
        label: lane.label,
        gaps: lane.gaps || [],
        team: (lane.team || []).map((e) => this._enrichMon(e.mon || e)),
        wins,
        n,
        pct: +(rate * 100).toFixed(1),
        prog: stats.prog || 0,
        stepsAvg: +Number(stats.steps_avg || 0).toFixed(1),
        ok: n > 0 && wins / n >= 0.9,
        totalRuns: lane.total_runs || 0,
      };
    });
    if (!lanes.length) throw new Error('目标四档未产出可用阵容');

    const best = lanes.reduce((a, b) => (b.pct > a.pct ? b : a), lanes[0]);
    return {
      mode: 'target',
      fight: entry.key,
      title: entry.title,
      kind: entry.kind,
      tier: cfg.key,
      tierLabel: cfg.label,
      level: 'max',
      lanes,
      wins: best.wins,
      n: best.n,
      pct: best.pct,
      prog: best.prog,
      stepsAvg: best.stepsAvg,
      team: best.team,
      totalRuns: res.total_runs || 0,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  /** Single-slot substitute rank ladder (R0–R5) using parallel `score_teams` calls on seeds 1000.. */
  async runSubstituteLadder(
    entry,
    baseTeam,
    {
      slotIdx,
      replacement,
      ranks = [0, 1, 2, 3, 4, 5],
      tier = 'fast',
      levelMode = 'max',
      shinyBonuses = null,
      boxRows = [],
      onProgress,
    } = {},
  ) {
    const gen = this.gen;
    const t0 = performance.now();
    const cfg = TIER_CONFIG[tier] || TIER_CONFIG.fast;
    const runs = cfg.finalRuns || 200;
    const maxLv = this.gameData?.config?.MAX_LEVEL || 100;
    const check = validateSubstitute(entry, baseTeam, slotIdx, replacement?.id, this.gameData);
    if (!check.ok) throw new Error(check.reason);

    const fight = this.buildFightSpec(entry, shinyBonuses);
    const { baselineTeam, variants } = buildSubstituteTeams(baseTeam, slotIdx, replacement, ranks, {
      levelMode,
      maxLv,
    });
    const allTeams = [baselineTeam, ...variants.map((v) => v.team)];
    const totalTeams = allTeams.length;
    let done = 0;
    onProgress?.({ label: `平替试算 · ${cfg.label}`, runs: 0, total: totalTeams * runs });

    const statsList = await Promise.all(
      allTeams.map(async (team) => {
        const res = await this.call(
          { op: 'score_teams', fight, teams: [team], seed_start: 1000, count: runs },
          gen,
        );
        done += 1;
        onProgress?.({ label: `平替试算 · ${done}/${totalTeams}`, runs: done * runs, total: totalTeams * runs });
        return Array.isArray(res) ? res[0] : res;
      }),
    );

    const [baseStats, ...rankStats] = statsList;
    const summary = summarizeSubstitute({
      entry,
      baseTeam,
      slotIdx,
      replacement,
      baseStats,
      rankStats,
      ranks,
      boxRows,
      shinyBonuses: shinyBonuses || {},
      gameData: this.gameData,
    });

    return {
      mode: 'substitute',
      fight: entry.key,
      title: entry.title,
      kind: entry.kind,
      tier: cfg.key,
      tierLabel: cfg.label,
      level: levelMode,
      runs,
      seedStart: 1000,
      ...summary,
      baseTeam: baselineTeam.map((m) => this._enrichMon(m)),
      totalRuns: totalTeams * runs,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  _enrichMon(m) {
    const p = this.pokeMap.get(m.id);
    return {
      uid: m.uid,
      id: m.id,
      num: p?.num ?? m.id,
      base_id: p?.base_id ?? m.id,
      name: p?.name || `#${m.id}`,
      types: p?.types || [],
      level: m.level,
      rank: m.rank || 0,
      shiny: !!m.shiny,
      is_mega: !!p?.is_mega,
      is_legend: !!p?.is_legend,
      tag: m.tag || null,
      away: !!m.away,
    };
  }
}
