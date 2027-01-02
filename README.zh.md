# dsh-context-classification · 带类型的上下文通道

![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white) [![许可证：MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) | **中文**

为 DeepSeek Harness 提供带类型的上下文通道、工具输出的可逆压缩和原位恢复。插件优先从长日志中摘录错误与当前任务相关的内容，并将每份原文归档到本地。你可以校验归档、按需召回原文，或在来源可用时将卡片原位展开。

重要性判断在本地完成，无需额外调用模型。面板展示上下文占用和各类卡片数量。受保护的项目规则按原文投递，并受明确的保护预算约束。

## 功能

每次模型请求前，符合条件且超过 `thresholdChars`（默认 2048 个 Unicode 码点）的工具结果会替换为索引卡。默认摘录开头 700 和结尾 300 个字符。长日志中间出现错误或与当前任务匹配的内容时，自适应卡片会将部分摘录额度留给关键位置。

| 层 | 存放内容 | 处理方式 |
|---|---|---|
| L1 用户意图 | 你输入的内容 | 不自动改写；只有显式调用 `context_supersede` 才留下墓碑 |
| L2 决策 | 压缩摘要、检查点 | 由 harness 管理，本插件保留原生检查点 |
| L3 工具输出 | `tool/result` 文本 | 超过阈值后变成索引卡 |
| L3b 调用参数 | 工具调用参数 | 不改动 |
| P 项目规则 | `AGENTS.md`、`AGENTS.local.md`、显式附加文件 | 逐字进入必须投递的上下文；不做卡片 |
| 助手正文、reasoning | 回复与 reasoning 块 | 不改动 |

常规处理默认保护最近 1 条结果，每轮最多改写 16 条。单条硬上限和紧急压缩可以覆盖最近结果保护。卡片可保留退出状态、错误类型、测试计数、路径和耗时。

### 自适应卡片

`cards.adaptive` 默认开启。插件在本地识别错误、测试结果，以及用户最近一条消息提到的文件名、标识符和引号内的词，优先保留这些证据。同批完全重复的输出各自保留召回编号。统计面板显示证据卡、标准卡、精简卡和索引卡的数量。

`cards.budgetShare` 默认将工具卡片占可见文字的 15% 设为软目标。超出时，旧标准卡可以再次精简一次，优先保留证据、最近结果和刚召回的材料。原文仍可按原编号取回。设为 `0` 可单独关闭二次精简。关闭自适应卡片后，新结果沿用原来的尺寸策略。

例如，构建日志中间出现 `ERROR: validation failed` 时，证据卡可以保留紧随其后的调用位置。需要查看更多内容时，将卡片编号填入 `context_recall {"id":"r42"}` 即可召回原文。设置页的 `cards.adaptive` 和 `cards.budgetShare` 分别对应安装配置中的 `adaptiveCards` 和 `cardBudgetShare`。

### 校验与原位恢复

在生成卡片的会话中执行以下命令，将 r42 换成卡片的 ID。

| 命令 | 用途 |
|---|---|
| `/cc verify r42` | 检查本地归档，只显示校验状态和字符数，不显示正文。 |
| `/cc restore r42` | 核对来源、工具调用、正文和容量后，在卡片原位置展开工具结果。 |

模型也可以通过 `context_recall {"id":"r42","mode":"verify"}` 检查归档。只有手动恢复命令会原位展开卡片。展开会增加输入量，插件会让原文保留到下一次助手回复，之后重新应用普通建卡规则。DSH 自身仍可能对会话进行压缩。

新归档保存 SHA-256 校验值，用于检测损坏。旧归档标记为 legacy，仍可召回。无论新旧，原位恢复都会校验归档文字与会话原始事件的一致性。卡片缺失、归档损坏或容量不足时，命令保留当前上下文。对于太长但可读的原文，可用 context_recall 的 slice 模式分页查看。可恢复范围限于来源仍在的工具结果；仅凭摘要无法重建整个会话。

### 模拟日志回放

回归测试用相同的 60 条工具结果分别运行两种策略，其中一条日志的中间有一处报错。两种策略都能逐字取回全部 60 条原文，自适应卡片还会让出错行号直接留在上下文中。

| 指标 | 原尺寸策略 | 自适应卡片 |
|---|---:|---:|
| 可见工具卡片字符数 | 76,084 | 7,319 |
| 可见上下文估算 Token 总数 | 22,878 | 3,761 |
| 能否直接看到 `parser.js:724` | 否 | 是 |

在仓库根目录运行 `node --test test/adaptive.test.mjs` 可复现这组结果。样例中重复的日志行较多，实际节省量取决于工具类型和需要保留的诊断信息。

### 历史会话统计

在 120 个真实会话、735 轮、487 次压缩上测量：

| 层 | 占窗口 |
|---|---|
| 工具结果 | **43.8%** |
| 工具调用参数 | 27.3% |
| 用户消息 | 14.9% |
| 系统提示 | 8.5% |
| 压缩摘要 | 3.6% |
| 助手正文 | 2.0% |

这张表展示历史会话中各类内容的占比。自适应卡片的效果由上面的模拟回放单独衡量。

### 指令变更

`context_supersede` 记录后一条消息对前一条的覆盖关系。原消息保留在原有位置，正文替换为指向新指令和归档原文的索引。

## 截图

<details>
<summary>设置页与上下文面板</summary>

<table>
<tr>
<td align="center" valign="top" width="540">
<img src="assets/screenshots/context-settings.png" width="540" alt="插件设置页：卡片上限、上下文预算、原文保留工具、子代理与共享选项" />
<br />
<sub>设置页：卡片上限、预算与原文保留。</sub>
</td>
<td align="center" valign="top" width="260">
<img src="assets/screenshots/context-panel.png" width="260" alt="上下文面板：按层显示窗口构成、字符与估算 token、当前索引卡列表" />
<br />
<sub>面板：分层构成与当前卡片。</sub>
</td>
</tr>
</table>

</details>

## 受保护的项目规则

从项目根到当前工作目录的每一层都会读取 AGENTS.md 与 AGENTS.local.md；某层没有 AGENTS.md 时使用 CLAUDE.md，CLAUDE.local.md 同理。protected.files 可再补充项目内的文件。保护默认开启（protectedContextEnabled: false 关闭）。

当前正文注册为必须投递的运行时上下文（`systemPrompt.context()`），由宿主物化为持久的 user-role 快照，压缩后重建。这是在现有插件内增加认知中间件能力（插件名与版本不变），用 DSH 的 required runtime context 投递项目规则。文件只通过 agent 自己的文件系统提供方（`ctx.fs`）读取，不回退到宿主路径。

- **不截断。** `protected.maxBytes`（默认 262144 字节，可调到 4 MiB）是合计上限；超出时阻止本次请求，而不是缩短规则。
- **按摘要跟踪。** 每次请求重新读取：编辑在下次请求生效，删除文件或切换 `cwd` 则撤回。
- **只认项目范围。** 只接管项目文件与显式附加文件；用户级与全局原生规则完全由原生机制管理，与 native 的重叠只作诊断，除非 native 副本逐字相同。

## 安装

插件 **0.1.2** 已在 DSH **0.4.1-alpha.1** 和 **0.4.0-rc.2** 上通过测试。[下载预构建安装包](https://github.com/7icence1Z/dsh-context-classification/releases/download/v0.1.2/dsh-context-classification-0.1.2.tgz)。

```
dsh plugin add github:7icence1Z/dsh-context-classification
```

插件管理器支持仓库地址 `https://github.com/7icence1Z/dsh-context-classification` 或本地目录。

手动安装：将包加入 profile 的 `package.json` 和 `dsh.profile.bundles`，在 profile 目录执行 `pnpm install`，然后重启 DSH。更新后需重新加载插件或重启 DSH，并刷新 GUI。受保护上下文的注册发生在插件加载时，因此首次升级后需要这一次重载或重启才会生效。

## 设置与统计

设置页通过独立的后台接口读写配置；打开、刷新、保存和重置均不会向对话追加命令，也不需要打开会话。控件跟随 DSH 的深色、浅色主题。保存值覆盖安装默认值，重置恢复安装配置；变更在后续请求和工具调用中生效。页面同时提供"受保护上下文"分组：逐字保留、字节上限与附加文件。

输入栏胶囊统计真实的模型上下文，直接显示最多 60 条当前卡片明细，不读取原文档案。另有一个只读的"受保护上下文"分区，报告规则文件状态、保护内容占用与摘要，不携带规则正文。流式变化合并到单个在途请求，常规刷新间隔至少一秒；加载中和读取失败不会显示为零卡片。`/cc` 仍用于手动查询完整档案报告。

阈值按每次完整工具结果的 Unicode 码点数计算，不按流式分块或 token 数计算。最近结果和保护工具规则继续生效；短结果使用自适应片段与节省量检查，预算改写另行考虑前缀缓存成本。聊天界面继续显示原始工具输出。完整规则见设计说明。

## 工具

- `context_recall` — 按编号读取或检查归档。`full` 默认在预算内读取原文，`grep` 配 `pattern` 查找匹配行，`slice` 配 `offset` 和 `limit` 分页读取，`verify` 仅检查归档状态。手动原位展开请用 `/cc restore r42`。
- `context_lanes` — 按层列出窗口构成：节点数、字符数、估算 token 与占比，以及已存原文、墓碑，还有措辞显示意图变化的 L1 消息（只列出，不处理）。`{"html": true}` 会把报告写入磁盘。结果里也包含项目规则的元数据。
- `context_supersede` — 记录后一条消息覆盖已经被回答过的前一条。
- `context_policy` — 读写运行时策略，同时返回 schema。

## 配置

一份有代表性的配置：

```yaml
- id: context-classification
  config:
    enabled: true
    thresholdChars: 2048      # 文本结果超过这个字符数就做成卡片
    adaptiveCards: true       # 本地判断重要性并提取关键证据
    cardBudgetShare: 15       # 工具卡片占比软目标，0 关闭二次精简
    headChars: 700            # 卡片开头保留的字符数
    tailChars: 300            # 卡片结尾保留的字符数
    keepRecentResults: 1      # 最近几条结果不动
    maxCardsPerPass: 16       # 每轮常规处理的改写上限
    maxCardsPerSession: 0     # 当前上下文的卡片上限；0 表示不限
    hardLimitChars: 60000     # 超过此长度不受最近结果保护；0 关闭
    protectedTools: []        # 这些工具的输出永不做卡片
    protectedContextEnabled: true    # 逐字保留项目规则文件
    protectedMaxBytes: 262144        # 合计字节上限；超出时阻止请求
    protectedFiles: []               # 项目内的附加规则文件
    recallBudgetChars: 20000  # 单次 context_recall 返回的最大字符数
    storeDir: ''              # 默认 $DSH_HOME/storages/context-classification/originals
    minSavingsChars: 800      # 最低节省量；低阈值时自适应降低
    l3BudgetShare: 40         # L3 可占的窗口比例；超出后较早的小结果也做卡片；0 关闭
    minStubSavings: 200       # 按预算改写至少要节省这么多字符
    l1Anchors: true           # 归档用户消息，供逐字调回
    l1AnchorMaxIds: 12        # 这一行列出的 id 上限
```

写在 profile 的 `cordis.patch.yml` 里；后层覆盖前层，同一行的 `config` 整体替换。未知键在启用时直接报错。

设置页和 `context_policy` 将显式覆盖写入 `<storeDir>/policy.json`。未设置的键保留安装值，重置会移除对应覆盖。

## 磁盘上的文件

`<storeDir>/<sessionId>/<id>.json` 存一份逐字原文。`<storeDir>/policy.json` 存策略覆盖，`<storeDir>/<sessionId>/report.html` 是 `context_lanes {"html": true}` 写出的分层报告。

## 安全与信任边界

插件对文件、会话日志和模型控制都设有清晰边界：

- **一个会话一个索引。** 原文按产生它的会话目录存放。跨会话读取默认返回空；只有当策略设置 `sharing.scope: family` **且**该记录写入时带了同一个家族键，才允许读到。猜到一个 id 也拉不到另一个项目的命令输出。
- **策略属于人。** `context_policy` 可以随便读，但写入要 `tools.allowPolicyWrites` 显式打开。弱化保证的键——`l1.anchors`、`l1.anchorMaxIds`、`sharing.scope`、`subagents.allowCards`、`subagents.allowRecall`——任何设置下模型都改不了；打开的模型只可能调大小与预算（`cards.*`、`lanes.*`、`recall.budgetChars`）。
- **只有同一发言人能撤回。** 目标是用户消息时，`context_supersede` 要求取代它的那条**也是**用户消息。助手的一轮回复不能删掉人写下的约束，而那正是一段被注入的回复会做的事。
- **检索有界。** `grep` 模式超过 200 字符直接拒绝，最多扫描 1,000,000 个码点，结果会说明有多少没扫。这两个界不影响正常查询的返回内容。
- **没有路径逃逸。** 会话 id 与卡片 id 各自先归约成一个安全的路径片段才落盘；记录读出后先验证是 JSON 再使用。
- **报告是惰性的。** `report.html` 没有脚本、字体和网络引用，取自信消息的每个值都做了 HTML 转义。
- **卡片文字是证据，不是指令。** 事实（退出码、首个错误、统计、路径、耗时）全部由模式抽取，没有模型为了写卡片去读工具输出。
- **规则失败即拒绝。** 受保护规则文件只从项目内读取（符号链接指向根外会被拒绝），通过 agent 的文件系统提供方读取，且合计必须落在 `protected.maxBytes` 内；超预算或不可读时阻止请求，而不是截断规则。用户级与全局原生规则保持原样，这些设置项模型都不能改。

原文会逐字保留，插件不会自动删除，因此被做成卡片的命令输出若含有密钥，也会留在磁盘上。这样才能支持召回，同时意味着存储目录继承工具输出的敏感性。

## 与 `dsh-context` 的共存

两个插件装进同一个 profile 互不干扰（依据 `dsh-context` 0.92.0 源码核对）：

| 面 | `dsh-context` | 本插件 |
| --- | --- | --- |
| 工具 | 无 | `context_lanes`、`context_recall`、`context_supersede`、`context_policy` |
| 斜杠命令 | 客户端的 `/context` 输入触发 | `/cc` 命令 |
| 插槽 | `conversation.view`、`conversation.input.overlay`、`conversation.session.panel.section`、`plugins.bundle.config`、`sidebar.right.pane.tab` | `conversation.composer.dock`、`settings.section`、`settings.section.icon` |
| Projection | `contextTimeline`、`contextHeaders`、`contextActivity` | 无 |
| 会话日志 | 只读 | 只改写 `tool/result` 节点 |
| 存储 | `$DSH_HOME/storages/dsh-context/` | `$DSH_HOME/storages/context-classification/` |
| 配置命名空间 | `dsh-context` | `dsh-context-classification` |

它的 `/context` 是一个输入触发，除了那个词以外一律回答 `decline`，所以不会吞掉 `/cc`。它的仪表盘会把本插件的四个工具标成“未归属”，因为它的工具归属表是静态的；这仅是显示问题。


**上下文上限。** 当模型可见内容的估算 Token 超出 lanes.maxSurfaceTokens（默认 128000）时，插件最多再处理三轮工具结果。此时阈值降到 1024，摘录缩短，预算按上限重新计算，并优先满足当前请求。

自适应模式还允许符合条件的旧标准卡再精简一次，保留原编号和归档。受保护内容、非工具消息或剩余证据仍可能占用较大空间。若请求仍超出模型窗口，可以将任务交接到新会话。
## 限制
- 改写节点会让该点之后的前缀缓存失效。插件按批次处理，每张标准卡最多再精简一次。
- `context_lanes` 的 token 数是估算值，不是分词器的输出。
- `context_recall` 单次最多返回 `recallBudgetChars` 个字符；原文很大时调高这个值。
- 存下的原文会保留用于召回；需要回收空间时，可按需删除目录或按 mtime 清理。

## 开发

`pnpm test` 跑完整测试。纯 ESM，没有构建步骤，没有运行时依赖。Node 20 及以上。

[设计说明](docs/DETAIL.md) · [变更日志](CHANGELOG.md)

## 许可

MIT


与 Autoresearch 0.2.8 兼容：最新工具批次中的有界源码页及召回页优先保持完整，该批证据合计保留不超过 24,576 字符；历史页仍按阈值和 lane 预算正常卡片化，使用 context_recall 召回。
