import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBoxDocument } from './box.mjs';
import { parseSaveDocument, boxDocFromSave } from './save.mjs';
import {
  BEATABLE_PCT,
  prepareBeatableScan,
  matchBoxRow,
  resolveEventTeam,
  buildNextTierCatalog,
} from './beatable.mjs';

const root = new URL('../../', import.meta.url);

function resolveSpeciesId(gameData, code) {
  const m = /^#(\d+)(?:-([a-z0-9]+))?$/i.exec(String(code || '').trim());
  if (!m) return null;
  const base = Number(m[1]);
  const tag = m[2]?.toUpperCase();
  const byId = gameData._pokeById;
  if (!base || !byId.has(base)) return null;
  if (!tag) return base;
  const form = (gameData.forms_tags || []).find(
    (f) =>
      f.base === base &&
      (/^\d{2}$/.test(tag) ? f.id === base * 100 + Number(tag) : f.tag?.toUpperCase() === tag),
  );
  const id = form?.id ?? (base === 201 && /^\d{2}$/.test(tag) ? 20100 + Number(tag) : null);
  return id && byId.has(id) ? id : null;
}

function importBox(gameData, text) {
  const doc = parseBoxDocument(text);
  doc.rows = doc.rows.filter((row) => {
    row.id = resolveSpeciesId(gameData, row.code);
    if (!row.id) {
      doc.errors.push({ line: row.line, reason: `该版本无此编号或形态：${row.code}` });
      return false;
    }
    return true;
  });
  return doc;
}

test('beatable requires save; empty mons cannot synthesize BOX', () => {
  assert.throws(() => prepareBeatableScan({ save: null, boxDoc: { rows: [{}] }, gameData: { fights: [] } }), /存档/);
  assert.throws(
    () =>
      prepareBeatableScan({
        save: { v: 2, mons: [] },
        boxDoc: null,
        gameData: { fights: [], pokemon: [], forms_tags: [], _pokeById: new Map() },
      }),
    /mons|BOX/,
  );
});

test('matchBoxRow prefers uid then id+shiny+rank', () => {
  const rows = [
    { uid: 's1', line: 1, id: 150, shiny: false, rank: 1, name: 'A', level: 100 },
    { uid: 'box2', line: 2, id: 150, shiny: false, rank: 3, name: 'B', level: 100 },
  ];
  const used = new Set();
  const byUid = matchBoxRow(rows, { uid: 's1', id: 150, shiny: false, rank: 9 }, used);
  assert.equal(byUid.ok, true);
  assert.equal(byUid.match, 'uid');
  used.add(byUid.row.uid);
  const hit = matchBoxRow(rows, { uid: 'other', id: 150, shiny: false, rank: 3 }, used);
  assert.equal(hit.ok, true);
  assert.equal(hit.row.uid, 'box2');
});

test('user save + BOX: next-tier catalog and team alignment', async () => {
  const savePath = fileURLToPath(new URL('tmp-user-save.json', root));
  const boxPath = fileURLToPath(new URL('box.txt', root));
  let save;
  try {
    save = JSON.parse(await readFile(savePath, 'utf8'));
  } catch {
    return; // optional local fixture
  }
  const boxText = await readFile(boxPath, 'utf8');
  const gdRaw = JSON.parse(
    await readFile(fileURLToPath(new URL('offline/data/game_data.json', root)), 'utf8'),
  );
  gdRaw._pokeById = new Map((gdRaw.pokemon || []).map((p) => [p.id, p]));
  gdRaw._fightByKey = new Map((gdRaw.fights || []).map((f) => [f.key, f]));

  const boxDoc = importBox(gdRaw, boxText);
  assert.ok(boxDoc.rows.length > 0);

  const saveDoc = parseSaveDocument(save);
  assert.ok(saveDoc.report.eliteProgress > 0);
  assert.ok(saveDoc.report.eventTeamFights > 0);

  const catalog = buildNextTierCatalog(saveDoc, gdRaw);
  assert.ok(catalog.some((r) => r.kind === 'elite'));
  assert.ok(catalog.some((r) => r.kind === 'league'));
  assert.ok(catalog.some((r) => r.key === 'league:kanto:2'));
  assert.ok(catalog.some((r) => r.key === 'elite:144:3'));

  const prepared = prepareBeatableScan({
    save,
    boxDoc,
    gameData: gdRaw,
    levelMode: 'real',
  });
  assert.equal(prepared.importReport.save.eliteProgress, saveDoc.report.eliteProgress);
  assert.equal(prepared.scannable.length + prepared.skipped.length, prepared.catalog.length);
  assert.ok(prepared.scannable.length > 0, 'expected at least one scannable event team');
  assert.equal(BEATABLE_PCT, 0.25);

  const sample = prepared.scannable[0];
  assert.equal(sample.team.length, saveDoc.eventTeams[sample.teamKey].length);
  const resolved = resolveEventTeam(saveDoc, boxDoc.rows, sample.teamKey);
  assert.equal(resolved.ok, true);

  // Save-only: synthesize BOX from mons — uid match should unlock more teams.
  const fromSave = boxDocFromSave(saveDoc, gdRaw);
  assert.ok(fromSave.rows.length > 100);
  const preparedSaveOnly = prepareBeatableScan({
    save,
    boxDoc: null,
    gameData: gdRaw,
    levelMode: 'real',
  });
  assert.equal(preparedSaveOnly.derivedBox, true);
  assert.ok(
    preparedSaveOnly.scannable.length >= prepared.scannable.length,
    'save-derived BOX should not be worse than file BOX for eventTeams',
  );
  const uidHit = matchBoxRow(fromSave.rows, saveDoc.monsByUid.get(fromSave.rows[0].uid), new Set());
  assert.equal(uidHit.match, 'uid');
});
