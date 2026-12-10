# 设计说明

本文记录实现里的取舍，以及一些看起来该做、但被有意没做的事。

## 1. 问题重述

DSH 的会话是一条扁平的追加日志，外加一个可变的 surface。对模型来说，一条 `tool/result` 和一条用户消息只差 `role` 字段；对窗口预算来说，两者的差距接近 100 倍。观测到的构成（120 个会话 / 735 轮 / 487 次压缩）：

- 工具结果 43.8%，工具调用参数 27.3%，用户 14.9%，系统 8.5%，摘要 3.6%，助手正文 2.0%
- 每次请求另有 17k–26k token 的固定工具 schema 开销
- reasoning 不回传给模型（回归系数约 0.10–0.15），压缩它没有收益

现有压缩是线性摘要：把最老的一段对话交给模型重写成摘要，比例约 6:1，哪些信息被保留无法控制。用户约束、失败的确切行号、文件路径往往最先消失，因为它们看上去不重要。

本插件的做法是分类而不是摘要：可以移出窗口的内容移出去，并留在磁盘上；用户意图、决策和结论保持原样。

## 2. 为什么只做 L3

| 层 | 是否改写 | 原因 |
|---|---|---|
| L1 用户意图 | 否 | 改写用户消息等于替用户改需求 |
| L2 决策（摘要、检查点） | 否 | 由 harness 生成和拥有，插件保留原生检查点 |
| L3 工具输出 | 是 | 占比最大，且原文可复现 |
| L3b 调用参数 | 否 | 体量小，是重建"模型当时做了什么"的依据 |
| 助手正文、reasoning | 否 | 属于结论 |

选 L3 有两个理由：它占了窗口的最大一块；即使判断出错，代价也只是多一次取回，而不是改变会话的含义。

## 3. 改写契约

一次改写替换的是 surface 里某个 `tool/result` 事件的数据，不是事件本身。事件 id、顺序、role 和 source 保持原值，所以日志仍能加载，前缀仍是同一段对话。

顺序上先写盘、再改写：原文落盘成功才替换数据，写盘失败就保留完整原文。

改写必须幂等：已经带卡片标记的节点不会被再次改写，因此同一节点反复经过预算处理也只产生一张卡片。改写按模型步骤批量执行，单步数量受 `maxCardsPerPass` 限制。

`cards.thresholdChars` 比较的是单次工具结果文本的 Unicode 字符数，不是 token 数、助手回复长度或会话总长度。工具流式输出完成后，插件在下一次模型请求前检查当前 surface；不是每收到一个 token 就建卡。改写只影响发给模型的上下文，聊天界面已经显示的工具原文保持不变。

## 4. 卡片格式

卡片由五部分组成：

```
[cc-card <id>] <工具名> output elided — N chars / M lines (turn T, step S)
Original stored verbatim outside the window. Read it: context_recall {...}
--- first <headChars> chars ---
…
--- last <tailChars> chars ---
…
facts: …
[cc-card <id> end]
```

`facts:` 一行给出后续步骤最常用的信息：退出状态、错误类型、测试计数、路径、耗时。

`cards.maxChars` 只限制头尾片段的字符总量，不是完整卡片长度；标题、召回提示和 `facts:` 另占空间。`CARD_OVERHEAD_CHARS` 为这些文字预留 420 字符。安装配置校验仍拒绝 `headChars + tailChars + 开销 >= thresholdChars` 的组合。

运行时策略可以降低阈值。普通超阈值分支会按原头尾比例缩短片段，为元信息和最低节省量留出空间。最低节省量取 `min(minSavingsChars, max(1, floor(thresholdChars × 20%)))`：默认 `minSavingsChars` 为 800，阈值 1000 时这一要求降为 200。片段不会超过配置上限，生成后仍检查真实卡片长度和节省量；达不到要求就保留原文。硬上限分支与预算分支各自保留原有节省规则。

## 5. 保留最近结果

