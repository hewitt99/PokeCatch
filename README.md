# PokeCatch 助手

Chrome 扩展：在 [Poke'Catch](https://pokecatch-online.app/) 上做**只读**本地计算——战斗胜率 / 练级，以及闪光、超级石与全收集。

不自动代打、不预读抽奖、不改存档。产品说明见 [docs/PRD.md](docs/PRD.md)。

## 离线阵容模拟（不需要安装扩展）

准备 Node.js 20+、本机 Chrome 和你自己的 `dist/app.<hash>.js`，首次安装依赖 `npm ci`。更新客户端后需联网执行一次 `npm run i18n`，把简体中文包写入本机 `dist/i18n/zh-Hans.json`（与 `dist/` 同级本地资源，不入库）；缺包时离线引擎拒绝启动。之后可以断网执行 `npm run offline`，浏览器会打开 `http://127.0.0.1:4173/`；用 `Ctrl+C` 结束。可用 `CHROME` 指定浏览器可执行文件，`PORT` 改端口，`npm run offline -- --no-open` 只启动服务。

1. 选文件、拖入或粘贴完整的 UTF-8 `box.txt`。核对总行数和拒绝原因后确认，仅导入有效行。行号 `box12` 是本份原文第 12 行的个体，不是图鉴编号。重新导入替换而非追加。BOX、预设和最近结果保存在当前浏览器的本地站点数据中；清除该站点数据即可删除。
2. 选场次、等级、队员及顺序。手选按原队试跑；自动推荐可空队，也可保留手选基准，比较可用队和含外出的已有队；目标四档只按满级算。网页默认真实等级，CLI 默认满级，比较前请统一口径。常规定稿 60 局，自动搜索可能需要数分钟，可停止或导出 JSON。
3. 网页对限时活动自动使用假想模板（含周二首领与阶段），只需可选地填「额外复核」局数。JSON 活动快照与手选模拟时间仍用 CLI：`--snapshot` / `--when`。

CLI 的 `source: "manual"` 是假设，不是实时周历。真实快照用 `source: "snapshot"`，绑定场次 `key`、版本 `version`、巴黎时区 `Europe/Paris`、`when` 及半开区间 `validFrom` 至 `validUntil`；时间用毫秒或带时区 ISO。手选时间不能与快照冲突。可另加 `away: ["box12"]` 和 `taste: {"box7": 12}`（有增减属性的个体，原生强度 0–25，不含 0）。

```bash
npm run engine -- --inspect --box box.txt
npm run engine -- --list --out /tmp/pokecatch-catalog.json
npm run engine -- --fight zone:150 --team 581,156,179,357,321,12 --level max --when 2026-12-15T10:00:00Z
npm run engine -- --fight zone:150 --mode search --level real --out /tmp/pokecatch-result.json
npm run engine -- --fight zone:150 --mode target
npm run engine -- --fight legmega:73821:7 --snapshot /tmp/kyogre.json --mode search
```

示例行号只适用于本次样本。活动 JSON 取目录中该场次的 `template` 对象，单独另存；原始盖欧卡 `:7` 捕捉、`:1`–`:5` 精英、`:6` 异色。胜率只计击倒，不含捕获球。世界首领护盾看伤害，糖果看深度。`--extra 120` 另跑手选队（空队则可用推荐队），不改变定稿；`--json` 输出结构化结果，`--out` 不覆盖已有文件。不要提交个人快照或结果。

默认优先 `app.0858e68d80.js`，网页或 `--version app.5718a4349b.js` 可切换本地包。旧包缺少部分活动数据源时会报缺项。离线 UI 与场次目录使用本机简体包：精灵名、地点、天气窗文案走客户端 `zh-Hans`；缺包不可用。**离线已跑通，精度未对照**：文件摘要不是 BUILD，练度导出不是完整存档，详见 [PRD 验收记录](docs/PRD.md)。

## 安装

1. Chrome 打开 `chrome://extensions`
2. 打开「开发者模式」
3. 「加载已解压的扩展程序」→ 选择本仓库的 `extension/` 目录
4. 打开或硬刷新 https://pokecatch-online.app/
5. 右下角点「助手」打开面板（按钮可拖动并记住位置；面板可拖标题栏移动；尺寸固定 480×800；长说明点 `?` 悬停查看）。面板偏游戏工具 HUD：胜率更醒目，开合/选中有轻动效（系统「减少动态效果」时关闭）

改代码后：先在扩展页点**重新加载**，再对游戏页**硬刷新**（钩子在 `document_start`）。面板版本以标题栏 `v…` 为准，须与 `extension/manifest.json` 一致。

胜率 / 阵容 / 目标 / 练级结果写入 `localStorage`；刷新或 SPA 路由切走再回来，指纹未变时直接复现（卡片上有「缓存 · …」）。

工具栏图标打开说明弹窗（无后台 Service Worker）。页内功能只走 content script，右下角「助手」能开即可。

若同时装着「遇见」等预测扩展，建议只开一个预测面板，避免双浮窗。

## 用法

战斗组：这场怎么打。养成：去哪练。资源：下一闪 / 下一石 / 还差谁。

| Tab | 内容 |
| --- | --- |
| 传说 | 已解锁且未捕获的 legend zone / 精英传说 |
| 联盟 | 剧情四天王/冠军 + 精英联盟 |
| 活动 | **周二传说超级团体战**与天气窗**超级团体战**：胜率 / 阵容 / 目标；世界首领、今日闪光团体战；**糖果工厂**深度 / 阵容。掉落看「超级石」 |
| 练级 | 读当前队伍，按整体经验效率推荐刷哪、带几只 |
| 闪光 | 野外下一闪序号（自然 / 星桃）；化石批次也在本页 |
| 超级石 | 野外 / 定点掉落与 ETA；超级团体战掉落。窗口内可「看胜率」跳活动 |
| 收集 | 分区图鉴收录缺口；达成后本区野外/化石异色 ×2 |

胜率是默认 **60 局**蒙特卡洛，和别人截图差几个百分点是抽样抖动。

「当前」= 游戏里这支队（含一键优化后）。「阵容」不得弱于当前。「目标」是假想满级档，可能低于一键队。胜率 / 阵容 / 目标计算时盒子按满级（默认 100）入算，面板格子仍显示真实等级。阵容和目标按等阶、异色、口味分开搜当前盒子，组合更宽，计算会明显变慢。0% 时会写出平均进度；试跑抛错时目标档显示诊断原文。练级仍按真实等级。

「目标四档」即使在大 BOX 下也会为假想 Mega、原始形态和已有个体升至满阶预留位置。定稿队用到这些方案时会列出补石、捕捉或升阶缺口；没有缺口不代表已达到 90% 胜率。

**只读存档**：战斗模拟只在本地副本上进行。预测读游标与 `fixedRoll` 流，不写回游戏。

调试：`localStorage.setItem('pcwr-debug','1')` 后刷新 → 放宽 BUILD 门禁（胜率计算），并暴露 `window.__pcwr`。BUILD 不一致时预测仍可用，但会提示可能偏离。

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

### 真页手测清单

1. 装扩展 → 出现「助手」按钮；面板可放大缩小并记住尺寸；`?` 打开面板内说明
2. 闪光 / 超级石：与同档只读工具对照下一闪 / 下一颗剩余次数
3. 闪光页：有探险计划时显示化石批次
4. 收集：分区收录缺口与 ✨×2 文案
5. 传说 / 练级：胜率与练级仍可用
6. 活动：超级团体战天气窗内出现卡片；「胜率 / 阵容 / 目标」用当前 6 人队（目标为成型档）
7. 活动：顶部 pill 可筛开放中 / 已捕获 / 糖果等；卡头显示状态徽标与缓存胜率或期望层；糖果工厂「深度 / 阵容」且不改真存档 `S.candy`
8. 活动：巴黎时区周二、卡洛斯已解锁时出现「传说超级团体战」卡；按当前步骤（捕捉 / 精英 / 异色）算「胜率 / 阵容 / 目标」（`zone:` 队 + 精英规则），不算球概率。目标/阵容按盒子不同练度搜，计算会明显变慢；0% 或报错时卡片上有进度和诊断原文

## 结构

```
extension/
  manifest.json
  popup.html          # 工具栏说明，无 Service Worker
  content/early.js
  content/boot.js
  src/bridge.js · team.js · fights.js · candy-run.js · sim.js · train.js · target.js
  src/ui.js · ui-predict.js
  src/predict/   # rng · shiny · mega-stones · capture · fossils
docs/PRD.md
offline/        # 本地网页
scripts/engine/ # 启动器、BOX、场次、快照适配与网页/CLI 共用任务
lib/chance.mjs · fight-kind.mjs
```

## 致谢

战斗沙箱试跑思路参考 MIT 项目 [SeaL773/pokecatch-tools](https://github.com/SeaL773/pokecatch-tools)。闪光 / 超级石等固定随机流与公开客户端算法对齐；实现为本仓库自研，未整包复制第三方扩展源码。

非官方工具，与 Poke'Catch / Nintendo / Game Freak / The Pokémon Company 无关。
