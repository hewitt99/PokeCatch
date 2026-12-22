import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSaveSummary, summarizeSave } from './save-view.mjs';

const save = {
  v: 2,
  money: 10,
  trainer: { id: '07021', name: 'Hewitt', since: 1 },
  items: { 'mystery-candy': 15, 'taste-sweet': 73, coin: 21 },
  team: ['a'],
  mons: [
    { uid: 'a', id: 250, level: 100, shiny: false, rank: 5, td: 9, taste: { h: 'spa', n: 16, sw: {}, up: { atk: 25 } } },
    { uid: 'b', id: 25, level: 10, shiny: true },
  ],
  dex: { 1: { caught: 9 } },
  seen: { 1: true },
};

test('summary keeps taste rows and drops dex bulk', () => {
  const summary = summarizeSave(save, { names: new Map([[250, '凤王'], [25, '皮卡丘']]) });
  assert.equal(summary.counts.mons, 2);
  assert.equal(summary.counts.tasted, 1);
  assert.equal(summary.items['mystery-candy'], 15);
  assert.equal(summary.tasted[0].name, '凤王');
  assert.equal(summary.tasted[0].td, 9);
  assert.equal(summary.tasted[0].dislike, '涩/特攻');
  assert.equal(summary.team[0].uid, 'a');
  assert.equal(summary.dex, undefined);
  assert.equal(summary.seen, undefined);
  const text = formatSaveSummary(summary);
  assert.match(text, /凤王/);
  assert.doesNotMatch(text, /"caught"/);
});

test('stripped save is flagged', () => {
  const summary = summarizeSave({
    trainer: { id: '1', since: 1 },
    mons: [{ uid: 'x', id: 1, level: 5 }],
  });
  assert.match(summary.warning, /taste \/ td/);
});
