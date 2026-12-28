import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSubstituteSupported,
  parseRankRange,
  validateSubstitute,
  findOwnedRank,
  buildQuickCandidates,
  summarizeSubstitute,
} from '../../scripts/engine/substitute.mjs';

const gd = {
  config: { ELITE: { LEGENDS: 1 } },
  regions: [
    { key: 'kanto', open: false, allow: ['kanto'] },
    { key: 'kalos', open: true, allow: [] },
  ],
  pokemon: [
    { id: 306, num: 306, base_id: 306, species_id: 306, being_id: 306, name: '波士可多拉', types: ['steel', 'rock'], region: 'hoenn', is_mega: false, is_legend: false },
    { id: 73061, num: 306, base_id: 306, species_id: 73061, being_id: 306, name: '超级波士可多拉', types: ['steel'], region: 'kalos', is_mega: true, is_legend: false },
    { id: 483, num: 483, base_id: 483, species_id: 483, being_id: 483, name: '帝牙卢卡', types: ['steel', 'dragon'], region: 'sinnoh', is_mega: false, is_legend: true },
    { id: 385, num: 385, base_id: 385, species_id: 385, being_id: 385, name: '基拉祈', types: ['steel', 'psychic'], region: 'hoenn', is_mega: false, is_legend: true },
    { id: 376, num: 376, base_id: 376, species_id: 376, being_id: 376, name: '巨金怪', types: ['steel', 'psychic'], region: 'hoenn', is_mega: false, is_legend: false },
    { id: 25, num: 25, base_id: 25, species_id: 25, being_id: 25, name: '皮卡丘', types: ['electric'], region: 'kanto', is_mega: false, is_legend: false },
  ],
};

test('isSubstituteSupported filters non-winrate modes', () => {
  assert.equal(isSubstituteSupported({ kind: 'legmega', key: 'legmega:77191:1' }), true);
  assert.equal(isSubstituteSupported({ kind: 'wb', key: 'wb:1', phase: 'capture' }), true);
  assert.equal(isSubstituteSupported({ kind: 'wb', key: 'wb:shield', phase: 'shield' }), false);
  assert.equal(isSubstituteSupported({ kind: 'candy', key: 'candy:2026-01-01' }), false);
  assert.equal(isSubstituteSupported({ kind: 'underground', key: 'underground:volcanic' }), false);
});

test('parseRankRange parses default, range, and list', () => {
  assert.deepEqual(parseRankRange(undefined, 5), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(parseRankRange('1..3', 5), [1, 2, 3]);
  assert.deepEqual(parseRankRange('3,0,2,2', 5), [0, 2, 3]);
  assert.throws(() => parseRankRange('0..6', 5));
  assert.throws(() => parseRankRange('4..2', 5));
});

test('validateSubstitute enforces elite legend cap, duplicate species, and region', () => {
  const elite = { kind: 'legmega', key: 'legmega:77191:1', reg: 'kalos', tier: 1 };
  const team = [
    { uid: 'b1', id: 483, rank: 5, shiny: false },
    { uid: 'b2', id: 376, rank: 2, shiny: true },
    { uid: 'up:b3:mega73061:r0', id: 73061, rank: 0, shiny: false },
  ];
  assert.equal(validateSubstitute(elite, team, 2, 306, gd).ok, true);
  // Adding Jirachi while Dialga is still in slot 0 violates legend cap 1
  const legFail = validateSubstitute(elite, team, 2, 385, gd);
  assert.equal(legFail.ok, false);
  assert.match(legFail.reason, /传说上限/);
  // Replacing Dialga itself with Jirachi is allowed
  assert.equal(validateSubstitute(elite, team, 0, 385, gd).ok, true);
  // Duplicate Metagross in elite
  const dupFail = validateSubstitute(elite, team, 2, 376, gd);
  assert.equal(dupFail.ok, false);
  assert.match(dupFail.reason, /重复/);
  // Non-elite region check (Kanto closed to Hoenn)
  const kanto = { kind: 'zone', key: 'zone:25', reg: 'kanto' };
  const regFail = validateSubstitute(kanto, [{ uid: 'k1', id: 25, rank: 0, shiny: false }], 0, 306, gd);
  assert.equal(regFail.ok, false);
  assert.match(regFail.reason, /关都/);
});

test('findOwnedRank matches exact (id, shiny) and excludes occupied source_uid', () => {
  const box = [
    { uid: 'box395', id: 306, rank: 0, shiny: true },
    { uid: 'box396', id: 306, rank: 2, shiny: false },
    { uid: 'box397', id: 306, rank: 4, shiny: true },
  ];
  // box397 is occupied by teammate slot 0 (as an upgraded uid)
  const team = [
    { uid: 'up:box397:r4', id: 306, rank: 4, shiny: true },
    { uid: 'up:box396:mega73061:r0', id: 73061, rank: 0, shiny: false },
  ];
  assert.equal(findOwnedRank(box, 306, true, team, 1), 0);
  // box396 is in the slot being replaced, so it IS available for ordinary Aggron
  assert.equal(findOwnedRank(box, 306, false, team, 1), 2);
});

test('summarizeSubstitute computes minTargetRank, minParityRank, softCap, and shiny note', () => {
  const entry = { kind: 'legmega', key: 'legmega:77191:1', reg: 'kalos', tier: 1 };
  const team = [
    { uid: 'b1', id: 483, rank: 5, shiny: false },
    { uid: 'up:b2:mega73061:r0', id: 73061, rank: 0, shiny: false },
  ];
  const baseStats = { n: 200, wins: 185, prog: 0.998, steps_avg: 45.3 };
  const rankStats = [
    { n: 200, wins: 151, prog: 0.991, steps_avg: 46.6 },
    { n: 200, wins: 181, prog: 0.997, steps_avg: 45.8 },
    { n: 200, wins: 185, prog: 0.997, steps_avg: 45.8 },
    { n: 200, wins: 187, prog: 0.997, steps_avg: 45.6 },
  ];
  const res = summarizeSubstitute({
    entry,
    baseTeam: team,
    slotIdx: 1,
    replacement: { id: 306, shiny: true },
    baseStats,
    rankStats,
    ranks: [0, 1, 2, 3],
    boxRows: [{ uid: 'box395', id: 306, rank: 0, shiny: true }],
    shinyBonuses: { hoenn: 0.04, kalos: 0 },
    gameData: gd,
  });
  assert.equal(res.minTargetRank, 1);
  assert.equal(res.minParityRank, 2);
  assert.equal(res.softCap, 1);
  assert.equal(res.ownedRank, 0);
  assert.equal(res.rows[0].isOwned, true);
  assert.equal(res.rows[1].isSoftCap, true);
  assert.match(res.shinyBonusNote, /丰缘 \+4%/);
  assert.doesNotMatch(res.shinyBonusNote, /卡洛斯/);
  assert.match(res.summaryText, /R1 达标/);
  assert.match(res.summaryText, /R2 完全平替/);
  assert.match(res.summaryText, /至少需升 1 阶/);
});

test('buildQuickCandidates prioritizes shiny base species when replacing Mega', () => {
  const entry = { kind: 'legmega', key: 'legmega:77191:1', reg: 'kalos', tier: 1 };
  const team = [{ uid: 'up:b2:mega73061:r0', id: 73061, rank: 0, shiny: false }];
  const box = [{ uid: 'box395', id: 306, rank: 0, shiny: true }];
  const quick = buildQuickCandidates(team, 0, box, gd, entry);
  assert.equal(quick[0].id, 306);
  assert.equal(quick[0].shiny, true);
  assert.equal(quick[0].ownedRank, 0);
});
