import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parseBox, parseBoxDocument } from '../../scripts/engine/box.mjs';

const header = `| 编号 | 名称 | 等级 | 等阶 | 异色 | 宝可方块 | 增益属性 | 减益属性 |
| --- | --- | --- | --- | --- | --- | --- | --- |`;
const mon = '| #025 | 皮卡丘 | 7 | 0 | 否 | 否 |  |  |';
const box = `## BOX\n${header}\n${mon}`;

test('parseBox reads rank, shiny, and taste columns', () => {
  const rows = parseBox(`
| 编号 | 名称 | 等级 | 等阶 | 异色 | 宝可方块 | 增益属性 | 减益属性 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| #006-MX | 超级喷火龙X | 100 | 2 | 是 | 否 | 攻击 | 特攻 |
| #025 | 皮卡丘 | 7 | 0 | 否 | 否 |  |  |
| not a row
`);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    code: '#006-MX',
    name: '超级喷火龙X',
    level: 100,
    rank: 2,
    shiny: true,
    cube: false,
    up: 'atk',
    down: 'spa',
  });
  assert.equal(rows[1].code, '#025');
  assert.equal(rows[1].shiny, false);
  assert.equal(rows[1].up, '');
  assert.deepEqual(parseBox(mon), [rows[1]]);
  assert.deepEqual(parseBox('| #025 | 皮卡丘 | 7 | 0 | 否 | 否 |'), [rows[1]]);
  assert.deepEqual(parseBox(box), [rows[1]]);
});

test('BOX reads by header, preserves physical identity and never accumulates state', () => {
  const text = `\uFEFF# 练度信息

 ## BOX
 | 名称 | 等阶 | 编号 | 异色 | 等级 | 减益属性 | 增益属性 | 宝可方块 |
 | :--- | ---: | :---: | --- | --- | --- | --- | --- |
 | 未知图腾 B | 5 | #201-01 | 是 | 1 | 物防 | SpA | 是 |
 | 未知图腾 B | 5 | #201-01 | 是 | 1 | 物防 | SpA | 是 |
 | 超级喷火龙X | 0 | #006-MX | 否 | 100 | | | 否 |`;
  const doc = parseBoxDocument(text.replaceAll('\n', '\r\n'));
  assert.deepEqual(doc, parseBoxDocument(text));
  assert.equal(doc.total, 3);
  assert.deepEqual(doc.errors, []);
  const first = {
    line: 6, uid: 'box6', code: '#201-01', name: '未知图腾 B',
    level: 1, rank: 5, shiny: true, cube: true, up: 'spa', down: 'def',
  };
  assert.deepEqual(doc.rows, [
    first,
    { ...first, line: 7, uid: 'box7' },
    {
      line: 8, uid: 'box8', code: '#006-MX', name: '超级喷火龙X',
      level: 100, rank: 0, shiny: false, cube: false, up: '', down: '',
    },
  ]);
  assert.deepEqual([doc.progress, doc.stones, doc.bonuses], [[], [], []]);
  assert.match(doc.warnings.join('\n'), /第 6 行.*口味强度未知/);
  assert.match(doc.warnings.join('\n'), /第 7 行.*口味强度未知/);
  for (const key of ['外出', '精英联盟', '传说精英', '超级石', '异色图鉴']) {
    assert.ok(doc.warnings.some((s) => s.includes(key)), key);
  }
  for (const key of ['地区解锁', '周二传说超级团体战']) {
    assert.ok(!doc.warnings.some((s) => s.includes(key)), key);
  }
  doc.rows[0].level = 99;
  assert.deepEqual(parseBoxDocument(text).rows[0], first);
});

