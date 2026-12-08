# dsh-context-classification · 分层上下文窗口

[English](README.md) | **中文**

为 DeepSeek Harness 增加一种它原本没有的东西：**类型化的上下文分层**。超长的工具输出不会再把窗口挤满，也不会被摘要抹掉——它被换成一张小索引卡，原文逐字存盘，需要时原样取回。

```
[cc-card r4213] pwsh output elided — 18,432 chars / 214 lines (turn 12, step 3)
Original stored verbatim outside the window. Read it: context_recall {"id": "r4213"} — or search it: {"id": "r4213", "mode": "grep", "pattern": "..."}
--- first 700 chars ---
…
--- last 300 chars ---
…
[cc-card r4213 end]
```

## 为什么需要它

在 120 个真实会话、735 轮、487 次压缩的样本上测量 DSH 的窗口构成：

| 层 | 占比 |
|---|---|
| 工具结果 | **43.8%** |
| 工具调用参数 | 27.3% |
| 用户消息 | 14.9% |
| 系统提示 | 8.5% |
| 压缩摘要 | 3.6% |
| 助手正文 | 2.0% |

接近一半的窗口被工具原始输出占着，而线性压缩摘要平均 **6:1** 地把细节烧掉：压缩后模型记得“跑过测试”，却不记得失败在哪一行。本插件把这两件事拆开——**移出窗口**不等于**丢弃**。

## 分层策略

| 层 | 内容 | 策略 |
|---|---|---|
| L1 用户意图 | 你输入的话 | 永不被插件改写；只有你改主意时，可由模型显式记一条墓碑 |
| L2 决策/摘要 | 压缩摘要、检查点 | 本插件不改写（harness 所有） |
| L3 工具输出 | `tool/result` 文本 | 超阈值 → 索引卡 |
| L3b 调用参数 | 工具调用参数 | 不动 |
| 助手正文 | 回复 | 不动 |
| 推理 | reasoning | 不动 |

L1 的墓碑长这样（顺序不动，位置不动）：

```
[cc-card u12 · superseded] user message superseded by u31
now in force: "改为不要动 src/，只改测试"
original 412 chars stored verbatim: context_recall {"id": "u12"}
```

作用域非空时只能记成 `narrowed`（`still in force: …` + `scope: …`），因为“测试文件可以改”被“只改测试”收窄之后，其余部分**仍然生效**——把它当推翻处理会删掉一半还有效的授权。

## 安装

需要 DSH ≥ 0.1.7（Cordis 插件运行时）。

**方式一：插件管理**（推荐）——打开插件管理，安装里填入本仓库地址或本地目录：

```
https://github.com/7icence1Z/dsh-context-classification
```

**方式二：手工**——在 profile 的 `package.json` 里加依赖并登记 bundle，然后在 profile 目录执行 `pnpm install`，重启 DSH：

```json
{
  "dependencies": { "dsh-context-classification": "link:D:/dsh-context-classification" },
  "dsh": { "profile": { "bundles": [ "…", "dsh-context-classification" ] } }
}
```

插件是纯 ESM，无构建步骤、无 `@deepseek-ai/*` 运行时依赖。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖（后层覆盖前层，且列表项的 `config` 是整体替换）：

```yaml
- id: context-classification
  config:
    thresholdChars: 4096      # 超过这个字符数的工具结果才打卡片
    headChars: 700            # 卡片保留的开头字符
    tailChars: 300            # 卡片保留的结尾字符
    keepRecentResults: 2      # 最近 N 条结果保持原样（模型刚看过）
    maxCardsPerPass: 6        # 每个模型步最多改写几条
    hardLimitChars: 60000     # 超过则无视“最近”立刻改写；0 关闭
    protectedTools: []        # 这些工具的输出永不改写
    recallBudgetChars: 20000  # 单次 context_recall 返回上限
    storeDir: ''              # 默认 $DSH_HOME/storages/context-classification
    minSavingsChars: 800      # 省不出这么多字符就不改写
    l3BudgetShare: 40         # L3 占全窗比例上限(%)，超了就把最旧的小结果也变成卡片；0 关闭
    minStubSavings: 200       # 预算改写至少要省出这么多字符
    l1Anchors: true           # 压缩摘要尾部挂一行“原文存档”指引
    l1AnchorMaxIds: 12        # 这一行最多列几个 id
    enabled: true
```

