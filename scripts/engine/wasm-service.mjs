/**
 * Node.js CLI service backed by the Rust WASM engine via `worker_threads`.
 *
 * Implements the full PRD 5.1–5.3 contract (`info`, `import`, `run` with
 * `manual`, `search`, `recommend`, `target`, BOX parsing, `--team`, `--exclude`,
 * `--level real|max`, `--snapshot` + `Europe/Paris` half-open window validation,
 * `--extra`, and `--tier parity|fast|deep`).
 */
import { Worker } from 'node:worker_threads';
import { cpus } from 'node:os';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseBoxDocument } from './box.mjs';

const rootDir = new URL('../../', import.meta.url);
const wasmJsPath = fileURLToPath(new URL('offline/wasm/pokecatch_wasm.js', rootDir));
const wasmBinPath = fileURLToPath(new URL('offline/wasm/pokecatch_wasm_bg.wasm', rootDir));
const dataPath = fileURLToPath(new URL('offline/data/game_data.json', rootDir));

const REGION_ZH = new Map(
  Object.entries({
    关都: 'kanto',
    城都: 'johto',
    丰缘: 'hoenn',
    神奥: 'sinnoh',
    合众: 'unova',
    卡洛斯: 'kalos',
  }),
);

function check(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** Format `ms` as `YYYY-MM-DD` in `Europe/Paris` (PRD 5.2 / 5.3 timed-event timezone). */
function parisDateKey(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function resolveSpeciesId(gameData, code) {
  const m = /^#(\d+)(?:-([a-z0-9]+))?$/i.exec(String(code || '').trim());
  if (!m) return null;
  const base = Number(m[1]);
  const tag = m[2]?.toUpperCase();
  const byId = gameData._pokeById;
  if (!base || !byId.has(base)) return null;
  if (!tag) return base;
  const form = (gameData.forms_tags || []).find(
    (f) => f.base === base && (/^\d{2}$/.test(tag) ? f.id === base * 100 + Number(tag) : f.tag?.toUpperCase() === tag),
  );
  const id = form?.id ?? (base === 201 && /^\d{2}$/.test(tag) ? 20100 + Number(tag) : null);
  return id && byId.has(id) ? id : null;
}

function importBoxWithData(gameData, text) {
  const doc = parseBoxDocument(text);
  const names = new Map();
  doc.rows = doc.rows.filter((row) => {
    row.id = resolveSpeciesId(gameData, row.code);
    if (!row.id) {
      doc.errors.push({ line: row.line, reason: `该版本无此编号或形态：${row.code}` });
      return false;
    }
    if (names.has(row.id) && names.get(row.id) !== row.name) {
      doc.warnings.push(`第 ${row.line} 行 ${row.code} 名称不一致，按编号计算`);
    }
    names.set(row.id, row.name);
    return true;
  });
  return doc;
}

function parseExcludeIds(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  return [...new Set(items.map((x) => Number(String(x).trim())).filter((n) => Number.isInteger(n) && n > 0))];
}

function parseTeamTokens(raw) {
  if (!raw) return [];
  return (Array.isArray(raw) ? raw : String(raw).split(',')).map((s) => String(s).trim()).filter(Boolean);
}

function parseXpSeeds(raw) {
  if (raw == null || raw === '') return Array.from({ length: 16 }, (_, i) => 200 + i);
  const s = String(raw).trim();
  const range = /^(\d+)\.\.(\d+)$/.exec(s);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    check(b >= a && b - a < 10000, `无效的 --seeds 范围：${s}`);
    return Array.from({ length: b - a + 1 }, (_, i) => a + i);
  }
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    check(n > 0 && n <= 10000, `无效的 --seeds 数量：${s}`);
    return Array.from({ length: n }, (_, i) => 200 + i);
  }
  const list = s.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 0);
  check(list.length > 0, `无效的 --seeds 列表：${s}`);
  return list;
}

function parseInlineXpTeam(gd, tokens, levelMode) {
  const maxLv = gd.config?.MAX_LEVEL || 100;
  return tokens.map((tok, i) => {
    const m = /^#?(\d+)(?:@(\d+))?(?::(\d+))?(?::(shiny|1|true))?$/i.exec(tok);
    check(m, `无效的 --team 规格（需要 id@lv[:rank[:shiny]] 或提供 --box）：${tok}`);
    const id = Number(m[1]);
    check(gd._pokeById.has(id), `未知宝可梦编号：#${id}`);
    const lv = levelMode === 'max' ? maxLv : Number(m[2] || maxLv);
    const rank = Number(m[3] || 0);
    const shiny = !!m[4];
    return { uid: `x${i + 1}`, id, level: lv, xp: 0, rank, shiny, taste: null, ban: [], away: false };
  });
}

