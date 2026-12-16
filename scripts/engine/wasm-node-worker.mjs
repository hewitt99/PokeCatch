/**
 * Node.js `worker_threads` worker hosting one instance of the Rust WASM battle engine.
 * Shares the exact same `offline/wasm/pokecatch_wasm_bg.wasm` binary as the browser Web Workers.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const { wasmJsPath, wasmBinPath, dataPath } = workerData;

let callJson = null;

async function init() {
  const mod = await import(pathToFileURL(wasmJsPath).href);
  const [wasmBytes, dataBytes] = await Promise.all([
    readFile(wasmBinPath),
    readFile(dataPath),
  ]);
  await mod.default({ module_or_path: wasmBytes });
  mod.init_game_data(dataBytes);
  callJson = mod.call_json;
  parentPort.postMessage({ type: 'ready' });
}

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'call') return;
  try {
    const out = callJson(JSON.stringify(msg.req));
    parentPort.postMessage({ type: 'result', id: msg.id, data: JSON.parse(out) });
  } catch (err) {
    parentPort.postMessage({ type: 'error', id: msg.id, message: err?.message || String(err) });
  }
});

init().catch((err) => {
  parentPort.postMessage({ type: 'init-error', message: err?.message || String(err) });
});
