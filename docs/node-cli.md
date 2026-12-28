# Node CLI（`npm run engine`）参考

面向人与 AI 的离线推演命令行手册。入口：`scripts/engine/run.mjs`（`package.json` → `"engine"`）。

**别名检索**：nodecli / node-cli / Node CLI / `npm run engine` / `scripts/engine/run.mjs` / wasm-service / BOX 推演。

实时帮助以本机为准：

```bash
npm run engine -- --help
```

产品契约与验收见 [PRD.md](./PRD.md) 第 5 节；扩展侧准确率不变量见 `.cursor/rules/accuracy-invariant.mdc`。

---

## 1. 何时用 CLI

| 场景 | 用 CLI | 说明 |
| --- | --- | --- |
| 有 `box.txt`，要手选/盒内搜/目标/推荐 | ✅ | 默认 `--backend wasm` |
| 全图鉴推荐、可免 BOX | ✅ | `--mode recommend`（wasm 可无 `--box`） |
| 练级 XP 试算 | ✅ | `--mode xp` |
| 地下多通道互斥配队 | ✅ | `--fight underground:multi` |
| 单槽位平替 R0–R5 | ✅ | `--mode substitute`（简写 `sub`） |
| 存档扫可打过精英（≥25%） | ✅ | `--mode beatable --save …`（缺 BOX 时从存档 mons 生成，含口味/禁招/外出/异色图鉴；可选 `--box` / `--ref`） |
| 一只精灵的彩虹口味 | ✅ | `--mode taste --save … --mon …`（默认往前 100 次；不跑战斗） |
| 完整存档结构化摘要 | ✅ | `--mode summary --save …`（去掉图鉴、赌场等大块字段；不跑战斗） |
| 对照原生 Playwright 沙箱 | ✅ | `--backend chromium` |
| 真页面板 / 闪光超级石预测 | ❌ | 用 Chrome 扩展 |
| 图形化两栏 UI | ❌ | `npm run offline` |

前置：Node 20+、`npm ci`；本机 `dist/app.<hash>.js`；`npm run i18n`（`zh-Hans`）；`npm run wasm:data`（`offline/data/game_data.json`）；改过 Rust 则 `npm run wasm:build`。缺包拒绝启动。

---

## 2. 动作三选一

必须带 `--list`、`--inspect`、`--fight`，`--mode beatable`、`--mode taste` 或 `--mode summary`（都要配合 `--save`）之一，否则打印帮助。

| 动作 | 标志 | 行为 |
| --- | --- | --- |
| 列场次 | `--list` | 打印 `key` / 标题；加 `--json` 含活动 `template` |
| 导入诊断 | `--inspect --box …` | BOX 成功/拒绝行、行号、`uid`（`box{行号}`） |
| 推演 | `--fight <key>` | 按 `--mode` 结算；默认读 cwd 的 `box.txt` |
| 可打过扫 | `--mode beatable --save …` | 下一档精英/联盟批量 60 局；缺 `--box` 时从存档生成盒子 |
| 彩虹口味 | `--mode taste --save … --mon …` | 按这只的 `uid` 与 `td` 预测后续彩虹的讨厌/喜欢口味 |
| 存档摘要 | `--mode summary --save …` | 训练家、队伍、有口味/`td` 的个体、彩虹与方块数量、活动进度 |

---

## 3. 选项速查

