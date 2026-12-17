/**
 * Extension ES Module Web Worker hosting one instance of the Rust WASM engine.
 * Loaded from chrome-extension:// via ISOLATED content script so game page CSP
 * never blocks wasm-bindgen ESM or WebAssembly instantiation.
 */
let ready = false;
let wasmCallJson = null;

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    try {
      const mod = await import(msg.wasmJsUrl);
      await mod.default({ module_or_path: msg.wasmModule });
      const infoJson = mod.init_game_data(new Uint8Array(msg.dataBytes));
      wasmCallJson = mod.call_json;
      ready = true;
      self.postMessage({ type: 'ready', info: JSON.parse(infoJson) });
    } catch (err) {
      self.postMessage({
        type: 'init-error',
        message: err?.message || String(err),
      });
    }
    return;
  }

  if (msg.type === 'call') {
    if (!ready || !wasmCallJson) {
      self.postMessage({
        type: 'error',
        id: msg.id,
        message: 'WASM worker 尚未初始化',
      });
      return;
    }
    try {
      const resp = wasmCallJson(JSON.stringify(msg.req));
      self.postMessage({
        type: 'result',
        id: msg.id,
        data: JSON.parse(resp),
      });
    } catch (err) {
      self.postMessage({
        type: 'error',
        id: msg.id,
        message: err?.message || String(err),
      });
    }
  }
};
