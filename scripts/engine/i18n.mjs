import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../../', import.meta.url);
const packUrl = new URL('dist/i18n/zh-Hans.json', root);
const CDN = 'https://pokecatch-online.app/';
const MIN_I18N = 1000;
const MIN_POKEMON = 100;

export const packPath = fileURLToPath(packUrl);

export async function loadPack() {
  let raw;
  try {
    raw = await readFile(packUrl, 'utf8');
  } catch {
    throw new Error('缺少简体中文包 dist/i18n/zh-Hans.json。请先联网执行：npm run i18n');
  }
  let pack;
  try {
    pack = JSON.parse(raw);
  } catch {
    throw new Error('简体中文包不是合法 JSON，请重新执行 npm run i18n');
  }
  validate(pack);
  return pack;
}

export function validate(pack) {
  if (!pack || typeof pack !== 'object') throw new Error('中文包格式错误');
  const i18n = pack.i18n;
  const pokemon = pack.pokemon;
  if (!i18n || typeof i18n !== 'object' || Array.isArray(i18n)) {
    throw new Error('中文包缺少 i18n 字段（法文原文 → 简体译文）');
  }
  if (!pokemon || typeof pokemon !== 'object' || Array.isArray(pokemon)) {
    throw new Error('中文包缺少 pokemon 字段');
  }
  const nI18n = Object.keys(i18n).length;
  const nPoke = Object.keys(pokemon).length;
  if (nI18n < MIN_I18N) throw new Error(`中文包 i18n 条目过少（${nI18n}），请重新更新`);
  if (nPoke < MIN_POKEMON) throw new Error(`中文包 pokemon 条目过少（${nPoke}），请重新更新`);
  const p25 = pokemon['25'] || pokemon[25];
  if (!Array.isArray(p25) || !/[\u4e00-\u9fff]/.test(String(p25[0] || ''))) {
    throw new Error('中文包未包含皮卡丘等核心译名，请重新更新');
  }
  return pack;
}

export function injectScript(pack) {
  const data = {
    pokemon: pack.pokemon,
    moves: pack.moves || {},
    items: pack.items || {},
  };
  // Namespace proxy falls through to window for I18N / I18N_DATA / LANG_PICK.
  return `window.I18N=Object.assign(window.I18N||{},{"zh-Hans":${JSON.stringify(pack.i18n)}});
window.I18N_DATA=Object.assign(window.I18N_DATA||{},{"zh-Hans":${JSON.stringify(data)}});
window.LANG_PICK={pref:"zh-Hans",lang:"zh-Hans",LANGS:["zh-Hans"]};
window.LANG_FILES={"zh-Hans":[]};`;
}

export async function assertChinese(page) {
  const sample = await page.evaluate(() => {
    const N = window.__pcwrNS;
    const name = id => N.Game.DEX?.[id]?.name || '';
    return {
      lang: N.I18n?.lang,
      pikachu: name(25),
      mewtwo: name(150),
      kyogre: name(382),
      primal: name(73821),
      cave: N._t?.('Caverne Azurée') || '',
      indigo: N._t?.('Plateau Indigo') || '',
      kanto: N._t?.('Kanto') || '',
    };
  });
  const fail = [];
  if (sample.lang !== 'zh-Hans') fail.push(`语言为 ${sample.lang}`);
  for (const [key, value] of Object.entries(sample)) {
    if (key === 'lang') continue;
    if (!/[\u4e00-\u9fff]/.test(value)) fail.push(`${key}=${value || '(空)'}`);
  }
  if (fail.length) {
    throw new Error(`中文包未生效：${fail.join('；')}。请先执行 npm run i18n`);
  }
  return sample;
}

async function fetchText(url) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`下载失败 ${response.status}：${url}`);
  return response.text();
}

function pickLangUrl(boot, base = CDN) {
  const absolute = boot.match(/https?:\/\/[^"'\\\s]+lang-zh-Hans\.[a-f0-9]+\.js/);
  if (absolute) return absolute[0];
  const file = boot.match(/lang-zh-Hans\.[a-f0-9]+\.js/);
  if (!file) throw new Error('boot.js 中未找到 lang-zh-Hans.<hash>.js');
  return new URL(`bundle/${file[0]}`, base).href;
}

async function fetchBoot(base = CDN) {
  const candidates = [
    new URL('boot.js', base).href,
    new URL('bundle/boot.js', base).href,
  ];
  const errors = [];
  for (const href of candidates) {
    try {
      return { href, text: await fetchText(href) };
    } catch (error) {
      errors.push(`${href}: ${error.message}`);
    }
  }
  const html = await fetchText(base);
  const src = html.match(/src=["']([^"']*boot(?:\.[a-f0-9]+)?\.js)["']/i)?.[1]
    || html.match(/(https?:\/\/[^"'\\\s]+\/boot(?:\.[a-f0-9]+)?\.js)/)?.[1];
  if (!src) {
    throw new Error(`无法定位 boot.js（已试 ${candidates.join('、')}）。${errors.join('；')}`);
  }
  const href = new URL(src, base).href;
  return { href, text: await fetchText(href) };
}

function parseLangScript(source) {
  const window = {};
  runInContext(source, createContext({ window }), { timeout: 10000 });
  const i18n = window.I18N?.['zh-Hans'];
  const data = window.I18N_DATA?.['zh-Hans'];
  if (!i18n || !data?.pokemon) throw new Error('语言脚本未写出 I18N / I18N_DATA["zh-Hans"]');
  return validate({
    lang: 'zh-Hans',
    source: 'pokecatch-online.app',
    updatedAt: new Date().toISOString(),
    i18n,
    pokemon: data.pokemon,
    moves: data.moves || {},
    items: data.items || {},
  });
}

export async function updatePack({ base = CDN } = {}) {
  const boot = await fetchBoot(base);
  const langHref = pickLangUrl(boot.text, base);
  const source = await fetchText(langHref);
  const pack = parseLangScript(source);
  pack.href = langHref;
  pack.boot = boot.href;
  await mkdir(new URL('.', packUrl), { recursive: true });
  await writeFile(packUrl, `${JSON.stringify(pack)}\n`);
  return {
    path: packPath,
    boot: boot.href,
    href: langHref,
    i18n: Object.keys(pack.i18n).length,
    pokemon: Object.keys(pack.pokemon).length,
  };
}

export async function ensurePack() {
  await access(packUrl).catch(() => {
    throw new Error('缺少简体中文包 dist/i18n/zh-Hans.json。请先联网执行：npm run i18n');
  });
  return loadPack();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const pack = await updatePack();
  console.log(`已写入 ${pack.path}`);
  console.log(`boot ${pack.boot}`);
  console.log(`来源 ${pack.href}`);
  console.log(`i18n ${pack.i18n} · pokemon ${pack.pokemon}`);
}
