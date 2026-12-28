import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/js/wasm-pool.js', ['js/wasm-pool.js', 'text/javascript; charset=utf-8']],
  ['/js/wasm-worker.js', ['js/wasm-worker.js', 'text/javascript; charset=utf-8']],
  ['/js/box-import.js', ['js/box-import.js', 'text/javascript; charset=utf-8']],
  ['/wasm/pokecatch_wasm.js', ['wasm/pokecatch_wasm.js', 'text/javascript; charset=utf-8']],
  ['/wasm/pokecatch_wasm_bg.wasm', ['wasm/pokecatch_wasm_bg.wasm', 'application/wasm']],
  ['/data/game_data.json', ['data/game_data.json', 'application/json; charset=utf-8']],
]);

/** Shared scripts live next to this server module. */
const sharedScripts = new Map([
  ['/js/box.mjs', [new URL('./box.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/js/substitute.mjs', [new URL('./substitute.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/js/save.mjs', [new URL('./save.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/js/pool.mjs', [new URL('./pool.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/js/beatable.mjs', [new URL('./beatable.mjs', import.meta.url), 'text/javascript; charset=utf-8']],
]);

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('需要 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error('导入文件过大（上限 16 MiB）');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function localServer() {
  // Lazy-load legacy Playwright service ONLY if an /api/* endpoint is hit;
  // the offline web page runs 100% client-side on Rust WASM Web Workers.
  let legacyRequest = null;
  const getLegacy = async () => {
    if (!legacyRequest) {
      const { createService } = await import('./service.mjs');
      legacyRequest = createService();
    }
    return legacyRequest;
  };

  return createServer(async (req, res) => {
    const host = `127.0.0.1:${req.socket.localPort}`;
    const origin = `http://${host}`;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
      return res.writeHead(403).end();

    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const { signal } = controller;
    const json = (status, value) =>
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
    const send = (event) => {
      if (!signal.aborted) res.write(JSON.stringify(event) + '\n');
    };

    try {
      const url = new URL(req.url, origin);
      const shared = sharedScripts.get(url.pathname);
      if (shared && req.method === 'GET') {
        const data = await readFile(shared[0]);
        return res.writeHead(200, { 'Content-Type': shared[1] }).end(data);
      }
      const entry = staticFiles.get(url.pathname);
      if (entry && req.method === 'GET') {
        const data = await readFile(new URL(`../../offline/${entry[0]}`, import.meta.url));
        return res.writeHead(200, { 'Content-Type': entry[1] }).end(data);
      }
      if (url.pathname === '/api/info' && req.method === 'GET') {
        const request = await getLegacy();
        const version = url.searchParams.get('version');
        return json(200, await request('info', { version }, { signal }));
      }
      if (url.pathname === '/api/import' && req.method === 'POST') {
        const request = await getLegacy();
        return json(200, await request('import', await body(req), { signal }));
      }
      if (url.pathname !== '/api/run' || req.method !== 'POST') return res.writeHead(404).end();
      const request = await getLegacy();
      const input = await body(req);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      send({ type: 'progress', label: '启动离线引擎', runs: 0, total: 0 });
      const result = await request('run', input, {
        signal,
        onProgress: (p) => send({ type: 'progress', ...p }),
      });
      send({ type: 'result', result });
      res.end();
    } catch (err) {
      if (signal.aborted) return;
      if (!res.headersSent) return json(400, { error: err.message });
      send({ type: 'error', message: err.message });
      res.end();
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = localServer();
  server.listen(Number(process.env.PORT || 4173), '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/`;
    console.log(`离线阵容模拟（Rust WASM）：${url}  ·  Ctrl+C 停止`);
    if (process.argv.includes('--no-open')) return;
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(cmd, [url], { stdio: 'ignore' }).on('error', () => console.log(`请手动打开 ${url}`));
  });
}
