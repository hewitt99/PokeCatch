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
import { parseSaveDocument, boxDocFromSave, shinyDexBonuses } from './save.mjs';
import { applyBoxRowBattleFields, poolEntryFromRow } from './pool.mjs';
import {
  isSubstituteSupported,
  parseRankRange,
  validateSubstitute,
  buildSubstituteTeams,
  summarizeSubstitute,
} from './substitute.mjs';
import {
  BEATABLE_PCT,
  BEATABLE_RUNS,
  BEATABLE_SEED_START,
  prepareBeatableScan,
  isBeatable,
} from './beatable.mjs';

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
    applyBoxRowBattleFields(gameData, row, doc);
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

function parseInlineSubMon(gd, tok, idx, levelMode) {
  const maxLv = gd.config?.MAX_LEVEL || 100;
  // Support `#306-M@100:0:shiny`, `73061@100:0`, `#306:shiny`, `306`
  const parts = String(tok || '').trim().split(':');
  const head = parts[0] || '';
  const at = head.split('@');
  const codeOrId = at[0].trim();
  const lvRaw = at[1] != null && at[1] !== '' ? Number(at[1]) : null;
  let id = /^\d+$/.test(codeOrId) ? Number(codeOrId) : resolveSpeciesId(gd, codeOrId);
  if (!id && /^#\d+$/.test(codeOrId)) id = Number(codeOrId.slice(1));
  check(id && gd._pokeById.has(id), `无效的宝可梦规格：${tok}`);
  let rank = 0;
  let shiny = false;
  for (const p of parts.slice(1)) {
    const low = p.trim().toLowerCase();
    if (!low) continue;
    if (['shiny', 's', 'true', '1', '异色'].includes(low)) shiny = true;
    else if (/^r?\d+$/.test(low)) rank = Number(low.replace(/^r/, ''));
    else check(false, `无效的宝可梦修饰符：${tok}`);
  }
  const lv = levelMode === 'max' ? maxLv : (lvRaw ?? maxLv);
  return { uid: `cli${idx + 1}`, id, level: lv, xp: 0, rank, shiny, taste: null, ban: [], away: false };
}

function resolveSubstituteTeam(doc, gd, tokens, levelMode) {
  const maxLv = gd.config?.MAX_LEVEL || 100;
  const byUid = doc ? new Map(doc.rows.map((r) => [r.uid, r])) : new Map();
  const byLine = doc ? new Map(doc.rows.map((r) => [String(r.line), r])) : new Map();
  const byCode = new Map();
  if (doc) {
    for (const r of doc.rows) {
      if (!byCode.has(r.code)) byCode.set(r.code, []);
      byCode.get(r.code).push(r);
    }
  }
  return tokens.map((tok, i) => {
    const row = byUid.get(tok) || byLine.get(tok) || (byCode.get(tok)?.length === 1 ? byCode.get(tok)[0] : null);
    if (row) {
      return poolEntryFromRow(row, { maxLevel: levelMode === 'max', maxLv });
    }
    return parseInlineSubMon(gd, tok, i, levelMode);
  });
}

function resolveReplacementSpec(doc, gd, raw) {
  const tok = String(raw || '').trim();
  check(tok, '缺少 --with 替换精灵规格');
  if (doc) {
    const row = doc.rows.find((r) => r.uid === tok || String(r.line) === tok);
    if (row) return { id: row.id, shiny: !!row.shiny, level: row.level };
  }
  const parsed = parseInlineSubMon(gd, tok, 0, 'real');
  return { id: parsed.id, shiny: parsed.shiny, level: parsed.level };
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

function buildFightSpec(entry, snap, whenMs, shinyBonuses, config) {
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
    const candyType = s.type || entry.type || '';
    if (!candyType) {
      throw new Error('糖果工厂缺少日属性 type：请在快照写入 type，或使用 --candy-type');
    }
    spec.key = `candy:${day}:${candyType}`;
    spec.candy_day = day;
    spec.candy_type = candyType;
    spec.candy_start = s.start || 1;
    spec.candy_dex_max = s.dexMax || 493;
    spec.candy_max_floor = s.maxFloor || 300;
  } else if (entry.kind === 'underground') {
    spec.under_theme = s.theme || entry.theme || 'volcanic';
    spec.under_start = s.start || 150;
    spec.under_best = s.best || 179;
    spec.under_dex_max = s.dexMax || 493;
    // Align with CONFIG.UNDERGROUND.FLOORS (default 1000). Never silently cap at 300.
    spec.under_max_floor = s.maxFloor || config?.UNDERGROUND?.FLOORS || 1000;
    spec.under_force_max_level = true;
    // Progressed saves unlock casinos → trainer victories burn 1 la(). Fresh BOX: pass casinoOk:false.
    spec.casino_ok = s.casinoOk != null ? !!s.casinoOk : true;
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

    const modeHint = input.mode === 'sub' ? 'substitute' : input.mode;
    if (modeHint === 'beatable') {
      check(input.save != null, '可打过扫描需要 --save 完整存档 JSON');
      const levelMode = input.level === 'max' ? 'max' : 'real';
      const wantRef =
        input.ref === true ||
        input.ref === '1' ||
        input.ref === 'true' ||
        input.targetRef === true ||
        input['target-ref'] === true;
      let boxDoc = null;
      if (input.text != null) boxDoc = importBoxWithData(gd, input.text);
      const prepared = prepareBeatableScan({
        save: input.save,
        boxDoc,
        gameData: gd,
        levelMode,
      });
      const doc = prepared.boxDoc;
      if (!(doc.bonuses || []).length) {
        doc.bonuses = shinyDexBonuses(prepared.saveDoc, gd);
      }
      const shinyBonuses = {};
      for (const b of doc.bonuses || []) {
        const rk = REGION_ZH.get(b.region);
        if (rk) shinyBonuses[rk] = b.bonus;
      }
      const whenMs = input.when ? Date.parse(input.when) : Date.now();
      check(Number.isFinite(whenMs), `无效的 --when 时间：${input.when}`);
      const whenIso = new Date(whenMs).toISOString();

      const runTrialsParallel = async (fight, teamMons, seedStart, count, label) => {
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

      const results = [];
      const totalScans = prepared.scannable.length;
      let scanIdx = 0;
      for (const row of prepared.scannable) {
        scanIdx += 1;
        const entry = gd._fightByKey.get(row.key);
        check(entry, `未知场次：${row.key}`);
        const fight = buildFightSpec(entry, null, whenMs, shinyBonuses, gd.config);
        const label = `可打过 ${scanIdx}/${totalScans} · ${row.title}`;
        onProgress?.({ label, runs: 0, total: BEATABLE_RUNS });
        const stats = await runTrialsParallel(
          fight,
          row.team,
          BEATABLE_SEED_START,
          BEATABLE_RUNS,
          label,
        );
        const formatted = formatTeamRow(gd, row.team, stats, { trials: stats.trials });
        const rate = stats.rate;
        const beatable = isBeatable(rate);
        let targetRef = null;
        if (!beatable && wantRef) {
          onProgress?.({
            label: `培养参考 · ${row.title}`,
            runs: 0,
            total: 1,
          });
          const boxEntries = doc.rows.map((r) =>
            poolEntryFromRow(r, { maxLevel: true, maxLv: gd.config?.MAX_LEVEL || 100 }),
          );
          const res = await pool.call(
            { op: 'search_target', fight, box_mons: boxEntries, tier: 'parity' },
            signal,
          );
          const ceiling = (res.lanes || []).find((l) => l.lane === 'ceiling' || /天花|ceiling/i.test(l.label || ''));
          const lane = ceiling || (res.lanes || [])[res.lanes.length - 1] || null;
          if (lane) {
            targetRef = formatTeamRow(gd, lane.team, lane.stats, {
              lane: lane.lane,
              label: lane.label || '培养参考·天花板',
              gaps: lane.gaps,
              trials: lane.trials,
            });
          }
        }
        results.push({
          key: row.key,
          kind: row.kind,
          title: row.title,
          subtitle: row.subtitle,
          tier: row.tier,
          teamKey: row.teamKey,
          teamStatus: row.teamStatus,
          openAssumed: true,
          beatable,
          threshold: BEATABLE_PCT,
          now: formatted,
          targetRef,
          gaps: row.gaps,
          notes: row.notes,
        });
      }

      const skipped = prepared.skipped.map((row) => ({
        key: row.key,
        kind: row.kind,
        title: row.title,
        subtitle: row.subtitle,
        tier: row.tier,
        teamKey: row.teamKey,
        teamStatus: row.teamStatus,
        teamSummary: row.teamSummary,
        gaps: row.gaps,
        openAssumed: true,
        skipped: true,
      }));

      return {
        version,
        backend: 'wasm',
        mode: 'beatable',
        fight: 'beatable:next-tier',
        title: '可打过的精英传说 / 精英联盟',
        when: whenIso,
        level: levelMode,
        imported: doc.rows.length,
        threshold: BEATABLE_PCT,
        runs: BEATABLE_RUNS,
        seedStart: BEATABLE_SEED_START,
        importReport: prepared.importReport,
        catalog: prepared.catalog.map((r) => ({
          key: r.key,
          kind: r.kind,
          title: r.title,
          tier: r.tier,
          teamKey: r.teamKey,
          teamStatus: r.teamStatus,
          teamSummary: r.teamSummary,
          scannable: r.scannable,
          gaps: r.gaps,
        })),
        results,
        beatable: results.filter((r) => r.beatable),
        below: results.filter((r) => !r.beatable),
        skipped,
        warnings: prepared.warnings,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    check(input.fight, '缺少 --fight 场次键');
    const teamTokens = parseTeamTokens(input.team);
    const isUnderMulti =
      input.fight === 'underground:multi' ||
      input.mode === 'multi' ||
      input.mode === 'underground-multi';
    const teamTokensMode = input.mode === 'sub' ? 'substitute' : (input.mode || (teamTokens.length ? 'manual' : 'search'));
    const mode = isUnderMulti ? 'multi' : teamTokensMode;
    const xpResolved = mode === 'xp' ? resolveXpFight(gd, input.fight, input.snapshot) : null;
    let entry = xpResolved ? xpResolved.entry : gd._fightByKey.get(input.fight);
    if (!entry && isUnderMulti) {
      entry =
        (gd.fights || []).find((f) => f.kind === 'underground') || {
          key: 'underground:multi',
          kind: 'underground',
          theme: 'flooded',
          title: '地下通道 · 多通道配队',
          template: { theme: 'flooded', start: 150, best: 179, dexMax: 493 },
        };
    }
    check(entry, `未知场次：${input.fight}`);

    const whenMs = input.when ? Date.parse(input.when) : Date.now();
    check(Number.isFinite(whenMs), `无效的 --when 时间：${input.when}`);
    const whenIso = new Date(whenMs).toISOString();

    let snapshotIn = input.snapshot;
    if (input.candyType) {
      snapshotIn = { ...(snapshotIn && typeof snapshotIn === 'object' ? snapshotIn : {}), type: input.candyType };
    }
    const { snap, warnings: snapWarnings } = validateSnapshot(entry, snapshotIn, whenMs, gd.meta);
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

    // Parse BOX if provided (optional for `recommend`, `xp`, and `substitute` with inline team)
    let doc = null;
    const shinyBonuses = {};
    const awaySet = new Set(snap?.away || []);
    const saveDoc = input.save != null ? parseSaveDocument(input.save) : null;
    if (input.text != null) {
      doc = importBoxWithData(gd, input.text);
      warnings.push(...doc.warnings);
    } else if (saveDoc) {
      doc = boxDocFromSave(saveDoc, gd);
      warnings.push(...doc.warnings);
    } else if (mode !== 'recommend' && mode !== 'xp' && mode !== 'substitute') {
      throw new Error(`模式 ${mode} 需要提供 --box 文件或 --save 存档`);
    }
    if (doc && !(doc.bonuses || []).length && saveDoc) {
      doc.bonuses = shinyDexBonuses(saveDoc, gd);
    }
    for (const b of doc?.bonuses || []) {
      const rk = REGION_ZH.get(b.region);
      if (rk) shinyBonuses[rk] = b.bonus;
    }

    const fight = xpResolved?.spec
      ? { ...xpResolved.spec, shiny_bonuses: shinyBonuses }
      : buildFightSpec(entry, snap, whenMs, shinyBonuses, gd.config);

    const toPoolEntry = (row) => {
      const strength = snap?.taste?.[row.uid];
      const snapBan = snap?.ban?.[row.uid];
      return poolEntryFromRow(row, {
        maxLevel: levelMode === 'max',
        maxLv: gd.config?.MAX_LEVEL || 100,
        tasteStrength: Number.isFinite(strength) ? strength : undefined,
        ban: Array.isArray(snapBan) ? snapBan : undefined,
        away: Array.isArray(snap?.away) ? awaySet.has(row.uid) : undefined,
      });
    };

    const boxEntries = doc ? doc.rows.map(toPoolEntry) : [];
    const selectedTeam =
      mode === 'substitute'
        ? resolveSubstituteTeam(doc, gd, teamTokens, levelMode)
        : doc && teamTokens.length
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
      } else if (fight.kind === 'underground') {
        const depthRuns = tier === 'deep' ? 80 : 40;
        const seeds = Array.from({ length: depthRuns }, (_, i) => 1000 + i);
        const res = await pool.call(
          { op: 'underground_trials', fight, team: selectedTeam, seeds },
          signal,
        );
        const floors = (res.trials || []).map((t) => t.floor).filter((f) => Number.isFinite(f));
        const reachAt = (th) =>
          floors.length ? floors.filter((f) => f >= th).length / floors.length : (th <= 200 ? res[`reach_${th}`] : 0);
        out.now = {
          depth: +res.mean_floor.toFixed(1),
          median: res.p50,
          minFloor: res.min_floor,
          maxFloor: res.max_floor,
          reach: {
            150: res.reach_150,
            200: res.reach_200,
            300: reachAt(300),
            400: reachAt(400),
            450: reachAt(450),
          },
          geodeLegend: res.geode_legend,
          geodeSupreme: res.geode_supreme,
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
      out.excludeIds = excludeIds;
      if (fight.kind === 'underground' || fight.kind === 'candy') {
        const label =
          fight.kind === 'underground'
            ? `WASM 地下通道全图鉴推荐 (${tier})`
            : `WASM 糖果工厂全图鉴推荐 (${tier})`;
        onProgress?.({ label, runs: 0, total: 0 });
        const op =
          fight.kind === 'underground' ? 'search_under_recommend' : 'search_candy_recommend';
        const res = await pool.call(
          { op, fight, tier, exclude_ids: excludeIds },
          signal,
        );
        check(res?.team?.length, '推荐池为空，请检查禁用名单或场次配置');
        if (fight.kind === 'underground') {
          out.recommend = {
            depth: +Number(res.mean_floor || 0).toFixed(1),
            median: res.p50 || 0,
            reach: { 150: res.reach_150, 200: res.reach_200 },
            geodeLegend: res.geode_legend,
            geodeSupreme: res.geode_supreme,
            n: res.n || 0,
            team: formatTeamRow(gd, res.team, {}).team,
            rank: res.rank ?? 5,
            stable: false,
          };
        } else {
          out.recommend = {
            depth: +Number(res.mean_floor || 0).toFixed(1),
            median: res.p50 || 0,
            reach: { 10: res.reach_10, 20: res.reach_20, 40: res.reach_40 },
            n: res.n || 0,
            team: formatTeamRow(gd, res.team, {}).team,
            rank: res.rank ?? 5,
            stable: false,
          };
        }
      } else {
        onProgress?.({ label: `WASM 推荐阵容 (${tier})`, runs: 0, total: 1 });
        const res = await pool.call(
          { op: 'search_recommend', fight, tier, exclude_ids: excludeIds },
          signal,
        );
        out.recommend = formatTeamRow(gd, res.team, res.stats, {
          rank: res.rank,
          stable: res.stable,
          ladder: res.ladder,
          trials: res.trials,
        });
      }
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
      } else if (res.under_depth) {
        const u = res.under_depth;
        out.available = {
          depth: +u.mean_floor.toFixed(1),
          median: u.p50,
          reach: { 150: u.reach_150, 200: u.reach_200 },
          geodeLegend: u.geode_legend,
          geodeSupreme: u.geode_supreme,
          n: u.runs,
          team: formatTeamRow(gd, res.available?.team || [], {}).team,
        };
        out.rankTips = (res.under_rank_tips || []).map((t) => ({
          uid: t.uid,
          id: t.id,
          name: gd._pokeById.get(t.id)?.name || `#${t.id}`,
          fromRank: t.from_rank,
          toRank: t.to_rank,
          meanFloor: +Number(t.mean_floor || 0).toFixed(1),
          deltaFloor: +Number(t.delta_floor || 0).toFixed(1),
          geodeLegend: +Number(t.geode_legend || 0).toFixed(2),
          geodeSupreme: +Number(t.geode_supreme || 0).toFixed(3),
        }));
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
    } else if (mode === 'multi') {
      const themeRaw = input.themes;
      let themes = [];
      if (Array.isArray(themeRaw)) themes = themeRaw.map(String);
      else if (typeof themeRaw === 'string' && themeRaw.trim()) {
        themes = themeRaw.split(/[,+\s]+/).map((s) => s.trim()).filter(Boolean);
      }
      if (!themes.length) {
        themes = (gd.config?.UNDERGROUND?.THEMES || []).map((t) => t.key).slice(0, 4);
      }
      themes = [...new Set(themes)].slice(0, 4);
      check(themes.length > 0, '多通道配队需要 --themes 或 game_data 中的 UNDERGROUND.THEMES');
      check(boxEntries.length > 0, '多通道配队需要导入 BOX');
      warnings.push('离线未核实当日已用 / 外出，回游戏前请自行排除');
      onProgress?.({ label: `WASM 多通道配队 (${themes.join(',')})`, runs: 0, total: 1 });
      const res = await pool.call(
        {
          op: 'search_under_multi',
          fight,
          themes,
          box_mons: boxEntries,
          tier,
          force_max_level: levelMode === 'max',
        },
        signal,
      );
      out.fight = 'underground:multi';
      out.title = '地下通道 · 多通道配队';
      out.mode = 'underground-multi';
      out.themes = themes;
      out.plans = (res.plans || []).map((p) => ({
        theme: p.theme,
        depth: +Number(p.mean_floor || 0).toFixed(1),
        median: p.p50 || 0,
        reach: { 150: p.reach_150, 200: p.reach_200 },
        geodeLegend: +Number(p.geode_legend || 0).toFixed(2),
        geodeSupreme: +Number(p.geode_supreme || 0).toFixed(3),
        n: p.n || 0,
        team: formatTeamRow(gd, p.team || [], {}).team,
      }));
      out.skipped = res.skipped || [];
      out.totalGeodeLegend = +Number(res.total_geode_legend || 0).toFixed(2);
      out.totalGeodeSupreme = +Number(res.total_geode_supreme || 0).toFixed(3);
      out.totalRuns = res.total_runs || 0;
    } else if (mode === 'target') {
      check(
        fight.kind !== 'underground' && fight.kind !== 'candy',
        '地下通道 / 糖果工厂不设胜率目标，请改用 --mode search 或 recommend',
      );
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
    } else if (mode === 'substitute') {
      check(isSubstituteSupported(entry), `场次 ${entry.key}（非胜率口径）暂不支持单槽位平替`);
      check(selectedTeam.length > 0, '平替模式需要通过 --team 指定基准队伍');
      const slotNum = Number(input.slot);
      check(
        Number.isInteger(slotNum) && slotNum >= 1 && slotNum <= selectedTeam.length,
        `--slot 须为 1–${selectedTeam.length} 的整数`,
      );
      const slotIdx = slotNum - 1;
      const replacement = resolveReplacementSpec(doc, gd, input.with);
      const valid = validateSubstitute(entry, selectedTeam, slotIdx, replacement.id, gd);
      check(valid.ok, valid.reason);
      const ranks = parseRankRange(input.ranks, gd.config?.UNDERGROUND?.RANK_MAX || 5);
      const runsCount = tier === 'deep' ? 1000 : tier === 'parity' ? 60 : 200;
      const { baselineTeam, variants } = buildSubstituteTeams(
        selectedTeam,
        slotIdx,
        replacement,
        ranks,
        { levelMode, maxLv: gd.config?.MAX_LEVEL || 100 },
      );
      const allTeams = [baselineTeam, ...variants.map((v) => v.team)];
      let done = 0;
      onProgress?.({ label: `WASM 平替试算 (${runsCount} 局 × ${allTeams.length})`, runs: 0, total: allTeams.length * runsCount });
      const statsList = await Promise.all(
        allTeams.map(async (team) => {
          const r = await pool.call(
            { op: 'score_teams', fight, teams: [team], seed_start: 1000, count: runsCount },
            signal,
          );
          done += 1;
          onProgress?.({ label: `WASM 平替试算`, runs: done * runsCount, total: allTeams.length * runsCount });
          return Array.isArray(r) ? r[0] : r;
        }),
      );
      const [baseStats, ...rankStats] = statsList;
      const summary = summarizeSubstitute({
        entry,
        baseTeam: selectedTeam,
        slotIdx,
        replacement,
        baseStats,
        rankStats,
        ranks,
        boxRows: doc ? doc.rows : [],
        shinyBonuses,
        gameData: gd,
      });
      Object.assign(out, {
        mode: 'substitute',
        runs: runsCount,
        seedStart: 1000,
        ...summary,
        substitute: { ...summary, runs: runsCount, seedStart: 1000 },
      });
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
