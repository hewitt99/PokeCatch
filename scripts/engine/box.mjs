/** Static parsing only. Species IDs and names must be verified against the selected BUILD. */

const BOX = ['编号', '名称', '等级', '等阶', '异色', '宝可方块', '增益属性', '减益属性'];
const PROGRESS = ['地区', '编号', '状态', '进度'];
const KINDS = new Map([
  ['精英联盟', 'league'],
  ['传说精英', 'elite'],
  ['周二传说超级团体战', 'legmega'],
]);
const CODE = /^#\d+(?:-[A-Za-z0-9]+)?$/;

const STATS = {
  攻击: 'atk',
  物攻: 'atk',
  atk: 'atk',
  防御: 'def',
  物防: 'def',
  def: 'def',
  特攻: 'spa',
  spa: 'spa',
  特防: 'spd',
  spd: 'spd',
  速度: 'spe',
  spe: 'spe',
};

function cells(line) {
  return line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim());
}

// Each export heading owns one Markdown table. Never scan past it looking for IDs.
function readTable(lines, heading, columns, report, consume) {
  let i = heading + 1;
  while (lines[i] === '') i++;
  if (!lines[i]?.startsWith('|')) {
    report(heading + 1, '缺少表格');
    return;
  }
  const header = cells(lines[i]);
  const missing = columns.filter((key) => !header.includes(key));
  if (missing.length || new Set(header).size !== header.length || header.includes('')) {
    report(i + 1, missing.length ? `表头缺少：${missing.join('、')}` : '表头存在重复或空列');
    return;
  }
  const sep = cells(lines[++i] || '');
  if (sep.length !== header.length || !sep.every((s) => /^:?-+:?$/.test(s))) {
    report(i + 1, '表头分隔行无效');
    return;
  }
  let total = 0;
  for (i++; i < lines.length && !/^#{1,6}\s/.test(lines[i]); i++) {
    if (!lines[i]) continue;
    // A new header after a blank line belongs to a different Markdown table.
    if (!lines[i - 1] && lines[i + 1]?.startsWith('|') &&
        cells(lines[i + 1]).every((s) => /^:?-+:?$/.test(s))) break;
    total++;
    const values = cells(lines[i]);
    if (values.length !== header.length) {
      report(i + 1, `列数错误：应为 ${header.length} 列，实际 ${values.length} 列`);
      continue;
    }
    const row = Object.fromEntries(header.map((key, j) => [key, values[j]]));
    const reason = consume(row, i + 1);
    if (reason) report(i + 1, reason);
  }
  if (!total) report(heading + 1, '表格没有数据行');
  return total;
}

function statOf(raw) {
  const key = raw.toLowerCase();
  return Object.hasOwn(STATS, key) ? STATS[key] : '';
}

function addMon(doc, row, line) {
  const { 编号: code, 名称: name, 等级: level, 等阶: rank, 异色, 宝可方块, 增益属性, 减益属性 } = row;
  if (!CODE.test(code)) return `编号格式错误：${code || '空'}`;
  if (!name) return '名称不能为空';
  if (!/^\d+$/.test(level) || +level < 1 || +level > 100) return '等级应为 1–100 的整数';
  if (!/^\d+$/.test(rank) || +rank > 5) return '等阶应为 0–5 的整数';
  if (!['是', '否'].includes(异色)) return '异色应为是或否';
  if (!['是', '否'].includes(宝可方块)) return '宝可方块应为是或否';
  const shiny = 异色 === '是';
  const cube = 宝可方块 === '是';
  const up = statOf(增益属性);
  const down = statOf(减益属性);
  if (cube || 增益属性 || 减益属性) {
    if (!up || !down || up === down) return '增益属性和减益属性必须成对、有效且不同';
    const note = cube ? '' : '宝可方块为否但有增减属性，';
    doc.warnings.push(`第 ${line} 行 ${code}：${note}口味强度未知，不能推定已喂满`);
  }
  const entry = { line, uid: `box${line}`, code, name, level: +level, rank: +rank, shiny, cube, up, down };
  if (Object.hasOwn(row, '当前状态')) {
    doc.statusColumn = true;
    const status = String(row['当前状态'] || '').trim();
    if (status) entry.status = status;
  }
  if (Object.hasOwn(row, '禁用变化技')) {
    doc.banColumn = true;
    const banText = String(row['禁用变化技'] || '').trim();
    if (banText) entry.banText = banText;
  }
  doc.rows.push(entry);
}

function addProgress(doc, kind, { 地区: region, 编号: code, 状态: status, 进度 }) {
  if (!region || !status) return '地区或状态为空';
  if (kind === 'league' ? code !== '-' : !CODE.test(code)) return '进度编号格式错误';
  const match = /^([0-5])\/5(?:\s*·\s*.+)?$/.exec(进度);
  if (!match) return '进度应为 0/5 至 5/5';
  doc.progress.push({ kind, region, code, status, tier: Number(match[1]) });
}

