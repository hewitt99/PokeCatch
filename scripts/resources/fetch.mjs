#!/usr/bin/env node
/**
 * Fetch community resource-site artifacts into gitignored dev/resources/.
 *
 *   npm run resources:fetch
 *   npm run resources:fetch -- --source pokecatch-scorer
 *   npm run resources:fetch -- --day 2026-12-18
 *   npm run resources:fetch -- --list
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');
const CATALOG_PATH = join(__dirname, 'catalog.json');
const OUT_ROOT = join(ROOT, 'dev/resources');

function parseArgs(argv) {
  const out = { list: false, source: null, day: null, skipDay: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--source') out.source = argv[++i];
    else if (a === '--day') out.day = argv[++i];
    else if (a === '--skip-day') out.skipDay = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown arg: ${a}`);
  }
  return out;
}

function parisDay(ms = Date.now()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Paris' }).format(ms);
}

function dayfileUrl(base, day) {
  const root = String(base || '').replace(/\/?$/, '/');
  return `${root}${day}.json`;
}

async function loadCatalog() {
  return JSON.parse(await readFile(CATALOG_PATH, 'utf8'));
}

async function download(url, dest) {
  const res = await fetch(url, {
    headers: { Accept: '*/*', 'User-Agent': 'PokeCatch-resources-fetch/1.0' },
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}`);
  }
  await mkdir(dirname(dest), { recursive: true });
  if (!res.body) {
    await writeFile(dest, Buffer.from(await res.arrayBuffer()));
    return { bytes: (await readFile(dest)).length, status: res.status };
  }
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
  const buf = await readFile(dest);
  return { bytes: buf.length, status: res.status };
}

function printHelp() {
  console.log(`Fetch community resource artifacts → ${OUT_ROOT}

Options:
  --list                 Print catalog sources and exit
  --source <id>          Only fetch one source id
  --day YYYY-MM-DD       Paris-day DayFile (default: today Europe/Paris)
  --skip-day             Do not fetch DayFile JSON
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const catalog = await loadCatalog();
  const sources = catalog.sources || [];
  if (args.list) {
    for (const s of sources) {
      console.log(`${s.id}\t${s.name}\t${s.site}`);
      for (const a of s.artifacts || []) {
        console.log(`  - ${a.id}\t${a.url}`);
      }
      if (s.dayfile?.base) {
        console.log(`  - dayfile\t${s.dayfile.base}${s.dayfile.pattern}`);
      }
    }
    return;
  }

  const picked = args.source
    ? sources.filter((s) => s.id === args.source)
    : sources;
  if (!picked.length) {
    throw new Error(
      `Unknown --source ${args.source}. Known: ${sources.map((s) => s.id).join(', ')}`,
    );
  }

  const day = args.day || parisDay();
  if (args.day && !/^\d{4}-\d{2}-\d{2}$/.test(args.day)) {
    throw new Error(`Bad --day ${args.day}; expected YYYY-MM-DD`);
  }

  await mkdir(OUT_ROOT, { recursive: true });
  const manifest = {
    fetchedAt: new Date().toISOString(),
    day,
    sources: {},
  };

  for (const src of picked) {
    const dir = join(OUT_ROOT, src.id);
    await mkdir(dir, { recursive: true });
    const entry = { site: src.site, artifacts: {} };
    console.log(`→ ${src.id}`);

    for (const art of src.artifacts || []) {
      const dest = join(dir, art.path);
      process.stdout.write(`  ${art.id} … `);
      try {
        const info = await download(art.url, dest);
        entry.artifacts[art.id] = {
          url: art.url,
          path: art.path,
          bytes: info.bytes,
          status: info.status,
        };
        console.log(`${info.bytes} B`);
      } catch (err) {
        entry.artifacts[art.id] = { url: art.url, path: art.path, error: String(err.message || err) };
        console.log(`FAIL ${err.message || err}`);
      }
    }

    if (!args.skipDay && src.dayfile?.base) {
      const url = dayfileUrl(src.dayfile.base, day);
      const dest = join(dir, 'day', `${day}.json`);
      process.stdout.write(`  dayfile ${day} … `);
      try {
        const info = await download(url, dest);
        entry.dayfile = { url, path: `day/${day}.json`, bytes: info.bytes, status: info.status };
        console.log(`${info.bytes} B`);
      } catch (err) {
        entry.dayfile = { url, error: String(err.message || err) };
        console.log(`FAIL ${err.message || err}`);
      }
    }

    manifest.sources[src.id] = entry;
  }

  const manifestPath = join(OUT_ROOT, 'manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\nWrote ${manifestPath}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
