import { chromium } from 'playwright-core';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertChinese, injectScript, loadPack } from './i18n.mjs';

const root = new URL('../../', import.meta.url);
// The native WorldBoss and DayFile test sources require literal localhost.
const origin = 'http://localhost';
const extension = ['chance', 'bridge', 'place', 'team', 'fights', 'candy-run', 'underground-run', 'sim', 'target', 'recommend'];
const modules = new Set(['job', 'scenarios', 'box', 'state', 'adapter']);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function versions() {
  const files = await readdir(new URL('dist/', root)).catch(() => []);
  return files.filter(f => /^app\.[a-f0-9]+\.js$/.test(f)).sort();
}

// Private virtual origin: all responses come from the allowlist, never the network.
export async function openEngine(file) {
  const pack = await loadPack();
  const files = await versions();
  file ||= files.includes('app.0858e68d80.js') ? 'app.0858e68d80.js' : files[0];
  if (!files.includes(file)) throw new Error('dist/ 缺少指定的 app.<hash>.js 客户端');
  const bytes = await readFile(new URL(`dist/${file}`, root));
  const version = { file, sha256: sha256(bytes), build: null };
  // Local development skips the release freeze observed by early.js. Export
  // the existing namespace at UI registration in memory, leaving dist intact.
  const source = bytes.toString('utf8');
  const marker = 'a.App={refresh:';
  if (source.split(marker).length !== 2) throw new Error('客户端缺少唯一的本地模块导出位置 App.refresh');
  const bundle = source.replace(marker, `window.__pcwrNS=a,${marker}`);
  const browser = await chromium.launch({
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }),
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  });
  const close = () => browser.close();
  const blocked = new Set();
  const errors = [];
  try {
    const ctx = await browser.newContext({ offline: true, serviceWorkers: 'block', locale: 'zh-CN' });
    await ctx.route('**/*', async route => {
      const url = new URL(route.request().url());
      const js = body => route.fulfill({ contentType: 'text/javascript; charset=utf-8', body });
      if (url.origin === origin) {
        if (url.pathname === '/') return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" },
          body: `<!doctype html><html lang="zh-CN"><body><script src="/bundle/${file}"></script></body></html>`,
        });
        if (url.pathname === `/bundle/${file}`) return js(bundle);
        const name = url.pathname.match(/^\/([a-z]+)\.mjs$/)?.[1];
        if (modules.has(name)) {
          const source = await readFile(new URL(`${name}.mjs`, import.meta.url)).catch(() => null);
          return source ? js(source) : route.fulfill({ status: 404, body: name });
        }
      }
      blocked.add(url.origin);
      return route.abort();
    });
    const page = await ctx.newPage();
    page.on('pageerror', e => { if (errors.length < 8) errors.push(e.stack || e.message); });
    // Inject zh-Hans before app boot. Offline runs stay disconnected after this.
    await page.addInitScript({ content: injectScript(pack) });
    await page.addInitScript({ path: fileURLToPath(new URL('extension/content/early.js', root)) });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__pcwrNS, null, { timeout: 15000 }).catch(() => {});
    const missing = await page.evaluate(() => {
      const n = window.__pcwrNS;
      return ['Game.freshState','Game.sandbox','Game.DEX','Adventure.ensure','Adventure.step',
        'STORY.CHAPTERS','LegendZones.ZONES','FORMS.LIST'].filter(k =>
        !k.split('.').reduce((v, key) => v?.[key], n));
    });
    if (missing.length) throw new Error(`离线引擎缺少 ${missing.join(', ')}。${errors.join('; ')}`);
    await assertChinese(page);
    version.build = await page.evaluate(() => window.BUILD || null);
    const sources = await Promise.all(extension.map(name =>
      readFile(new URL(`extension/src/${name}.js`, root), 'utf8')));
    const inject = async () => {
      await page.evaluate(() => {
        // There is no game HUD in this document. Keep the native weather
        // logic but detach its view-only refresh handler.
        const n = window.__pcwrNS;
        for (const event of ['daytime', 'weather']) window.removeEventListener(event, n.App.refresh);
      });
      for (const source of sources) await page.evaluate(source);
    };
    await inject();
    const preview = text => page.evaluate(async input =>
      (await import('/state.mjs')).importDocument(window.__pcwrNS, input), text);
    const initialize = async text => {
      const doc = await preview(text);
      if (!doc.rows.length) {
        const first = doc.errors[0];
        throw new Error(first ? `BOX 拒绝 ${doc.errors.length} 项，第 ${first.line} 行：${first.reason}` : 'BOX 为空');
      }
      for (const error of doc.errors) doc.warnings.push(`未导入第 ${error.line} 行：${error.reason}`);
      if (doc.bonuses.length) {
        await page.evaluate(async input => {
          const n = window.__pcwrNS;
          const profile = (await import('/state.mjs')).bonusProfile(n, input);
          localStorage.setItem(n.CONFIG.SAVE_KEY, JSON.stringify(profile));
        }, doc);
        await page.reload();
        await inject();
      }
      return doc;
    };
    return { page, close, version, blocked, errors, preview, initialize };
  } catch (e) {
    await close();
    throw e;
  }
}