`keepRecentResults` 默认为 2。工具调用之后的一两步里，模型通常还要回看最近的结果；此时换成卡片只会多一次 `context_recall`。超过 `hardLimitChars`（默认 60000）的结果不受最近结果保护，但仍要通过工具保护和节省量检查。

超过长度阈值只是具备建卡条件。保护工具的输出仍保留原文，单步与会话数量限制也可能使本次改写跳过；预算分支还会检查前缀缓存成本，见第 7 节。因此调低阈值不表示每条超阈值输出都会立即变成卡片。

## 6. 存储

原文按 `<storeDir>/<sessionId>/<id>.json` 存放，一个节点一个文件，内容逐字保存。写入使用临时文件加改名，避免半截文件。

`storeDir` 默认为 `$DSH_HOME/storages/context-classification/originals`。store 根目录下的 `policy.json` 保存策略覆盖，`<sessionId>/report.html` 由 `context_lanes {"html": true}` 写出。

V1 不自动清理原文：删除原文就等于删除证据，这是一件应该由使用者决定的事。

### 6.1 运行时策略与设置

`policy.json` 只记录显式覆盖。运行时先读取安装配置，再应用这些键；未保存的键继承安装默认值，不能让策略 schema 的默认值覆盖它们。重置一个键会删除覆盖，恢复安装配置中的值。保存的片段上限可以大于安装默认值，显式空数组也可清空保护工具列表。

设置页通过独立的 Remote API `contextClassificationSettings.read()` / `update(patch)` 读写，返回实际有效值、安装默认值和显式键。设置不需要打开会话，也不执行 `/cc` 或追加对话回执；手动输入 `/cc` 仍可查看报告或修改策略。首次读取完成前显示加载状态，刷新期间保留已读值；保存要等重新读取成功才结束。

### 6.2 胶囊的统计来源

胶囊通过同一 Remote 服务的 `status(sessionId)` 查询已加载的真实 Session，由宿主测量当前模型 surface。聊天界面保留原始工具结果，不能从聊天原文推断模型上下文里有多少卡片。会话不存在或尚未加载时返回明确错误，不能用 0 冒充读取结果。

卡片总数取 `cardNodes`；索引明细来自存储 ledger，最多返回 60 条。当前 surface 的卡片数、列表条数和历史已存原文数是不同口径，不能互相替代。胶囊区分加载、读取失败和确实没有卡片，切换会话后丢弃旧请求的迟到结果；打开弹层和手动刷新会重新读取，聊天更新只用于触发统计刷新。

这些接口包含宿主和客户端两部分。更新代码后需重新加载插件或重启 DSH，并刷新页面，让两端使用匹配的接口；刷新页面本身不会替换宿主进程已加载的代码。

## 7. 代价：前缀缓存

改写节点会让该点之后的前缀缓存失效，这是本插件唯一无法避免的代价。

三个措施限制这项代价：按模型步骤批量改写；改写幂等，每个节点最多失效一次；改写前后检查节省量。普通超阈值分支的最低节省量会随阈值缩小，见第 4 节。

预算分支还通过 `lanes.cacheAware` 和 `lanes.cacheFactor` 判断是否值得替换较早的工具输出：启用缓存检查后，只有节省量乘以该倍数足以覆盖失效后缀时才改写，倍数越大越宽松。这项检查不替代最近结果和保护工具规则。

## 8. recall 的预算

一次 `context_recall` 最多返回 `recallBudgetChars`（默认 20000）个字符。原文更大时，用 `mode: "grep"` 取匹配行，或用 `mode: "slice"` 配 `offset`、`limit` 分段读取，两者都不需要整段载入。

## 9. 失败模式

| 情况 | 处理 |
|---|---|
| 配置键拼错 | 启用时抛错，不静默降级 |
| `session.append` 被 surface 拒绝 | 捕获并 `warn`，继续 `next()`，本轮保留完整原文 |
| 存储写失败（磁盘满、权限） | 先写盘再改写；写不了就不改写 |
| 卡片不比原文小 | 跳过该节点 |
| 会话被压缩后又引用旧卡片 | 原文事件仍在日志、文件仍在存储，`context_recall` 照常工作 |
| 在子代理里调用 | `exec.agent.session` 指向子会话，按子会话 id 存取 |

