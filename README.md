# PokeCatch 助手

Chrome 扩展：在 [Poke'Catch](https://pokecatch-online.app/) 上做**只读**本地计算——战斗胜率 / 练级，以及闪光、超级石与全收集。

不自动代打、不预读抽奖、不改存档。产品说明见 [docs/PRD.md](docs/PRD.md)。社区评分站 / 攻略站目录与拉取见 [docs/resources.md](docs/resources.md)（`npm run resources:fetch`）。

## 离线阵容模拟（Rust WASM 加速 · 不需要安装扩展）

准备 Node.js 20+ 与你自己的 `dist/app.<hash>.js`，首次安装依赖 `npm ci`。更新客户端后联网执行一次 `npm run i18n`（写入本机 `dist/i18n/zh-Hans.json`），再执行 `npm run wasm:data` 提取结构化 `offline/data/game_data.json`（均不入库；缺包拒绝启动）；若修改了 Rust 源码则跑 `npm run wasm:build`。之后可以完全断网执行 `npm run offline`，浏览器会打开 `http://127.0.0.1:4173/`；用 `Ctrl+C` 结束（可用 `PORT` 改端口、`npm run offline -- --no-open` 只启动服务）。

### 1. 离线网页（两栏 WASM · 可选 BOX 导入）

- **两栏结构**（左 `01 挑战设置` | 右 `02 历史结果`）：无需后台 Chromium，页面加载本机 `pokecatch_wasm_bg.wasm` + `game_data.json` 后按本机 CPU 核心数拉起 Web Worker 并发池。
- **玩法 chip 点选**（非下拉）：存档可打过精英 / 精英传说 / 精英联盟 / 剧情联盟 / 团战 / 世界首领 / 糖果 / 地下通道（已去掉「全部玩法」「普通传说」）。不上 CDN UI 框架，本地 CSS。
- **模式随玩法收敛**（无意义的不露切换）：胜率类为全图鉴推荐 · 盒内配对 · 提升目标；糖果为深度双轨；地下另含 **多通道配队**；**存档可打过精英**是独立玩法（导入完整存档即可，从 `mons[]` 自动生成盒子，并带上口味强度、禁招、外出和异色图鉴加成；也可再导入正式 BOX 覆盖；扫下一档精英传说/联盟专属队 60 局，筛 ≥25%；未达标可勾选培养参考=目标·天花板）。Markdown BOX 仍没有口味强度，不能推定已喂满。地下/糖果的全图鉴推荐走探针换人 + 深度 MC。地下深度上限对齐 `CONFIG.UNDERGROUND.FLOORS`（1000）；深度试跑与真页 `Underground.simulate` 逐种子楼层对齐。**糖果工厂**须手选今日敌方属性。导入格式与 CLI 相同：Markdown `## BOX` 八列表。
- **形态标识与变体禁用 / 平替**：结果卡区分 `异色` / `Mega` / `异色Mega`；推荐模式点「禁用」按 `(id, 异色)` 精确禁用后重推；点卡片或「换非异色」可把该槽换成普通种再试算阶数。支持**快速 / 深度**档；可停止；最多 20 条历史。推荐种子会微探睡眠核（如引梦貘人）并搭配抗性传说，避免卡在纯物理钢/冰玻璃队（异色拉帝亚斯一类局更明显）。

### 2. Node CLI（保留完整 BOX 导入、四种模式与活动快照）

完整选项 / 模式 / 场次键 / 快照与排障见 **[docs/node-cli.md](docs/node-cli.md)**（`npm run engine -- --help`）。AI 代跑或改 `scripts/engine` 时优先查该文档。

CLI 默认走 Rust WASM 多线程后端（`--backend wasm`，可用 `--backend chromium` 回退原生 Playwright 引擎对照），支持 `--tier parity|fast|deep`（60 / 200 / 1000 局），保留完整 `box.txt` 导入、手选试跑（`manual`）、盒内推导（`search`）、推荐阵容（`recommend`，免 `--box` 也可直接跑）与目标四档（`target`）。`--mode taste --save … --mon …` 用完整存档预测一只精灵接下来的彩虹口味，默认 100 次。`--mode summary --save …` 把完整存档收成结构化摘要，只保留训练家、队伍、口味和活动进度。

CLI 的 `source: "manual"` 是假设，不是实时周历。真实快照用 `source: "snapshot"`，绑定场次 `key`、版本 `version`、巴黎时区 `Europe/Paris`、`when` 及半开区间 `validFrom` 至 `validUntil`；时间用毫秒或带时区 ISO。手选时间不能与快照冲突。可另加 `away: ["box12"]` 和 `taste: {"box7": 12}`（有增减属性的个体，原生强度 0–25，不含 0）。

```bash
# 提取数据 / 构建 WASM / 同步至扩展 / 逐种子精度对拍（含战斗+练级 XP）
npm run wasm:data
npm run wasm:build
npm run ext:wasm
npm run wasm:parity
npm run ext:verify

# CLI 常用命令（默认 --backend wasm；可加 --backend chromium 对照）
npm run engine -- --inspect --box box.txt
npm run engine -- --list --out /tmp/pokecatch-catalog.json
npm run engine -- --fight zone:150 --team 581,156,179,357,321,12 --level max --when 2026-12-15T10:00:00Z
npm run engine -- --fight zone:150 --mode search --level real --out /tmp/pokecatch-result.json
npm run engine -- --fight zone:150 --mode recommend --tier fast --exclude 49316,72081  # 禁该 id 的普通+异色，不连带基种
npm run engine -- --fight zone:150 --mode recommend --tier deep
npm run engine -- --fight underground:multi --themes flooded,volcanic,crystal,dark --mode multi --tier parity --box box.txt --json
npm run engine -- --mode beatable --save save.json
npm run engine -- --mode beatable --save save.json --box box.txt --ref --json
npm run engine -- --mode taste --save save.json --mon <uid> --draws 100
npm run engine -- --mode summary --save save.json --json
npm run engine -- --fight legmega:73821:7 --snapshot /tmp/kyogre.json --mode search
npm run engine -- --mode xp --fight gym:9 --team 150@100,25@12:1 --level real --seeds 16 --json
```

示例行号只适用于本次样本。活动 JSON 取目录中该场次的 `template` 对象，单独另存；原始盖欧卡 `:7` 捕捉、`:1`–`:5` 精英、`:6` 异色。胜率只计击倒，不含捕获球。世界首领护盾看伤害，糖果与地下通道看期望深度（地下另含晶洞期望、练度升阶与**多通道互斥配队**）。`--extra 120` 另跑手选队复核，不改变定稿；`--json` 输出结构化结果，`--out` 不覆盖已有文件。不要提交个人快照或结果。

默认优先 `app.0858e68d80.js`，离线 UI 与场次目录使用本机简体包（`zh-Hans`）；缺包不可用。Rust WASM 引擎已通过 `npm run wasm:parity`（Phase 1 + Phase 2 + Phase 3 练级 XP 全 17 场景 **701/701 逐种子 0 偏差**对拍原生 `Game.sandbox`），详见 [PRD 验收记录](docs/PRD.md)。

## 安装

> 首次加载或更新游戏客户端后，先执行 `npm run wasm:data && npm run ext:wasm` 同步 `extension/wasm/game_data.json`（该大文件不入库），再加载扩展。

1. Chrome 打开 `chrome://extensions`
2. 打开「开发者模式」
3. 「加载已解压的扩展程序」→ 选择本仓库的 `extension/` 目录
4. 打开或硬刷新 https://pokecatch-online.app/
5. 顶栏「支持」旁点「助手」打开面板（面板可拖标题栏移动；默认约 1100×720、顶栏下方居中，对齐常见辅助插件宽板；长说明点 `?` 悬停查看）。主 Tab 同一行：可打过 → 活动 → 闪光 → 收集（默认打开可打过）；传说·联盟·练级·超级石仍在 DOM 中暂时隐藏。活动页只保留地下通道，并给出「打到 / 出发层 / 倍率 / 说明」对照表。面板视觉对齐 [攻略站](https://eeeeeeeedison.github.io/pokecatch-online-guide/) 暗色珊瑚主题（冷灰蓝底 + 胜率 KPI；顶栏黄球 FAB 不变）。开合/选中有轻动效（系统「减少动态效果」时关闭）。活动筛选 / 日属性 / 徽标 / 面板壳·顶栏 Tab 为 light-DOM Web Component（`src/components.js`），样式仍走 `ui.css`

改代码后：先在扩展页点**重新加载**，再对游戏页**硬刷新**（钩子在 `document_start`）。面板版本以标题栏 `v…` 为准，须与 `extension/manifest.json` 一致。

胜率 / 阵容 / 目标 / 推荐 / 练级结果写入 `localStorage`；刷新或 SPA 路由切走再回来，指纹未变时直接复现（卡片上有「缓存 · …」）。

工具栏图标打开说明弹窗（无后台 Service Worker）。页内功能只走 content script，顶栏「助手」能开即可。

若同时装着「遇见」等预测扩展，建议只开一个预测面板，避免双浮窗。

## 用法

战斗组：这场怎么打。养成：去哪练。资源：下一闪 / 下一石 / 还差谁。

| Tab | 内容 |
| --- | --- |
| 可打过 | 实时读存档：下一档精英传说 / 精英联盟专属队各 60 局，筛 ≥25% 可打过清单。可先勾选「可以升级」（按满级）和「可以升阶」（升至该场精英等阶上限）再扫描；都不勾则按真实等级和等阶 |
| 传说 | 已解锁且未捕获的 legend zone / 精英传说 |
| 联盟 | 剧情四天王/冠军 + 精英联盟 |
| 活动 | 只保留**地下通道**：深度 / 找阵容 / 练度（期望层、晶洞期望、出发层收益梯度与建议出发层，假想升等阶）。其他活动入口暂时隐藏 |
| 练级 | 读当前队伍，按整体经验效率推荐刷哪、带几只 |
| 闪光 | 野外下一闪（摘要 KPI + 接下来最多 3 场，标自然/星桃）；化石批次也在本页 |
| 超级石 | 野外 / 定点掉落与 ETA；超级团体战掉落。窗口内可「看胜率」跳活动 |
| 收集 | 分区图鉴收录缺口；达成后本区野外/化石异色 ×2 |

点开队伍、电脑或图鉴里的精灵详情卡时，家族里每一张小卡各自显示：该种类曾经收录过闪光，小卡左上角会出现一枚金色精灵球。得到过一次就一直算，箱子里现在没有闪光也会显示。只见过、尚未得到的不显示。没有家族小卡时，球改在立绘左上角。

手机 Via：把 [`userscript/pokecatch-shiny-collected.user.js`](userscript/pokecatch-shiny-collected.user.js) 导入「设置 → 脚本」。格式与 Greasy Fork 油猴脚本相同，打开游戏详情卡即可看到同一枚金色精灵球。

胜率是默认 **60 局**蒙特卡洛，和别人截图差几个百分点是抽样抖动。

「当前」= 游戏里这支队（含一键优化后）。「找阵容」= 盒内推导，不得弱于当前。「推荐」= 全图鉴假想满级（含 Mega / 异色 Mega，不计口味），等阶由低到高试探，找到定稿 60/60 稳赢的最低档即停，并列出相对当前盒子的缺口；结果可逐个禁用物种（含同基础种 Mega）后重推。「目标」是假想满级档，可能低于一键队。胜率 / 找阵容 / 目标 / 推荐计算时盒子按满级（默认 100）入算，面板格子仍显示真实等级。找阵容和目标按等阶、异色、口味分开搜当前盒子，组合更宽，计算会明显变慢。0% 时会写出平均进度；试跑抛错时目标档显示诊断原文。练级仍按真实等级。

「目标四档」即使在大 BOX 下也会为假想 Mega、原始形态和已有个体升至满阶预留位置。定稿队用到这些方案时会列出补石、捕捉或升阶缺口；没有缺口不代表已达到 90% 胜率。

**只读存档**：自 v2.0.0 起，扩展内全部战斗（传说 / 联盟 / 活动）与练级推演均在 `ISOLATED` world 的 Rust WASM Worker 池上执行（固定 `parity` 档位 12/36/60 局、无 `Game.sandbox` 回退），不写回游戏；预测（闪光 / 超级石 / 化石 / 收集）继续读取 `fixedRoll` 游标。

调试：`localStorage.setItem('pcwr-debug','1')` 后刷新 → 输出紧凑结构化 `[pcwr-wasm]` 日志，并暴露 `window.__pcwr` 与 `window.__pcwrWasm`（`status()`、`logs(n)`、`dumpReport()`、`ping()`、`call(req)`）。BUILD 强门禁：当 `game_data.meta.build` 与页面 `window.BUILD` 不一致时自动阻断战斗与练级 RPC 并提示同步数据，预测功能不受影响。

## 风险

- 页面注入可能被游戏检测到；仅本地计算也请自负风险。
- 游戏自 v0.6.0 起将「替你玩 / 预读抽取」算作弊；本扩展**不做**这些，但仍属第三方注入。
- 游戏更新后算法或 `BUILD` 变化时，胜率可能禁用，预测可能偏离，需适配后更新扩展。

## 测试

```bash
npm test
# 本机完整验收（需 Chrome、两份本地客户端和当前 box.txt）
PCWR_OFFLINE_TEST=1 npm test
```

向 GitHub HTTPS 推送若遇 `Empty reply` / `SSL_ERROR_SYSCALL`（尤其含 `pokecatch_wasm_bg.wasm`），见 [docs/git-push.md](docs/git-push.md)（优先 `http.version=HTTP/1.1` + 加大 `http.postBuffer`）。

### 真页手测清单

1. 装扩展 → 出现「助手」按钮；面板可放大缩小并记住尺寸；`?` 打开面板内说明
2. 闪光 / 超级石：与同档只读工具对照下一闪 / 下一颗剩余次数
3. 闪光页：有探险计划时显示化石批次
4. 收集：分区收录缺口与 ✨×2 文案
4b. 打开一只已收录闪光的普通个体（例如闪光图鉴已有、箱子里只剩普通形态）：对应家族小卡左上角有金色精灵球；只见过闪光的种类没有这枚球。标题栏没有球
5. 传说 / 练级：胜率与练级仍可用
6. 面板 Tab 同一行：可打过 / 活动 / 闪光 / 收集
7. 可打过：可勾选「可以升级」「可以升阶」后再扫描；各 60 局，≥25% 列入可打过
8. 活动：只出现地下通道卡；已解锁时「深度 / 阵容/练度」展示期望层、到达率、晶洞期望、出发层对照表与假想升等阶建议；试跑前后 `S.under` 与探险次数不变
9. 活动：不展示超级团体战、糖果工厂、世界首领、今日团体战
10. 任意可挑战场次点「推荐」：等阶由低到高，稳赢最低档即停；结果 Tab 显示缺口；可按 `(id, 异色)` 精确禁精灵后「按禁用重推」
11. 开启 `localStorage.setItem('pcwr-debug','1')` 刷新，控制台执行 `await window.__pcwrWasm.status()` 与 `await window.__pcwrWasm.dumpReport()`：确认 Worker 核数、BUILD 匹配且战斗/练级每条 RPC 均走 `pokecatch_wasm`、无沙箱回退、点击「停止」即时中断恢复

## 结构

```
extension/
  manifest.json
  popup.html          # 工具栏说明，无 Service Worker
  content/early.js · boot.js · wasm-bridge.js (ISOLATED Worker 池 + BUILD 门禁)
  wasm/               # pokecatch_wasm.js · pokecatch_wasm_bg.wasm · game_data.json（npm run ext:wasm 同步）
  src/bridge.js · team.js · fights.js · wasm-adapter.js · wasm-host.js · wasm-worker.js
  src/candy-run.js · underground-run.js · under-start.js · sim.js · train.js · target.js · recommend.js
  src/ui.js · ui-predict.js · cache.js · shiny-dex-badge.js
  src/predict/   # rng · shiny · mega-stones · capture · fossils
docs/PRD.md · docs/shiny-dex-badge.md · docs/node-cli.md · docs/git-push.md · docs/underground-rules.md · docs/underground-expedition-picks.md   # 产品说明 · 闪光图鉴标记 · Node CLI · GitHub 推送备忘 · 地下规则 · 地下选人图表
engine-wasm/    # Rust 战斗引擎与配队搜索（编译为 offline/wasm/pokecatch_wasm_bg.wasm）
offline/        # 离线极简两栏网页（纯前端 Web Worker 并发池）
scripts/wasm/   # game_data.json 数据提取器与 Playwright 逐种子对拍工具
scripts/engine/ # 启动器、BOX、场次、快照适配、WASM 多线程服务与 CLI
lib/chance.mjs · fight-kind.mjs
```

## 致谢

战斗沙箱试跑思路参考 MIT 项目 [SeaL773/pokecatch-tools](https://github.com/SeaL773/pokecatch-tools)。闪光 / 超级石等固定随机流与公开客户端算法对齐；实现为本仓库自研，未整包复制第三方扩展源码。

非官方工具，与 Poke'Catch / Nintendo / Game Freak / The Pokémon Company 无关。
