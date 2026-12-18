# 社区资源站（本地目录）

本仓库**不托管**这些站点的数据副本；用本地目录登记可用来源，之后可按需拉取到 `dev/resources/`（已 gitignore）对照或喂给脚本。

权威游戏数据仍以本机 `dist/` 客户端 + `npm run wasm:data` 为准。社区站是辅助参考，BUILD / 客户端版本不一致时以本机抽取结果为准。

## 目录

机器可读：[`scripts/resources/catalog.json`](../scripts/resources/catalog.json)

```bash
# 列出已登记来源
npm run resources:fetch -- --list

# 拉取全部登记产物 + 巴黎当日 DayFile
npm run resources:fetch

# 只拉评分站，并指定巴黎日期
npm run resources:fetch -- --source pokecatch-scorer --day 2026-12-18
```

缓存根目录：`dev/resources/<source-id>/`，总清单：`dev/resources/manifest.json`。

## 已登记来源

### 1. PokeCatch Scorer

- 站点：<https://wddvictor.github.io/pokecatch-scorer/>
- Biomes 页：<https://wddvictor.github.io/pokecatch-scorer/#tab=biomes>
- 仓库：<https://github.com/wddvictor/pokecatch-scorer>

| 用途 | 入口 |
| --- | --- |
| 总览 / Boss / 地下(biomes) / 塔 / 联盟相对评分（0–200） | `scores.js` → `window.SCORES` |
| 评分口径 | `scoring.md` |
| 名称表（zh-Hans 等） | `locales/*.names.js` |
| 今日闪团 / 传说 Mega 速览 | DayFile：`…/day/{YYYY-MM-DD}.json`（巴黎日） |

页签 hash：`overall` · `bosses` · `biomes` · `tower` · `league`。

### 2. PokeCatch Online 攻略站

- 站点：<https://eeeeeeeedison.github.io/pokecatch-online-guide/>
- 精英挑战：<https://eeeeeeeedison.github.io/pokecatch-online-guide/guide/legendary-challenges>
- 仓库：<https://github.com/eeeeeeeedison/pokecatch-online-guide>

| 用途 | 入口 |
| --- | --- |
| 精英 / 联盟 / 传说团战配队与养成档 | 页面 + `shared/challenge-*.mjs`（源码） |
| 地下 / 糖果 / 世界首领 / 养成路线 | `guide/*`、`reference/*` |
| 每日异色团体战归档 | Actions 写入站内记录；缺档时可回退同一 DayFile |

页面上的推荐表多打进 VitePress 的 hashed `assets/chunks/*.js`，**没有稳定公开 JSON URL**；要对齐推荐数据优先拉仓库 `shared/` 或自行复算，不要死链 chunk 名。

## 边界

- 不把社区评分或攻略胜率直接写进扩展真页结论；本扩展胜率仍走 WASM / 沙箱不变量。
- DayFile 与评分站 BUILD 可能领先或落后本机 `game_data.json`；对照前先比 `meta.clientVersion` / SHA。
- `dev/resources/` 仅本机缓存，勿提交。
