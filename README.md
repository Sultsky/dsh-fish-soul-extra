# dsh-fish-soul-extra

给 [`dsh-fish-soul`](https://www.npmjs.com/package/dsh-fish-soul) 挂的三个**可拔插**外挂：

1. **追问判定** —— 不再"每条私聊回复后都追一句"，按人设和上下文决定要不要再开口；
2. **主动节奏** —— 用「50%~150% 随机间隔 + 概率门 + 自适应权重」取代固定 tick；
3. **分层记忆** —— 给 fish-soul 自己的 `soul.db` 加情绪标签、意义标签、重要度可降的重排。

设计前提：**本插件不含 fish-soul 的任何代码**。卸载后 fish-soul 退回原行为，调不到本插件时也不会报错。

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
npm test                     # 44 项：judge / pacer / store / soul-db / HTTP 集成 / 真机联调
curl http://127.0.0.1:61387/api/plugins/fish-extra/health   # 端口换成你 DSH 的实际端口
```

`test/gateway-hook.test.mjs` 直接 import 装好的 `dsh-fish-soul/lib/gateway.js`，验证三件事：装插件时高冷档位拦得住追问、换黏人档位就放行、没装插件时 fish-soul 照旧追问（不会哑火）。找不到 fish-soul 时该文件自动跳过。

## 状态（诚实版）

| 项 | 状态 |
|---|---|
| 判定 / 节奏 / 分层记忆逻辑 | 已实现，单测 + 集成测 44 项全过 |
| HTTP 层 + 设置页 + 侧栏可选 | 已实现，重启后可在 DSH 设置里看到 |
| 与 fish-soul 追问链的接线 | 已接（补丁调 `decideFollowUp`），真机联调 3/3 通过 |
| 改 `soul.db` 的重排/打标签 | 已实现，迁移幂等，锁定行不碰 |
| 让 fish-soul 的 `recall` 把 feeling/meaning 念进上下文 | **未做**。上游 `soul-memory.js` 的提示词拼装不在本插件作用域内 |
| 与 fish-soul 原生主动 tick（`life.js`）合并 | **未做**。本插件的 `planNextWake` 目前要外部调用，还没接管 `life.js` 的 15 分钟 tick |

## 许可

MIT