test('only the BOX table counts; optional tables retain status, form, tier and percentage', () => {
  const text = `${box}

${header}
${mon}
## INVENTORY
### 精英联盟
${header}
${mon}
## ELITE PROGRESS
### 精英联盟
| 地区 | 编号 | 名称 | 地点 | 状态 | 进度 |
| --- | --- | --- | --- | --- | --- |
| 丰缘 | - | 丰缘精英联盟 | 彩幽市 | 进行中 | 2/5 |
### 传说精英
| 编号 | 状态 | 进度 | 地区 |
| --- | --- | --- | --- |
| #487-01 | 未解锁 | 0/5 | 神奥 |
### 周二传说超级团体战
| 地区 | 编号 | 状态 | 进度 |
| --- | --- | --- | --- |
| 卡洛斯 | #382-P | 可挑战 | 0/5 · 待 1% 前置捕获 |
## ACHIEVEMENTS
### 外观
${header}
${mon}
### 异色图鉴加成
| 地区 | 异色图鉴 | 属性加成 |
| --- | --- | --- |
| 关都 | 35/146 | +4% |
| 城都 | 0/94 | +0% |
### 超级石（3/4）
| 名称 | 超级宝可梦 | 基础种 | 普通石 | 异色石 | 进度 |
| --- | --- | --- | --- | --- | --- |
| 喷火龙进化石Ｘ | #006-MX 超级喷火龙X | 喷火龙 | 已使用 | 已持有（未使用） | 2/2 |
| 大嘴娃进化石 | #303-M 超级大嘴娃 | 大嘴娃 | 已使用 | 未获得 | 1/2 |`;
  const doc = parseBoxDocument(text);
  assert.equal(doc.total, 1);
  assert.deepEqual(doc.errors, []);
  assert.deepEqual(doc.warnings, ['BOX 未提供外出状态，个体可用性未核实']);
  assert.deepEqual(doc.rows, parseBoxDocument(box).rows);
  assert.deepEqual(parseBox(text), parseBox(box));
  assert.deepEqual(doc.progress, [
    { kind: 'league', region: '丰缘', code: '-', status: '进行中', tier: 2 },
    { kind: 'elite', region: '神奥', code: '#487-01', status: '未解锁', tier: 0 },
    { kind: 'legmega', region: '卡洛斯', code: '#382-P', status: '可挑战', tier: 0 },
  ]);
  assert.deepEqual(doc.bonuses, [
    { region: '关都', have: 35, total: 146, bonus: 0.04 },
    { region: '城都', have: 0, total: 94, bonus: 0 },
  ]);
  assert.deepEqual(doc.stones, [
    { code: '#006-MX', normal: '已使用', shiny: '已持有（未使用）' },
    { code: '#303-M', normal: '已使用', shiny: '未获得' },
  ]);
});

test('invalid rows are rejected individually without coercion or renumbering', () => {
  const invalid = [
    [mon.replace('#025', '#025-'), '编号'],
    [mon.replace('皮卡丘', ''), '名称'],
    ...['0', '101', '-1', '1.2', '', '1e2'].map((v) => [mon.replace(' 7 ', ` ${v} `), '等级']),
    ...['6', '-1', '1.2', ''].map((v) => [mon.replace(' 0 ', ` ${v} `), '等阶']),
    [mon.replace('否', 'true'), '异色'],
    [mon.replace('否 | 否', '否 | ?'), '宝可方块'],
    ...[' | ', '速度 | ', '攻击 | 物攻', '未知 | 特防', 'constructor | 特防'].map((v) => [
      `| #025 | 皮卡丘 | 7 | 0 | 否 | 是 | ${v} |`, '属性',
    ]),
    ['| #025 | 皮卡丘 |', '列数'],
  ];
  const doc = parseBoxDocument([box, ...invalid.map(([s]) => s), mon].join('\n'));
  assert.equal(doc.total, invalid.length + 2);
  assert.equal(doc.total, doc.rows.length + doc.errors.length);
  assert.deepEqual(doc.rows.map((r) => r.line), [4, 5 + invalid.length]);
  invalid.forEach(([, key], i) => {
    assert.equal(doc.errors[i].line, i + 5);
    assert.ok(doc.errors[i].reason.includes(key), doc.errors[i].reason);
  });
});

