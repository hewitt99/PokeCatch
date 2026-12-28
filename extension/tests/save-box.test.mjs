import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { boxDocFromSave, parseSaveDocument, shinyDexBonuses } from '../../scripts/engine/save.mjs';
import { poolEntryFromRow } from '../../scripts/engine/pool.mjs';
import { resolveEventTeam } from '../../scripts/engine/beatable.mjs';

const dataPath = fileURLToPath(new URL('../../offline/data/game_data.json', import.meta.url));

function loadGameData() {
  if (!existsSync(dataPath)) return null;
  const gd = JSON.parse(readFileSync(dataPath, 'utf8'));
  gd._pokeById = new Map((gd.pokemon || []).map((p) => [p.id, p]));
  return gd;
}

test('save-derived BOX keeps taste, ban, away, and shiny dex bonuses', () => {
  const gd = loadGameData();
  if (!gd) return;
  const save = {
    v: 2,
    dex: { 3: { shiny: 1 }, 70031: { shiny: 1 } },
    mons: [
      {
        uid: 'mega1',
        id: 70031,
        level: 100,
        rank: 5,
        shiny: true,
        taste: { h: 'spa', n: 4, up: { atk: 25 } },
        ban: ['bullet-seed'],
      },
      { uid: 'free1', id: 25, level: 40, rank: 0, shiny: false },
    ],
    pension: { mons: [{ mon: { uid: 'mega1' } }] },
    eventTeams: { 'zone:25': ['mega1'] },
  };
  const saveDoc = parseSaveDocument(save);
  const doc = boxDocFromSave(saveDoc, gd);
  const mega = doc.rows.find((row) => row.uid === 'mega1');
  assert.equal(mega.cube, true);
  assert.equal(mega.up, 'atk');
  assert.equal(mega.down, 'spa');
  assert.deepEqual(mega.taste, { h: 'spa', up: { atk: 25 } });
  assert.deepEqual(mega.ban, ['bullet-seed']);
  assert.equal(mega.away, true);
  assert.equal(doc.rows.find((row) => row.uid === 'free1').away, false);

  const kanto = doc.bonuses.find((row) => row.region === '关都');
  assert.equal(kanto.total, 146);
  assert.ok(kanto.have >= 1);
  const step = Math.min(10, Math.floor((kanto.have * 10) / kanto.total));
  assert.equal(kanto.bonus, step * 0.02);

  const entry = poolEntryFromRow(mega, { maxLevel: true, maxLv: 100 });
  assert.deepEqual(entry.taste, { h: 'spa', up: { atk: 25 } });
  assert.deepEqual(entry.ban, ['bullet-seed']);
  assert.equal(entry.away, true);

  const resolved = resolveEventTeam(saveDoc, doc.rows, 'zone:25');
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.team[0].taste, { h: 'spa', up: { atk: 25 } });
  assert.deepEqual(resolved.team[0].ban, ['bullet-seed']);
  assert.equal(resolved.team[0].away, true);
});

test('fmt-2 save unpack keeps taste on generated BOX rows', () => {
  const gd = loadGameData();
  if (!gd) return;
  const packed = {
    v: 2,
    fmt: 2,
    dex: {},
    mz: {
      r: ['kanto'],
      w: ['Route 1'],
      m: [['uidtaste', 25, 12, 0, 0, 0, 0, { taste: { h: 'atk', n: 1, up: { spe: 9 } }, rank: 1 }]],
    },
  };
  const doc = boxDocFromSave(parseSaveDocument(packed), gd);
  assert.equal(doc.rows.length, 1);
  assert.equal(doc.rows[0].uid, 'uidtaste');
  assert.deepEqual(doc.rows[0].taste, { h: 'atk', up: { spe: 9 } });
  assert.equal(doc.rows[0].rank, 1);
});

test('shiny dex totals match the live regional pokedex filter', () => {
  const gd = loadGameData();
  if (!gd) return;
  const bonuses = shinyDexBonuses(parseSaveDocument({ v: 2, dex: {}, mons: [] }), gd);
  assert.deepEqual(
    bonuses.map((row) => [row.region, row.total, row.bonus]),
    [
      ['关都', 146, 0],
      ['城都', 94, 0],
      ['丰缘', 125, 0],
      ['神奥', 91, 0],
      ['合众', 138, 0],
      ['卡洛斯', 66, 0],
    ],
  );
});

test('markdown pool rows still do not invent taste strength', () => {
  const entry = poolEntryFromRow({
    uid: 'box7',
    id: 25,
    level: 50,
    rank: 0,
    shiny: false,
    up: 'atk',
    down: 'spa',
    cube: true,
  });
  assert.equal(entry.taste, null);
  const fed = poolEntryFromRow(
    { uid: 'box7', id: 25, level: 50, rank: 0, shiny: false, up: 'atk', down: 'spa' },
    { tasteStrength: 12 },
  );
  assert.deepEqual(fed.taste, { h: 'spa', up: { atk: 12 } });
});
