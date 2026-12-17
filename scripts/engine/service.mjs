import { cpus } from 'node:os';
import { openEngine, versions, sha256 } from './runtime.mjs';

function normalizeExcludeIds(raw) {
  if (raw == null || raw === '') return [];
  const list = Array.isArray(raw)
    ? raw
    : String(raw).split(/[,，\s]+/).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const value of list) {
    const n = Math.floor(+value);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error('excludeIds 须为正整数');
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length > 64) throw new Error('excludeIds 最多 64 个');
  }
  return out;
}

function normalize(input, doc) {
  const team = (input.team ?? []).map(value => {
    const key = String(value).trim();
    if (/^box\d+$/.test(key)) return key;
    const matches = doc.rows.filter(r => r.code === key || String(r.line) === key);
    if (matches.length !== 1) throw new Error(`无法唯一定位 ${key}，请改用 BOX 原文行号或 box行号`);
    return matches[0].uid;
  });
  const mode = input.mode || (team.length ? 'manual' : 'search');
  const level = input.level || 'max';
  const extra = Number(input.extra ?? 0);
  const snapshot = input.snapshot ?? null;
  const time = input.when ?? snapshot?.when;
  const when = time == null ? Date.now() : typeof time === 'number' ? time : Date.parse(time);
  const excludeIds = normalizeExcludeIds(input.excludeIds ?? input.exclude);
  if (!input.fight) throw new Error('请选择场次');
  if (!['manual', 'search', 'target', 'recommend'].includes(mode)) throw new Error('未知模式');
  if (
    !['real', 'max'].includes(level) ||
    ((mode === 'target' || mode === 'recommend') && level !== 'max')
  ) {
    throw new Error('等级口径须为 real 或 max；目标与推荐仅支持 max');
  }
  if (mode === 'manual' && !team.length) throw new Error('手选模式需要队伍');
  if (excludeIds.length && mode !== 'recommend') {
    throw new Error('excludeIds 仅用于推荐模式');
  }
  if (!Number.isSafeInteger(extra) || extra < 0 || extra > 10000) throw new Error('复核局数应为 0–10000');
  if (!Number.isFinite(new Date(when).getTime())) throw new Error('模拟时间无效');
  if (snapshot !== null && (typeof snapshot !== 'object' || Array.isArray(snapshot)))
    throw new Error('快照须为 JSON 对象');
  return {
    fight: input.fight,
    team,
    mode,
    level,
    extra,
    when,
    snapshot,
    edits: input.edits || {},
    excludeIds,
  };
}

/** Parallel Chromium heaps for trial shards. Override with WORKERS=1..32. */
export function workerCount() {
  const raw = process.env.WORKERS;
  if (raw != null && String(raw).trim() !== '') {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= 1 && n <= 32) return n;
    throw new Error('WORKERS 须为 1–32 的整数');
  }
  return Math.min(4, Math.max(1, cpus().length || 1));
}

function shard(items, n) {
  const parts = Array.from({ length: n }, () => []);
  items.forEach((item, i) => parts[i % n].push(item));
  return parts.filter(part => part.length);
}

/**
 * Lazy engines: open only when a request needs them, always close after.
 * No background refill — that raced with the next acquire and spawned
 * dozens of Chromiums during sequential offline tests.
 */
function createPool() {
  async function acquire(n, version) {
    return Promise.all(Array.from({ length: n }, () => openEngine(version)));
  }

  async function release(engines) {
    await Promise.all((engines || []).map(e => e.close().catch(() => {})));
  }

  return { acquire, release, close: async () => {} };
}

function clipPageError(e) {
  return new Error(String(e.message || e).replace(/^page\.evaluate: (?:Error: )?/, '').split('\n')[0]);
}

