import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  winRate,
  pct,
  countWins,
  avgProg,
  avgWonSteps,
  beats,
  pickFloor,
  seq,
  dedupeByKind,
  pickCandidates,
} from '../../lib/chance.mjs';

describe('chance helpers', () => {
  it('winRate and pct', () => {
    assert.equal(winRate(0, 0), 0);
    assert.equal(winRate(30, 60), 0.5);
    assert.equal(pct(30, 60), 50);
    assert.equal(pct(1, 60), 1.7);
  });

  it('aggregates trial results', () => {
    const rs = [
      { win: true, prog: 1, steps: 10 },
      { win: false, prog: 0.4, steps: 5 },
      { win: true, prog: 1, steps: 20 },
    ];
    assert.equal(countWins(rs), 2);
    assert.ok(Math.abs(avgProg(rs) - 0.8) < 1e-9);
    assert.equal(avgWonSteps(rs), 15);
    assert.equal(avgWonSteps([{ win: false, prog: 0 }]), Infinity);
  });

  it('beats prefers more wins then speed', () => {
    assert.equal(beats({ wins: 40, steps: 10, prog: 1 }, { wins: 30, steps: 5, prog: 1 }), true);
    assert.equal(
      beats({ wins: 60, steps: 90, prog: 1 }, { wins: 60, steps: 100, prog: 1 }, 0.97),
      true,
    );
    assert.equal(
      beats({ wins: 0, steps: Infinity, prog: 0.8 }, { wins: 0, steps: Infinity, prog: 0.5 }),
      true,
    );
    assert.equal(beats(null, { wins: 1, steps: 1, prog: 1 }), false);
  });

  it('pickFloor keeps live when it beats search', () => {
    const search = { wins: 30, steps: 50, prog: 1 };
    const live = { wins: 48, steps: 40, prog: 1 };
    assert.equal(pickFloor(search, live), live);
    assert.equal(pickFloor(live, search), live);
    assert.equal(pickFloor(search, null), search);
  });

  it('seq', () => {
    assert.deepEqual(seq(1000, 3), [1000, 1001, 1002]);
  });

  it('dedupeByKind keeps strongest', () => {
    const pool = [
      { id: 'a', value: 10, kind: 'pika' },
      { id: 'b', value: 20, kind: 'pika' },
      { id: 'c', value: 5, kind: 'bulb' },
    ];
    const out = dedupeByKind(pool, (p) => p.kind);
    assert.equal(out.length, 2);
    assert.equal(out.find((p) => p.kind === 'pika').id, 'b');
  });

  it('pickCandidates unions value and stat tops', () => {
    const pool = [
      { uid: '1', value: 100 },
      { uid: '2', value: 90 },
      { uid: '3', value: 1 },
      { uid: '4', value: 2 },
    ];
    const stats = { 1: 10, 2: 5, 3: 99, 4: 50 };
    const c = pickCandidates(pool, 2, (p) => stats[p.uid]);
    assert.ok(c.includes('1'));
    assert.ok(c.includes('2'));
    assert.ok(c.includes('3'));
  });
});

describe('fake engine trial counting', () => {
  it('counts wins from a scripted player', async () => {
    const scripted = async (seeds) =>
      seeds.map((i) => ({ win: i % 2 === 0, prog: i % 2 === 0 ? 1 : 0.2, steps: 10 }));
    const seeds = seq(0, 10);
    const rs = await scripted(seeds);
    assert.equal(countWins(rs), 5);
    assert.equal(pct(countWins(rs), seeds.length), 50);
  });
});
