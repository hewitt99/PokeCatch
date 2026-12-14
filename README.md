# PokeCatch 助手

Chrome 扩展：在 [Poke'Catch](https://pokecatch-online.app/) 上做**只读**本地计算——战斗胜率 / 练级，以及闪光、超级石与全收集。

不自动代打、不预读抽奖、不改存档。产品说明见 [docs/PRD.md](docs/PRD.md)。

## 安装

1. Chrome 打开 `chrome://extensions`
2. 打开「开发者模式」
3. 「加载已解压的扩展程序」→ 选择本仓库的 `extension/` 目录
4. 打开或硬刷新 https://pokecatch-online.app/
5. 右下角点「助手」打开面板（按钮可拖动并记住位置；面板可拖标题栏移动，右下角拖拽改大小）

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
| 活动 | 天气窗内**超级团体战胜率**、世界首领、今日闪光团体战、**糖果工厂期望深度/找阵容**。掉落看「超级石」 |
| 练级 | 读当前队伍，按整体经验效率推荐刷哪、带几只 |
| 闪光 | 野外下一闪序号（自然 / 星桃）；化石批次也在本页 |
| 超级石 | 野外 / 定点掉落与 ETA；超级团体战掉落。窗口内可「看胜率」跳活动 |
| 收集 | 分区图鉴收录缺口；达成后本区野外/化石异色 ×2 |

胜率是默认 **60 局**蒙特卡洛，和别人截图差几个百分点是抽样抖动。

「当前」= 游戏里这支队（含一键优化后）。「找阵容」不得弱于当前。「目标」是假想满级档，可能低于一键队。

**只读存档**：战斗模拟只在本地副本上进行。预测读游标与 `fixedRoll` 流，不写回游戏。

调试：`localStorage.setItem('pcwr-debug','1')` 后刷新 → 放宽 BUILD 门禁（胜率计算），并暴露 `window.__pcwr`。BUILD 不一致时预测仍可用，但会提示可能偏离。

## 风险

- 页面注入可能被游戏检测到；仅本地计算也请自负风险。
- 游戏自 v0.6.0 起将「替你玩 / 预读抽取」算作弊；本扩展**不做**这些，但仍属第三方注入。
- 游戏更新后算法或 `BUILD` 变化时，胜率可能禁用，预测可能偏离，需适配后更新扩展。

## 测试

```bash
npm test
```

### 真页手测清单

1. 装扩展 → 出现「助手」按钮；面板可放大缩小并记住尺寸；`?` 打开面板内说明
2. 闪光 / 超级石：与同档只读工具对照下一闪 / 下一颗剩余次数
3. 闪光页：有探险计划时显示化石批次
4. 收集：分区收录缺口与 ✨×2 文案
5. 传说 / 练级：胜率与练级仍可用
6. 活动：超级团体战天气窗内出现卡片，计算胜率用当前 6 人队
7. 活动：糖果工厂卡片可「计算深度 / 找阵容」；期望层与真存档 `S.candy` 不被改写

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
lib/chance.mjs · fight-kind.mjs
```

## 致谢

战斗沙箱试跑思路参考 MIT 项目 [SeaL773/pokecatch-tools](https://github.com/SeaL773/pokecatch-tools)。闪光 / 超级石等固定随机流与公开客户端算法对齐；实现为本仓库自研，未整包复制第三方扩展源码。

非官方工具，与 Poke'Catch / Nintendo / Game Freak / The Pokémon Company 无关。