| 选项 | 类型 | 含义 |
| --- | --- | --- |
| `--box <path>` | string | BOX 文件；多数模式默认 `box.txt` |
| `--fight <key>` | string | 场次键（见 §5） |
| `--team <tokens>` | string | 逗号分隔队员（见 §6） |
| `--mode <m>` | string | `manual` / `search` / `target` / `recommend` / `multi` / `xp` / `substitute`（`sub`） / `beatable` / `taste` / `summary` |
| `--save <json>` | string | beatable / taste / summary / 胜率：完整游戏存档 JSON。缺 `--box` 时 WASM 胜率与可打过扫可从存档生成盒子 |
| `--mon <uid\|#id\|名字>` | string | taste / summary：哪一只。同名或多只同编号时改用 uid |
| `--draws <n>` | string | taste：往前预测几次彩虹。默认 100，范围 1..10000 |
| `--ref` | bool | beatable：未达 25% 时附带目标·天花板培养参考 |
| `--level real\|max` | string | 入算等级；默认 `max`。`recommend`/`target`/`multi` 强制满级；`xp` / `beatable` 默认 `real` |
| `--tier parity\|fast\|deep` | string | wasm 档：60 / 200 / 1000 局（+ deep 搜索）。缺省：`manual`→parity，其它→fast |
| `--backend wasm\|chromium` | string | 默认 `wasm` |
| `--exclude <ids>` | string | 推荐禁物种 id（该 id 的普通+异色；**不**连带基种） |
| `--snapshot <json>` | string | 活动/手选条件 JSON |
| `--candy-type <type>` | string | 糖果工厂日属性（离线必填，禁止默认猜测） |
| `--when <ISO>` | string | 模拟时钟（建议带时区） |
| `--version app.<hash>.js` | string | 选用 `dist/` 客户端 |
| `--extra <n>` | string | 手选常规战另跑复核，**不**改定稿局数 |
| `--themes a,b,…` | string | 地下多通道主题，至多 4 |
| `--seeds …` | string | xp：局数 / `a..b` / 逗号列表（默认 16 → 种子 200..215） |
| `--slot <1-based>` | string | substitute 替换槽 |
| `--with <spec>` | string | substitute 替换精灵 |
| `--ranks 0..5` | string | substitute 扫描等阶（默认 `0..5`） |
| `--json` | bool | stdout 结构化 JSON |
| `--out <file>` | string | 只**新建**文件（`wx`），不覆盖 |
| `--list` / `--inspect` / `--help` | bool | 见 §2 |

硬拒绝：`--runs` 非 `60`（常规定稿固定 60；请用 `--extra` 或 `--tier`）。

---

## 4. 模式

未写 `--mode` 时：有 `--team` → `manual`，否则 → `search`。只给 `--save`、不写 `--mode taste` 或 `--mode summary` 时，仍走 `beatable`。  
`--fight underground:multi` 或 `--mode multi|underground-multi` → `multi`。  
有 `--exclude` 且未写其它模式 → 倾向 `recommend`。

| 模式 | 需要 BOX | 需要 `--team` | 等级 | 产出要点 |
| --- | --- | --- | --- | --- |
| `manual` | 是（xp/sub 另述） | **是** | real/max | 手选顺序试跑 → `now`；可 `--extra` |
| `search` | 是 | 否 | real/max | 盒内推导：可用 / 已有 |
| `target` | 是 | 否 | **max** | 假想满级四档 + 缺口 |
| `recommend` | wasm 可免 | 否 | **max** | 全图鉴稳赢最低等阶；`--exclude`。地下/糖果走探针换人+深度 MC（勿取启发式 top 队） |
| `multi` | 是 | 否 | **max** | 多主题互斥 3 人队，优化传说晶洞期望 |
| `xp` | 可免（可用内联队） | 建议有 | 默认 real | 练级 XP / 步 / 胜率 |
| `substitute` | 可选（有内联队时可免） | 建议有基准队 | real/max | 单槽 R0–R5 平替；需 `--slot` + `--with` |
| `beatable` | 可选（缺则从存档生成） | 否 | 默认 real | 下一档精英/联盟专属队各 60 局；≥25% 可打过；可选 `--ref` 天花板 |
| `taste` | 否（要 `--save`） | 否 | — | 一只精灵接下来的彩虹讨厌/喜欢口味；默认 100 次 |
| `summary` | 否（要 `--save`） | 否 | — | 结构化存档摘要；不跑战斗 |

### taste 约束

- 必须显式 `--mode taste`。只给 `--save` 仍走 beatable。
- `--save` 必须是完整存档：`trainer.since`、`trainer.id`，且个体保留 `taste` / `td`。游戏存档线格式 `fmt: 2` 会先展开。
- 精简快照若剥掉口味字段，直接拒绝，不把缺失的 `td` 当成 0。
- 每次彩虹吃两次 `fixedRoll`，键为 `since:id|taste|uid:td|draw`。`td` 按只计数。
- 假设后续彩虹都喂给 `--mon` 这一只。喂彩色方块、喂别的精灵，都不改这只的序列。
- 不启动战斗后端。

### summary 约束

- 必须显式 `--mode summary`。只给 `--save` 仍走 beatable。
- 输出训练家、金钱、队伍、寄养、有 `taste` / `td` 的个体、彩虹与五色方块数量、冒险/糖果/大块头/塔/地下进度。
- 不输出 `dex`、`seen`、`pcOrder`、赌场台面。可选 `--mon` 再附带这一只。
- `--json` 给后续对话用；不要把完整个人存档贴进仓库。
- 不启动战斗后端。游戏存档线格式 `fmt: 2` 会先展开。