function addBonus(doc, { 地区: region, 异色图鉴, 属性加成 }) {
  const count = /^(\d+)\/(\d+)$/.exec(异色图鉴);
  if (!region || !count || !Number.isSafeInteger(+count[2]) || +count[2] === 0 || +count[1] > +count[2]) {
    return '地区或异色图鉴数量无效';
  }
  if (!/^\+?\d+(?:\.\d+)?%$/.test(属性加成)) return '属性加成应为百分比';
  const bonus = Number(属性加成.slice(0, -1)) / 100;
  if (!Number.isFinite(bonus)) return '属性加成无效';
  doc.bonuses.push({ region, have: +count[1], total: +count[2], bonus });
}

function addStone(doc, { 超级宝可梦, 普通石: normal, 异色石: shiny }) {
  const code = 超级宝可梦.split(/\s/)[0];
  if (!CODE.test(code) || !normal || !shiny) return '超级石编号或持有状态无效';
  doc.stones.push({ code, normal, shiny });
}

/**
 * Line numbers are one-based and stable across CRLF/LF. A structural BOX
 * error has total=0; otherwise total counts both accepted and rejected rows.
 * Optional section diagnostics never change the BOX rejection count.
 */
export function parseBoxDocument(text) {
  const lines = String(text ?? '').split(/\r\n?|\n/).map((s) => s.trim());
  const doc = {
    rows: [],
    total: 0,
    errors: [],
    warnings: [],
    progress: [],
    stones: [],
    bonuses: [],
    statusColumn: false,
    banColumn: false,
  };
  const reject = (line, reason) => doc.errors.push({ line, reason });
  const warn = (line, reason) => doc.warnings.push(`第 ${line} 行：${reason}`);
  let section = '';
  let box = -1;
  for (const [i, line] of lines.entries()) {
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (!heading) continue;
    const [, depth, title] = heading;
    if (depth !== '###') {
      section = depth === '##' ? title : '';
      if (section === 'BOX') {
        if (box !== -1) reject(i + 1, '重复的 ## BOX 章节');
        else box = i;
      }
    } else if (section === 'ELITE PROGRESS' && KINDS.has(title)) {
      readTable(lines, i, PROGRESS, warn, (row) => addProgress(doc, KINDS.get(title), row));
    } else if (section === 'ACHIEVEMENTS') {
      if (title === '异色图鉴加成') {
        readTable(lines, i, ['地区', '异色图鉴', '属性加成'], warn, (row) => addBonus(doc, row));
      } else if (/^超级石(?:\s*[（(]\d+\/\d+[）)])?$/.test(title)) {
        readTable(lines, i, ['超级宝可梦', '普通石', '异色石'], warn, (row) => addStone(doc, row));
      }
    }
  }
  if (box === -1) reject(1, '缺少 ## BOX 章节');
  if (!doc.errors.length) {
    doc.total = readTable(lines, box, BOX, reject, (row, line) => addMon(doc, row, line)) ?? 0;
  }
  if (doc.statusColumn) {
    doc.warnings.push('外出按 BOX「当前状态」读取：培育屋 / 地下探险中');
  } else {
    doc.warnings.push('BOX 未提供外出状态，个体可用性未核实');
  }
  if (doc.banColumn) doc.warnings.push('禁招按 BOX「禁用变化技」读取');
  for (const [name, kind] of KINDS) {
    if (kind === 'legmega') continue;
    if (!doc.progress.some((p) => p.kind === kind)) doc.warnings.push(`缺少${name}进度`);
  }
  if (!doc.stones.length) doc.warnings.push('超级石持有状态未知');
  if (!doc.bonuses.length) doc.warnings.push('异色图鉴加成未知');
  return doc;
}

/** Legacy array API also accepts a standalone Markdown table without a document heading. */
export function parseBox(text) {
  let source = String(text ?? '');
  if (!/^\s*#{1,6}\s/m.test(source)) {
    if (/^\s*\|\s*#\d/.test(source)) {
      // Early standalone snippets omitted the two unused taste cells.
      source = source.split(/\r\n?|\n/).map((line) =>
        cells(line.trim()).length === 6 ? `${line.trim().replace(/\|$/, '')}| | |` : line
      ).join('\n');
      source = `|${BOX.join('|')}|\n|${BOX.map(() => '---').join('|')}|\n${source}`;
    }
    source = `## BOX\n${source}`;
  }
  const doc = parseBoxDocument(source);
  return doc.rows.map(({ line, uid, ...row }) => row);
}
