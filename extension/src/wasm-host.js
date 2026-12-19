/**
 * MAIN-world WASM host & RPC client (`PCWR.wasmHost`).
 *
 * Talks to ISOLATED `content/wasm-bridge.js` over `window.postMessage` (or an
 * injected test transport via `_setTransport`), enforces job exclusivity and
 * instant cancellation, keeps a 50-entry structured diagnostic ring buffer,
 * and exposes `window.__pcwrWasm` when `pcwr-debug === '1'`.
 */
(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const MAIN_SRC = 'pcwr-wasm-main';
  const ISO_SRC = 'pcwr-wasm-iso';
  const RING_CAP = 50;
  const FINAL_RUNS = 60;
  const CANDY_DEPTH_RUNS = 40;
  const RPC_TIMEOUT_MS = 180000;
  const PING_TIMEOUT_MS = 15000;

  let nextMsgId = 1;
  let activeJob = null;
  let customTransport = null;
  const inflight = new Map();
  const ring = [];

  function debugOn() {
    try {
      return localStorage.getItem('pcwr-debug') === '1';
    } catch {
      return false;
    }
  }

  function currentPageBuild() {
    try {
      return window.BUILD || PCWR.bridge?.buildInfo?.()?.actual || null;
    } catch {
      return null;
    }
  }

  function seq(from, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(from + i);
    return out;
  }

  function pushLog(entry) {
    const rec = { ts: Date.now(), ...entry };
    ring.push(rec);
    if (ring.length > RING_CAP) ring.shift();
    if (debugOn()) {
      try {
        console.debug('[pcwr-wasm]', rec);
      } catch {}
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window) return;
      const msg = ev.data;
      if (!msg || msg.source !== ISO_SRC || msg.id == null) return;
      const p = inflight.get(msg.id);
      if (!p) return;
      inflight.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error || 'WASM 桥接调用失败'));
    });
  }

  function sendBridge(action, payload = {}, timeoutMs = RPC_TIMEOUT_MS) {
    const pageBuild = currentPageBuild();
    if (typeof customTransport === 'function') {
      return Promise.resolve(customTransport({ action, pageBuild, ...payload }));
    }
    const id = nextMsgId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(
          new Error(
            action === 'ping' || action === 'status'
              ? '未检测到扩展 WASM 桥接，请重新加载扩展并硬刷新页面'
              : `WASM 计算超时（${Math.round(timeoutMs / 1000)}s）`,
          ),
        );
      }, timeoutMs);
      inflight.set(id, { resolve, reject, timer });
      window.postMessage(
        { source: MAIN_SRC, id, action, pageBuild, ...payload },
        '*',
      );
    });
  }

  async function call(req) {
    const t0 = performance.now();
    const op = String(req?.op || '');
    const fightKey = req?.fight?.key || null;
    const poolSize = req?.box_mons?.length ?? req?.pool?.length ?? req?.teams?.length ?? null;
    const seedRange =
      Array.isArray(req?.seeds) && req.seeds.length
        ? `${req.seeds[0]}..${req.seeds[req.seeds.length - 1]}(${req.seeds.length})`
        : req?.seed_start != null && req?.count != null
          ? `${req.seed_start}..${req.seed_start + req.count - 1}(${req.count})`
          : null;
    try {
      const data = await sendBridge('call', { req }, RPC_TIMEOUT_MS);
      pushLog({
        op,
        fightKey,
        tier: req?.tier || null,
        build: currentPageBuild(),
        poolSize,
        seedRange,
        totalRuns: data?.total_runs ?? data?.total ?? data?.runs ?? data?.trials?.length ?? null,
        elapsedMs: Math.round(performance.now() - t0),
        status: 'ok',
      });
      return data;
    } catch (err) {
      const msg = err?.message || String(err);
      pushLog({
        op,
        fightKey,
        tier: req?.tier || null,
        build: currentPageBuild(),
        poolSize,
        seedRange,
        elapsedMs: Math.round(performance.now() - t0),
        status: msg === 'stopped' ? 'stopped' : 'error',
        error: msg,
      });
      throw err;
    }
  }

  function ping() {
    return sendBridge('ping', {}, PING_TIMEOUT_MS);
  }

  function status() {
    return sendBridge('status', {}, PING_TIMEOUT_MS);
  }

  function logs(limit = RING_CAP) {
    const n = Math.max(1, Math.min(RING_CAP, Number(limit) || RING_CAP));
    return ring.slice(-n);
  }

  async function dumpReport() {
    let bridgeStatus = null;
    let bridgeError = null;
    try {
      bridgeStatus = await status();
    } catch (err) {
      bridgeError = err?.message || String(err);
    }
    return {
      engine: 'pokecatch-rust-wasm',
      extensionVersion: PCWR.VERSION || null,
      pageBuild: currentPageBuild(),
      busy: busy(),
      activeJob: activeJob ? { key: activeJob.key, mode: activeJob.mode } : null,
      bridgeStatus,
      bridgeError,
      mainLogs: logs(RING_CAP),
    };
  }

  function busy() {
    return !!(activeJob || PCWR.sim?.busy?.());
  }

  function stop() {
    if (activeJob) activeJob.stop = true;
    try {
      PCWR.sim?.stop?.();
    } catch {}
    sendBridge('cancel', {}, PING_TIMEOUT_MS).catch(() => {});
  }

  async function withJob(key, mode, fn) {
    if (activeJob) throw new Error('已有计算正在进行，请先停止');
    const job = { key, mode, stop: false, startedAt: Date.now() };
    activeJob = job;
    try {
      const res = await fn(job);
      if (job.stop) throw new Error('stopped');
      return res;
    } finally {
      if (activeJob === job) activeJob = null;
    }
  }

  function precheckFight(fight) {
    if (!fight) return { failed: true, error: '未找到场次' };
    if (fight.shut) return { shut: true };
    if (fight.off) return { off: true };
    if (fight.kind === 'legmega' && (fight.locked || fight.done || fight.why === 'base')) {
      return { off: true };
    }
    if (fight.kind === 'candy' && (fight.locked || !fight.type)) {
      return { off: true };
    }
    if (fight.kind === 'raid') {
      if (!fight.ready || !fight.drawn || fight.done) return { off: true };
      const allies = PCWR.team?.raidAllies?.(fight) || [];
      const needAllies = PCWR.bridge?.ns?.()?.CONFIG?.RAID?.PICK || 2;
      if (allies.length < needAllies) return { off: true };
    }
    if (fight.kind === 'wb' && fight.st?.phase === 'shield' && !(fight.left > 0)) {
      return { off: true };
    }
    return null;
  }

  const UNDER_RUNS = 40;

  function underAdviceOpts(fight) {
    return {
      starts: fight?.starts,
      best: fight?.best,
    };
  }

  function adviseUnder(summary, fight) {
    const floor = Math.max(1, Math.round(Number(summary?.mean_floor ?? summary?.meanFloor ?? 1)));
    return PCWR.underStart?.adviseFromFloor
      ? PCWR.underStart.adviseFromFloor(floor, underAdviceOpts(fight))
      : { start: Math.max(1, Math.floor(+fight?.start || 1)), end: floor };
  }

  async function runUnderTrials(spec, inputs, start, job) {
    const resp = await call({
      op: 'underground_trials',
      fight: { ...spec, under_start: Math.max(1, Math.floor(+start || 1)) },
      team: inputs,
      seeds: seq(1000, UNDER_RUNS),
    });
    if (job?.stop) throw new Error('stopped');
    return resp;
  }

  /**
   * Probe from floor 1, then re-sim at the yield-best unlocked start.
   * One correction pass if the deeper start reaches a different gradient band.
   */
  async function planUnderDepth(fight, spec, inputs, job, onProgress, labelPrefix) {
    onProgress({ runs: 0, total: UNDER_RUNS, label: `${labelPrefix}从 1 层探测期望层…` });
    let start = 1;
    let resp = await runUnderTrials(spec, inputs, 1, job);
    let advice = adviseUnder(resp, fight);
    if (advice.start !== start) {
      start = advice.start;
      onProgress({ runs: 0, total: UNDER_RUNS, label: `${labelPrefix}按建议从 ${start} 层推演…` });
      resp = await runUnderTrials(spec, inputs, start, job);
      advice = adviseUnder(resp, fight);
      if (advice.start !== start) {
        start = advice.start;
        onProgress({ runs: 0, total: UNDER_RUNS, label: `${labelPrefix}改从 ${start} 层复核…` });
        resp = await runUnderTrials(spec, inputs, start, job);
        advice = adviseUnder(resp, fight);
      }
    }
    return { resp, start, advice };
  }

  function currentTeamInputs(fight, opts = {}) {
    const G = PCWR.bridge.ns().Game;
    const held = PCWR.team.heldUids(fight);
    const uids = PCWR.team.teamNow(fight);
    const inputs = uids
      .map((u) => G.getMon(u))
      .filter(Boolean)
      .map((m) => PCWR.wasmAdapter.monToInput(m, { atCap: opts.atCap !== false }));
    return { held, uids, inputs };
  }

  /** Evaluate current legal team (胜率 / 深度 / 伤害). */
  async function chanceOnly(fight, opts = {}) {
    const blocked = precheckFight(fight);
    if (blocked) return blocked;
    const onProgress = opts.onProgress || (() => {});

    return withJob(fight.key, 'chance', async (job) => {
      const { held, uids, inputs } = currentTeamInputs(fight, { atCap: true });
      if (!inputs.length) return { empty: true };
      const spec = PCWR.wasmAdapter.fightToSpec(fight);
      const alliesKeys =
        fight.kind === 'raid'
          ? (PCWR.team.raidAllies(fight) || []).map((o) => o.key)
          : undefined;

      if (fight.kind === 'wb' && spec.phase === 'shield') {
        onProgress({ runs: 0, total: 1, label: 'WASM 计算世界首领护盾伤害…' });
        const resp = await call({
          op: 'wb_shield',
          team: inputs,
          boost: spec.wb_boost || 1.0,
        });
        if (job.stop) throw new Error('stopped');
        onProgress({ runs: 1, total: 1, label: '完成' });
        return PCWR.wasmAdapter.wbChanceToUi(fight, uids, resp);
      }

      if (fight.kind === 'candy') {
        onProgress({ runs: 0, total: CANDY_DEPTH_RUNS, label: 'WASM 推演糖果工厂深度（40 跑）…' });
        const resp = await call({
          op: 'candy_trials',
          fight: spec,
          team: inputs,
          seeds: seq(1000, CANDY_DEPTH_RUNS),
        });
        if (job.stop) throw new Error('stopped');
        onProgress({ runs: CANDY_DEPTH_RUNS, total: CANDY_DEPTH_RUNS, label: '完成' });
        return PCWR.wasmAdapter.candyChanceToUi(fight, uids, resp);
      }

      if (fight.kind === 'underground') {
        const planned = await planUnderDepth(fight, spec, inputs, job, onProgress, 'WASM 地下通道：');
        onProgress({ runs: UNDER_RUNS, total: UNDER_RUNS, label: '完成' });
        return PCWR.wasmAdapter.underChanceToUi(fight, uids, planned.resp, {
          start: planned.start,
          startAdvice: planned.advice,
        });
      }

      onProgress({ runs: 0, total: FINAL_RUNS, label: `WASM 胜率试跑（${FINAL_RUNS} 局）…` });
      const resp = await call({
        op: 'run_trials',
        fight: spec,
        team: inputs,
        seeds: seq(1000, FINAL_RUNS),
      });
      if (job.stop) throw new Error('stopped');
      onProgress({ runs: FINAL_RUNS, total: FINAL_RUNS, label: '完成' });
      return PCWR.wasmAdapter.chanceToUi(fight, uids, resp, { held, alliesKeys });
    });
  }

  /** Box search (找阵容 / 更高伤) — fixed `tier: "parity"`, dual tracks (`available` / `owned`). */
  async function search(fight, opts = {}) {
    const blocked = precheckFight(fight);
    if (blocked) return blocked;
    const onProgress = opts.onProgress || (() => {});

    return withJob(fight.key, 'search', async (job) => {
      const { held, uids, inputs } = currentTeamInputs(fight, { atCap: true });
      const spec = PCWR.wasmAdapter.fightToSpec(fight);
      const boxMons = PCWR.wasmAdapter.boxToPool({ includeAway: true, atCap: true });
      if (!boxMons.length) return { none: true };
      const alliesKeys =
        fight.kind === 'raid'
          ? (PCWR.team.raidAllies(fight) || []).map((o) => o.key)
          : undefined;
      const currentEntries = inputs.map((m) => ({ ...m, away: false }));

      // WB Shield: evaluate current team + available multi-team plan + owned plan (if any away)
      if (fight.kind === 'wb' && spec.phase === 'shield') {
        onProgress({ runs: 0, total: 3, label: 'WASM 规划世界首领护盾最高伤…' });
        const boost = spec.wb_boost || 1.0;
        const used = Array.isArray(fight.used) ? fight.used : [];
        const left = Math.max(1, Math.floor(+(fight.left || 3)));

        const nowPlan = inputs.length
          ? await call({ op: 'wb_shield', team: inputs, boost })
          : null;
        if (job.stop) throw new Error('stopped');
        onProgress({ runs: 1, total: 3, label: 'WASM 计算可用盒子方案…' });

        const availResp = await call({
          op: 'search_box',
          fight: spec,
          box_mons: boxMons,
          current_team: currentEntries,
          tier: 'parity',
          force_max_level: true,
          wb_used_uids: used,
          wb_left: left,
        });
        if (job.stop) throw new Error('stopped');

        let ownedPlan = null;
        if (boxMons.some((m) => m.away)) {
          onProgress({ runs: 2, total: 3, label: 'WASM 计算含外出个体方案…' });
          const ownedResp = await call({
            op: 'wb_shield',
            pool: boxMons.map(({ away, ...mon }) => mon),
            used_uids: used,
            left,
            boost,
          });
          ownedPlan = ownedResp?.teams?.[0] || null;
        }
        onProgress({ runs: 3, total: 3, label: '完成' });
        return PCWR.wasmAdapter.searchBoxToUi(fight, uids, availResp, {
          nowPlan,
          ownedPlan,
        });
      }

      // Candy Factory: evaluate current team + search_box available + owned (if away exists)
      if (fight.kind === 'candy') {
        onProgress({ runs: 0, total: 3, label: 'WASM 评估当前糖果阵容…' });
        const nowCandy = inputs.length
          ? await call({
              op: 'candy_trials',
              fight: spec,
              team: inputs,
              seeds: seq(1000, CANDY_DEPTH_RUNS),
            })
          : null;
        if (job.stop) throw new Error('stopped');

        onProgress({ runs: 1, total: 3, label: 'WASM 探针层筛查盒内阵容…' });
        const availResp = await call({
          op: 'search_box',
          fight: spec,
          box_mons: boxMons,
          current_team: currentEntries,
          tier: 'parity',
          force_max_level: true,
        });
        if (job.stop) throw new Error('stopped');

        // Floor guarantee: never worse than current team
        let availCandy = availResp?.candy_depth || null;
        let finalResp = availResp;
        if (
          nowCandy &&
          (!availCandy || (nowCandy.mean_floor || 0) > (availCandy.mean_floor || 0))
        ) {
          availCandy = nowCandy;
          finalResp = {
            ...availResp,
            available: { team: currentEntries },
            candy_depth: nowCandy,
          };
        }

        let ownedCandy = availCandy;
        if (boxMons.some((m) => m.away)) {
          onProgress({ runs: 2, total: 3, label: 'WASM 评估含外出个体糖果阵容…' });
          const ownedResp = await call({
            op: 'search_box',
            fight: spec,
            box_mons: boxMons.map((m) => ({ ...m, away: false })),
            current_team: currentEntries,
            tier: 'parity',
            force_max_level: true,
          });
          if (
            ownedResp?.candy_depth &&
            (ownedResp.candy_depth.mean_floor || 0) > (availCandy?.mean_floor || 0)
          ) {
            ownedCandy = ownedResp.candy_depth;
            finalResp = { ...finalResp, owned: ownedResp.available };
          }
        }
        onProgress({ runs: 3, total: 3, label: '完成' });
        return PCWR.wasmAdapter.searchBoxToUi(fight, uids, finalResp, {
          nowCandy,
          availCandy,
          ownedCandy,
        });
      }

      if (fight.kind === 'underground') {
        let nowPlan = null;
        if (inputs.length) {
          nowPlan = await planUnderDepth(fight, spec, inputs, job, onProgress, 'WASM 当前队：');
        }
        let searchStart = nowPlan?.advice?.start || adviseUnder({ mean_floor: fight.best || 1 }, fight).start;
        onProgress({ runs: 1, total: 3, label: `WASM 盒内推导地下通道阵容（出发 ${searchStart}）…` });
        let availResp = await call({
          op: 'search_box',
          fight: { ...spec, under_start: searchStart },
          box_mons: boxMons,
          current_team: currentEntries,
          tier: 'parity',
          force_max_level: true,
        });
        if (job.stop) throw new Error('stopped');
        let availAdvice = adviseUnder(availResp?.under_depth || { mean_floor: searchStart }, fight);
        if (availAdvice.start !== searchStart) {
          searchStart = availAdvice.start;
          onProgress({ runs: 2, total: 3, label: `WASM 按建议出发 ${searchStart} 重推阵容…` });
          availResp = await call({
            op: 'search_box',
            fight: { ...spec, under_start: searchStart },
            box_mons: boxMons,
            current_team: currentEntries,
            tier: 'parity',
            force_max_level: true,
          });
          if (job.stop) throw new Error('stopped');
          availAdvice = adviseUnder(availResp?.under_depth || { mean_floor: searchStart }, fight);
        }
        let availStart = searchStart;
        let availUnder = availResp?.under_depth || null;
        if (availAdvice.start !== availStart && (availResp?.available?.team || []).length) {
          availStart = availAdvice.start;
          const availInputs = (availResp.available.team || []).map((e) => e.mon || e);
          onProgress({ runs: 2, total: 3, label: `WASM 定稿队改从 ${availStart} 层复核深度…` });
          availUnder = await runUnderTrials(spec, availInputs, availStart, job);
          availAdvice = adviseUnder(availUnder, fight);
        }
        let finalResp = { ...availResp, under_depth: availUnder };
        const nowUnder = nowPlan?.resp || null;
        const yieldOf = (summary, start) => {
          if (!summary) return 0;
          const end = Math.max(start, Math.round(Number(summary.mean_floor ?? summary.meanFloor ?? start)));
          return PCWR.underStart?.expectedYield
            ? PCWR.underStart.expectedYield(start, end)
            : end;
        };
        const nowYield = yieldOf(nowUnder, nowPlan?.start || 1);
        const availYield = yieldOf(availUnder, availStart);
        if (nowUnder && (!availUnder || nowYield > availYield)) {
          finalResp = {
            ...availResp,
            available: { team: currentEntries },
            under_depth: nowUnder,
            under_rank_tips: availResp?.under_rank_tips || [],
          };
          availStart = nowPlan.start;
          availAdvice = nowPlan.advice;
        }
        onProgress({ runs: 3, total: 3, label: '完成' });
        return PCWR.wasmAdapter.searchBoxToUi(fight, uids, finalResp, {
          nowUnder,
          nowStart: nowPlan?.start,
          nowAdvice: nowPlan?.advice,
          availStart,
          availAdvice,
        });
      }

      onProgress({ runs: 0, total: FINAL_RUNS, label: 'WASM 盒内推导（初筛 / 确认 / 定稿 60 局）…' });
      const resp = await call({
        op: 'search_box',
        fight: spec,
        box_mons: boxMons,
        current_team: currentEntries,
        tier: 'parity',
        force_max_level: true,
      });
      if (job.stop) throw new Error('stopped');
      onProgress({ runs: FINAL_RUNS, total: FINAL_RUNS, label: '完成' });
      return PCWR.wasmAdapter.searchBoxToUi(fight, uids, resp, { held, alliesKeys });
    });
  }

  /** Target 4-lane hypothetical planner (目标四档). */
  async function searchTarget(fight, opts = {}) {
    if (fight?.kind === 'candy') {
      return { skip: true, reason: '糖果工厂不设胜率目标，请用「深度 / 找阵容」' };
    }
    if (fight?.kind === 'underground') {
      return { skip: true, reason: '地下通道不设胜率目标，请用「深度 / 阵容/练度」' };
    }
    if (fight?.kind === 'wb' && fight.st?.phase === 'shield') {
      return { skip: true, reason: '世界首领护盾阶段按伤害结算，不设胜率目标' };
    }
    const blocked = precheckFight(fight);
    if (blocked) return { key: fight?.key || '', ...blocked };
    const onProgress = opts.onProgress || (() => {});

    return withJob(fight.key, 'target', async (job) => {
      const spec = PCWR.wasmAdapter.fightToSpec(fight);
      const boxMons = PCWR.wasmAdapter.boxToPool({ includeAway: true, atCap: true });
      onProgress({ runs: 0, total: 4, label: 'WASM 搜索目标四档（常规 / 进阶 / 高阶 / 顶配）…' });
      const resp = await call({
        op: 'search_target',
        fight: spec,
        box_mons: boxMons,
        tier: 'parity',
      });
      if (job.stop) throw new Error('stopped');
      onProgress({ runs: 4, total: 4, label: '完成' });
      return PCWR.wasmAdapter.targetToUi(fight, resp);
    });
  }

  /** Full-dex rank-ladder recommend (推荐) with exact `(id, shiny)` bans. */
  async function searchRecommend(fight, opts = {}) {
    if (fight?.kind === 'candy') {
      return { skip: true, reason: '糖果工厂不跑全图鉴推荐，请用「深度 / 找阵容」' };
    }
    if (fight?.kind === 'underground') {
      return { skip: true, reason: '地下通道不跑全图鉴推荐，请用「深度 / 阵容 / 练度」' };
    }
    if (fight?.kind === 'wb' && fight.st?.phase === 'shield') {
      return { skip: true, reason: '世界首领护盾阶段不跑全图鉴推荐' };
    }
    const blocked = precheckFight(fight);
    if (blocked) return { key: fight?.key || '', ...blocked };
    const onProgress = opts.onProgress || (() => {});
    const exclude = PCWR.wasmAdapter.normalizeExclude(opts.exclude ?? opts.excludeIds ?? []);

    return withJob(fight.key, 'recommend', async (job) => {
      const spec = PCWR.wasmAdapter.fightToSpec(fight);
      onProgress({ runs: 0, total: 6, label: 'WASM 全图鉴按等阶推演（0→5 阶稳赢停搜）…' });
      const resp = await call({
        op: 'search_recommend',
        fight: spec,
        tier: 'parity',
        exclude,
      });
      if (job.stop) throw new Error('stopped');
      onProgress({ runs: 6, total: 6, label: '完成' });
      return PCWR.wasmAdapter.recommendToUi(fight, resp, { exclude });
    });
  }

  /** Low-level batch primitives used by `train.js` (Phase 3) and diagnostics. */
  function scoreTeams(fightSpec, teams, seedStart, count) {
    return call({
      op: 'score_teams',
      fight: fightSpec,
      teams,
      seed_start: seedStart,
      count,
    });
  }

  function runTrials(fightSpec, team, seeds) {
    return call({
      op: 'run_trials',
      fight: fightSpec,
      team,
      seeds,
    });
  }

  function xpTrials(fightSpec, team, seeds) {
    return call({
      op: 'xp_trials',
      fight: fightSpec,
      team,
      seeds,
    });
  }

  function _setTransport(fn) {
    customTransport = typeof fn === 'function' ? fn : null;
  }

  function exposeDebug() {
    if (!debugOn()) return;
    try {
      window.__pcwrWasm = {
        status,
        logs,
        dumpReport,
        ping,
        call,
      };
    } catch {}
  }

  PCWR.wasmHost = {
    call,
    ping,
    status,
    logs,
    dumpReport,
    busy,
    stop,
    chanceOnly,
    search,
    searchTarget,
    searchRecommend,
    scoreTeams,
    runTrials,
    xpTrials,
    exposeDebug,
    _setTransport,
  };

  exposeDebug();
})();