### beatable 约束

- **存档必填** `--save`；`--box` 可选。无 BOX 时从存档 `mons[]` 生成盒子（保留 uid，并带上口味强度、禁招、外出与异色图鉴加成）。Markdown BOX 仍不提供口味强度。
- 下一档来自 `elite` / `eliteLeague`（及已解锁传说的 I 档）；离线假设开放并在警告中注明。
- 专属队：`eventTeams` uid → 优先 BOX 同 uid，否则 `id+shiny(+等阶)`；缺员 / 无队跳过。
- 定稿 60 局，种子 `1000..1059`；阈值 **25%**。`--ref` 对未达标场次跑目标·天花板。
- 仅 `--backend wasm`。扩展面板延后。

### substitute 约束

- 仅常规胜率类场次；**不**支持 `wb` 护盾、`candy`、`underground`。
- 同场次、同种子窗（`1000..1000+n`）、同异色图鉴加成与等级口径。
- `--with`：`id[:shiny]`、`#编号`、`#306-M`、或 box 行号。
- 达标：`wins/n ≥ 90%`；平替按 `beats` / 不弱于基准且步数不显著变慢。
- 不改写 `box.txt`；不改 `beats`/`score`/种子与定稿局数不变量。

### multi 约束

- `--fight underground:multi --themes flooded,volcanic,…`（缺省主题表前 4）。
- 各队 uid **全集互斥**；扩展面板入口延后，仅离线/CLI。

---

## 5. 场次键（`--fight`）

目录来自 `scripts/engine/scenarios.mjs` + `game_data`；**可构造 ≠ 已解锁**。列全表：

```bash
npm run engine -- --list
npm run engine -- --list --json --out /tmp/pokecatch-catalog.json
```

| kind | 键形态（例） | 指标 |
| --- | --- | --- |
| `zone` | `zone:150`、`zone:150:151` | 胜率 |
| `elite` | `elite:150:1` … `c1`/`c2` | 胜率（精英档） |
| `gym` | `gym:9` | 胜率 / xp |
| `league` | `league:kanto:1` | 胜率 |
| `legmega` | `legmega:73821:7`（`:1`–`:5` 精英，`:6` 异色，`:7` 捕捉） | 胜率（不计球） |
| `mega` | `mega:<mch>` | 胜率 |
| `raid` | `raid:kanto`（快照可扩日） | 胜率 |
| `wb` | `wb:capture` / `wb:shield` | 胜率或护盾伤害 |
| `candy` | `candy`（结算键常含日+属性） | 期望深度；**必填** `--candy-type` 或快照 `type` |
| `underground` | `underground:flooded:150` | 期望层 / 晶洞 |
| 多通道 | `underground:multi` | 多队晶洞合计 |

地下主题英键：`flooded` 水淹、`volcanic` 火山、`crystal` 水晶、`dark` 幽暗、`ancient` 远古、`galleries` 坑道。

限时场（周二 / 天气 mega / raid / wb / candy）无可靠快照时只能标为**假设**，不得声称「现在可打」。

---

## 6. `--team` 与 BOX

### BOX 文件

Markdown 分节，核心是 `## BOX` **八列**（与离线网页同源解析 `box.mjs`）：

`编号 | 名称 | 等级 | 等阶 | 异色 | 宝可方块 | 增益属性 | 减益属性`

- 编号：`#25`、`#006-MX`、`#201-01` 等；以当前 BUILD 图鉴为准。
- 异色 / 宝可方块：`是` / `否`。等阶 `0–5`，等级 `1–100`。
- 行身份：`uid = box{源文件行号}`（如第 12 行 → `box12`）。
- 导入恒等式：**总行数 = 成功 + 拒绝**；不得静默改合法值或丢行。
- 先 `--inspect` 再推演；个人 `box.txt` / 快照 / 结果**不入库**。

### 队员 token

逗号分隔，解析顺序依赖模式：

| 形式 | 用途 |
| --- | --- |
| 行号 / `box12` | 指向 BOX 行（手选、search 基准） |
| 唯一 `#编号` | BOX 内唯一时可消歧 |
| `id@level` / `id@level:rank` | **xp** 内联队（可无 BOX） |
| substitute 基准 | 同手选；替换体走 `--with` |