function resolveXpFight(gd, fightKey, snap) {
  const m = /^(gym|route):(\d+)$/.exec(String(fightKey || '').trim());
  if (m) {
    const routeGrind = m[1] === 'route';
    const ch = Number(m[2]);
    const lc = Array.isArray(gd.league_chapters)
      ? gd.league_chapters.find((c) => c.ch === ch)
      : gd.league_chapters?.[String(ch)];
    const sc = Array.isArray(gd.story_chapters)
      ? gd.story_chapters.find((c) => c.ch === ch)
      : gd.story_chapters?.[String(ch)];
    check(lc || sc, `未知练级章节：${fightKey}`);
    const reg = (lc || sc).reg || 'kanto';
    const entry = {
      key: fightKey,
      kind: 'gym',
      ch,
      from: ch,
      reg,
      gym: !routeGrind,
      routeGrind,
      title: `${routeGrind ? '野外刷级' : '道馆/联盟'} Ch.${ch} (${reg})`,
    };
    const spec = {
      key: fightKey,
      kind: 'gym',
      id: 0,
      foe: 0,
      reg,
      tier: 0,
      chroma: 0,
      step: 0,
      ch,
      from: ch,
      mch: null,
      weather: snap?.weather || null,
      is_night: !!snap?.is_night,
      phase: null,
      shiny_bonuses: {},
      route_grind: routeGrind,
      track_xp: true,
      xp_region: snap?.xpRegion || reg,
      xp_level_cap: snap?.levelCap || gd.config?.MAX_LEVEL || 100,
      xp_buff_mult: Number(snap?.xpBuffMult || 1),
      wild_count: Number(snap?.wildCount || 0),
      trainer_key: snap?.trainerKey || ':',
    };
    return { entry, spec };
  }
  const existing = gd._fightByKey.get(fightKey);
  check(existing, `未知场次：${fightKey}`);
  return { entry: existing, spec: null };
}

function resolveTeamSelection(doc, tokens) {
  const byUid = new Map(doc.rows.map((r) => [r.uid, r]));
  const byLine = new Map(doc.rows.map((r) => [String(r.line), r]));
  const byCode = new Map();
  for (const r of doc.rows) {
    if (!byCode.has(r.code)) byCode.set(r.code, []);
    byCode.get(r.code).push(r);
  }
  const picked = [];
  const seen = new Set();
  for (const tok of tokens) {
    let row = byUid.get(tok) || byLine.get(tok);
    if (!row && byCode.has(tok)) {
      const list = byCode.get(tok);
      check(list.length === 1, `编号 ${tok} 在 BOX 中有 ${list.length} 只，请改用 box行号 指定`);
      row = list[0];
    }
    check(row, `BOX 中找不到队员：${tok}`);
    check(!seen.has(row.uid), `手选队伍存在重复个体：${row.uid}`);
    seen.add(row.uid);
    picked.push(row);
  }
  return picked;
}

function validateSnapshot(entry, snapshot, whenMs, meta) {
  const needsSnap = ['legmega', 'raid', 'candy', 'wb'].includes(entry.kind);
  const warnings = [];
  if (!snapshot) {
    if (needsSnap && entry.template) {
      warnings.push(`未提供 --snapshot，已按内置假想模板推演 ${entry.key}`);
      return { snap: entry.template, warnings };
    }
    if (needsSnap) {
      throw new Error(`限时活动 ${entry.key} 需要提供本地 --snapshot（PRD 5.2 / 5.3 禁止静默猜测）`);
    }
    return { snap: null, warnings };
  }
  check(typeof snapshot === 'object' && !Array.isArray(snapshot), '快照文件必须是 JSON 对象');
  if (snapshot.key && snapshot.key !== entry.key) {
    throw new Error(`快照 key(${snapshot.key}) 与目标场次(${entry.key})不一致`);
  }
  if (snapshot.version && meta?.file && snapshot.version !== meta.file && snapshot.version !== meta.sha256) {
    throw new Error(`快照版本(${snapshot.version})与本地客户端(${meta.file})不匹配`);
  }
  // Half-open [validFrom, validUntil) window validation (PRD 5.2 / 5.3)
  if (snapshot.validFrom != null || snapshot.validUntil != null) {
    const fromMs = snapshot.validFrom != null ? Date.parse(snapshot.validFrom) : -Infinity;
    const untilMs = snapshot.validUntil != null ? Date.parse(snapshot.validUntil) : Infinity;
    check(Number.isFinite(fromMs) || snapshot.validFrom == null, '快照 validFrom 时间格式无效');
    check(Number.isFinite(untilMs) || snapshot.validUntil == null, '快照 validUntil 时间格式无效');
    if (!(whenMs >= fromMs && whenMs < untilMs)) {
      throw new Error(
        `快照已过期或尚未生效：模拟时间 ${new Date(whenMs).toISOString()} 不在 [${snapshot.validFrom ?? '-∞'}, ${snapshot.validUntil ?? '+∞'}) 内`,
      );
    }
  }
  if (snapshot.day && ['raid', 'candy'].includes(entry.kind)) {
    const pDay = parisDateKey(whenMs);
    if (snapshot.day !== pDay) {
      warnings.push(`快照日期 ${snapshot.day} 与模拟巴黎日期 ${pDay} 不同，按快照日期推演`);
    }
  }
  return { snap: snapshot, warnings };
}

