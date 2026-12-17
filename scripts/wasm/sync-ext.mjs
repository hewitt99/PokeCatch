#!/usr/bin/env node
/**
 * Sync built Rust WASM artifacts and extracted game_data.json into extension/wasm/
 * and verify SHA-256 parity with offline/ sources.
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const destDir = new URL('extension/wasm/', root);

const FILES = [
  ['offline/wasm/pokecatch_wasm.js', 'extension/wasm/pokecatch_wasm.js'],
  ['offline/wasm/pokecatch_wasm_bg.wasm', 'extension/wasm/pokecatch_wasm_bg.wasm'],
  ['offline/data/game_data.json', 'extension/wasm/game_data.json'],
];

async function sha256(url) {
  const buf = await readFile(url);
  return { hash: createHash('sha256').update(buf).digest('hex'), size: buf.length };
}

async function main() {
  await mkdir(destDir, { recursive: true });
  const summary = [];
  for (const [srcRel, dstRel] of FILES) {
    const srcUrl = new URL(srcRel, root);
    const dstUrl = new URL(dstRel, root);
    try {
      await stat(srcUrl);
    } catch {
      throw new Error(`缺少源文件 ${srcRel}，请先执行 npm run wasm:build 与 npm run wasm:data`);
    }
    await copyFile(srcUrl, dstUrl);
    const [a, b] = await Promise.all([sha256(srcUrl), sha256(dstUrl)]);
    if (a.hash !== b.hash) {
      throw new Error(`SHA-256 校验失败：${srcRel} (${a.hash}) !== ${dstRel} (${b.hash})`);
    }
    summary.push({ file: dstRel, bytes: b.size, sha256: b.hash.slice(0, 16) });
  }
  const gd = JSON.parse(await readFile(new URL('extension/wasm/game_data.json', root), 'utf8'));
  const meta = gd.meta || {};
  const build =
    meta.build ||
    meta.file?.match(/app\.([0-9a-f]+)\.js/i)?.[1] ||
    (meta.sha256 ? meta.sha256.slice(0, 10) : null);
  console.log(
    JSON.stringify(
      { ok: true, build, file: meta.file || null, files: summary },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(`[ext:wasm] ${err.message || err}`);
  process.exit(1);
});