快照可附：`away: ["box12"]`、`taste: {"box7": 12}`（口味强度 1–25，有增减属性才生效）。

---

## 7. 快照 JSON

- `source: "manual"`：假设条件，不是实时周历。
- `source: "snapshot"`：须绑定场次 `key`、`version`、时区 `Europe/Paris`、`when`、半开区间 `validFrom`–`validUntil`（毫秒或带时区 ISO）。
- 手选 `--when` 不得与快照窗口冲突；缺字段或客户端不接受 → **拒绝结算**。
- 活动模板可从 `--list --json` 的对应 `template` 另存后改。

---

## 8. 后端与档位

| | `wasm`（默认） | `chromium` |
| --- | --- | --- |
| 实现 | `wasm-service.mjs` + `worker_threads` | `service.mjs` + Playwright `Game.sandbox` |
| 数据 | `offline/wasm/*` + `offline/data/game_data.json` | `dist/` + i18n |
| 用途 | 日常推演 | 精度对照 / 旧路径 |

| `--tier` | 常规胜率局数 | 备注 |
| --- | --- | --- |
| `parity` | 60 | 与扩展定稿对齐 |
| `fast` | 200 | 搜索默认 |
| `deep` | 1000 | 含更深搜索 |

糖果 / 地下深度试跑局数随 tier 另定（非上表胜率局数）。地下 `under_max_floor` 必须对齐 `CONFIG.UNDERGROUND.FLOORS`（默认 **1000**），禁止再写死 300。

**地下深度准确率门槛（v2.2.22+）**：与真页 `Underground.simulate` **逐种子楼层 0 差**（同 `runId=pcwr|under|<seed>`、同 `trainer_key`、同 `under_dex_max` / 图鉴进度、同 `casino_ok`）。进度存档有道馆徽章时赌场 `_t()` 为真，训练家胜利多耗 1 次 `la()`——WASM 必须传 `casino_ok: true`（扩展 `wasm-adapter` 按徽章自动算；离线默认 true）。高层对拍：

```bash
node scripts/wasm/under-high-parity.mjs --theme galleries --start 150 --seeds 16
node scripts/wasm/under-high-parity.mjs --theme flooded --start 150 --seeds 12
```

**禁止**为好看进度而少打定稿局、缩小候选或提前停搜（准确率不变量）。

截图「奖励 x1.1 / x1.3」对应 `START_BONUS`：出发 **75→1.1**、**150→1.3**（不是战斗强度）。

---

## 9. 输出

- 人类可读：版本 / BUILD / SHA256 / 后端耗时、场次、队伍、胜率或深度、警告。
- `--json`：整包结果（含 `now` / `available` / `owned` / `recommend` / `substitute` / `xp` / `plans` 等按模式出现的字段）。
- `--out`：写入新文件后在 stderr 提示路径；已存在则失败。
- 进度在 stderr（TTY 时 `\r` 刷新）；`SIGINT` 取消当前请求。

---

## 10. 常用命令

```bash
# 诊断 BOX
npm run engine -- --inspect --box box.txt

# 场次目录
npm run engine -- --list --out /tmp/pokecatch-catalog.json

# 手选满级
npm run engine -- --fight zone:150 --team 581,156,179,357,321,12 --level max --when 2026-12-15T10:00:00Z

# 盒内推导
npm run engine -- --fight zone:150 --mode search --level real --out /tmp/pokecatch-result.json

# 推荐（可禁物种；fast/deep）
npm run engine -- --fight zone:150 --mode recommend --tier fast --exclude 49316,72081
npm run engine -- --fight zone:150 --mode recommend --tier deep

# 地下多通道
npm run engine -- --fight underground:multi --themes flooded,volcanic,crystal,dark --mode multi --tier parity --box box.txt --json

# 可打过精英（存档即可；可选正式 BOX / 培养参考）
npm run engine -- --mode beatable --save save.json
npm run engine -- --mode beatable --save save.json --box box.txt --ref --json --out /tmp/pokecatch-beatable.json

# 彩虹口味（完整存档须保留 taste 与 td；默认预测接下来 100 次）
npm run engine -- --mode taste --save save.json --mon <uid>
npm run engine -- --mode taste --save save.json --mon <uid> --draws 100 --json

# 存档摘要（结构化，不含图鉴等大块字段）
npm run engine -- --mode summary --save save.json
npm run engine -- --mode summary --save save.json --json

# 周二传说 + 快照
npm run engine -- --fight legmega:73821:7 --snapshot /tmp/kyogre.json --mode search

# 练级 XP
npm run engine -- --mode xp --fight gym:9 --team 150@100,25@12:1 --level real --seeds 16 --json

# 平替
npm run engine -- --fight zone:150 --mode sub --team 12,156,179,357,321,581 --slot 4 --with '#306:shiny' --ranks 0..5 --json

# 糖果（必须日属性）
npm run engine -- --fight candy --team 12,156,179 --candy-type fire --mode manual --box box.txt

# wasm vs chromium 对照
npm run engine -- --fight zone:150 --team 12,156,179 --backend wasm --json
npm run engine -- --fight zone:150 --team 12,156,179 --backend chromium --json
```