共同原则：任何一步失败时退回到"窗口里仍然是完整原文"，不会出现原文既不在窗口也不在磁盘的情况。

## 10. 没做的事

- 不用 schemastery 声明 `Config`：那会引入 `@deepseek-ai/*` 运行时依赖，而 profile 的 `node_modules` 里只有 `cosmokit` / `schemastery` 被提升，其余包的解析行为不确定。改用零依赖的手写校验，换取安装的确定性。
- 不改写 L1/L2，见第 2 节。
- 不做语义摘要：摘要需要调用模型，会让每一步变慢且不可预测；本插件的决策全部是确定性的字符计数。
- 不向 system prompt 注入段落：卡片自我描述加上工具 description 已经够用，不必为每次请求增加固定开销。
- 不自动清理存储，见第 6 节。

## 11. 后续方向

1. L5 错误日志层：错误结果只保留头尾和第一个异常栈帧（目前按普通 L3 处理）。
2. 卡片去重：同一工具连续失败 N 次时合并成一张"重复失败"卡片。
3. `context_lanes` 接入 harness 的 token meter，替换启发式估算。
4. 在 `protectedTools` 之外增加 `alwaysCardTools`，用于 `pwsh`、`bash`、`read` 这类输出本身可复现的工具。

## 12. 层内变化：顺序、覆盖、移出

V1 最初假定"层 = 一组同类消息"。真实会话里层内会变：用户先说"可以这样做"，几回合后说"不许这样做"。这一节把三个容易混在一起的问题分开说明，并记录 `context_supersede` 的实现（§12.4）。

### 12.1 位置

消息的位置和顺序始终不变。模型从上往下读，越靠后越新，所以"后一条覆盖前一条"在阅读顺序上成立。

### 12.2 覆盖

"以最靠后的为准"是模型的行为，不是窗口结构的性质。窗口不会因为两条指令冲突就自动丢弃前一条，所以覆盖关系必须显式写在窗口里：被覆盖的消息保留位置，正文换成墓碑，并指明现在生效的是哪一条。

### 12.3 移出

并非所有旧内容都能移出窗口。未被读到的指令如果先被换成卡片，等于在没有说明的情况下撤回了一条指令，这比省下的 token 重要得多。所以有一条规则：目标节点之后还没有助手消息或工具结果时，不做改写。这条规则与 `dsh-progress-union` 对用户改动的约束一致：用户的改动优先于模型自己的计划，不能被并进摘要。

### 12.4 实现

`context_supersede` 记录"后一条覆盖前一条"。墓碑形如：

```
[cc-card u12 · superseded] user message superseded by u31
now in force: "..."
original 412 chars stored verbatim: context_recall {"id": "u12"}
```

墓碑默认列出被覆盖消息的原文 id，模型需要时再取回。作用域取 `narrowed` 时只作废约定的那部分，其余内容仍然生效。默认行为只在你显式调用时发生，所以不改任何内容的会话与 V1 相同。

### 12.5 成本与边界

墓碑本身占窗口：一条被覆盖的长指令换成几行，通常仍然是净节省。若短期内反复改主意，也只会多几行记录，而不是多几次模型调用。

墓碑可见性是契约的一部分，不是装饰：看不见的覆盖关系，对模型来说等于没有发生。

## 13. 锚定副本不能冒充压缩检查点

上线后出现过一次比多花 token 严重得多的故障：会话打不开。

```
SessionFormatError: compaction checkpoint has no matching compaction/start
```

规则很短：`source.kind === 'compact-checkpoint'` 的 `user/message` 只能出现在自己的 `compaction/start → compaction/end` 窗口内。窗口外多出一条，后果不是丢一条消息，而是整份日志无法加载。

`src/anchors.js` 的锚定副本正好踩在这里：它在压缩结束后把检查点原文复制一份、尾部接上归档清单，复制时用了 `...found.event.data`，`source.kind` 一起被带了过去。于是每次压缩后的回合都可能留下一条窗口外的检查点。