test('a missing, ambiguous, empty or malformed BOX is not an importable document', () => {
  const original = parseBoxDocument(box);
  for (const text of [
    '', `${header}\n${mon}`, `## INVENTORY\n${header}\n${mon}`, `## BOX\n${header}`,
    `## BOX\n${mon}`, `${box}\n${box}`, box.replace('等级', '练度'),
    box.replace('---', 'abc'), box.replace('编号', '编号 | 编号'),
  ]) {
    const doc = parseBoxDocument(text);
    assert.deepEqual(doc.rows, []);
    assert.equal(doc.total, 0);
    assert.ok(doc.errors[0]?.line && doc.errors[0]?.reason);
  }
  assert.deepEqual(original, parseBoxDocument(box));
});

test('invalid optional rows warn without adding BOX rejections or guessing values', () => {
  const doc = parseBoxDocument(`${box}
## ELITE PROGRESS
### 传说精英
| 地区 | 编号 | 状态 | 进度 |
| --- | --- | --- | --- |
| 关都 | #150 | 进行中 | 6/5 |
| 丰缘 | #382 | 进行中 | 5/5 |
## ACHIEVEMENTS
### 超级石（1/2）
| 超级宝可梦 | 普通石 | 异色石 |
| --- | --- | --- |
| 形态未知 | 已使用 | 未获得 |
### 异色图鉴加成
| 地区 | 异色图鉴 | 属性加成 |
| --- | --- | --- |
| 城都 | 95/94 | +5% |
| 神奥 | 1/91 | +2 |`);
  assert.equal(doc.total, 1);
  assert.deepEqual(doc.errors, []);
  assert.deepEqual(doc.progress, [{ kind: 'elite', region: '丰缘', code: '#382', status: '进行中', tier: 5 }]);
  assert.deepEqual(doc.stones, []);
  assert.deepEqual(doc.bonuses, []);
  for (const line of [9, 15, 19, 20]) assert.ok(doc.warnings.some((s) => s.includes(`第 ${line} 行`)));
});

const sample = new URL('../../box.txt', import.meta.url);
test('local export: reconcile every BOX row against its source line', {
  skip: !existsSync(sample) && '本机无 box.txt',
}, (t) => {
  const text = readFileSync(sample, 'utf8');
  const doc = parseBoxDocument(text);
  assert.deepEqual(doc.errors, []);
  const lines = text.split(/\r?\n/);
  const begin = lines.indexOf('## BOX');
  const end = lines.findIndex((s, i) => i > begin && s.startsWith('## '));
  const source = lines.slice(begin + 1, end < 0 ? undefined : end)
    .map((s, i) => ({ line: begin + 2 + i, fields: s.split('|').slice(1, -1).map((v) => v.trim()) }))
    .filter(({ fields }) => fields[0]?.startsWith('#'));
  assert.ok(source.length > 0);
  assert.equal(doc.total, source.length);
  assert.equal(doc.rows.length, source.length);
  for (const [index, { line, fields }] of source.entries()) {
    const [code, name, level, rank, shiny, cube] = fields;
    const { up, down, ...row } = doc.rows[index];
    assert.deepEqual(row, {
      line, uid: `box${line}`, code, name, level: +level, rank: +rank, shiny: shiny === '是', cube: cube === '是',
    });
  }
  assert.deepEqual(doc, parseBoxDocument(text));
  const numeric = doc.rows.filter((r) => /-\d+$/.test(r.code)).length;
  const letters = doc.rows.filter((r) => /-[A-Za-z]+$/.test(r.code)).length;
  const duplicates = doc.total - new Set(doc.rows.map((r) => r.code)).size;
  const kinds = ['league', 'elite', 'legmega'].map((kind) => doc.progress.filter((r) => r.kind === kind).length);
  t.diagnostic(`BOX ${doc.total}，数字形态 ${numeric}，字母形态 ${letters}，同编号额外个体 ${duplicates}`);
  t.diagnostic(`联盟/传说/周二 ${kinds.join('/')}，超级石 ${doc.stones.length}，地区加成 ${doc.bonuses.length}`);
  t.diagnostic(`警告 ${doc.warnings.length} 条`);
});
