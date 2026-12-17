/**
 * ISOLATED world content script bridging MAIN world (`wasm-host.js`) to a
 * multi-core Web Worker pool running `extension/wasm/pokecatch_wasm_bg.wasm`.
 *
 * Security / boundary invariants:
 * - Only runs on https://pokecatch-online.app/* (manifest match).
 * - Never touches Game.S (not accessible from ISOLATED world).
 * - Hard-blocks combat/training only when extension data is missing or out of
 *   sync with EXPECTED; page BUILD drift is warn-only (log + UI tip).
 */
(function () {
  'use strict';
  if (globalThis.__pcwrWasmBridgeLoaded) return;
  globalThis.__pcwrWasmBridgeLoaded = true;

  const MAIN_SRC = 'pcwr-wasm-main';
  const ISO_SRC = 'pcwr-wasm-iso';
  const EXPECTED_BUILD = '0858e68d80';
  const RING_CAP = 50;
  const DIAGNOSTIC_OPS = new Set(['catalog', 'pokemon_dict']);

  function deriveBuild(meta) {
    if (!meta) return null;
    if (meta.build) return String(meta.build);
    const m = String(meta.file || '').match(/app\.([0-9a-f]+)\.js/i);
    if (m) return m[1];
    if (meta.sha256) return String(meta.sha256).slice(0, 10);
    return null;
  }

  class ExtensionWasmPool {
    constructor() {
      const hw = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
      this.size = Math.max(2, Math.min(hw, 8));
      this.wasmJsUrl = chrome.runtime.getURL('wasm/pokecatch_wasm.js');
      this.wasmBinUrl = chrome.runtime.getURL('wasm/pokecatch_wasm_bg.wasm');
      this.dataUrl = chrome.runtime.getURL('wasm/game_data.json');
      this.workerUrl = chrome.runtime.getURL('src/wasm-worker.js');

      this.wasmModule = null;
      this.dataBytes = null;
      this.meta = null;
      this.dataBuild = null;
      this.initInfo = null;
      this.initMs = 0;
      this.initError = null;
      this.initPromise = null;

      this.workers = [];
      this.nextId = 1;
      this.gen = 0;
      this.pending = new Map();
      this.queue = [];
      this.ring = [];
      // Content-script Workers cannot load chrome-extension:// URLs directly
      // (page origin blocks them). Cache a blob: URL of the worker source.
      this.workerBlobUrl = null;
    }

    async _workerBlobUrl() {
      if (this.workerBlobUrl) return this.workerBlobUrl;
      const res = await fetch(this.workerUrl);
      if (!res.ok) {
        throw new Error(`加载 wasm-worker.js 失败（HTTP ${res.status}）`);
      }
      const src = await res.text();
      this.workerBlobUrl = URL.createObjectURL(
        new Blob([src], { type: 'text/javascript' }),
      );
      return this.workerBlobUrl;
    }

    pushLog(entry) {
      this.ring.push({ ts: Date.now(), ...entry });
      if (this.ring.length > RING_CAP) this.ring.shift();
    }

    async ensureReady() {
      if (this.workers.length && this.wasmModule && this.dataBytes) return;
      if (this.initPromise) return this.initPromise;
      this.initPromise = this._init().catch((err) => {
        this.initError = err?.message || String(err);
        this.initPromise = null;
        throw err;
      });
      return this.initPromise;
    }

    async _init() {
      const t0 = performance.now();
      const [wasmRes, dataRes] = await Promise.all([
        fetch(this.wasmBinUrl),
        fetch(this.dataUrl),
      ]);
      if (!wasmRes.ok) {
        throw new Error(`加载 WASM 失败（HTTP ${wasmRes.status}），请先运行 npm run wasm:build && npm run ext:wasm`);
      }
      if (!dataRes.ok) {
        throw new Error(`缺少扩展数据 game_data.json（HTTP ${dataRes.status}），请先运行 npm run wasm:data && npm run ext:wasm 并重载扩展`);
      }
      const [wasmBuf, dataBuf] = await Promise.all([
        wasmRes.arrayBuffer(),
        dataRes.arrayBuffer(),
      ]);
      this.wasmModule = await WebAssembly.compile(wasmBuf);
      this.dataBytes = new Uint8Array(dataBuf);

      // Parse lightweight meta block for BUILD gate
      const parsed = JSON.parse(new TextDecoder('utf-8').decode(this.dataBytes));
      this.meta = parsed.meta || {};
      this.dataBuild = deriveBuild(this.meta);

      this.workers = await Promise.all(
        Array.from({ length: this.size }, () => this._spawnOne()),
      );
      this.initMs = Math.round(performance.now() - t0);
      this.initError = null;
      this.pushLog({
        op: '__init__',
        status: 'ok',
        elapsedMs: this.initMs,
        workerCount: this.workers.length,
        build: this.dataBuild,
      });
    }

    async _spawnOne() {
      const blobUrl = await this._workerBlobUrl();
      return new Promise((resolve, reject) => {
        // Must use blob: URL — chrome-extension:// Workers are blocked from the
        // page origin even when constructed inside an ISOLATED content script.
        const w = new Worker(blobUrl, { type: 'module' });
        const slot = { worker: w, busy: false, currentId: null };
        const onInit = (ev) => {
          const msg = ev.data;
          if (!msg) return;
          if (msg.type === 'ready') {
            w.removeEventListener('message', onInit);
            w.addEventListener('message', (e) => this._onMessage(slot, e.data));
            w.addEventListener('error', (e) => this._onError(slot, e));
            if (!this.initInfo) this.initInfo = msg.info || null;
            resolve(slot);
          } else if (msg.type === 'init-error') {
            w.terminate();
            reject(new Error(msg.message || 'WASM worker 初始化失败'));
          }
        };
        w.addEventListener('message', onInit);
        w.addEventListener('error', (e) => {
          w.terminate();
          reject(new Error(e.message || 'WASM worker 启动异常'));
        });
        w.postMessage({
          type: 'init',
          wasmJsUrl: this.wasmJsUrl,
          wasmModule: this.wasmModule,
          dataBytes: this.dataBytes,
        });
      });
    }

    _onMessage(slot, msg) {
      if (!msg || msg.id == null) return;
      const item = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      slot.busy = false;
      slot.currentId = null;
      this._drain();
      if (!item) return;
      if (msg.type === 'result') item.resolve(msg.data);
      else item.reject(new Error(msg.message || 'WASM 调用失败'));
    }

    _onError(slot, err) {
      const id = slot.currentId;
      slot.busy = false;
      slot.currentId = null;
      if (id != null && this.pending.has(id)) {
        const item = this.pending.get(id);
        this.pending.delete(id);
        item.reject(new Error(err?.message || 'WASM worker 运行异常'));
      }
      this._drain();
    }

    _drain() {
      while (this.queue.length) {
        const idle = this.workers.find((s) => !s.busy);
        if (!idle) return;
        const job = this.queue.shift();
        if (job.gen !== this.gen) {
          job.reject(new Error('stopped'));
          continue;
        }
        idle.busy = true;
        idle.currentId = job.id;
        this.pending.set(job.id, job);
        idle.worker.postMessage({ type: 'call', id: job.id, req: job.req });
      }
    }

    /**
     * Hard fail only when extension data itself is unusable.
     * Page BUILD missing/mismatch → warn (ok:true + warning); combat still runs.
     */
    checkBuildGate(pageBuild, op) {
      if (DIAGNOSTIC_OPS.has(op)) return { ok: true };
      const expected = EXPECTED_BUILD;
      if (!this.dataBuild) {
        return {
          ok: false,
          reason: 'game_data.json 缺少版本标识，请运行 npm run wasm:data && npm run ext:wasm 并重载扩展',
        };
      }
      if (this.dataBuild !== expected) {
        return {
          ok: false,
          reason: `扩展数据 BUILD(${this.dataBuild}) 与适配版本(${expected})不一致，请重新运行 npm run wasm:data && npm run ext:wasm 并重载扩展`,
        };
      }
      if (!pageBuild) {
        return {
          ok: true,
          warning: '尚未读到游戏 BUILD；战斗/练级仍可用，刷新后可消除提示',
        };
      }
      if (String(pageBuild) !== this.dataBuild) {
        return {
          ok: true,
          warning: `游戏页面 BUILD(${pageBuild}) ≠ 引擎数据(${this.dataBuild})；战斗/练级照常，结果可能偶发偏离，可择机 npm run wasm:data && npm run ext:wasm`,
        };
      }
      return { ok: true };
    }

    async call(req, pageBuild) {
      await this.ensureReady();
      const op = String(req?.op || '');
      const gate = this.checkBuildGate(pageBuild, op);
      if (!gate.ok) {
        this.pushLog({
          op,
          fightKey: req?.fight?.key || null,
          build: this.dataBuild,
          pageBuild: pageBuild || null,
          status: 'blocked',
          error: gate.reason,
        });
        throw new Error(gate.reason);
      }
      if (gate.warning) {
        this.pushLog({
          op,
          fightKey: req?.fight?.key || null,
          build: this.dataBuild,
          pageBuild: pageBuild || null,
          status: 'warn',
          error: gate.warning,
        });
      }

      const id = this.nextId++;
      const gen = this.gen;
      const t0 = performance.now();
      try {
        const data = await new Promise((resolve, reject) => {
          this.queue.push({ id, gen, req, resolve, reject });
          this._drain();
        });
        this.pushLog({
          reqId: id,
          op,
          fightKey: req?.fight?.key || null,
          tier: req?.tier || null,
          build: this.dataBuild,
          pageBuild: pageBuild || null,
          workerCount: this.workers.length,
          totalRuns: data?.total_runs ?? data?.total ?? data?.runs ?? data?.trials?.length ?? null,
          elapsedMs: Math.round(performance.now() - t0),
          status: gate.warning ? 'ok-warn' : 'ok',
          error: gate.warning || undefined,
        });
        return data;
      } catch (err) {
        const msg = err?.message || String(err);
        this.pushLog({
          reqId: id,
          op,
          fightKey: req?.fight?.key || null,
          tier: req?.tier || null,
          build: this.dataBuild,
          elapsedMs: Math.round(performance.now() - t0),
          status: msg === 'stopped' ? 'stopped' : 'error',
          error: msg,
        });
        throw err;
      }
    }

    cancelAll() {
      this.gen++;
      while (this.queue.length) {
        const j = this.queue.shift();
        j.reject(new Error('stopped'));
      }
      for (const [, p] of this.pending) {
        p.reject(new Error('stopped'));
      }
      this.pending.clear();

      const busySlots = this.workers.filter((s) => s.busy);
      for (const slot of busySlots) {
        const idx = this.workers.indexOf(slot);
        try {
          slot.worker.terminate();
        } catch {}
        slot.busy = false;
        slot.currentId = null;
        if (idx >= 0 && this.wasmModule && this.dataBytes) {
          this._spawnOne()
            .then((fresh) => {
              this.workers[idx] = fresh;
              this._drain();
            })
            .catch((err) => {
              this.pushLog({
                op: '__respawn__',
                status: 'error',
                error: err?.message || String(err),
              });
            });
        }
      }
      this.pushLog({
        op: '__cancel__',
        status: 'ok',
        terminated: busySlots.length,
        workerCount: this.workers.length,
      });
      return { ok: true, terminated: busySlots.length, gen: this.gen };
    }

    status(pageBuild) {
      const gate = this.dataBuild
        ? this.checkBuildGate(pageBuild, 'run_trials')
        : { ok: false, reason: this.initError || 'WASM 尚未初始化' };
      return {
        ready: this.workers.length > 0 && !this.initError,
        workerCount: this.workers.length,
        poolSize: this.size,
        busyWorkers: this.workers.filter((s) => s.busy).length,
        queued: this.queue.length,
        expectedBuild: EXPECTED_BUILD,
        dataBuild: this.dataBuild,
        pageBuild: pageBuild || null,
        gateOk: gate.ok,
        gateReason: gate.ok ? null : gate.reason,
        gateWarning: gate.warning || null,
        initMs: this.initMs,
        initInfo: this.initInfo,
        meta: this.meta,
        initError: this.initError,
        recentLogs: this.ring.slice(-15),
      };
    }
  }

  const pool = new ExtensionWasmPool();

  function reply(id, payload) {
    window.postMessage({ source: ISO_SRC, id, ...payload }, '*');
  }

  window.addEventListener('message', async (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.source !== MAIN_SRC || msg.id == null) return;
    const { id, action, pageBuild } = msg;

    try {
      if (action === 'ping') {
        await pool.ensureReady();
        reply(id, { ok: true, data: pool.status(pageBuild) });
        return;
      }
      if (action === 'status') {
        reply(id, { ok: true, data: pool.status(pageBuild) });
        return;
      }
      if (action === 'logs') {
        const n = Math.max(1, Math.min(RING_CAP, Number(msg.limit) || RING_CAP));
        reply(id, { ok: true, data: pool.ring.slice(-n) });
        return;
      }
      if (action === 'cancel') {
        reply(id, { ok: true, data: pool.cancelAll() });
        return;
      }
      if (action === 'call') {
        const data = await pool.call(msg.req, pageBuild);
        reply(id, { ok: true, data });
        return;
      }
      reply(id, { ok: false, error: `未知桥接指令：${action}` });
    } catch (err) {
      reply(id, { ok: false, error: err?.message || String(err) });
    }
  });

  // Warm up in background so the first click responds immediately.
  pool.ensureReady().catch(() => {});
})();