function buildFightSpec(entry, snap, whenMs, shinyBonuses) {
  const s = snap || entry.template || {};
  const spec = {
    key: entry.key,
    kind: entry.kind,
    id: entry.id || 0,
    foe: entry.foe || s.boss || entry.id || 0,
    reg: entry.reg || '',
    tier: entry.tier || 0,
    chroma: entry.chroma || 0,
    step: entry.step || 0,
    ch: entry.ch || 0,
    from: entry.from || 0,
    mch: entry.mch || null,
    weather: s.weather || entry.weather || null,
    is_night: !!s.is_night,
    phase: entry.phase || null,
    shiny_bonuses: shinyBonuses || {},
  };
  if (entry.kind === 'raid') {
    const day = s.day || parisDateKey(whenMs);
    spec.key = `raid:${entry.reg}:${day}`;
    spec.raid_boss = s.form || s.boss || entry.foe || entry.id || 150;
    const offers = s.offers || [];
    const pickKeys = new Set(s.pick || offers.slice(0, 2).map((o) => o.key));
    spec.raid_allies = offers
      .filter((o) => pickKeys.has(o.key))
      .flatMap((o) => o.mons || [])
      .map((m, i) => ({
        uid: `ra${i}`,
        id: m.id,
        level: m.level || 100,
        rank: m.rank || 0,
        shiny: !!m.shiny,
      }));
  } else if (entry.kind === 'candy') {
    const day = s.day || parisDateKey(whenMs);
    spec.key = `candy:${day}`;
    spec.candy_day = day;
    spec.candy_type = s.type || 'fire';
    spec.candy_start = s.start || 1;
    spec.candy_dex_max = s.dexMax || 493;
    spec.candy_max_floor = s.maxFloor || 300;
  } else if (entry.kind === 'wb') {
    if (s.n != null && s.day) spec.key = `wb:${s.n}:${s.day}`;
    if (s.boost != null) spec.wb_boost = Number(s.boost);
  }
  return spec;
}

class NodeWasmPool {
  constructor(size) {
    this.size = Math.max(1, Math.min(size || cpus().length || 4, 8));
    this.workers = [];
    this.nextId = 1;
    this.pending = new Map();
    this.queue = [];
    this.readyPromise = null;
  }

