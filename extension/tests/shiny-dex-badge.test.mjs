import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const src = await readFile(new URL('../src/shiny-dex-badge.js', import.meta.url), 'utf8');

function boot(api) {
  const sandbox = {
    globalThis: null,
    PCWR: {
      bridge: { ns: () => api },
    },
    document: {
      documentElement: {},
      querySelectorAll: () => [],
    },
    MutationObserver: class {
      observe() {}
    },
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);
  return sandbox.PCWR.shinyDexBadge;
}

test('speciesIdFromSrc reads sprite and art urls', () => {
  const B = boot({});
  assert.equal(B.speciesIdFromSrc('assets/pokemon/462.png?i=2012'), 462);
  assert.equal(
    B.speciesIdFromSrc('https://pokecatch-online.app/assets/pokemon/shiny/462.png?i=2012'),
    462,
  );
  assert.equal(B.speciesIdFromSrc('assets/pokemon/art/shiny/25.gif'), 25);
  assert.equal(B.speciesIdFromSrc('assets/pokemon/art/still/70031.png'), 70031);
  assert.equal(B.speciesIdFromSrc('assets/pokemon/pmd/25-sit.png'), null);
  assert.equal(B.speciesIdFromSrc('assets/pokemon/20101.png'), 20101);
});

test('shinyGot wins and seen-only is not collected', () => {
  const api = {
    Game: {
      S: {
        dex: { 25: { caught: 3 }, 462: { shiny: 1 } },
        seenShiny: { 25: true, 462: true },
      },
      shinyGot: (id) => id === 462,
    },
    FORMS: { LIST: [] },
  };
  const B = boot(api);
  assert.equal(B.shinyCollected(462, api), true);
  assert.equal(B.shinyCollected(25, api), false);
});

test('fallback reads dex.shiny and form base, ignores seenShiny', () => {
  const api = {
    Game: {
      S: {
        dex: {
          6: { shiny: 1 },
          20101: { shiny: 1 },
          25: { caught: 2 },
        },
        seenShiny: { 25: true },
      },
    },
    FORMS: {
      LIST: [{ id: 20101, base: 201 }],
    },
  };
  const B = boot(api);
  assert.equal(B.shinyCollected(6, api), true);
  assert.equal(B.shinyCollected(201, api), true);
  assert.equal(B.shinyCollected(20101, api), true);
  assert.equal(B.shinyCollected(25, api), false);
});

test('mega falls back to base species shinyGot', () => {
  const api = {
    Game: {
      S: { dex: { 462: { shiny: 1 } } },
      shinyGot: (id) => id === 462,
    },
    FORMS: {
      isMega: (id) => id === 70031,
      baseOf: (id) => (id === 70031 ? 462 : id),
      LIST: [],
    },
  };
  const B = boot(api);
  assert.equal(B.shinyCollected(70031, api), true);
  assert.equal(B.shinyCollected(70151, api), false);
});

test('missing save stays unknown', () => {
  const B = boot({ Game: {} });
  assert.equal(B.shinyCollected(462, { Game: {} }), null);
  assert.equal(B.shinyCollected(462, null), null);
});

test('tileSpeciesId prefers data-evo, then the tile sprite', () => {
  const B = boot({});
  assert.equal(B.tileSpeciesId({ dataset: { evo: '462' } }), 462);
  assert.equal(
    B.tileSpeciesId({
      dataset: {},
      querySelector: () => ({ getAttribute: () => 'assets/pokemon/shiny/82.png', src: '' }),
    }),
    82,
  );
  assert.equal(B.tileSpeciesId({ dataset: { evo: 'nope' }, querySelector: () => null }), null);
});

function fakeEl(tag, className = '') {
  const el = {
    tagName: tag.toUpperCase(),
    className,
    children: [],
    parentElement: null,
    dataset: {},
    attrs: {},
    classList: {
      contains(name) {
        return el.className.split(/\s+/).filter(Boolean).includes(name);
      },
    },
    get firstChild() {
      return el.children[0] || null;
    },
    getAttribute(name) {
      if (name === 'src') return el.attrs.src || '';
      if (name === 'data-evo') return el.dataset.evo || '';
      return el.attrs[name] || null;
    },
    setAttribute(name, value) {
      el.attrs[name] = String(value);
    },
    append(child) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentElement = el;
      const i = ref ? el.children.indexOf(ref) : 0;
      el.children.splice(i < 0 ? 0 : i, 0, child);
      return child;
    },
    remove() {
      const parent = el.parentElement;
      if (!parent) return;
      parent.children = parent.children.filter((child) => child !== el);
      el.parentElement = null;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matches(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
  };
  return el;
}

function closestClass(node, name) {
  let cur = node.parentElement;
  while (cur) {
    if (cur.classList?.contains(name)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function matches(node, sel) {
  if (sel === '.pcwr-shiny-dex') return node.classList.contains('pcwr-shiny-dex');
  if (sel === '.evo-chain .evo[data-evo]') {
    return (
      node.classList.contains('evo') &&
      !!node.dataset.evo &&
      closestClass(node, 'evo-chain')
    );
  }
  if (sel === '.dc-hero') return node.classList.contains('dc-hero');
  if (sel === '.dc-hero img') {
    return node.tagName === 'IMG' && closestClass(node, 'dc-hero');
  }
  return false;
}

test('family tiles are marked one by one, header stays clear', () => {
  const created = [];
  const document = {
    documentElement: {},
    querySelectorAll: () => [],
    createElement(tag) {
      const el = fakeEl(tag);
      created.push(el);
      return el;
    },
  };
  const api = {
    Game: {
      S: { dex: { 462: { shiny: 1 }, 81: { caught: 1 }, 82: { caught: 1 } } },
      shinyGot: (id) => id === 462,
    },
    FORMS: { LIST: [] },
  };
  const sandbox = {
    globalThis: null,
    PCWR: { bridge: { ns: () => api } },
    document,
    MutationObserver: class {
      observe() {}
    },
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);

  const card = fakeEl('div', 'dexcard v2 mon-card');
  const head = card.append(fakeEl('div', 'dc-head'));
  head.append(fakeEl('span', 'pcwr-shiny-dex'));
  const hero = card.append(fakeEl('div', 'dc-hero'));
  const heroImg = hero.append(fakeEl('img'));
  heroImg.attrs.src = 'assets/pokemon/462.png';
  const chain = card.append(fakeEl('div', 'evo-chain'));
  for (const id of ['81', '82', '462']) {
    const tile = chain.append(fakeEl('div', 'evo' + (id === '462' ? ' cur' : '')));
    tile.dataset.evo = id;
    const img = tile.append(fakeEl('img'));
    img.attrs.src = `assets/pokemon/${id}.png`;
  }

  sandbox.PCWR.shinyDexBadge.syncCard(card, api);

  assert.equal(head.querySelector('.pcwr-shiny-dex'), null);
  assert.equal(hero.querySelector('.pcwr-shiny-dex'), null);
  const tiles = chain.children;
  assert.equal(tiles[0].querySelector('.pcwr-shiny-dex'), null);
  assert.equal(tiles[1].querySelector('.pcwr-shiny-dex'), null);
  assert.equal(tiles[2].querySelector('.pcwr-shiny-dex')?.dataset.id, '462');
});
