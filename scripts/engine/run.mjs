import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { createService } from './service.mjs';
import { createWasmService } from './wasm-service.mjs';
import { formatSaveSummary, summarizeSaveFile } from './save-view.mjs';
import { formatTasteReport, predictTasteFromFile } from './taste.mjs';

const help = `用法：npm run engine -- [选项]
  手册：docs/node-cli.md（模式 / 场次键 / 快照 / BOX / 排障）
  --list                       列出场次；加 --json 查看活动模板
  --inspect --box box.txt      查看导入诊断和个体行号
  --fight zone:150             指定场次；默认读取当前目录的 box.txt（recommend 可免 box）
  --team 12,156,179            按行号、box行号或唯一的 #编号 指定顺序
  --mode manual|search|target|recommend|multi|xp|substitute|beatable|taste|summary  有队伍默认手选，否则盒内推导；substitute(简写 sub) 做单槽位 R0–R5 平替试算；beatable 扫下一档精英可打过（须 --save；缺 --box 时从存档 mons 生成）；taste 预测一只精灵接下来的彩虹口味（须 --save --mon）；summary 把完整存档收成结构化摘要（须 --save，不跑战斗）
  --save save.json             beatable / taste / summary / 胜率：完整游戏存档 JSON（缺 BOX 时可生成盒子）
  --mon uid|#25|名字           taste / summary：哪一只。同名多只时改用 uid
  --draws 100                  taste：往前预测几次彩虹（默认 100，最多 10000）
  --ref                        beatable：未达 25% 时附带目标·天花板培养参考
  --slot 4                     substitute 模式要替换的槽位（1-based）
  --with '#306:shiny'          substitute 模式替换精灵（支持 id[:shiny]、#编号、#306-M 或 box行号）
  --ranks 0..5                 substitute 模式扫描等阶（默认 0..5，也支持 0,1,2）
  --themes flooded,volcanic    地下多通道主题（至多 4；缺省取主题表前 4）；配合 --fight underground:multi
  --seeds 16                   xp 模式局数或种子列表（默认 16，即 200..215）
  --backend wasm|chromium      执行后端：默认 wasm（Rust WASM 多线程），可切 chromium 对照
  --tier parity|fast|deep      推演档位（wasm）：parity=60局 / fast=200局 / deep=1000局+深度搜索
  --level real|max             原等级或满级（默认）；目标与推荐仅支持满级；beatable 默认 real
  --exclude 49316,72081        推荐模式禁用物种 id（该 id 的非异色+异色；不连带基种）
  --snapshot 文件.json         本地场次快照或手选条件
  --candy-type fire            糖果工厂日属性（离线必填；勿默认猜测）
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
    ...Object.fromEntries(['help','list','inspect','json','ref'].map(key => [key, { type: 'boolean' }])),
    ...Object.fromEntries(['box','fight','team','level','mode','snapshot','when','version','extra','runs','out','exclude','backend','tier','seeds','themes','slot','with','ranks','candy-type','save','mon','draws']
      .map(key => [key, { type: 'string' }])),
  } });
  if (v.help || !(v.fight || v.list || v.inspect || v.mode === 'beatable' || v.mode === 'taste' || v.mode === 'summary' || v.save)) return console.log(help);
  if (v.runs && v.runs !== '60') throw new Error('常规定稿固定 60 局，请改用 --extra 或 --tier fast|deep');

  const backend = (v.backend || 'wasm').toLowerCase();
  if (backend !== 'wasm' && backend !== 'chromium') {
    throw new Error(`未知后端：${v.backend}（仅支持 wasm 或 chromium）`);
  }

  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort(new Error('已取消')));
  const mode =
    v.mode === 'taste'
      ? 'taste'
      : v.mode === 'summary'
        ? 'summary'
      : v.fight === 'underground:multi' || v.mode === 'multi' || v.mode === 'underground-multi'
        ? 'multi'
        : v.mode === 'sub' || v.mode === 'substitute'
          ? 'substitute'
          : v.mode === 'beatable' || (v.save && !v.fight)
            ? 'beatable'
            : v.mode === 'recommend' || v.exclude
              ? (v.mode || 'recommend')
              : v.mode;
  if (mode === 'taste') {
    if (!v.save) throw new Error('taste 需要 --save 完整存档 JSON');
    if (!v.mon) throw new Error('taste 需要 --mon（uid、编号或唯一名字）');
    const result = await predictTasteFromFile(v.save, { mon: v.mon, draws: v.draws });
    if (v.out) {
      await writeFile(v.out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      return console.error(`已导出 ${v.out}`);
    }
    if (v.json) return console.log(JSON.stringify(result, null, 2));
    return console.log(formatTasteReport(result));
  }
  if (mode === 'summary') {
    if (!v.save) throw new Error('summary 需要 --save 完整存档 JSON');
    const result = await summarizeSaveFile(v.save, { mon: v.mon });
    if (v.out) {
      await writeFile(v.out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      return console.error(`已导出 ${v.out}`);
    }
    if (v.json) return console.log(JSON.stringify(result, null, 2));
    return console.log(formatSaveSummary(result));
  }
  const request = backend === 'chromium' ? createService() : createWasmService();
  const action = v.list ? 'info' : v.inspect ? 'import' : 'run';
  if (mode === 'beatable' && backend !== 'wasm') {
    throw new Error('beatable 模式仅支持 --backend wasm');
  }
  const level = v.level === '100' ? 'max' : v.level;

  let text;
  if (!v.list) {
    if (v.box) {
      text = await readFile(v.box, 'utf8');
    } else if (
      (mode === 'recommend' && backend === 'wasm') ||
      mode === 'xp' ||
      mode === 'beatable' ||
      (backend === 'wasm' && v.save)
    ) {
      text = undefined;
    } else if (mode === 'substitute') {
      text = await readFile('box.txt', 'utf8').catch(() => undefined);
    } else {
      text = await readFile('box.txt', 'utf8');
    }
  }

  let save;
  if (v.save && mode !== 'taste' && mode !== 'summary') {
    save = JSON.parse(await readFile(v.save, 'utf8'));
  }
  if (mode === 'beatable' && !save) {
    throw new Error('beatable 需要 --save 完整存档 JSON');
  }

  const result = await request(action, {
    version: v.version, fight: v.fight, mode, when: v.when, extra: v.extra, tier: v.tier,
    seeds: v.seeds,
    themes: v.themes,
    slot: v.slot,
    with: v.with,
    ranks: v.ranks,
    candyType: v['candy-type'],
    team: v.team?.split(','),
    level:
      mode === 'recommend' || mode === 'multi'
        ? 'max'
        : mode === 'xp'
          ? (level || 'real')
          : mode === 'beatable'
            ? (level || 'real')
            : level,
    exclude: v.exclude,
    text,
    save,
    ref: !!v.ref,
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
  if (result.mode === 'beatable') {
    const ir = result.importReport || {};
    console.log(
      `${result.title} · ${result.when} · ${result.level} · 存档进度 ${ir.save?.eliteProgress ?? '?'} 传说 / ${ir.save?.leagueProgress ?? '?'} 联盟 · 专属队 ${ir.save?.eventTeamFights ?? '?'} · BOX ${result.imported} 只`,
    );
    console.log(
      `下一档 ${result.catalog?.length || 0} 场 · 可扫 ${result.results?.length || 0} · 跳过 ${result.skipped?.length || 0} · 阈值 ${(result.threshold * 100).toFixed(0)}%`,
    );
    for (const row of result.beatable || []) {
      const n = row.now;
      console.log(
        `✓ ${row.title}  ${n.wins}/${n.n} · ${n.pct}%  ${n.team.map((m) => m.name).join(' → ')}`,
      );
    }
    for (const row of result.below || []) {
      const n = row.now;
      console.log(
        `· ${row.title}  ${n.wins}/${n.n} · ${n.pct}%  ${n.team.map((m) => m.name).join(' → ')}`,
      );
      if (row.targetRef) {
        print('  培养参考·天花板', row.targetRef);
      }
    }
    for (const row of result.skipped || []) {
      console.log(`跳过 ${row.title}  [${row.teamStatus}] ${(row.gaps || []).join('；') || row.teamSummary || ''}`);
    }
    console.log(result.warnings.join('\n'));
    return;
  }
  console.log(`${result.title || result.fight} · ${result.when} · ${result.level} · BOX ${result.imported} 只`);
  print('手选队', result.now);
  print('可用', result.available);
  print('已有', result.owned);
  if (result.plans?.length) {
    console.log(
      `多通道配队：${result.plans.length} 支 · 传说晶洞合计 ${result.totalGeodeLegend} · 至尊合计 ${result.totalGeodeSupreme}`,
    );
    for (const p of result.plans) {
      print(`通道 ${p.theme}`, {
        depth: p.depth,
        median: p.median,
        reach: p.reach,
        team: p.team,
      });
      console.log(`  传说晶洞 ${p.geodeLegend} · 至尊 ${p.geodeSupreme}`);
    }
    if (result.skipped?.length) console.log(`未出队主题：${result.skipped.join(', ')}`);
  }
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
  if (result.substitute) {
    const s = result.substitute;
    console.log(
      `平替 #${s.slot}：${s.replaced.name}（R${s.replaced.rank}${s.replaced.shiny ? ' 异色' : ''}） → ${s.replacement.name}${s.replacement.shiny ? '（异色）' : ''}`,
    );
    console.log(
      `基准：${s.baseline.wins}/${s.baseline.n} 胜 · ${s.baseline.pct}% · 平均进度 ${(s.baseline.prog * 100).toFixed(1)}% · 平均 ${s.baseline.stepsAvg} 步`,
    );
    console.log(s.shinyBonusNote);
    for (const r of s.rows) {
      const tags = [];
      if (r.isOwned) tags.push('当前已有');
      if (r.isTarget) tags.push('达标');
      if (r.isParity) tags.push('平替');
      if (r.isSoftCap) tags.push('软上限');
      const sign = r.deltaPct > 0 ? '+' : '';
      console.log(
        `  R${r.rank}  ${String(r.wins).padStart(4)}/${r.n}  ${r.pct.toFixed(1).padStart(5)}% (${sign}${r.deltaPct.toFixed(1)}%)  进度 ${(r.prog * 100).toFixed(1)}%  步数 ${r.stepsAvg}  ${tags.length ? `[${tags.join('/')}]` : ''}`,
      );
    }
    console.log(`结论：${s.summaryText}`);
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
