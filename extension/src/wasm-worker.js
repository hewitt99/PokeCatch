/**
 * Extension ES Module Web Worker hosting one instance of the Rust WASM engine.
 *
 * Started via a blob: URL from the ISOLATED content script (chrome-extension://
 * Worker scripts are blocked from the page origin). The wasm-bindgen glue is
 * also loaded through a blob: URL so dynamic import() does not hit that same
 * cross-origin Worker restriction.
 */
let ready = false;
let wasmCallJson = null;

async function importWasmGlue(wasmJsUrl) {
  // Prefer blob import: blob-module Workers may refuse chrome-extension:// import().
  const res = await fetch(wasmJsUrl);
  if (!res.ok) {
    throw new Error(`加载 pokecatch_wasm.js 失败（HTTP ${res.status}）`);
  }
  const src = await res.text();
  const blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  try {
    return await import(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    try {
      const mod = await importWasmGlue(msg.wasmJsUrl);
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
