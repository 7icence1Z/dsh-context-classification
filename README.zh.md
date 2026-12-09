# dsh-context-classification · 带类型的上下文通道

[English](README.md) | **中文**

DeepSeek Harness 的分层上下文管理插件。超长工具结果以索引卡替代，逐字原文通过 `context_recall` 按需读取。

## 功能

每次模型请求前，符合条件且超过 `thresholdChars`（默认 4096 个 Unicode 码点）的工具结果会替换为索引卡。片段最多保留开头 `headChars`（700）和结尾 `tailChars`（300）个字符，短结果使用较短片段。

| 层 | 存放内容 | 处理方式 |
|---|---|---|
| L1 用户意图 | 你输入的内容 | 不自动改写；只有显式调用 `context_supersede` 才留下墓碑 |
| L2 决策 | 压缩摘要、检查点 | 由 harness 管理，本插件只追加归档行 |
| L3 工具输出 | `tool/result` 文本 | 超过阈值后变成索引卡 |
| L3b 调用参数 | 工具调用参数 | 不改动 |
| 助手正文、reasoning | 回复与 reasoning 块 | 不改动 |

最近 `keepRecentResults`（2）条结果保持不动，单个模型步骤最多改写 `maxCardsPerPass`（6）条结果。每张卡片都带一行 `facts:`（退出状态、错误类型、测试计数、路径、耗时），后续步骤常用的信息仍然留在窗口里。

`context_supersede` 记录后一条消息对前一条的覆盖关系。消息保留原有位置与顺序，正文替换为指向新指令和归档原文的墓碑。

在 120 个真实会话、735 轮、487 次压缩上测量：

| 层 | 占窗口 |
|---|---|
| 工具结果 | **43.8%** |
| 工具调用参数 | 27.3% |
| 用户消息 | 14.9% |
| 系统提示 | 8.5% |
| 压缩摘要 | 3.6% |
| 助手正文 | 2.0% |

线性压缩大约按 6:1 的比例丢失细节：压缩之后，模型可能仍记得测试跑过，但不记得失败在哪一行。

## 安装

```
dsh plugin add github:7icence1Z/dsh-context-classification
```

插件管理器支持仓库地址 `https://github.com/7icence1Z/dsh-context-classification` 或本地目录。

手动安装：将包加入 profile 的 `package.json` 和 `dsh.profile.bundles`，在 profile 目录执行 `pnpm install`，然后重启 DSH。更新后需重新加载插件或重启 DSH，并刷新 GUI。

## 设置与统计

设置页通过独立的后台接口读写配置；打开、刷新、保存和重置均不会向对话追加命令，也不需要打开会话。控件跟随 DSH 的深色、浅色主题。保存值覆盖安装默认值，重置恢复安装配置；变更在后续请求和工具调用中生效。

输入栏胶囊统计真实的模型上下文。卡片总数独立于索引列表，列表最多显示 60 条已存索引明细；加载中和读取失败不会显示为零卡片。`/cc` 仍用于手动查询报告。

阈值按单次完整工具结果的 Unicode 码点数计算，不按流式分块或 token 数计算。最近结果和保护工具规则仍然适用；短结果使用自适应片段与节省量检查，预算改写另行考虑前缀缓存成本。聊天界面继续显示原始工具输出。完整规则见[设计说明](docs/DETAIL.md)。

## 工具

- `context_recall` — 按 id 把原文取回窗口。`mode: "grep"` 配 `pattern` 返回匹配行；`mode: "slice"` 配 `offset` 和 `limit` 分段读取。
- `context_lanes` — 按层列出窗口构成：节点数、字符数、估算 token 与占比，以及已存原文、墓碑，还有措辞显示意图变化的 L1 消息（只列出，不处理）。`{"html": true}` 会把报告写入磁盘。
- `context_supersede` — 记录后一条消息覆盖已经被回答过的前一条。
- `context_policy` — 读写运行时策略，同时返回 schema。

## 配置

一份有代表性的配置：

```yaml
- id: context-classification
  config:
    enabled: true
    thresholdChars: 4096      # 文本结果超过这个字符数就做成卡片
    headChars: 700            # 卡片开头保留的字符数
    tailChars: 300            # 卡片结尾保留的字符数
    keepRecentResults: 2      # 最近几条结果不动
    maxCardsPerPass: 6        # 单个模型步骤的改写上限
    maxCardsPerSession: 0     # 当前上下文的卡片上限；0 表示不限
    hardLimitChars: 60000     # 超过此长度不受最近结果保护；0 关闭
    protectedTools: []        # 这些工具的输出永不做卡片
    recallBudgetChars: 20000  # 单次 context_recall 返回的最大字符数
    storeDir: ''              # 默认 $DSH_HOME/storages/context-classification/originals
    minSavingsChars: 800      # 最低节省量；低阈值时自适应降低
    l3BudgetShare: 40         # L3 可占的窗口比例；超出后较早的小结果也做卡片；0 关闭
    minStubSavings: 200       # 按预算改写至少要节省这么多字符
    l1Anchors: true           # 在压缩摘要里追加一行原文归档
    l1AnchorMaxIds: 12        # 这一行列出的 id 上限
```

写在 profile 的 `cordis.patch.yml` 里；后层覆盖前层，同一行的 `config` 整体替换。未知键在启用时直接报错。

设置页和 `context_policy` 将显式覆盖写入 `<storeDir>/policy.json`。未设置的键保留安装值，重置会移除对应覆盖。

## 磁盘上的文件

`<storeDir>/<sessionId>/<id>.json` 存一份逐字原文。`<storeDir>/policy.json` 存策略覆盖，`<storeDir>/<sessionId>/report.html` 是 `context_lanes {"html": true}` 写出的分层报告。

## 限制

- 改写节点会让该点之后的前缀缓存失效。改写按步骤批量进行且幂等，每个节点最多失效一次。
- `context_lanes` 的 token 数是估算值，不是分词器的输出。
- `context_recall` 单次最多返回 `recallBudgetChars` 个字符；原文很大时调高这个值。
- 存下的原文不会自动清理，可按需删除目录或按 mtime 清理。

## 开发

`pnpm test` 跑完整测试。纯 ESM，没有构建步骤，没有运行时依赖。Node 20 及以上。

[设计说明](docs/DETAIL.md) · [变更日志](CHANGELOG.md)

## 许可

MIT
