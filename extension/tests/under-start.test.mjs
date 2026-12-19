import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import vm from 'node:vm';

const src = await readFile(new URL('../src/under-start.js', import.meta.url), 'utf8');
const dataUrl = new URL('../wasm/game_data.json', import.meta.url);
const hasData = existsSync(dataUrl);
const cfg = hasData
  ? JSON.parse(await readFile(dataUrl, 'utf8')).config.UNDERGROUND
  : null;

function boot() {
  const sandbox = { globalThis: null, PCWR: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);
  return sandbox.PCWR.underStart;
}

const allStarts = [1, 25, 50, 75, 100, 150];

test('start 25 never beats start 1 on expected yield', { skip: !hasData }, () => {
  const U = boot();
  for (const end of [25, 50, 100, 150, 250, 400]) {
    assert.ok(U.expectedYield(1, end, cfg) > U.expectedYield(25, end, cfg));
  }
});

test('yield gradient matches current underground loot table', { skip: !hasData }, () => {
  const U = boot();
  const bands = U.gradient({ starts: allStarts, best: 400, cfg });
  assert.deepEqual(
    JSON.parse(JSON.stringify(bands.map((b) => [b.from, b.to, b.start]))),
    [
      [1, 229, 1],
      [230, 249, 50],
      [250, 269, 75],
      [270, 323, 100],
      [324, null, 150],
    ],
  );
  assert.equal(bands[0].mult, 1.2);
  assert.equal(bands[2].mult, 1.32);
  assert.equal(bands[4].mult, 1.56);
});

test('recommend respects unlocked start floors', { skip: !hasData }, () => {
  const U = boot();
  assert.equal(U.recommend(250, { starts: [1], best: 80, cfg }).start, 1);
  assert.equal(U.recommend(250, { starts: [1, 25, 50], best: 50, cfg }).start, 50);
  assert.equal(U.recommend(250, { starts: allStarts, best: 250, cfg }).start, 75);
  assert.equal(U.recommend(320, { starts: allStarts, best: 320, cfg }).start, 100);
  assert.equal(U.recommend(350, { starts: allStarts, best: 350, cfg }).start, 150);
});

test('meanYield averages trial floors at the simulated start', { skip: !hasData }, () => {
  const U = boot();
  const summary = {
    mean_floor: 250,
    trials: [{ floor: 240 }, { floor: 260 }],
  };
  const avg = (U.expectedYield(75, 240, cfg) + U.expectedYield(75, 260, cfg)) / 2;
  assert.equal(U.meanYield(summary, 75, { cfg }), avg);
});
