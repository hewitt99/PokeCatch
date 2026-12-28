import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const src = await readFile(
  new URL('../../userscript/pokecatch-shiny-collected.user.js', import.meta.url),
  'utf8',
);

function boot({ save, ns } = {}) {
  const store = new Map();
  if (save) store.set('gachamon-save-v1', JSON.stringify(save));
  const sandbox = {
    console,
    Object,
    Reflect,
    Map,
    JSON,
    Number,
    String,
    Array,
    MutationObserver: class {
      observe() {}
    },
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
    },
    document: {
      documentElement: { appendChild() {} },
      head: { appendChild() {} },
      getElementById: () => null,
      createElement: () => ({
        style: {},
        appendChild() {},
      }),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    addEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.unsafeWindow = sandbox;
  sandbox.globalThis = sandbox;
  if (ns) sandbox.__pcwrShinyNS = ns;
  vm.runInNewContext(src, sandbox);
  return sandbox.__pcwrShinyDex;
}

test('userscript header is Via / Greasy Fork compatible', () => {
  assert.match(src, /\/\/ ==UserScript==/);
  assert.match(src, /@match\s+https:\/\/pokecatch-online\.app\/\*/);
  assert.match(src, /@run-at\s+document-start/);
  assert.match(src, /@grant\s+none/);
  assert.match(src, /\/\/ ==\/UserScript==/);
});

test('save fallback marks collected shinies and ignores seen-only', () => {
  const api = boot({
    save: {
      dex: {
        462: { shiny: 1 },
        25: { caught: 2 },
      },
      seenShiny: { 25: true, 462: true },
    },
  });
  assert.equal(api.shinyCollected(462), true);
  assert.equal(api.shinyCollected(25), false);
});

test('packed save dex arrays still count shiny collection', () => {
  const api = boot({
    save: {
      fmt: 2,
      mz: { dx: 1, m: [] },
      dex: {
        462: [2, 1, 0, 1, 1],
        25: [3, 1, 0, null, 1],
      },
      seenShiny: { 25: true },
    },
  });
  assert.equal(api.shinyCollected(462), true);
  assert.equal(api.shinyCollected(25), false);
});

test('form shiny counts for the base species', () => {
  const api = boot({
    save: { dex: { 64602: { shiny: 1 } } },
  });
  assert.equal(api.shinyCollected(646), true);
  assert.equal(api.shinyCollected(64602), true);
});

test('mega falls back to base species collection', () => {
  const api = boot({
    save: { dex: { 248: { shiny: 1 } } },
  });
  assert.equal(api.shinyCollected(72481), true);
  assert.equal(api.shinyCollected(248), true);
});

test('live Game.shinyGot wins over empty save fallback', () => {
  const api = boot({
    save: { dex: {} },
    ns: {
      Game: {
        S: { dex: { 6: { shiny: 1 } } },
        shinyGot: (id) => id === 6,
      },
      FORMS: { LIST: [] },
    },
  });
  assert.equal(api.shinyCollected(6), true);
  assert.equal(api.shinyCollected(25), false);
});
