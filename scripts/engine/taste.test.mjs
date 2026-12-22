import assert from 'node:assert/strict';
import test from 'node:test';
import {
  drawTaste,
  fixedRoll,
  hash53,
  likedStart,
  parseSaveJson,
  predictTaste,
  unpackSave,
} from './taste.mjs';

const trainer = { since: 1795308085263, id: '07021' };

function saveWith(mon) {
  return {
    trainer,
    mons: [
      { uid: 'keep', id: 1, level: 5, td: 0 },
      mon,
    ],
  };
}

test('hash53 matches the extracted away-dice probe', () => {
  const rolls = [0, 1, 2, 3].map((draw) => hash53(`:|away|pcwr|zone:150|1000|${draw}`));
  assert.deepEqual(rolls, [
    0.6189647899900402,
    0.7531850038818212,
    0.38790312956803585,
    0.5826051613560242,
  ]);
});

test('rainbow draw excludes the previous dislike and spends two rolls', () => {
  const rolls = [0, 0.99];
  let i = 0;
  const taste = drawTaste({ h: 'atk' }, () => rolls[i++]);
  assert.equal(i, 2);
  assert.equal(taste.h, 'def');
  assert.equal(Object.keys(taste.up)[0], 'spe');
  assert.equal(taste.up.spe, likedStart());
  assert.notEqual(taste.h, 'atk');
});

test('predictTaste chains 100 feeds from the current dislike and td', () => {
  const mon = {
    uid: 'tasteuid1',
    id: 25,
    level: 50,
    td: 3,
    taste: { h: 'spe', up: { atk: 4 }, sw: {}, n: 0 },
  };
  const result = predictTaste(saveWith(mon), { mon: mon.uid, draws: 100 });
  assert.equal(result.feeds.length, 100);
  assert.equal(result.feeds[0].td, 3);
  assert.equal(result.feeds[99].nextTd, 103);
  assert.notEqual(result.feeds[0].dislike, 'spe');

  let prev = mon.taste;
  let td = 3;
  for (const feed of result.feeds) {
    let draw = 0;
    const expect = drawTaste(prev, () => fixedRoll({ trainer }, 'taste', `${mon.uid}:${td}`, draw++));
    assert.equal(feed.dislike, expect.h);
    assert.equal(feed.liked, Object.keys(expect.up)[0]);
    prev = expect;
    td += 1;
  }
});

test('stripped saves are refused instead of treated as never fed', () => {
  assert.throws(
    () =>
      predictTaste(
        { trainer, mons: [{ uid: 'a', id: 25, level: 10 }] },
        { mon: 'a', draws: 1 },
      ),
    /taste \/ td/,
  );
});

test('a tasted mon without td is refused', () => {
  assert.throws(
    () =>
      predictTaste(
        saveWith({ uid: 'b', id: 25, level: 10, taste: { h: 'atk', up: { spe: 2 }, n: 0 } }),
        { mon: 'b', draws: 1 },
      ),
    /没有 td/,
  );
});

test('SaveWire fmt 2 keeps taste and td from the extra object', () => {
  const packed = {
    fmt: 2,
    trainer,
    mz: {
      r: ['kanto'],
      w: ['Route 1'],
      m: [['tasteuid1', 25, 50, 0, 0, 0, 0, { td: 2, taste: { h: 'def', up: { spa: 3 }, n: 0 } }]],
    },
  };
  const save = unpackSave(packed);
  assert.equal(save.mons[0].td, 2);
  assert.equal(save.mons[0].taste.h, 'def');
  const result = predictTaste(parseSaveJson(JSON.stringify(packed)), { mon: 'tasteuid1', draws: 2 });
  assert.equal(result.mon.td, 2);
  assert.equal(result.feeds.length, 2);
});

test('ambiguous species asks for uid', () => {
  const save = {
    trainer,
    mons: [
      { uid: 'p1', id: 25, level: 10, td: 0 },
      { uid: 'p2', id: 25, level: 20, td: 1 },
    ],
  };
  assert.throws(() => predictTaste(save, { mon: '#25', draws: 1 }), /请改用 uid/);
});
