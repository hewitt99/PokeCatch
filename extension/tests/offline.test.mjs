import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { withSnapshot } from '../../scripts/engine/adapter.mjs';
import { importDocument, resolveId } from '../../scripts/engine/state.mjs';

const enabled = process.env.PCWR_OFFLINE_TEST === '1';
const local = (name, fn) => test(name, { skip: !enabled, timeout: 180000 }, fn);
const when = '2026-12-15T10:00:00Z';
const sample = `## BOX
| 编号 | 名称 | 等级 | 等阶 | 异色 | 宝可方块 | 增益属性 | 减益属性 |
| --- | --- | --- | --- | --- | --- | --- | --- |
${[483,130,149,289,250,6,382,25].map(id => `| #${id} | 测试${id} | 75 | 0 | 否 | 否 | | |`).join('\n')}`;

test('numeric forms must belong to the requested species, no fallback to base', () => {
  const N = { Game: { DEX: { 6: {}, 483: {}, 201: {}, 20101: {}, 601: {}, 70601: {} } },
    FORMS: { LIST: [{ id: 70601, base: 6, tag: 'MX' }] } };
  assert.equal(resolveId(N, '#006-MX'), 70601);
  assert.equal(resolveId(N, '#201-01'), 20101);
  assert.equal(resolveId(N, '#006-01'), null);
  const doc = importDocument(N, sample);
  assert.equal(doc.rows.length, 2);
  assert.equal(doc.errors.length, 6);
});

test('one-step exit and thrown step cannot become losses; outer state and bridge survive', async () => {
  const original = { team: ['untouched'] };
  const bridge = {};
  const prev = globalThis.PCWR;
  globalThis.PCWR = { bridge };
  let active, clock, dice;
  const Game = {
    get S() { return active ?? original; },
    sandbox(copy, fn) {
      assert.equal(active, undefined);
      active = copy;
      try { return fn(); } finally { active = undefined; }
    },
    inSandbox: () => !!active, awayDice: seed => seed,
    setClock(t) { clock = t; }, setDice(d) { dice = d; },
  };
  const state = { eventTeams: { other: ['b'] } };
  try {
    for (const crash of [false, true]) {
      const Adventure = { step() { if (crash) throw new Error('step failed'); return []; } };
      await assert.rejects(withSnapshot({ Game, Adventure }, state, new Map(), 'max', 123, async n => {
        n.Game.sandbox({ adv: {}, eventTeams: { zone: ['a'] } }, () => {
          n.Game.setDice(n.Game.awayDice('pcwr|legmega:73821:7|1000'));
          assert.deepEqual(n.Game.S.eventTeams, { other: ['b'], zone: ['a'] });
          n.Adventure.step();
        });
      }), crash ? /step failed/ : /1000.*未正常开战/);
      assert.equal(Game.S, original);
      assert.equal(globalThis.PCWR.bridge, bridge);
      assert.equal(clock, null);
      assert.equal(dice, null);
    }
  } finally { globalThis.PCWR = prev; }
});

local('offline cold boot: both local clients, reverse-seed replay and untouched state', async () => {
  const { openEngine, versions } = await import('../../scripts/engine/runtime.mjs');
  const files = await versions();
  assert.ok(files.length);
  for (const file of files) {
    const engine = await openEngine(file);
    try {
      const doc = await engine.initialize(sample);
      const r = await engine.page.evaluate(async ({ doc, when }) => {
        const N = window.__pcwrNS;
        const { makeState } = await import('/state.mjs');
        const { withSnapshot } = await import('/adapter.mjs');
        const { catalog } = await import('/scenarios.mjs');
        const before = JSON.stringify(N.Game.S);
        const team = doc.rows.slice(0, 6).map(m => m.uid);
        const { state, names } = makeState(N, doc, { team });
        const snapshot = JSON.stringify(state);
        const f = { kind: 'zone', key: 'zone:150', reg: 'kanto', id: 150, foe: 150, team: 'zone:150' };
        const run = seeds => withSnapshot(N, state, names, 'max', when, () =>
          PCWR.sim.makePlayer(f, { runs: 0 }, state, when).play.at(team, seeds));
        const seeds = PCWR.chance.seq(1000, 60);
        const forward = await run(seeds);
        const reverse = await run(seeds.reverse());
        const fights = catalog(N);
        const byKey = Object.fromEntries(fights.map(row => [row.key, row]));
        return {
          forward, reverse,
          same: before === JSON.stringify(N.Game.S) && snapshot === JSON.stringify(state),
          lang: N.I18n.lang,
          names: {
            mewtwo: N.Game.DEX[150]?.name,
            kyogre: N.Game.DEX[382]?.name,
            primal: N.Game.DEX[73821]?.name,
            cave: N._t('Caverne Azurée'),
            indigo: N._t('Plateau Indigo'),
          },
          titles: {
            zone: byKey['zone:150'],
            primal: byKey['legmega:73821:7'],
            gym: byKey['gym:13'],
          },
        };
      }, { doc, when: Date.parse(when) });
      assert.equal(r.same, true);
      assert.equal(r.forward.length, 60);
      assert.ok(r.forward.every(x => !x.err && x.steps > 1));
      assert.deepEqual(r.forward, r.reverse.reverse());
      assert.equal(r.lang, 'zh-Hans');
      assert.match(r.names.mewtwo, /超梦/);
      assert.match(r.names.kyogre, /盖欧卡/);
      assert.match(r.names.primal, /原始盖欧卡/);
      assert.match(r.names.cave, /华蓝洞窟/);
      assert.match(r.names.indigo, /石英高原/);
      assert.match(r.titles.zone.title, /超梦/);
      assert.match(r.titles.zone.subtitle, /华蓝洞窟/);
      assert.match(r.titles.primal.title, /原始盖欧卡/);
      assert.match(r.titles.gym.title, /关都/);
      assert.deepEqual([...engine.blocked], []);
      assert.deepEqual(engine.errors, []);
    } finally { await engine.close(); }
  }
});