后来把副本改为 `source.kind: 'user'` 虽然避开了格式校验，却会让检查点失去原生身份，并把整段摘要在日志中再写一遍。聊天投影不再识别它为检查点，后续也可能将副本当用户原文归档。副本在模型表面替换旧摘要，不会同时保留两份正文；官方压缩按表面范围选择输入，不按该身份标记划定边界，因此重复压缩不能单由身份丢失解释。

当前不再追加或替换 checkpoint：`anchorSummaries` 保留为兼容入口但不写事件，用户原文归档独立进行。归档存在性检查只检查文件是否存在，不重新读取原文。历史副本仍保留在日志中；没有合法的原始边界信息时，不在压缩窗口外伪造 checkpoint 或截断用户消息。

胶囊自动统计仅扫描模型表面，按会话合并重复请求；原文档案的手动报告使用有界元数据缓存。流式更新只标记刷新需求，不取消同一会话的有效响应。

教训：事件身份字段必须与其合法生命周期一致；改变身份不能替代保留压缩边界。

## 14. Trust boundaries

The plugin is trusted code that writes into three places it does not own: the
session log, the originals store, and the policy document. Each is bounded.

**Recall isolation.** A record is written under the producing session's
directory together with a `family` stamp. `OriginalStore.load` reads the local
directory first; it will only look at a foreign directory when the caller names
a family, and only accepts a record whose stamp matches. With
`sharing.scope: none` (the default) another session cannot read the record even
when it knows the id. The family read exists for subagents of one conversation,
not for one project reaching into another.

**Policy ownership.** `context_policy` is a model-facing tool, and a tool result
the model reads can tell it to call that tool. Writes are therefore refused
unless the document sets `tools.allowPolicyWrites`, and five keys stay
unwritable in every configuration: `l1.anchors` and `l1.anchorMaxIds` (they
decide whether user intent survives), `sharing.scope` (it decides whether
sessions are isolated), and `subagents.allowCards` / `subagents.allowRecall`
(they decide how far a child may reach). Sizes and budgets are separable from
guarantees, so those are the only keys an enabled model may tune.

**Same-speaker supersession.** `context_supersede` may tombstone an assistant
statement from a later user turn, but a user message requires a later *user*
message. Otherwise one injected assistant reply could tombstone "never push to
main" and the model would then read the tombstone where the constraint was.

**Bounded matching.** `grep` refuses a pattern above 200 characters and scans at
most 1,000,000 code points, reporting the remainder as unscanned. The pattern is
run with `new RegExp` in the main process; without these bounds a pathological
expression over one long line would stall the turn with no way to interrupt it
from inside the tool.

**Path hygiene.** Session ids and card ids are reduced to `[A-Za-z0-9._-]`, capped
at 120 characters, before becoming a path segment; records are re-validated as
JSON on read, so a truncated or foreign file degrades to "not found" instead of
an error mid-turn.

**Inert report.** `report.html` embeds no script, font, or remote URL, and
escapes every message-derived value. It is a file to open, not a page to run.

**What is deliberately not bounded.** Originals are never deleted by the plugin,
and `report.html` is only written when a tool asks for it. Disk use therefore
tracks everything tools printed; pruning is the operator's call (`prune(maxAgeMs)`)
rather than a background job that could erase evidence the model still cites.

## 15. Coexistence with `dsh-context`

`dsh-context` (0.92.0) registers no tools, no host commands, and writes no
session events; it contributes three projections, one client input trigger
(`/context`), and its own slots. Verified surface by surface, nothing collides:
different tools, different command name (`/cc`), disjoint slot ids, disjoint
projection keys, separate storage directories, and separate config namespaces.
Its trigger answers `decline` for any input other than `context`, so `/cc`
reaches the command registry. Its dashboard shows our tools as unattributed
because its tool-to-package table is static — cosmetic only.

Both plugins can rewrite nothing of each other's data: ours only replaces
`tool/result` message content in the log, theirs only reads materialized state.