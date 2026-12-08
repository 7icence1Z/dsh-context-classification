# dsh-context-classification · 分层上下文窗口

[English](README.md) | **中文**

超长的工具结果会被换成一张小索引卡。原文逐字写入磁盘，模型需要时再取回。

```
[cc-card r4213] pwsh output elided — 18,432 chars / 214 lines (turn 12, step 3)
Original stored verbatim outside the window. Read it: context_recall {"id": "r4213"} — or search it: {"id": "r4213", "mode": "grep", "pattern": "..."}
--- first 700 chars ---
…
--- last 300 chars ---
…
[cc-card r4213 end]
```

## 它做什么

超过 `thresholdChars`（4096 个码点）的文本结果被换成一张卡片，卡片保留开头 `headChars`（700）和结尾 `tailChars`（300）个字符。完整原文逐字存盘，`context_recall` 按需取回。

| 层 | 放什么 | 处理 |
|---|---|---|
| L1 用户意图 | 你输入的内容 | 不自动改写；显式调用 `context_supersede` 才留下墓碑 |
| L2 决策 | 压缩摘要、检查点 | 由 harness 管理，本插件只追加归档行 |
| L3 工具输出 | `tool/result` 文本 | 超过阈值变成索引卡 |
| L3b 调用参数 | 工具调用参数 | 不动 |
| 助手正文、推理 | 回复、reasoning 块 | 不动 |

最近 `keepRecentResults`（2）条结果保持原样，一个模型步最多改写 `maxCardsPerPass`（6）个节点。L3 占到窗口的 `l3BudgetShare`（40%）时，更早的小结果也会变成卡片。已经做成卡片的节点不会再被改写。压缩摘要里会多出一行，列出该轮归档的消息 id（`l1Anchors`，最多 `l1AnchorMaxIds` 个），摘要因此仍能指回原文。

`context_supersede` 记录后一条消息覆盖前一条。消息的位置和顺序不变，只有正文变成墓碑：

```
[cc-card u12 · superseded] user message superseded by u31
now in force: "改为不要动 src/，只改测试"
original 412 chars stored verbatim: context_recall {"id": "u12"}
```

在 120 个真实会话、735 轮、487 次压缩上测量：

| 层 | 占窗口 |
|---|---|
| 工具结果 | **43.8%** |
| 工具调用参数 | 27.3% |
| 用户消息 | 14.9% |
| 系统提示 | 8.5% |
| 压缩摘要 | 3.6% |
| 助手正文 | 2.0% |

接近一半的窗口是工具原始输出。线性压缩大约按 6:1 的比例烧掉细节：压缩之后模型记得跑过测试，但不记得失败在哪一行。

## 安装

```
dsh plugin add github:7icence1Z/dsh-context-classification
```

插件管理里填仓库地址或本地目录：`https://github.com/7icence1Z/dsh-context-classification`。

手动安装：把包加进 profile 的 `package.json` 和 `dsh.profile.bundles`，在 profile 目录执行 `pnpm install`，重启 DSH。

## 工具

- `context_recall` — `{"id": "r4213"}` 返回原文；超过 `recallBudgetChars` 时返回头尾两段并提示分页。`mode: "grep"` 配 `pattern` 只返回匹配行，`mode: "slice"` 配 `offset` 与 `limit` 翻页。
- `context_lanes` — 逐层报告窗口构成：节点数、字符数、估算 token 和占比，另附已存原文、墓碑，以及措辞像改主意的 L1 消息（只列出，不处理）。`{"html": true}` 会写出报告。
- `context_supersede` — 记录后一条消息覆盖前一条，可缩小到 `src/` 这样的范围（范围为空记为 `superseded`，非空记为 `narrowed`）。目标必须是已被回答过的用户或助手消息。
- `context_policy` — 读取运行时策略，或写入新值；同时返回 schema。

## 配置

```yaml
- id: context-classification
  config:
    enabled: true
    thresholdChars: 4096      # 文本结果超过这个字符数就做成卡片
    headChars: 700            # 卡片开头保留的字符数
    tailChars: 300            # 卡片结尾保留的字符数
    keepRecentResults: 2      # 最近几条结果不动
    maxCardsPerPass: 6        # 每个模型步最多改写几个节点
    maxCardsPerSession: 0     # 每个会话最多改写几个节点；0 表示不限
    hardLimitChars: 60000     # 超过这个长度一律做卡片，即使是最近的；0 表示关闭
    protectedTools: []        # 输出永不做卡片的工具名
    recallBudgetChars: 20000  # 单次 context_recall 最多返回的字符数
    storeDir: ''              # 默认 $DSH_HOME/storages/context-classification/originals
    minSavingsChars: 800      # 省不下这么多字符就跳过这次改写
    l3BudgetShare: 40         # L3 允许占用的窗口比例（%）；超过时更早的小结果
                              # 也会变成卡片；0 表示关闭这项改写
    minStubSavings: 200       # 预算改写至少要省下这么多字符
    l1Anchors: true           # 在压缩摘要里追加一行原文归档
    l1AnchorMaxIds: 12        # 这一行列出的 id 上限
```

写在 profile 的 `cordis.patch.yml` 里；后层覆盖前层，同一行的 `config` 整体替换。未知键在启用时直接报错。

store 根目录下的 `policy.json` 可以不改 profile 就覆盖这些值。`context_policy` 读写它，只有你写进去的键生效，其余仍用上面的默认值。

## 磁盘上的文件

`<storeDir>/<sessionId>/<id>.json` 存一份逐字原文。`<storeDir>/policy.json` 存策略覆盖，`<storeDir>/<sessionId>/report.html` 是 `context_lanes {"html": true}` 写出的分层报告。

## 限制

- 改写节点会让其后前缀缓存失效。改写按步批量、幂等，一个节点最多失效一次。
- `context_lanes` 的 token 数是估算值，不是分词器的输出。
- `context_recall` 单次最多返回 `recallBudgetChars` 个字符；原文很大时调高这个值。
- 存下的原文不会自动清理，按需删除目录或按 mtime 清理。

## 开发

`pnpm test` 跑 58 个测试。纯 ESM，没有构建步骤，没有运行时依赖。Node 20 及以上。

设计说明见 [docs/DETAIL.md](docs/DETAIL.md)。第 12 节讲同一层内的变化：指令如何被放宽或收回，“以最靠后的为准”为什么是模型行为而不是窗口结构，以及 superseded / narrowed 墓碑和作用域规则。

## 许可

MIT