  async ensureReady() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = Promise.all(Array.from({ length: this.size }, () => this._spawn()));
    this.workers = await this.readyPromise;
    return this.workers;
  }

  _spawn() {
    return new Promise((resolve, reject) => {
      const worker = new Worker(fileURLToPath(new URL('./wasm-node-worker.mjs', import.meta.url)), {
        workerData: { wasmJsPath, wasmBinPath, dataPath },
      });
      // Unref so idle worker pool never blocks Node CLI exit!
      worker.unref();
      const slot = { worker, busy: false, currentId: null };
      const onInit = (msg) => {
        if (msg?.type === 'ready') {
          worker.off('message', onInit);
          worker.on('message', (m) => {
            if (!m || m.id == null) return;
            const p = this.pending.get(m.id);
            this.pending.delete(m.id);
            slot.busy = false;
            slot.currentId = null;
            this._drain();
            if (!p) return;
            if (m.type === 'result') p.resolve(m.data);
            else p.reject(new Error(m.message || 'WASM error'));
          });
          resolve(slot);
        } else if (msg?.type === 'init-error') {
          reject(new Error(msg.message || 'Node WASM worker init failed'));
        }
      };
      worker.on('message', onInit);
      worker.on('error', reject);
    });
  }

  _drain() {
    while (this.queue.length) {
      const idle = this.workers.find((s) => !s.busy);
      if (!idle) return;
      const task = this.queue.shift();
      idle.busy = true;
      idle.currentId = task.id;
      this.pending.set(task.id, task);
      idle.worker.ref();
      idle.worker.postMessage({ type: 'call', id: task.id, req: task.req });
    }
    // Unref all idle workers
    for (const s of this.workers) {
      if (!s.busy) s.worker.unref();
    }
  }

  async call(req, signal) {
    await this.ensureReady();
    if (signal?.aborted) throw signal.reason || new Error('已取消');
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const onAbort = () => {
        this.terminateAll();
        reject(signal.reason || new Error('已取消'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push({
        id,
        req,
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
      });
      this._drain();
    });
  }

  terminateAll() {
    for (const s of this.workers) {
      try { s.worker.terminate(); } catch {}
    }
    this.workers = [];
    this.readyPromise = null;
  }
}

function formatTeamRow(gameData, teamEntries, stats, extraFields = {}) {
  const byId = gameData._pokeById;
  const team = (teamEntries || []).map((e) => {
    const m = e.mon || e;
    const p = byId.get(m.id);
    return {
      uid: m.uid,
      id: m.id,
      name: p?.name || `#${m.id}`,
      level: m.level,
      rank: m.rank || 0,
      shiny: !!m.shiny,
      away: !!e.away,
    };
  });
  const n = stats?.n ?? 0;
  const wins = stats?.wins ?? 0;
  const pct = n > 0 ? +((wins / n) * 100).toFixed(1) : 0;
  return {
    wins,
    n,
    pct,
    prog: stats?.prog ?? 0,
    steps: stats?.steps_avg ?? stats?.stepsAvg ?? undefined,
    team,
    ...extraFields,
  };
}

