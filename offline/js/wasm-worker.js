/**
 * Browser ES Module Web Worker hosting one instance of the Rust WASM battle engine.
 * Receives a precompiled WebAssembly.Module + game_data.json bytes once, then serves
 * stateless JSON RPC calls (`call_json`) on demand.
 */
import init, { init_game_data, call_json } from '/wasm/pokecatch_wasm.js';

let ready = false;

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    try {
      await init({ module_or_path: msg.wasmModule });
      const infoJson = init_game_data(new Uint8Array(msg.dataBytes));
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
    if (!ready) {
      self.postMessage({ type: 'error', id: msg.id, message: 'WASM worker 尚未初始化' });
      return;
    }
    try {
      const resp = call_json(JSON.stringify(msg.req));
      self.postMessage({ type: 'result', id: msg.id, data: JSON.parse(resp) });
    } catch (err) {
      self.postMessage({
        type: 'error',
        id: msg.id,
        message: err?.message || String(err),
      });
    }
  }
};