未知配置键会**在启用时直接报错**，而不是被静默忽略。

## 三个工具

- `context_recall` —— 取回原文。`{"id": "r4213"}` 取全文（超过预算时返回头尾并提示分页）；`{"id": "r4213", "mode": "grep", "pattern": "Error|FAIL"}` 只取命中行；`mode: "slice"` 配 `offset`/`limit` 精确翻页。
- `context_lanes` —— 报告当前窗口的真实构成：每层的节点数、字符数、估算 token、占比，以及已存原文条数、墓碑数，和**疑似改主意的 L1 消息列表**（只列不判）。用来判断到底是工具输出还是历史在吃窗口。
- `context_supersede` —— 记录“后一句推翻了前一句”。`{"id": "u12", "by": "u31"}` 把 u12 换成一行墓碑；`{"id": "u12", "by": "u31", "scope": "改 src/"}` 记成**收窄**而不是推翻。

## 安全性

- 改写受 `dsh-session` 硬校验：`tool/result` **只能动 `message.content`**，必须精确覆盖一个当前节点，其余字段（消息 id、`toolCallId`、`isError`、工具私有 `meta`、错误对象）逐字段 deep-equal 保持原样。插件在测试里复刻了这条校验，越界即失败。
- 只自动改写 `tool/result`。用户、系统、助手、摘要一律不碰，工具调用/结果配对也不动；L1 墓碑只在模型显式调用 `context_supersede` 时发生，且只换 `content`。
- 墓碑永远不会藏掉**还没被答复过**的指令：目标必须在它之后有助手消息或工具结果，否则拒绝——刚说完的话可能模型还没读到。
- `source.kind` 不是 `user` 的 `user/message`（运行时上下文、时间注入、技能目录、压缩检查点等）一律拒绝：那些是 harness 所有的。
- 日志是 append-only：原文事件仍在会话日志里，卡片的 `sourceEventSeqs` 指回原 seq。
- 原文落在 `$DSH_HOME/storages/context-classification/originals/<sessionId>/r<seq>.json`（L3）或 `u<seq>.json`（L1 墓碑），写入用临时文件 + rename 原子落盘；同 id 已存在则不覆盖，原文不可被墓碑覆盖。
- 单次改写失败绝不影响这一轮：捕获、记 `warn`、继续 `next()`。

## 代价与取舍

- **前缀缓存**：改动最老的卡片节点会让该节点之后的 KV 前缀失效。因此每个模型步**批量**改写（`maxCardsPerPass`）而不是零散改动，且只改超出阈值的旧节点。
- 卡片本身占位：约 `headChars + tailChars + 420` 字符。默认 4096 阈值下压缩比约 6–10:1。
- `keepRecentResults` 默认 2：绝不把模型刚执行的这一步结果立刻抽走。
- **墓碑可能比原文贵**：一句两字的话被换成 150 字符的墓碑是净亏（`saved` 为负，`grew: true`，工具会明说）。这个开销买的是正确性——让模型别再执行一条已被推翻的指令——不是省窗口。短句频繁翻转的会话里，值得让它只记 link 不落墓碑。
- 原文不自动清理。要回收空间就删该目录（或按 mtime 自行清理）。

## 开发

```bash
node --test test/*.test.mjs
```

33 个测试覆盖：配置校验、码点安全切片、卡片格式、原子存储与跨会话查找、改写契约（幂等、保留富媒体/错误/meta、上限、白名单）、recall 的三种模式与预算、插件注册与瀑布钩子行为、L1 墓碑（位置不变、原文可取回、superseded/narrowed 由作用域决定、未答复的指令拒绝改写、重复调用幂等、更晚的消息可升级链接、富媒体保留）。

设计说明见 [docs/DETAIL.md](docs/DETAIL.md)，其中第 12 节讨论**层内变化**：同一层里用户的说法会变（先说可以、后说不许），为什么“以最靠后的为准”是模型行为而不是窗口结构，以及墓碑（superseded / narrowed）与作用域的规则。

## 许可

MIT