// Independent /api/run calls may overlap; each run owns its own primary + workers.
export function createService() {
  const size = workerCount();
  const pool = createPool();

  async function request(action, input = {}, { signal, onProgress = () => {} } = {}) {
    signal?.throwIfAborted();

    if (action === 'info') {
      const [engine] = await pool.acquire(1, input.version);
      const cancel = () => { void engine.close(); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        signal?.throwIfAborted();
        const { page, version } = engine;
        const fights = await page.evaluate(async v => (await import('/scenarios.mjs')).catalog(__pcwrNS, v), version);
        return { version, versions: await versions(), fights, workers: size };
      } catch (e) {
        signal?.throwIfAborted();
        throw clipPageError(e);
      } finally {
        signal?.removeEventListener('abort', cancel);
        await pool.release([engine]);
      }
    }

    if (action === 'run' && input.mode === 'xp') {
      const [engine] = await pool.acquire(1, input.version);
      const cancel = () => { void engine.close(); };
      signal?.addEventListener('abort', cancel, { once: true });
      const t0 = performance.now();
      try {
        signal?.throwIfAborted();
        const m = /^(gym|route):(\d+)$/.exec(String(input.fight || '').trim());
        if (!m) throw new Error(`chromium --mode xp 仅支持 gym:<ch> 或 route:<ch>，收到：${input.fight}`);
        const routeGrind = m[1] === 'route';
        const ch = Number(m[2]);
        const levelMode = input.level === 'max' ? 'max' : 'real';
        const rawSeeds = input.seeds == null || input.seeds === '' ? '16' : String(input.seeds).trim();
        let seeds;
        const rm = /^(\d+)\.\.(\d+)$/.exec(rawSeeds);
        if (rm) seeds = Array.from({ length: Number(rm[2]) - Number(rm[1]) + 1 }, (_, i) => Number(rm[1]) + i);
        else if (/^\d+$/.test(rawSeeds)) seeds = Array.from({ length: Number(rawSeeds) }, (_, i) => 200 + i);
        else seeds = rawSeeds.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 0);

        const teamTokens = (Array.isArray(input.team) ? input.team : String(input.team || '').split(','))
          .map((s) => s.trim()).filter(Boolean);
        if (!teamTokens.length) throw new Error('练级 xp 模式需要通过 --team 指定队员');

        let boxDoc = null;
        if (typeof input.text === 'string' && input.text.trim()) {
          boxDoc = await engine.initialize(input.text);
        }

        const { page, version } = engine;
        const xpRes = await page.evaluate(({ fightKey, routeGrind: rg, ch: chapter, levelMode: lm, teamTokens: toks, boxDoc: bd, seeds: seedList, snap }) => {
          const N = window.__pcwrNS;
          const G = N.Game;
          const A = N.Adventure;
          const maxLv = N.CONFIG.MAX_LEVEL || 100;
          const reg = N.STORY.regionOf(chapter)?.key || 'kanto';
          const mons = [];
          if (bd && Array.isArray(bd.rows)) {
            const byUid = new Map(bd.rows.map((r) => [r.uid, r]));
            const byLine = new Map(bd.rows.map((r) => [String(r.line), r]));
            for (const tok of toks) {
              const row = byUid.get(tok) || byLine.get(tok) || bd.rows.find((r) => r.code === tok);
              if (!row) throw new Error(`BOX 中找不到队员：${tok}`);
              mons.push({
                uid: row.uid,
                id: row.id,
                level: lm === 'max' ? maxLv : row.level,
                xp: 0,
                rank: row.rank || 0,
                shiny: !!row.shiny,
                caughtAt: 1,
                reg: G.regionOfDex(row.id),
              });
            }
          } else {
            toks.forEach((tok, i) => {
              const pm = /^#?(\d+)(?:@(\d+))?(?::(\d+))?(?::(shiny|1|true))?$/i.exec(tok);
              if (!pm) throw new Error(`无效的 --team 规格：${tok}`);
              const id = Number(pm[1]);
              mons.push({
                uid: `x${i + 1}`,
                id,
                level: lm === 'max' ? maxLv : Number(pm[2] || maxLv),
                xp: 0,
                rank: Number(pm[3] || 0),
                shiny: !!pm[4],
                caughtAt: 1,
                reg: G.regionOfDex(id),
              });
            });
          }

          const base = G.freshState();
          base.muted = true;
          base.road = null;
          base.trainer = { name: 'BOX' };
          base.wildN = Number(snap?.wildCount || 0);
          base.mons = mons;
          base.team = mons.map((x) => x.uid);
          // Match region unlock so xpRegion = fight.reg
          let unlocked = chapter;
          for (let c = chapter; c < (N.STORY.CHAPTERS || []).length; c++) {
            if (N.STORY.regionOf(c)?.key === reg) unlocked = c;
          }
          G.sandbox(base, () => {
            const adv = A.ensure();
            adv.unlocked = unlocked;
            adv.chapter = chapter;
            adv.townAt = G.time();
            adv.townAny = G.now();
          });

          const fight = { key: fightKey, kind: 'gym', ch: chapter, from: chapter, reg, gym: !rg, routeGrind: rg };
          const trials = [];
          let xpSum = 0, stepSum = 0, wins = 0, xpWin = 0, winN = 0;
          for (const seed of seedList) {
            const clone = JSON.parse(JSON.stringify(base));
            let res = { seed, xp: 0, steps: 0, win: false, prog: 0 };
            G.sandbox(clone, () => {
              const before = {};
              for (const x of mons) {
                const cur = G.getMon(x.uid);
                if (cur) before[x.uid] = [cur.level, cur.xp];
              }
              const r = PCWR.sim.trialInSandbox(fight, seed);
              let totalXp = 0;
              for (const x of mons) {
                const cur = G.getMon(x.uid);
                if (cur && before[x.uid]) {
                  const [lv0, xp0] = before[x.uid];
                  if (cur.level > lv0 || (cur.level === lv0 && cur.xp > xp0)) {
                    let sum = cur.xp - xp0;
                    for (let l = lv0; l < cur.level; l++) sum += Math.max(0, +G.xpForNext(l, cur) || 0);
                    totalXp += Math.max(0, sum);
                  }
                }
              }
              res = { seed, xp: totalXp, steps: Math.max(0, +r?.steps || 0), win: !!r?.win, prog: Number(r?.prog || 0) };
            });
            trials.push(res);
            xpSum += res.xp;
            stepSum += Math.max(1, res.steps || 1);
            if (res.win) { wins++; xpWin += res.xp; winN++; }
          }
          const n = trials.length;
          const avg_xp = n ? xpSum / n : 0;
          const avg_steps = n ? stepSum / n : 0;
          return {
            reg,
            trials,
            n,
            avg_xp,
            avg_steps,
            win_rate: n ? wins / n : 0,
            xp_on_win: winN ? xpWin / winN : 0,
            xp_eff: avg_steps > 0 ? avg_xp / avg_steps : 0,
            team: mons.map((x) => ({ uid: x.uid, id: x.id, name: G.DEX?.[x.id]?.name || `#${x.id}`, level: x.level, rank: x.rank, shiny: x.shiny })),
          };
        }, { fightKey: input.fight, routeGrind, ch, levelMode, teamTokens, boxDoc, seeds, snap: input.snapshot || null });

        return {
          version,
          backend: 'chromium',
          fight: input.fight,
          title: `${routeGrind ? '野外刷级' : '道馆/联盟'} Ch.${ch} (${xpRes.reg})`,
          when: new Date().toISOString(),
          level: levelMode,
          imported: boxDoc ? boxDoc.rows.length : 0,
          warnings: [],
          xp: {
            trials: xpRes.trials,
            n: xpRes.n,
            avg_xp: xpRes.avg_xp,
            avg_steps: xpRes.avg_steps,
            win_rate: xpRes.win_rate,
            xp_on_win: xpRes.xp_on_win,
            xp_eff: xpRes.xp_eff,
            team: xpRes.team,
          },
          elapsedMs: Math.round(performance.now() - t0),
        };
      } catch (e) {
        signal?.throwIfAborted();
        throw clipPageError(e);
      } finally {
        signal?.removeEventListener('abort', cancel);
        await pool.release([engine]);
      }
    }

    if (typeof input.text !== 'string' || !input.text.trim()) throw new Error('请导入 BOX 原文');

    if (action === 'import') {
      const [engine] = await pool.acquire(1, input.version);
      const cancel = () => { void engine.close(); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        signal?.throwIfAborted();
        return await engine.preview(input.text);
      } catch (e) {
        signal?.throwIfAborted();
        throw clipPageError(e);
      } finally {
        signal?.removeEventListener('abort', cancel);
        await pool.release([engine]);
      }
    }

    if (action !== 'run') throw new Error('未知操作');

    const engines = await pool.acquire(size, input.version);
    const primary = engines[0];
    const workers = engines.slice(1);
    const cancel = () => { void Promise.all(engines.map(e => e.close().catch(() => {}))); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      signal?.throwIfAborted();
      const doc = await primary.initialize(input.text);
      const task = normalize(input, doc);
      const { page, version } = primary;

      await page.exposeFunction('reportProgress', onProgress);

      if (workers.length) {
        await page.exposeFunction('pcwrMapTrials', async payload => {
          signal?.throwIfAborted();
          const seeds = payload?.seeds || [];
          if (!seeds.length) return [];
          const parts = shard(seeds, workers.length);
          const batches = await Promise.all(parts.map((chunk, i) =>
            workers[i].page.evaluate(async args => {
              const { fight, state, seeds: list, when } = args;
              return PCWR.sim.runTrials(fight, state, list, when);
            }, { fight: payload.fight, state: payload.state, seeds: chunk, when: payload.when }),
          ));
          return batches.flat();
        });
      }

      const result = await page.evaluate(async args => {
        const { runJob } = await import('/job.mjs');
        // Exposed functions must not overlap: an un-awaited progress report
        // plus a shard call deadlocks the page binding channel.
        let chain = Promise.resolve();
        const enqueue = fn => {
          const run = chain.then(fn, fn);
          chain = run.then(() => {}, () => {});
          return run;
        };
        PCWR.host = {
          offline: true,
          ...(args.parallel
            ? { mapTrials: payload => enqueue(() => window.pcwrMapTrials(payload)) }
            : {}),
        };
        const before = JSON.stringify(__pcwrNS.Game.S);
        let last = 0, stage;
        try {
          const result = await runJob(__pcwrNS, args.doc, args.task, args.version, p => {
            if (stage === p.label && performance.now() - last < 150 && p.runs !== p.total) return;
            stage = p.label;
            last = performance.now();
            void enqueue(() => window.reportProgress(p));
          });
          if (JSON.stringify(__pcwrNS.Game.S) !== before) throw new Error('试跑影响了外层状态，结果已拒绝');
          return result;
        } finally {
          delete PCWR.host;
        }
      }, { doc, task, version, parallel: workers.length > 0 });

      if (primary.errors.length) throw new Error(primary.errors[0]);
      for (const w of workers) {
        if (w.errors.length) throw new Error(w.errors[0]);
      }
      return { ...result, boxSha256: sha256(input.text), imported: doc.rows.length, workers: size };
    } catch (e) {
      signal?.throwIfAborted();
      throw clipPageError(e);
    } finally {
      signal?.removeEventListener('abort', cancel);
      await pool.release(engines);
    }
  }

  request.workers = size;
  request.close = () => pool.close();
  return request;
}