示例行号只对应当次 BOX，勿当全局常量。

---

## 11. 源码地图（改 CLI 时）

| 文件 | 职责 |
| --- | --- |
| `scripts/engine/run.mjs` | argv、帮助文案、人类/JSON 打印 |
| `scripts/engine/wasm-service.mjs` | 默认后端：BOX→fight spec→Worker 池 |
| `scripts/engine/service.mjs` | chromium 后端 |
| `scripts/engine/job.mjs` | 共享任务编排（chromium 路径） |
| `scripts/engine/box.mjs` | `## BOX` 等分节静态解析 |
| `scripts/engine/state.mjs` | 形态/编号映射（chromium 导入） |
| `scripts/engine/scenarios.mjs` | 场次目录与快照校验辅助 |
| `scripts/engine/substitute.mjs` | 平替校验与 R0–R5 汇总 |
| `scripts/engine/save.mjs` | 完整存档 JSON 解析（elite / eliteLeague / eventTeams） |
| `scripts/engine/taste.mjs` | 彩虹口味：按训练家、uid、td 预测后续抽取 |
| `scripts/engine/save-view.mjs` | 完整存档的结构化摘要 |
| `scripts/engine/beatable.mjs` | 下一档目录、BOX 对齐、可打过阈值 |
| `scripts/engine/runtime.mjs` | Playwright 断网启动 `dist/` |
| `scripts/engine/adapter.mjs` | 快照适配 |
| `scripts/engine/server.mjs` | `npm run offline` 静态服务 |
| `scripts/engine/wasm-node-worker.mjs` | Node Worker 内 WASM |
| `offline/wasm/`、`offline/data/game_data.json` | wasm 产物与数据（数据不入库） |
| `engine-wasm/` | Rust 引擎源码 |

相关 npm scripts：`engine`、`offline`、`i18n`、`wasm:data`、`wasm:build`、`wasm:parity`、`ext:wasm`、`ext:verify`。

---

## 12. AI / Agent 操作约定

1. **先读本文件与 `--help`**，再拼命令；不确定场次键就 `--list`。
2. **不要猜糖果日属性**；没有 `--candy-type` / 快照 `type` 就停，问用户。
3. **不要改定稿局数/种子/评分**来「加快」或「好看」；要更快用 `--tier fast`，要对照用 `parity`/`chromium`。
4. 个人 `box.txt`、快照、`--out` 结果默认 gitignore 意识：**勿提交**。
5. 改 `run.mjs` / service 行为属用户可见 CLI → 按 `version-bump` 规则升版；**仅改本 md / 规则** → 不升版。
6. 扩展真页试跑与 CLI wasm 路径不同；不要假设改 CLI 自动改扩展面板。
7. 平替 / 多通道一期**仅**离线网页 + CLI；不要在扩展里冒充已上线入口。

---

## 13. 排障短表

| 现象 | 检查 |
| --- | --- |
| 缺包 / 拒绝启动 | `dist/`、`i18n`、`wasm:data`、`wasm:build` |
| 未知场次 | `--list`；键是否含阶段/形态后缀 |
| BOX 大量拒绝 | `--inspect`；编号是否属当前 BUILD |
| 糖果报错缺 type | `--candy-type` 或快照 |
| 快照拒绝 | `validFrom`/`validUntil`/`when`/巴黎时区/`key`/`version` |
| `--out` 失败 | 目标已存在（故意不覆盖） |
| 口味预测拒绝存档 | 完整存档要有 `trainer.since` / `trainer.id`，以及个体上的 `taste` / `td`。精简快照不能当成 td=0 |
| 想改局数被拒 | 用 `--tier` / `--extra`，勿 `--runs` |
