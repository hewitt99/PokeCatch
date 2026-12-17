import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { createService } from './service.mjs';
import { createWasmService } from './wasm-service.mjs';

const help = `用法：npm run engine -- [选项]
  --list                       列出场次；加 --json 查看活动模板
  --inspect --box box.txt      查看导入诊断和个体行号
  --fight zone:150             指定场次；默认读取当前目录的 box.txt（recommend 可免 box）
  --team 12,156,179            按行号、box行号或唯一的 #编号 指定顺序
  --mode manual|search|target|recommend|xp  有队伍默认手选，否则盒内推导；xp 跑练级经验试跑
  --seeds 16                   xp 模式局数或种子列表（默认 16，即 200..215）
  --backend wasm|chromium      执行后端：默认 wasm（Rust WASM 多线程），可切 chromium 对照
  --tier parity|fast|deep      推演档位（wasm）：parity=60局 / fast=200局 / deep=1000局+深度搜索
  --level real|max             原等级或满级（默认）；目标与推荐仅支持满级
  --exclude 49316,72081        推荐模式禁用物种 id（该 id 的非异色+异色；不连带基种）
  --snapshot 文件.json         本地场次快照或手选条件
  --when ISO时间               固定模拟时间（建议注明时区）
  --version app.<hash>.js      选择 dist 中的本地客户端
  --extra 120                  常规战另跑复核，不改变定稿局数
  --json [--out 文件.json]     输出 JSON；--out 只新建文件`;

function print(label, row) {
  if (!row) return;
  if (row.reason) return console.log(`${label}：${row.reason}`);
  const duration = row.steps ?? row.turns;
  const summary = row.damage != null ? `护盾伤害 ${row.damage}（${row.lo}–${row.hi}）`
    : row.depth != null ? `平均 ${row.depth} 层，中位 ${row.median} 层，到达率 ${JSON.stringify(row.reach)}`
    : `${row.wins}/${row.n} 胜 · ${row.pct}% · 平均进度 ${(row.prog * 100).toFixed(1)}%` +
      (row.wins && Number.isFinite(duration) ? ` · 获胜平均 ${duration.toFixed(1)} ${row.steps == null ? '回合' : '步'}` : '');
  console.log(`${label}：${summary}`);
  console.log(row.team.map(m => `${m.name}(${m.uid})${m.away ? '[外出]' : ''}`).join(' → '));
  if (row.allies) console.log(`助战：${row.allies.join('、')}`);
  if (row.gaps?.length) console.log(row.gaps.join('；'));
}

async function main() {
  const { values: v } = parseArgs({ options: {
    ...Object.fromEntries(['help','list','inspect','json'].map(key => [key, { type: 'boolean' }])),
    ...Object.fromEntries(['box','fight','team','level','mode','snapshot','when','version','extra','runs','out','exclude','backend','tier','seeds']
      .map(key => [key, { type: 'string' }])),
  } });
  if (v.help || !(v.fight || v.list || v.inspect)) return console.log(help);
  if (v.runs && v.runs !== '60') throw new Error('常规定稿固定 60 局，请改用 --extra 或 --tier fast|deep');

  const backend = (v.backend || 'wasm').toLowerCase();
  if (backend !== 'wasm' && backend !== 'chromium') {
    throw new Error(`未知后端：${v.backend}（仅支持 wasm 或 chromium）`);
  }

  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort(new Error('已取消')));
  const request = backend === 'chromium' ? createService() : createWasmService();
  const action = v.list ? 'info' : v.inspect ? 'import' : 'run';
  const mode = v.mode === 'recommend' || v.exclude ? (v.mode || 'recommend') : v.mode;
  const level = v.level === '100' ? 'max' : v.level;

  let text;
  if (!v.list) {
    if (v.box) {
      text = await readFile(v.box, 'utf8');
    } else if ((mode === 'recommend' && backend === 'wasm') || mode === 'xp') {
      text = undefined;
    } else {
      text = await readFile('box.txt', 'utf8');
    }
  }

  const result = await request(action, {
    version: v.version, fight: v.fight, mode, when: v.when, extra: v.extra, tier: v.tier,
    seeds: v.seeds,
    team: v.team?.split(','), level: mode === 'recommend' ? 'max' : (mode === 'xp' ? (level || 'real') : level),
    exclude: v.exclude,
    text,
    snapshot: v.snapshot && JSON.parse(await readFile(v.snapshot, 'utf8')),
  }, {
    signal: controller.signal,
    onProgress: ({ label, runs, total }) => {
      if (process.stderr.isTTY) process.stderr.write(`\r${label || '计算中'} ${runs}/${total}        `);
    },
  });
  if (process.stderr.isTTY) process.stderr.write('\n');
  if (v.out) {
    await writeFile(v.out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return console.error(`已导出 ${v.out}`);
  }
  if (v.json) return console.log(JSON.stringify(result, null, 2));
  if (v.inspect) {
    console.log(`BOX ${result.total} 行 · 成功 ${result.rows.length} · 拒绝 ${result.errors.length}`);
    for (const row of result.rows) console.log(`${row.uid} ${row.code} ${row.name} Lv.${row.level} ${row.rank}阶${row.shiny ? ' 异色' : ''}`);
    for (const error of result.errors) console.error(`第 ${error.line} 行：${error.reason}`);
    return console.log(result.warnings.join('\n'));
  }
  const backendTag = `${backend}${result.elapsedMs != null ? ` · ${(result.elapsedMs / 1000).toFixed(2)}s` : ''}`;
  console.log(`${result.version.file} · BUILD ${result.version.build ?? '未知'} · SHA256 ${result.version.sha256} · [${backendTag}]`);
  if (v.list) {
    for (const f of result.fights) console.log(`${f.key}\t${f.title}${f.template ? ' · 有模板' : ''}`);
    return;
  }
  console.log(`${result.title || result.fight} · ${result.when} · ${result.level} · BOX ${result.imported} 只`);
  print('手选队', result.now);
  print('可用', result.available);
  print('已有', result.owned);
  result.later?.forEach((row, i) => print(`后续第 ${i + 2} 次`, row));
  if (result.total != null) console.log(`护盾总伤害 ${result.total}`);
  result.lanes?.forEach(row => print(row.label, row));
  if (result.recommend) {
    print(
      result.recommend.rank != null
        ? `推荐 · ${result.recommend.rank}阶起`
        : '推荐',
      result.recommend,
    );
    if (result.excludeIds?.length) {
      console.log(`已禁用物种：${result.excludeIds.join(', ')}`);
    }
  }
  if (result.xp) {
    const x = result.xp;
    console.log(
      `练级 XP（${x.n} 局）：平均 ${Math.round(x.avg_xp)} XP · 平均 ${x.avg_steps.toFixed(1)} 步 · 胜率 ${(x.win_rate * 100).toFixed(1)}% · XP/步 ${x.xp_eff.toFixed(2)}`,
    );
    if (x.team?.length) {
      console.log(x.team.map((m) => `${m.name || '#' + m.id}(Lv.${m.level}${m.rank ? ` ${m.rank}阶` : ''})`).join(' → '));
    }
  }
  print('额外复核', result.extra);
  console.log(result.warnings.join('\n'));
}

main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
