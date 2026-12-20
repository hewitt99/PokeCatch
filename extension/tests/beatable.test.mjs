import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const adapterSrc = await readFile(new URL('../src/wasm-adapter.js', import.meta.url), 'utf8');
const beatableSrc = await readFile(new URL('../src/beatable.js', import.meta.url), 'utf8');

function boot() {
  const mons = [
    { uid: 'a', id: 25, level: 42, rank: 1, shiny: false },
    { uid: 'b', id: 6, level: 70, rank: 5, shiny: false },
  ];
  const ns = {
    Game: {
      getMon: (uid) => mons.find((m) => m.uid === uid) || null,
      rankOf: (m) => Math.max(0, Math.min(5, Math.floor(+m?.rank || 0))),
    },
    CONFIG: { MAX_LEVEL: 100, UNDERGROUND: { RANK_MAX: 5 } },
  };
  const sandbox = {
    globalThis: null,
    PCWR: {
      bridge: { ns: () => ns },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(adapterSrc, sandbox);
  vm.runInNewContext(beatableSrc, sandbox);
  return sandbox.PCWR.beatable;
}

const plain = (v) => JSON.parse(JSON.stringify(v));

test('rankCapFor follows elite tier and chroma cap', () => {
  const B = boot();
  assert.equal(B.rankCapFor({ tier: 2 }), 2);
  assert.equal(B.rankCapFor({ tier: 5 }), 5);
  assert.equal(B.rankCapFor({ tier: 6 }), 5);
  assert.equal(B.rankCapFor({ fight: { tier: 3 } }), 3);
});

test('scanInputs keep live level and rank by default', () => {
  const B = boot();
  const inputs = B.scanInputs({ tier: 3, uids: ['a', 'b'] });
  assert.deepEqual(
    plain(inputs.map((m) => [m.uid, m.level, m.rank])),
    [
      ['a', 42, 1],
      ['b', 70, 5],
    ],
  );
});

test('scanInputs can raise level, rank, or both', () => {
  const B = boot();
  const row = { tier: 3, uids: ['a', 'b'] };
  assert.deepEqual(
    plain(B.scanInputs(row, { levelUp: true }).map((m) => [m.level, m.rank])),
    [
      [100, 1],
      [100, 5],
    ],
  );
  assert.deepEqual(
    plain(B.scanInputs(row, { rankUp: true }).map((m) => [m.level, m.rank])),
    [
      [42, 3],
      [70, 5],
    ],
  );
  assert.deepEqual(
    plain(B.scanInputs(row, { levelUp: true, rankUp: true }).map((m) => [m.level, m.rank])),
    [
      [100, 3],
      [100, 5],
    ],
  );
});
