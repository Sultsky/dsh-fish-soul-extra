# dsh-fish-soul-extra

给 [`dsh-fish-soul`](https://www.npmjs.com/package/dsh-fish-soul) 挂的几个**可拔插**外挂：

1. **追问判定** —— 不再"每条私聊回复后都追一句"，按人设和上下文决定要不要再开口；
2. **主动节奏** —— 用「50%~150% 随机间隔 + 概率门 + 自适应权重」取代固定 tick；
3. **分层记忆** —— 给 fish-soul 自己的 `soul.db` 加情绪标签、意义标签、重要度可降的重排；
4. **工具门控** —— 用 `when` 让额外工具的描述按需出现，不用时零成本；
5. **知识库（可选 RAG）** —— 给她一个能查的本地资料库。

设计前提：**本插件不含 fish-soul 的任何代码**。卸载后 fish-soul 退回原行为，调不到本插件时也不会报错。

## 为什么这么设计

三件事各有一个具体的失败场景，不是为了堆功能：

- **追问判定**是因为"每条回复后都追一句"在多数对话里是错的。她刚说完「行 那先这样 晚安」，按固定节奏 3 分钟后又冒一句「人呢」，读起来不是关心，是没分寸。所以判定把"这条本身是收尾语""对方已经用终结词收场""深夜"都算成减分项，并且按人设档位给不同阈值——高冷人设本来就该更少开口。
- **主动节奏**是因为固定 tick 会产生"整点感"：每 30 分钟准时出现一次，比不说话更像机器。改成每次独立抽 50%~150%，再加一道概率门，才有"想起来才找你"的质地；最近刚聊过就压低概率，很久没动静才抬高。
- **分层记忆**是因为上游的两条规则叠起来会让记忆越用越硬：`importance>=3` 永不衰减、召回 3 次自动升到 3 星。结果是越常被提起的记忆越不会被现实修正。这里让重要度可以往下走（基准只升不降，展示值受闲置时间和召回加成影响），并给核心记忆配额，同时把"当时的情绪"和"这件事对她的意义"作为标签留在同一条记录上。
- **一切都可以关**：三个模块各自有开关，判定给不出结论就退回 fish-soul 自己的节奏，HTTP 服务挂了也不影响她聊天。

## 适配版本

| fish-soul | 说明 |
|---|---|
| 0.19.49 / 0.19.45 / 0.19.43 | 已对齐（`soul.db` 表结构、`tools.sessionAllow` 语义、`gateway.js` 钩子位置） |
| 0.19.x 其它版本 | 大概率可用；`soul.db` 迁移是幂等的，加列不会破坏原表 |
| ≤ 0.18.x | 未验证 |

`feeling` / `meaning` / `base_importance` 三列由本插件添加，**fish-soul 自己不认识它们**，它照旧按 `importance` 排序——所以卸载本插件后数据仍在，只是不再被读取。


## 三个模块

### 1. 追问判定 `lib/judge.js`

| 信号 | 影响 |
|---|---|
| 结尾是问句（`?` / 吗 / 呢 / 要不要…） | +0.18 |
| 回复里留了话头（回头 / 等下 / 明天 / 记得） | +0.12 |
| 这条本身就是收尾语（【收尾】/ 晚安 / 先这样 / 我去忙） | −0.45 |
| 用户最后一句是终结词（嗯 / 好 / 睡了 / 拜拜） | −0.30 |
| 深夜（23:00–07:00） | −0.15 |
| 本轮沉默里已经追过 n 次 | −0.35·n |
| 沉默还没到对方平时的回复间隔 | −0.25 |
| 沉默已远超平时（6 倍以上） | +0.10 |

三档人设各有阈值与上限，高冷少话的宁可不说：

```js
cold:   { threshold: 0.62, maxChain: 1, delayScale: 2.0 }  // 高冷少话：最多追 1 次，间隔拉长一倍
normal: { threshold: 0.50, maxChain: 2, delayScale: 1.0 }  // 普通
clingy: { threshold: 0.40, maxChain: 3, delayScale: 0.8 }  // 黏人
```

返回值带 `reasons[]`，每条加减分都能解释，不做黑箱。

**续说优先于追问**：上一条还有句子没确认送达时直接返回 `action: 'resume'`，不追问——这是 WhaleLife 自主性插件那条"不能把没送达当成对方不理你"的纪律。

### 2. 主动节奏 `lib/pacer.js`

- 每次间隔独立随机，取平均值的 **50%–150%**（平均 30 分钟 → 每次等 15~45 分钟），"平均检查间隔"不等于"平均开口间隔"；
- 到点再过**概率门**，基础 20%，可配；
- `adaptive` 模式按沉默时长缩放：20 分钟内刚聊过 ×0.15，6 小时以上没动静 ×1.5；
- 睡眠时段直接跳过（支持跨零点，如 23→8）。

### 3. 分层记忆 `lib/soul-db.js`（直接改 fish-soul 自己的库）

不另起一套记忆库，而是给 `~/.dsh/fish-soul/soul.db` 的 `memory` 表做幂等迁移，新增三列：`feeling`（当时的情绪）、`meaning`（对她的意义）、`base_importance`（基准重要度，只升不降）。

- **重要度可降**：`importance = baseImportance + min(1, recallCount/3) + 合并加成 − floor(闲置天数/半衰期)`，下限 1。fish-soul 上游是 `importance>=3` 永不衰减、召回 3 次自动升 3 星，久不用的记忆会一直霸着"核心"位置；
- **core 配额**：超过 `maxCore` 的按 `importance/(1+年龄/30)` 降回普通，不会越攒越多；
- 只动 `status='active'` 且 `importance_locked=0` 的行，锁定的一律不碰；
- `tag()` 打情绪/意义标签，`list()` 列出来看。

情绪标签的语义：**情绪是"当时她自己的感受"，不是主人的**；召回时一起带回，但当下对话不一定需要把它念出来。

## 它怎么和 fish-soul 接上

三种方式，互相独立：

1. **全局钩子**（配合补丁）：插件启动时挂 `globalThis.__fishExtra = { decideFollowUp, planNextWake }`。配套补丁 [`dsh-fish-soul-followup`](https://github.com/Sultsky/dsh-fish-soul-followup) 在追问链里先问这一句，判定 `action: 'none'` 就不追，`resume` 就续说。没装补丁时这个钩子没人读，插件照常工作。
2. **HTTP API**：见下表。
3. **设置页**：DSH 设置 → 鱼·扩展（id 62）；侧栏入口可在页面顶部「显示位置」里关掉，关掉后功能不变。

```
GET  /api/plugins/fish-extra/health
POST /api/plugins/fish-extra/followup/decide   { channelId, inbound?, text?, replyText, sentences?, delivered?, style? }
POST /api/plugins/fish-extra/delivery/ack      { channelId, index, at?, close? }
POST /api/plugins/fish-extra/proactive/plan    { channelId, now? }
POST /api/plugins/fish-extra/memory/add        { text, summary?, tier?, emotion?, meaning?, importance?, channel? }
POST /api/plugins/fish-extra/memory/recall     { query, limit?, channelId? }
POST /api/plugins/fish-extra/memory/merge      { ids: [], text?, summary?, emotion?, meaning?, importance? }
POST /api/plugins/fish-extra/memory/rerank     { now?, halfLifeDays?, maxCore? }
GET  /api/plugins/fish-extra/soul/stats
POST /api/plugins/fish-extra/soul/list         { limit?, minImportance? }
POST /api/plugins/fish-extra/soul/tag          { id, feeling?, meaning? }
POST /api/plugins/fish-extra/soul/rerank       { now?, halfLifeDays?, maxCore? }
GET  /api/plugins/fish-extra/config
POST /api/plugins/fish-extra/config            { style?, sidebar?, proactive?, ranking? }
GET  /api/plugins/fish-extra/state?channelId=
```

插件自己的运行数据落 `%USERPROFILE%\.dsh\fish-extra\`（设了 `DSH_HOME` 就跟着它走），里面有 `config.json` + `state.json` + `memories.jsonl`，纯 JSON；记忆正文始终在 fish-soul 的 `soul.db` 里。

## 配置

没有 schemastery 配置表（DSH 只接受 standard-schema，强塞会加载失败），所有键都是"缺了就用默认值"：

```yaml
# profile 的 cordis.patch.yml 里按 id 覆盖即可
- id: fish-soul-extra
  config:
    style: normal          # cold | normal | clingy
    sidebar: true          # 关掉只影响侧栏入口，设置页照旧
    apiToken: ''           # 设了就要求 Authorization: Bearer <token>
    proactive:
      avgIntervalMinutes: 30
      mode: adaptive       # fixed | adaptive
      probability: 0.2
      sleep: [{ from: 23, to: 8 }]
    ffmpegPath: ''          # 手动指定 ffmpeg；留空就按 lib/ffmpeg.js 的顺序自动找
    ffmpegSearchRoots: []   # 额外要扫的目录（最多往下 3 层）
    ranking:
      halfLifeDays: 30      # 多久没碰过就掉一档
      maxCore: 24           # 上限，超了按分数降回 3
```

运行中改参数走 `POST /api/plugins/fish-extra/config` 或设置页，会写进 `config.json` 并立刻生效（不用重启）。


## 安装

```bash
dsh plugin --profile desktop add link:D:/path/to/dsh-fish-soul-extra
# 或将来发布到 npm 后：
dsh plugin --profile desktop add dsh-fish-soul-extra
```

装完重启 DSH。追问判定要真正接管 fish-soul 的追问链，还需要补丁：

```bash
git clone https://github.com/Sultsky/dsh-fish-soul-followup
cd dsh-fish-soul-followup
node apply.mjs --check     # 只看锚点命中，不写文件
node apply.mjs --apply     # 写入前自动备份，node --check 失败自动回滚
```

## 验证

```bash
npm test                                  # 单测 + 补丁行为 + 真机联调（DSH 没开时真机部分自动跳过断言）
FISH_LIVE=0 npm test                      # 只跑不依赖运行时的部分
FISH_BASE_URL=http://127.0.0.1:58585 npm test   # 端口探测失败时手动指定
```

三组用例：

| 文件 | 验什么 | 依赖 |
|---|---|---|
| `test/{judge,pacer,store,soul-db,api,kb,toolgate}.test.mjs` | 判定打分、节奏概率、存储、迁移/重排/打标签、HTTP 契约 | 无 |
| `test/patch-followup.test.mjs` | **直接对装好的 `dsh-fish-soul`** 跑追问链：挂链延迟落在 180~540s、群聊/主动开口不挂、主人回话取消、判"不追"就不发、第二次改收尾、到 `maxChain` 停、没装插件时退回原行为 | 需要补丁 |
| `test/live-conversation.test.mjs` | **拿真实聊天当证据**：通道在线、插件健康且 ffmpeg 可发现、每条用户消息都有回复、回复里不泄漏 `【收尾】`/客服尾巴、新会话用的是 `fish-chat` 预设、`soul.db` 已迁移出标签列、hook 日志、出站流水、工具调用 | 需要 DSH 在跑 |

`test/gateway-hook.test.mjs` 另外验证"装插件时高冷档位拦得住追问、换黏人档位就放行、没装插件时 fish-soul 照旧追问"。找不到 fish-soul 时这些文件自动跳过。

### ffmpeg 自动发现

B站/抖音抽帧要靠宿主的 `resolveFfmpeg()`，它只查环境变量 / `PATH` / winget / 剪映的 `<root>/<版本>/ffmpeg.exe`。剪映新版把二进制放在 `<root>/Apps/<版本>/ffmpeg.exe`（多一层 `Apps`），于是"机器上明明有 ffmpeg，抽帧还是失败"。

本插件在 `apply()` 里只读探测一遍（`lib/ffmpeg.js`），命中后写 `process.env.FFMPEG_PATH`，宿主下一次解析就能用：

```
配置 ffmpegPath → 环境变量 FFMPEG_PATH → PATH → winget → 剪映/CapCut（新旧两种布局）→ 配置 ffmpegSearchRoots 里的目录
```

命中结果出现在 `/health` 的 `ffmpeg` 字段；真机实测：剪映自带那份 2.2 秒抽出 37 KB 九宫格（`BV1BFCazyEUu`，登录态 cookie 直取 720p）。

`test/gateway-hook.test.mjs` 直接 import 装好的 `dsh-fish-soul/lib/gateway.js`，验证三件事：装插件时高冷档位拦得住追问、换黏人档位就放行、没装插件时 fish-soul 照旧追问（不会哑火）。找不到 fish-soul 时该文件自动跳过。

## 状态（诚实版）

| 项 | 状态 |
|---|---|
| 判定 / 节奏 / 分层记忆逻辑 | 已实现，单测 + 补丁行为 + 真机联调共 84 项（其中 2 项要求"宿主里已是新代码"，重启后转绿） |
| HTTP 层 + 设置页 + 侧栏可选 | 已实现，重启后可在 DSH 设置里看到 |
| 与 fish-soul 追问链的接线 | 已接（补丁调 `decideFollowUp`）；`test/patch-followup.test.mjs` 7/7 通过，覆盖挂链/取消/判不追/第二次收尾/maxChain/未装插件退化 |
| ffmpeg 自动发现（B站/抖音抽帧） | 已实现，剪映新版 `Apps/<版本>` 布局也认得；真机抽出 37 KB 九宫格 |
| 改 `soul.db` 的重排/打标签（`autoTag`） | 已实现：先用宿主记的 `emotion`/`kind`，再看正文里的词；只补空列不覆盖手写；`base_importance` 对扩展之后新建的行也会补齐 |
| 工具门控（`fish_tools` + `when` 按需放行） | 已实现；需要配合 `tools.extraAllow` 放行名字 |
| 知识库 RAG（`kb_search`） | 已实现，索引/检索/加载有测试；向量部分需配 `kb.embedding` |
| 让 fish-soul 的 `recall` 把 feeling/meaning 念进上下文 | **未做**。上游 `soul-memory.js` 的提示词拼装不在本插件作用域内；目前标签只落在库里、管理页可读 |
| 与 fish-soul 原生主动 tick（`life.js`）合并 | **未做**。本插件的 `planNextWake` 目前要外部调用，还没接管 `life.js` 的 15 分钟 tick |
| 运行时注册轻预设（不靠补丁改 `chatPreset`） | **未做**。`agentPresets.register(definition)` 可用，但要先把入口模块的解析路径验证清楚 |

## 工具门控（fish_tools）

要解决的是"聊天会话里塞了一整套用不上的工具描述"。做法不是删工具，而是让工具描述**按需出现**：

- `fish_tools` 常驻，只有一句话描述，用来开关其它工具组；
- 其它工具（比如知识库 `kb_search`）用 DSH 的 `register(def, { when })` 注册——`when` 在每个拟步前求值，返回 false 时**既不出现在声明里，也调不到**，等于零字符成本；
- 三种触发：她（或你）让她 `fish_tools enable kb`；收到"资料里/知识库里"这类关键词自动放行一组；这一轮结束自动收回（人工开的不收回）。

**为什么只用 `restrict` 不够**：DSH 文档写明 `ctx.tools.restrict()` 只遮全局工具，预设挂进 agent 作用域的工具「remain visible」。所以"整套编码工具"这层必须靠预设置换（见下），`restrict`/`when` 只能管全局层。两者组合才是完整的：
1. **预设置换**（补丁的 `tools.chatPreset`，把 `claude-code` 换成只含人格/联网/压缩的轻预设）；
2. **门控**（本插件，管额外的工具组）。

放行清单是 fish-soul 自己的 `tools.extraAllow`，只在主人私聊生效，所以群聊里不会冒出这些工具。

## 知识库（可选 RAG）

给鱼一个自己的资料库：把一堆 md/txt 放进一个目录，建索引后她能按关键词 + 向量检索。

- 索引就是 `kb-index.json` 一个文件，不装数据库、不起服务；
- 中文按二元切词 + BM25，配了 embedding 再叠一层向量相似度（没配也能跑，只是差一点）；
- 默认**关着**，`fish_tools enable kb` 或命中关键词才把 `kb_search` 挂进上下文；
- embedding 复用 fish-soul 那套 OpenAI 形状的接口（`kb.embedding.baseURL/model/apiKey`），本地 `bge-small-zh` 或任何兼容服务都行。

## 许可

MIT