export function createWasmService({ poolSize } = {}) {
  let cachedData = null;
  const pool = new NodeWasmPool(poolSize);

  async function loadData() {
    if (cachedData) return cachedData;
    const raw = await readFile(dataPath, 'utf8').catch(() => {
      throw new Error('缺少 offline/data/game_data.json，请先执行 npm run wasm:data');
    });
    const parsed = JSON.parse(raw);
    parsed._pokeById = new Map((parsed.pokemon || []).map((p) => [p.id, p]));
    parsed._fightByKey = new Map((parsed.fights || []).map((f) => [f.key, f]));
    cachedData = parsed;
    return cachedData;
  }

  return async function request(action, input = {}, { signal, onProgress } = {}) {
    const t0 = performance.now();
    const gd = await loadData();
    const version = {
      file: gd.meta?.file || 'unknown',
      build: gd.meta?.build ?? null,
      sha256: gd.meta?.sha256 || '',
    };

    if (action === 'info') {
      return {
        version,
        fights: gd.fights,
        backend: 'wasm',
      };
    }

    if (action === 'import') {
      check(input.text != null, '缺少 BOX 文本');
      const doc = importBoxWithData(gd, input.text);
      return {
        version,
        total: doc.total,
        rows: doc.rows,
        errors: doc.errors,
        warnings: doc.warnings,
        backend: 'wasm',
      };
    }

    if (action !== 'run') {
      throw new Error(`未知操作：${action}`);
    }

    check(input.fight, '缺少 --fight 场次键');
    const teamTokens = parseTeamTokens(input.team);
    const mode = input.mode || (teamTokens.length ? 'manual' : 'search');
    const xpResolved = mode === 'xp' ? resolveXpFight(gd, input.fight, input.snapshot) : null;
    const entry = xpResolved ? xpResolved.entry : gd._fightByKey.get(input.fight);
    check(entry, `未知场次：${input.fight}`);

    const whenMs = input.when ? Date.parse(input.when) : Date.now();
    check(Number.isFinite(whenMs), `无效的 --when 时间：${input.when}`);
    const whenIso = new Date(whenMs).toISOString();

    const { snap, warnings: snapWarnings } = validateSnapshot(entry, input.snapshot, whenMs, gd.meta);
    const warnings = [...snapWarnings];

    const excludeIds = parseExcludeIds(input.exclude);
    const levelMode =
      mode === 'recommend' || mode === 'target'
        ? 'max'
        : mode === 'xp'
          ? (input.level === 'max' ? 'max' : 'real')
          : input.level === 'real' ? 'real' : 'max';
    const tier = ['parity', 'fast', 'deep'].includes(input.tier)
      ? input.tier
      : mode === 'manual'
        ? 'parity'
        : 'fast';

    // Parse BOX if provided (optional for `recommend` and `xp` modes)
    let doc = null;
    const shinyBonuses = {};
    const awaySet = new Set(snap?.away || []);
    if (input.text != null) {
      doc = importBoxWithData(gd, input.text);
      warnings.push(...doc.warnings);
      for (const b of doc.bonuses || []) {
        const rk = REGION_ZH.get(b.region);
        if (rk) shinyBonuses[rk] = b.bonus;
      }
    } else if (mode !== 'recommend' && mode !== 'xp') {
      throw new Error(`模式 ${mode} 需要提供 --box 文件`);
    }

    const fight = xpResolved?.spec
      ? { ...xpResolved.spec, shiny_bonuses: shinyBonuses }
      : buildFightSpec(entry, snap, whenMs, shinyBonuses);

    const toPoolEntry = (row) => {
      const strength = snap?.taste?.[row.uid];
      const taste =
        row.up && row.down && Number.isFinite(strength) && strength > 0
          ? { h: row.down, up: { [row.up]: strength } }
          : null;
      return {
        uid: row.uid,
        id: row.id,
        level: levelMode === 'max' ? gd.config?.MAX_LEVEL || 100 : row.level,
        xp: 0,
        rank: row.rank || 0,
        shiny: !!row.shiny,
        taste,
        ban: [],
        away: awaySet.has(row.uid),
      };
    };

    const boxEntries = doc ? doc.rows.map(toPoolEntry) : [];
    const selectedTeam = doc && teamTokens.length
      ? resolveTeamSelection(doc, teamTokens).map(toPoolEntry)
      : mode === 'xp' && teamTokens.length
        ? parseInlineXpTeam(gd, teamTokens, levelMode)
        : [];

    const out = {
      version,
      backend: 'wasm',
      tier,
      fight: entry.key,
      title: entry.title,
      when: whenIso,
      level: levelMode,
      imported: doc ? doc.rows.length : 0,
      warnings,
    };

    // Helper: parallel `run_trials` across Node `worker_threads`
    const runTrialsParallel = async (teamMons, seedStart, count, label) => {
      const seeds = Array.from({ length: count }, (_, i) => seedStart + i);
      const chunks = [];
      const chunkSize = Math.max(10, Math.ceil(count / (pool.size * 2)));
      for (let i = 0; i < seeds.length; i += chunkSize) chunks.push(seeds.slice(i, i + chunkSize));
      let done = 0;
      const parts = await Promise.all(
        chunks.map(async (sub) => {
          const r = await pool.call({ op: 'run_trials', fight, team: teamMons, seeds: sub }, signal);
          done += sub.length;
          onProgress?.({ label, runs: done, total: count });
          return r;
        }),
      );
      const trials = parts.flatMap((p) => p.trials || []);
      const wins = trials.filter((t) => t.win).length;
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
        prog: trials.length ? progSum / trials.length : 0,
        steps_avg: stepsAvg,
        trials,
      };
    };

    if (mode === 'manual') {
      check(selectedTeam.length > 0, '手选模式需要通过 --team 指定队员');
      const runsCount = tier === 'deep' ? 1000 : tier === 'fast' ? 200 : 60;
      if (fight.kind === 'wb' && fight.phase === 'shield') {
        const res = await pool.call(
          { op: 'wb_shield', team: selectedTeam, boost: fight.wb_boost || 1.0 },
          signal,
        );
        out.now = {
          damage: res.expected,
          lo: res.low,
          hi: res.high,
          dur: res.dur,
          team: formatTeamRow(gd, selectedTeam, {}).team,
        };
      } else if (fight.kind === 'candy') {
        const depthRuns = tier === 'deep' ? 80 : 40;
        const seeds = Array.from({ length: depthRuns }, (_, i) => 1000 + i);
        const res = await pool.call({ op: 'candy_trials', fight, team: selectedTeam, seeds }, signal);
        out.now = {
          depth: +res.mean_floor.toFixed(1),
          median: res.p50,
          reach: { 10: res.reach_10, 20: res.reach_20, 40: res.reach_40 },
          n: res.runs,
          team: formatTeamRow(gd, selectedTeam, {}).team,
        };
      } else {
        onProgress?.({ label: `WASM 手选试跑 (${runsCount} 局)`, runs: 0, total: runsCount });
        const stats = await runTrialsParallel(selectedTeam, 1000, runsCount, 'WASM 手选试跑');
        out.now = formatTeamRow(gd, selectedTeam, stats, { trials: stats.trials });
        if (input.extra && Number(input.extra) > 0) {
          const exN = Number(input.extra);
          const exStats = await runTrialsParallel(selectedTeam, 10000, exN, 'WASM 额外复核');
          out.extra = formatTeamRow(gd, selectedTeam, exStats, { trials: exStats.trials });
        }
      }
    } else if (mode === 'recommend') {
      onProgress?.({ label: `WASM 推荐阵容 (${tier})`, runs: 0, total: 1 });
      const res = await pool.call(
        { op: 'search_recommend', fight, tier, exclude_ids: excludeIds },
        signal,
      );
      out.excludeIds = excludeIds;
      out.recommend = formatTeamRow(gd, res.team, res.stats, {
        rank: res.rank,
        stable: res.stable,
        ladder: res.ladder,
        trials: res.trials,
      });
    } else if (mode === 'search') {
      onProgress?.({ label: `WASM 盒内推导 (${tier})`, runs: 0, total: 1 });
      const res = await pool.call(
        {
          op: 'search_box',
          fight,
          box_mons: boxEntries,
          current_team: selectedTeam,
          tier,
          force_max_level: levelMode === 'max',
          wb_used_uids: snap?.used || [],
          wb_left: snap?.left || 3,
        },
        signal,
      );
      if (res.wb_shield) {
        const teams = res.wb_shield.teams || [];
        if (teams[0]) {
          out.available = {
            damage: teams[0].expected,
            lo: teams[0].low,
            hi: teams[0].high,
            dur: teams[0].dur,
            team: formatTeamRow(gd, teams[0].team, {}).team,
          };
        }
        out.later = teams.slice(1).map((t) => ({
          damage: t.expected,
          lo: t.low,
          hi: t.high,
          dur: t.dur,
          team: formatTeamRow(gd, t.team, {}).team,
        }));
        out.total = res.wb_shield.total_expected;
      } else if (res.candy_depth) {
        const c = res.candy_depth;
        out.available = {
          depth: +c.mean_floor.toFixed(1),
          median: c.p50,
          reach: { 10: c.reach_10, 20: c.reach_20, 40: c.reach_40 },
          n: c.runs,
          team: formatTeamRow(gd, res.available?.team || [], {}).team,
        };
      } else {
        if (res.now) out.now = formatTeamRow(gd, res.now.team, res.now.stats, { trials: res.now.trials });
        if (res.available) {
          out.available = formatTeamRow(gd, res.available.team, res.available.stats, {
            trials: res.available.trials,
          });
        }
        if (res.owned) {
          out.owned = formatTeamRow(gd, res.owned.team, res.owned.stats, { trials: res.owned.trials });
        }
      }
    } else if (mode === 'target') {
      onProgress?.({ label: `WASM 目标四档 (${tier})`, runs: 0, total: 1 });
      const res = await pool.call(
        { op: 'search_target', fight, box_mons: boxEntries, tier },
        signal,
      );
      out.lanes = (res.lanes || []).map((l) =>
        formatTeamRow(gd, l.team, l.stats, {
          lane: l.lane,
          label: l.label,
          gaps: l.gaps,
          trials: l.trials,
        }),
      );
    } else if (mode === 'xp') {
      check(selectedTeam.length > 0, '练级 xp 模式需要通过 --team 指定队员（例如 150@100,25@12:1 或配合 --box）');
      const seeds = parseXpSeeds(input.seeds);
      const xpFight = { ...fight, track_xp: true };
      onProgress?.({ label: `WASM 练级 XP (${seeds.length} 局)`, runs: 0, total: seeds.length });
      const res = await pool.call(
        { op: 'xp_trials', fight: xpFight, team: selectedTeam, seeds },
        signal,
      );
      onProgress?.({ label: `WASM 练级 XP (${seeds.length} 局)`, runs: seeds.length, total: seeds.length });
      out.xp = {
        ...res,
        team: formatTeamRow(gd, selectedTeam, {}).team,
      };
    } else {
      throw new Error(`未知模拟模式：${mode}`);
    }

    out.elapsedMs = Math.round(performance.now() - t0);
    return out;
  };
}