local('nine modes settle, or report illegal inputs; recommendation respects held and away', async () => {
  const { createService } = await import('../../scripts/engine/service.mjs');
  const request = createService();
  const { fights } = await request('info');
  const team = [4,5,6,7,9,11];
  for (const fight of ['zone:150','elite:150:1','gym:13','league:kanto:1','legmega:73821:7',
    'mega:slowbronite','raid:kanto','wb:shield','wb:capture','candy']) {
    const f = fights.find(x => x.key === fight);
    const input = { text: sample, team: team.slice(0, f.size), fight, snapshot: f.template };
    const before = structuredClone(input);
    const { now } = await request('run', input).catch(e => assert.fail(`${fight}: ${e.message}`));
    assert.deepEqual(input, before);
    if (fight === 'wb:shield') assert.ok(now.damage > 0);
    else if (fight === 'candy') assert.ok(now.n === 40 && now.depth > 0);
    else assert.equal(now.n, 60);
  }
  const input = { text: sample, team: [4], mode: 'search', fight: 'zone:150', when,
    snapshot: { away: ['box5'] }, extra: 3, level: 'real' };
  const { now, available, owned, extra } = await request('run', input);
  assert.deepEqual(now.team.map(m => m.uid), ['box4']);
  assert.ok(!available.team.some(m => m.away));
  assert.ok(available.wins >= now.wins && owned.wins >= available.wins);
  assert.equal(extra.n, 3);
  assert.equal(extra.trials[0].seed, 2000);
  await assert.rejects(request('run', { ...input, team: [4,4] }), /重复/);
  await assert.rejects(request('run', { ...input, team: [5] }), /外出/);
});

local('local BOX: file, drop, paste, invalid replacement, cancellation and CLI parity', async () => {
  const { localServer } = await import('../../scripts/engine/server.mjs');
  const { chromium } = await import('playwright-core');
  const text = await readFile('box.txt', 'utf8');
  const cli = async args => JSON.parse((await promisify(execFile)(process.execPath,
    ['scripts/engine/run.mjs', ...args, '--json'], { maxBuffer: 4_000_000 })).stdout);
  const doc = await cli(['--inspect']);
  assert.equal(doc.total, doc.rows.length);
  for (const m of doc.rows.filter(m => /-\d+$/.test(m.code))) {
    const [base, tag] = m.code.slice(1).split('-');
    assert.equal(m.id, Number(base) * 100 + Number(tag));
  }
  const server = localServer();
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', req => { if (/^https?:/.test(req.url()) && !req.url().startsWith(url)) errors.push(req.url()); });
    await page.goto(url);
    await page.waitForSelector('#import:enabled');
    for (const kind of ['file','drop','paste']) {
      const response = page.waitForResponse(r => r.url().endsWith('/api/import'));
      if (kind === 'file') await page.setInputFiles('#file', 'box.txt');
      else await page.evaluate(({ kind, text }) => {
        const data = new DataTransfer();
        if (kind === 'drop') {
          data.items.add(new File([text], 'box.txt'));
          document.dispatchEvent(new DragEvent('drop', { dataTransfer: data }));
        } else {
          data.setData('text/plain', text);
          document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
        }
      }, { kind, text });
      assert.deepEqual(await (await response).json(), doc);
      await page.click('#confirm');
      assert.equal(await page.textContent('#count'), String(doc.rows.length));
    }
    await page.click('#import');
    await page.fill('#paste', '## BOX\n不符合格式');
    await page.click('#preview');
    await page.waitForSelector('#previewData .import-notes summary');
    assert.equal(await page.locator('#previewData details').evaluate(el => el.open), false);
    assert.ok(await page.isDisabled('#confirm'));
    await page.click('#cancel');
    assert.equal(await page.textContent('#count'), String(doc.rows.length));
    await page.click('.specimen >> nth=0');
    await page.click('#run');
    await page.waitForSelector('#export:enabled');
    const download = page.waitForEvent('download');
    await page.click('#export');
    const web = JSON.parse(await readFile(await (await download).path(), 'utf8'));
    const cmd = await cli(['--fight','zone:150','--team',doc.rows[0].uid,'--level','real','--when',when]);
    assert.deepEqual(web.now, cmd.now);
    await page.click('[data-mode=search]');
    await page.click('#run');
    await page.click('#stop');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已停止'));
    await page.click('[data-mode=manual]');
    assert.equal(await page.locator('#snapshot').count(), 0);
    assert.equal(await page.locator('#when').count(), 0);
    await page.selectOption('#kind', 'legmega');
    await page.selectOption('#fight', 'legmega:73821:7');
    const response = page.waitForResponse(r => r.url().endsWith('/api/run'));
    await page.click('#run');
    const events = (await (await response).text()).trim().split('\n').map(line => JSON.parse(line));
    const { result, message } = events.at(-1);
    assert.ok(result, message);
    assert.equal(result.now.n, 60);
    assert.equal(result.snapshot.source, 'manual');
    assert.equal(result.snapshot.key, 'legmega:73821:7');
    assert.equal(result.snapshot.boss, 73821);
    assert.equal(result.snapshot.step, 7);
    await page.waitForSelector('#export:enabled');
    await page.setViewportSize({ width: 375, height: 740 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    assert.equal(await readFile('box.txt', 'utf8'), text);
  } finally {
    await browser.close();
    server.close();
  }
});
