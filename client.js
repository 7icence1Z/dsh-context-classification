// dsh-context-classification: composer statistics and quiet global settings.
// Composer statistics and settings use quiet Remote reads; neither writes commands.
window.__ModuleLoader__.load({
  id: 'dsh-context-classification',
  factory: function (require) {
    var React = require('react')
    var ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = null
    }
    var primitives = null
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch {
      primitives = null
    }
    var h = React.createElement

    var DOCK = 'conversation.composer.dock'
    var SECTION = 'settings.section'
    var SECTION_ICON = 'settings.section.icon'
    var NS = 'dsh-context-classification'
    var SECTION_ID = 'dsh-context-classification'
    var STYLE_ID = 'dsh-context-classification-style'

    // Policy shape, mirrors the Host's policy.js defaults. Used to render the
    // page before the Host has answered, and to know which control each row is.
    var DEFAULTS = {
      'protected.enabled': true,
      'protected.maxBytes': 262144,
      'protected.files': [],
      'cards.adaptive': true,
      'cards.budgetShare': 15,
      'cards.maxPerStep': 6,
      'cards.maxPerSession': 0,
      'cards.maxChars': 1200,
      'cards.thresholdChars': 4096,
      'lanes.budgetShare': 40,
      'lanes.keepRecent': 2,
      'lanes.protectedTools': [],
      'l1.anchors': true,
      'l1.anchorMaxIds': 12,
      'subagents.allowCards': true,
      'subagents.allowRecall': true,
      'sharing.scope': 'none',
      'recall.budgetChars': 20000,
      'lanes.cacheAware': true,
      'lanes.cacheFactor': 3,
    }
    var GROUPS = ['protected', 'cards', 'lanes', 'l1', 'subagents', 'sharing', 'recall']

    // [中文名, English name, 中文说明, English note]
    // Declarative noun phrases, the way the app names a setting: what the value
    // *is*, not what to do with it.
    var LABELS = {
      "protected.enabled": [
        "逐字保留项目规则",
        "Preserve project rules",
        "请求前校验规则文件，压缩后按原文恢复；校验失败时阻止请求，不会截断内容。",
        "Check rule files before each request and restore them verbatim after compaction; a failed check blocks the request instead of truncating."
      ],
      "protected.maxBytes": [
        "保护内容容量上限",
        "Protected content limit",
        "保护内容合计的字节上限；超出时阻止请求，不会截断。",
        "Byte budget for all protected content; exceeding it blocks the request instead of truncating."
      ],
      "protected.files": [
        "附加规则文件",
        "Additional rule files",
        "项目内的相对路径 JSON 数组；由宿主按当前项目解析。",
        "JSON array of project-relative paths; the host resolves them against the current project."
      ],
      "cards.adaptive": [
        "自适应卡片",
        "Adaptive cards",
        "保留尺寸限制，优先摘录错误和当前任务相关的片段，精简重复结果。",
        "Keep size limits, prioritize errors and task details, and shorten repeated results."
      ],
      "cards.budgetShare": [
        "工具卡片占比目标（%）",
        "Target tool card share (%)",
        "自适应模式下，卡片超出可见文字的目标占比时会尝试精简旧卡片。设为 0 可关闭二次精简。",
        "Adaptive mode can shorten older cards above this share of visible characters. Set to 0 to disable further reductions."
      ],
      "cards.maxPerStep": [
        "每次请求的卡片上限",
        "Cards per request",
        "一次请求最多生成的卡片数；0 表示不生成新卡片。",
        "Maximum new cards per request; 0 disables new cards."
      ],
      "cards.maxPerSession": [
        "每个会话的卡片上限",
        "Cards per session",
        "限制每个会话生成的卡片总数；0 表示不限。",
        "Maximum cards created per session; 0 means unlimited."
      ],
      "cards.maxChars": [
        "卡片片段长度上限",
        "Card excerpt limit",
        "卡片头尾片段的字符数上限，另有索引文字；短输出会自动减少片段。",
        "Maximum characters in head and tail excerpts, excluding index text; shorter results use smaller excerpts."
      ],
      "cards.thresholdChars": [
        "输出长度阈值",
        "Output length threshold",
        "单次工具输出超过此字符数时可建卡；仍受最近结果保留等规则限制，仅影响后续模型请求。",
        "Character threshold per tool result, subject to recent-result protection and other rules. Changes affect subsequent model requests."
      ],
      "lanes.budgetShare": [
        "工具输出预算占比",
        "Tool output budget",
        "工具输出的目标占比（%）；0 表示仅按长度阈值处理。",
        "Target share for tool output (%); 0 uses the length threshold only."
      ],
      "lanes.keepRecent": [
        "保留最近的工具结果",
        "Keep recent tool results",
        "最近的这些结果保留原文，不替换为卡片。",
        "Keep this many recent results in full."
      ],
      "lanes.protectedTools": [
        "保留原文的工具",
        "Protected tools",
        "这些工具的输出始终保留原文。请填写 JSON 字符串数组，例如 [\"read\"]。",
        "Keep output from these tools in full. Use a JSON array of strings, such as [\"read\"]."
      ],
      "l1.anchors": [
        "归档用户消息",
        "Archive user messages",
        "保留用户原文，供 context_recall 回读。",
        "Keep original user messages available for context_recall."
      ],
      "l1.anchorMaxIds": [
        "引用位置数量上限",
        "Reference anchor limit",
        "每条用户消息或摘要最多保留的引用位置数。",
        "Maximum reference locations kept per user message or summary."
      ],
      "subagents.allowCards": [
        "允许子代理生成卡片",
        "Allow subagent cards",
        "允许子代理将超长工具输出替换为卡片。",
        "Allow subagents to replace long tool output with cards."
      ],
      "subagents.allowRecall": [
        "允许子代理读取原文",
        "Allow subagent recall",
        "允许子代理通过 context_recall 读取已保存的原文。",
        "Allow subagents to read saved originals with context_recall."
      ],
      "sharing.scope": [
        "原文共享范围",
        "Original sharing",
        "选择卡片原文仅在当前会话可读，或与同一代理树中的会话共享。",
        "Keep originals within each session or share them across its agent tree."
      ],
      "recall.budgetChars": [
        "单次原文读取上限",
        "Recall character limit",
        "每次 context_recall 最多返回的字符数。",
        "Maximum characters returned by each context_recall call."
      ],
      "lanes.cacheAware": [
        "考虑缓存成本",
        "Account for cache cost",
        "缓存失效成本过高时，暂缓替换较早的工具输出。",
        "Defer replacements when invalidating the cached prefix would cost too much."
      ],
      "lanes.cacheFactor": [
        "缓存成本容忍倍数",
        "Cache cost tolerance",
        "数值越大，越允许替换较早的工具输出。",
        "Higher values allow more replacements of earlier tool output."
      ]
    }
    var GROUP_LABELS = {
      protected: ['受保护上下文', 'Protected context'],
      cards: ['索引卡片', 'Index cards'],
      lanes: ['上下文预算', 'Context budget'],
      l1: ['引用保留', 'Reference anchors'],
      subagents: ['子代理', 'Subagents'],
      sharing: ['原文共享', 'Original sharing'],
      recall: ['原文读取', 'Recall'],
    }

    // A knob's control: booleans and enums are choices, never free text.
    function controlOf(key, value) {
      if (typeof DEFAULTS[key] === 'boolean' || typeof value === 'boolean') return 'boolean'
      if (key === 'sharing.scope') return 'enum'
      if (Array.isArray(DEFAULTS[key]) || Array.isArray(value)) return 'array'
      return 'number'
    }

    var STRINGS = {
      en: {
        'section.title': 'Context',
        'section.intro': 'Manage tool output, saved originals, and context budgets. Saved changes apply to all conversations on subsequent requests.',
        'pill.title': 'Context usage: lanes, index cards, settings',
        'panel.title': 'Context composition',
        'panel.lanes': 'Context categories',
        'panel.kinds': 'Notice types',
        'panel.cards': 'Index cards',
        'panel.cardScope': 'Cards in the current model context. Up to 60 detail entries are listed below.',
        'panel.empty': 'No cards in the current model context.',
        'panel.noDetails': 'Cards are present, but index details are unavailable.',
        'panel.close': 'Close',
        'panel.protected': 'Protected context',
        'panel.protectedScope': 'Rule files are checked before each request and restored after compaction; this view is read-only.',
        'panel.protectedBytes': 'Protected bytes',
        'panel.protectedCwd': 'Project directory',
        'panel.protectedRoot': 'Rule root',
        'panel.protectedEmpty': 'No rule files are attached to this project.',
        'panel.protectedBlocked': 'The request is blocked until the rule files are usable again; content is never truncated.',
        'panel.tokens': 'current model context',
        'settings.set': 'Save',
        'settings.reset': 'Reset',
        'settings.default': 'default',
        'settings.changed': 'Customized',
        'settings.reload': 'Reload',
        'settings.off': 'Off',
        'settings.on': 'On',
        'settings.scopeNone': 'Current session',
        'settings.scopeFamily': 'Conversation and subagents',
        'settings.failed': 'The context data could not be read',
        'settings.readFailed': 'Read failed',
        'settings.invalidNumber': 'Enter a valid non-negative whole number.',
        'settings.invalidShare': 'Enter a percentage from 0 to 100.',
        'settings.invalidArray': 'Enter a valid JSON array of strings.',
        'settings.saving': 'Saving…',
        'settings.unsaved': 'Unsaved changes',
        'settings.writeFailed': 'Could not save this setting',
        'settings.empty': 'The host returned no result for this request',
        'common.loading': 'Loading',
        'common.nodes': 'nodes',
      },
      zh: {
        'section.title': '上下文管理',
        'section.intro': '管理工具输出、原文保留和上下文预算。保存后，所有会话的后续请求都会使用新设置。',
        'pill.title': '上下文占用：分层构成、索引卡片与设置',
        'panel.title': '上下文构成',
        'panel.lanes': '内容分类',
        'panel.kinds': '通知类型',
        'panel.cards': '索引卡片',
        'panel.cardScope': '当前模型上下文中的卡片，最多显示 60 条明细。',
        'panel.empty': '当前模型上下文中暂无卡片。',
        'panel.noDetails': '当前上下文已有卡片，但暂无索引明细。',
        'panel.close': '关闭',
        'panel.protected': '受保护上下文',
        'panel.protectedScope': '规则文件在每次请求前校验、压缩后恢复；此处只读，只有设置页可以修改。',
        'panel.protectedBytes': '保护内容占用',
        'panel.protectedCwd': '项目目录',
        'panel.protectedRoot': '规则根目录',
        'panel.protectedEmpty': '当前项目没有附加规则文件。',
        'panel.protectedBlocked': '规则文件恢复可用之前，请求会被阻止；内容不会被截断。',
        'panel.tokens': '当前模型上下文',
        'settings.set': '保存',
        'settings.reset': '恢复默认',
        'settings.default': '默认值',
        'settings.changed': '已自定义',
        'settings.reload': '重新加载',
        'settings.off': '关闭',
        'settings.on': '开启',
        'settings.scopeNone': '仅限本会话',
        'settings.scopeFamily': '会话与子代理',
        'settings.failed': '上下文数据读取失败',
        'settings.readFailed': '读取失败',
        'settings.invalidNumber': '请输入有效的非负整数。',
        'settings.invalidShare': '请输入 0 到 100 之间的百分比。',
        'settings.invalidArray': '请输入有效的 JSON 字符串数组。',
        'settings.saving': '正在保存…',
        'settings.unsaved': '有尚未保存的更改',
        'settings.writeFailed': '无法保存此设置',
        'settings.empty': '宿主未返回本次请求的结果',
        'common.loading': '读取中',
        'common.nodes': '个节点',
      },
    }
    // ── styles ────────────────────────────────────────────────────────────
    // Pill and panel metrics are the shipped ones (dsh-client-ui-chat
    // StatsPills.module.css / stat-dialog.module.css): the control has to sit in
    // the composer toolbar's rhythm, not next to it.
    var CSS = [
      '.cc-anchor{display:inline-flex;min-width:0;align-items:center;',
      'font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);',
      'line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}',
      '.cc-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;',
      'padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;',
      'color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;',
      'line-height:inherit;white-space:nowrap;cursor:pointer;',
      'transition:background-color .12s ease,color .12s ease}',
      '.cc-pill svg{width:14px;height:14px;flex:none}',
      '.cc-pill:hover,.cc-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}',
      '.cc-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.cc-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
      '.cc-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;',
      'min-width:min(320px,calc(100vw - 24px));max-width:min(440px,calc(100vw - 24px));',
      'padding:14px 16px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);',
      'backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-prominent);',
      'font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default;',
      'max-height:min(70vh,calc(100dvh - 72px));overflow-y:auto;overscroll-behavior:contain;text-align:left}',
      '.cc-page,.cc-panel{color-scheme:light}',
      'body[data-ds-dark-theme] .cc-page,body[data-ds-dark-theme] .cc-panel{color-scheme:dark}',
      '.cc-page{font-size:12px;line-height:18px}',
      '.cc-head{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:8px;',
      'color:var(--dsw-alias-label-primary);font-weight:500}',
      '.cc-head-sub{color:var(--dsw-alias-label-tertiary);font-weight:400;font-size:11px}',
      '.cc-rule{margin:8px 0;border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.cc-rows{display:grid;grid-template-columns:minmax(84px,auto) minmax(0,1fr) auto;gap:4px 12px;align-items:center}',
      '.cc-dim{color:var(--dsw-alias-label-tertiary)}',
      '.cc-num{font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right;color:var(--dsw-alias-label-primary)}',
      '.cc-bar{display:block;height:5px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden}',
      '.cc-bar>span{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary)}',
      '.cc-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}',
      '.cc-error{color:var(--dsw-alias-state-error-primary)}',
      '.cc-note{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}',
      '.cc-btn{border:none;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;cursor:pointer;padding:0}',
      '.cc-btn:hover{color:var(--dsw-alias-label-primary)}',
      '.cc-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:var(--dsw-radius-sm)}',
      '.cc-btn[disabled]{opacity:.5;cursor:default}',
      '.cc-actions{display:flex;gap:12px;align-items:center}',
      '.cc-group{margin-top:16px;margin-bottom:2px;color:var(--dsw-alias-label-primary);font-weight:500}',
      ".cc-page{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}",
      ".cc-page .cc-head{font-size:16px;font-weight:500;margin-bottom:16px}",
      ".cc-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(112px,240px) auto;gap:12px;align-items:center;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}",
      ".cc-row>div:first-child{min-width:0;padding-right:24px}",
      ".cc-row-name{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px;overflow-wrap:anywhere}",
      ".cc-row-note{margin-top:4px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".cc-input{width:100%;min-width:0;height:36px;box-sizing:border-box;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;padding:0 12px;font-variant-numeric:tabular-nums}",
      ".cc-input:focus-visible,.cc-select-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}",
      ".cc-input[aria-invalid=\"true\"]{border-color:var(--dsw-alias-state-error-primary)}",
      ".cc-input[disabled],.cc-select-trigger[disabled]{opacity:.5;cursor:default}",
      ".cc-select-trigger{display:inline-flex;align-items:center;justify-content:space-between;gap:12px;max-width:100%;height:36px;box-sizing:border-box;padding:0 14px;border:0;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;cursor:pointer;text-align:left;color-scheme:inherit}",
      ".cc-select-trigger svg{flex:none;width:16px;height:16px}",
      "@media(hover:hover){.cc-select-trigger:not(:disabled):hover,.cc-page .cc-btn:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}}",
      ".cc-row-error{margin-top:4px;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".cc-draft-status{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
      ".cc-draft-status:empty{display:none}",
      ".cc-chip{display:inline-block;margin-left:8px;font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary)}",
      ".cc-section{margin-top:24px}",
      ".cc-section-title{margin-bottom:4px;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:18px}",
      ".cc-page .cc-actions{gap:4px;flex-wrap:wrap;justify-content:flex-end}",
      ".cc-page .cc-btn{min-height:32px;padding:4px 8px;border-radius:var(--dsw-radius-md)}",
      "@media(max-width:640px){.cc-row{grid-template-columns:minmax(0,1fr) auto;gap:8px}.cc-row>div:first-child{grid-column:1/-1;padding-right:0}.cc-row>.cc-input,.cc-row>.cc-select-trigger{max-width:240px}.cc-page .cc-actions{justify-content:flex-end}.cc-panel{max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);overflow:auto}}",
      "@media(pointer:coarse){.cc-input{font-size:16px}}",
      "@media(prefers-reduced-motion:reduce){.cc-pill,.cc-btn,.cc-input{transition:none}}",
      '.cc-page{container-type:inline-size}',
      '.cc-settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:24px}',
      '.cc-settings-grid .cc-row{grid-template-columns:minmax(0,1fr) auto;gap:6px 10px;padding:10px 0;align-items:center}',
      '.cc-settings-grid .cc-row>div:first-child{grid-column:1/-1;padding-right:0}',
      '.cc-settings-grid .cc-row-note{margin-top:2px}',
      '.cc-settings-grid .cc-row>.cc-input{max-width:160px;height:32px}',
      '.cc-settings-grid .cc-select-trigger{height:32px;min-width:112px;padding:0 10px;font-size:13px}',
      '.cc-settings-grid .cc-row-wide{grid-column:1/-1}',
      '.cc-settings-grid .cc-row-wide>.cc-input{max-width:none}',
      '.cc-page .cc-section{margin-top:16px}',
      '@container(max-width:559px){.cc-settings-grid{grid-template-columns:minmax(0,1fr)}.cc-settings-grid .cc-row{grid-template-columns:minmax(0,1fr) auto auto}.cc-settings-grid .cc-row>div:first-child{grid-column:auto}.cc-settings-grid .cc-row-wide{grid-template-columns:minmax(0,1fr) auto}.cc-settings-grid .cc-row-wide>div:first-child{grid-column:1/-1}}',
      '@container(max-width:399px){.cc-settings-grid .cc-row{grid-template-columns:minmax(0,1fr) auto}.cc-settings-grid .cc-row>div:first-child{grid-column:1/-1}}',
    ].join('')

    function ensureStyles() {
      try {
        if (typeof document === 'undefined') return
        if (document.getElementById(STYLE_ID)) return
        var node = document.createElement('style')
        node.id = STYLE_ID
        node.textContent = CSS
        ;(document.head || document.body).appendChild(node)
      } catch {
        // A style tag is an optimisation; the class names are inert without it.
      }
    }

    // ── services, language ────────────────────────────────────────────────

    function softGet(ctx, name) {
      try {
        return ctx.get(name)
      } catch {
        return null
      }
    }

    function translator(ctx) {
      var service = softGet(ctx, 'locale')
      var bind = service && typeof service.bind === 'function' ? service.bind(NS) : null
      var lang = languageOf()
      return function t(key) {
        if (bind) {
          try {
            var value = bind(key)
            if (typeof value === 'string' && value !== '' && value !== key) return value
          } catch {
            // A namespace that was never registered falls through.
          }
        }
        var table = STRINGS[lang] || STRINGS.en
        return table[key] || STRINGS.en[key] || key
      }
    }

    function languageOf() {
      try {
        var nav = typeof navigator !== 'undefined' ? String(navigator.language || '') : ''
        return /^zh/i.test(nav) ? 'zh' : 'en'
      } catch {
        return 'en'
      }
    }

    // ── model context statistics ─────────────────────────────────────────

    /** Authoritative model-surface statistics, never inferred from chat text. */
    function statsFromHost(snapshot, lang) {
      if (!snapshot || typeof snapshot.cardNodes !== 'number') throw new Error('Invalid session statistics')
      var labels = {
        'tool-output': ['工具输出', 'Tool output'],
        'tool-call-args': ['工具调用参数', 'Tool arguments'],
        user: ['用户消息', 'User messages'],
        summary: ['摘要与上下文', 'Summaries and context'],
        system: ['系统提示', 'System prompt'],
        assistant: ['助手正文', 'Assistant text'],
        thinking: ['推理内容', 'Reasoning'],
        cards: ['索引卡片', 'Index cards'],
        images: ['图片', 'Images'],
        other: ['其他内容', 'Other'],
      }
      var total = snapshot.totalChars || 0
      return {
        nodes: snapshot.nodes,
        totalChars: total,
        totalTokens: snapshot.totalTokens,
        cardCount: snapshot.cardNodes,
        cards: snapshot.cards || [],
        lanes: (snapshot.lanes || []).filter(function (lane) { return lane.chars > 0 }).map(function (lane) {
          var label = labels[lane.key]
          return { key: lane.key, label: label ? label[lang === 'zh' ? 0 : 1] : lane.label,
            nodes: lane.nodes, chars: lane.chars, share: total > 0 ? lane.chars / total * 100 : 0 }
        }),
        kinds: (snapshot.summaryKinds || []).map(function (kind) {
          return { kind: kind.kind, nodes: kind.nodes, chars: kind.chars }
        }),
        // Verbatim, because the panel only displays it: an old Host has no such
        // field and the panel then renders no section at all.
        protected: snapshot.protected && typeof snapshot.protected === 'object' ? snapshot.protected : undefined,
        adaptive: snapshot.adaptive && typeof snapshot.adaptive === 'object' ? snapshot.adaptive : undefined,
      }
    }

    var numberFormat = new Intl.NumberFormat()
    function num(value) { return numberFormat.format(Number(value || 0)) }
    function share(part, total) { return total === 0 ? 0 : part / total * 100 }
    function percent(part, total) {
      var value = share(part, total)
      return value.toFixed(value < 10 ? 1 : 0) + '%'
    }
    function keysOf(object) {
      return Object.keys(object || {}).filter(function (key) { return typeof object[key] !== 'function' })
    }
    function groupOf(key) { return String(key).split('.')[0] }
    function icon(name) {
      var glyph = primitives && primitives[name]
      return typeof glyph === 'function' || (glyph && typeof glyph === 'object') ? glyph : null
    }

    // ── the pill ──────────────────────────────────────────────────────────

    function Pill(props) {
      var snapshot = props.snapshot
      var label = 'context'
      if (snapshot && snapshot.nodes > 0) {
        var cardChars = 0
        ;(snapshot.lanes || []).forEach(function (lane) {
          if (lane.key === 'cards') cardChars = lane.chars
        })
        label = snapshot.cardCount + ' · ' + percent(cardChars, snapshot.totalChars)
      }
      var glyph = icon('IconDatabaseOutlineRegular')
      return h('button', {
        ref: props.buttonRef,
        type: 'button',
        className: 'cc-pill',
        onClick: props.onToggle,
        title: props.t('pill.title'),
        'aria-haspopup': 'dialog',
        'aria-expanded': props.open ? 'true' : 'false',
      },
      glyph ? h(glyph, { 'aria-hidden': 'true' }) : h('span', { 'aria-hidden': 'true' }, '▤'),
      h('span', { className: 'cc-label' }, label))
    }

    function LaneTable(props) {
      var snapshot = props.snapshot
      return h('div', { className: 'cc-rows' }, (snapshot.lanes || []).map(function (lane) {
        return h(React.Fragment, { key: lane.key },
          h('span', { className: 'cc-dim' }, lane.label),
          h('span', { className: 'cc-bar' },
            h('span', { style: { width: share(lane.chars, snapshot.totalChars).toFixed(1) + '%' } })),
          h('span', { className: 'cc-num' }, percent(lane.chars, snapshot.totalChars) + ' · ' + num(lane.chars)))
      }))
    }

    function CardTable(props) {
      var cards = props.cards || []
      if (cards.length === 0) return h('div', { className: 'cc-note' }, props.t(props.count > 0 ? 'panel.noDetails' : 'panel.empty'))
      return h('div', { className: 'cc-rows' }, cards.slice().map(function (card) {
        var saved = Math.max(0, (card.chars || 0) - (card.cardChars || 0))
        return h(React.Fragment, { key: card.id },
          h('span', { className: 'cc-mono cc-dim' }, card.id),
          h('span', { className: 'cc-mono cc-dim' }, card.tool || 'tool'),
          h('span', { className: 'cc-num' }, num(card.chars) + ' → ' + num(card.cardChars) + (saved > 0 ? '  −' + num(saved) : '')))
      }))
    }

    function KindRows(props) {
      var kinds = props.kinds || []
      if (kinds.length === 0) return null
      return h('div', { className: 'cc-note' }, kinds.map(function (entry) {
        return h('div', { key: entry.kind }, entry.kind + ' · ' + entry.nodes + ' · ' + num(entry.chars))
      }))
    }

    // ── protected context (read-only) ─────────────────────────────────────
    // The Host validates, budget-checks and restores the rule files. The panel
    // only reports status, sizes and file digests; no rawtext crosses here.
    // `ready` only means preparation succeeded: saying the rules entered the
    // request needs the Host's `delivered` flag, so the two stay distinct.
    var PROTECTED_STATUS_LABELS = {
      ready: ['规则已就绪', 'Rules ready'],
      pending: ['未就绪', 'Not ready'],
      disabled: ['已禁用', 'Disabled'],
      failed: ['阻止请求', 'Request blocked'],
      unavailable: ['不可用', 'Unavailable'],
    }
    var PROTECTED_DELIVERED = ['已提供', 'Delivered']
    var PROTECTED_BLOCKED = ['failed']
    var PROTECTED_PATH_CHARS = 64
    var PROTECTED_PATH_STYLE = {
      display: 'inline-block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis',
      whiteSpace: 'nowrap', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px',
    }

    /** The raw status key, with `enabled: false` overriding whatever the Host named. */
    function protectedStatusKey(entry) {
      if (entry.enabled === false) return 'disabled'
      return typeof entry.status === 'string' ? entry.status : ''
    }

    /**
     * Labels never overclaim: `ready` says preparation succeeded, and only the
     * Host's `delivered` flag lets the panel say the rules reached a request.
     */
    function protectedStatusLabel(entry, lang) {
      var key = protectedStatusKey(entry)
      if (key !== 'disabled' && entry.delivered === true) {
        return lang === 'zh' ? PROTECTED_DELIVERED[0] : PROTECTED_DELIVERED[1]
      }
      var label = PROTECTED_STATUS_LABELS[key]
      if (!label) return key
      return lang === 'zh' ? label[0] : label[1]
    }

    /** Long project paths keep their tail, so the filename stays readable. */
    function shortPath(path) {
      var text = String(path == null ? '' : path)
      if (text.length <= PROTECTED_PATH_CHARS) return text
      return '…' + text.slice(text.length - PROTECTED_PATH_CHARS + 1)
    }

    function pathLine(key, text) {
      return h('span', { key: key, className: 'cc-dim', style: PROTECTED_PATH_STYLE, title: text }, shortPath(text))
    }

    function protectedErrorRows(entry) {
      var list = Array.isArray(entry.errors) ? entry.errors
        : entry.error ? [entry.error]
          : typeof entry.errors === 'string' ? [entry.errors] : []
      return list.filter(function (item) { return typeof item === 'string' && item !== '' })
        .map(function (item, index) {
          return h('div', { key: 'pe' + index, className: 'cc-error', role: 'alert' }, item)
        })
    }

    function ProtectedBody(props) {
      var entry = props.entry
      var t = props.t
      var files = Array.isArray(entry.files) ? entry.files : []
      var blocked = PROTECTED_BLOCKED.indexOf(protectedStatusKey(entry)) >= 0
      return h('div', null,
        h('div', { className: 'cc-rows' },
          h('span', { className: 'cc-dim' },
            t('panel.protectedBytes') + ' ' + num(entry.bytes) + ' / ' + num(entry.budgetBytes) + ' B')),
        protectedErrorRows(entry),
        blocked ? h('div', { className: 'cc-note', role: 'alert' }, t('panel.protectedBlocked')) : null,
        h('div', { className: 'cc-note' }, t('panel.protectedScope')),
        entry.cwd ? h('div', { className: 'cc-rows' },
          h('span', { className: 'cc-dim' }, t('panel.protectedCwd') + ': '),
          pathLine('cwd', String(entry.cwd))) : null,
        entry.root ? h('div', { className: 'cc-rows' },
          h('span', { className: 'cc-dim' }, t('panel.protectedRoot') + ': '),
          pathLine('root', String(entry.root))) : null,
        files.length > 0
          ? h('div', { className: 'cc-rows', style: { flexDirection: 'column', alignItems: 'stretch' } },
            files.map(function (file, index) {
              var meta = file && typeof file === 'object' ? file : { path: file }
              var parts = [meta.scope, typeof meta.bytes === 'number' ? num(meta.bytes) + ' B' : '',
                meta.digest ? String(meta.digest).slice(0, 12) : ''].filter(Boolean).join(' · ')
              return h('div', { key: 'pf' + index, className: 'cc-rows' },
                pathLine('p' + index, String(meta.path == null ? '' : meta.path)),
                parts ? h('span', { className: 'cc-dim' }, parts) : null)
            }))
          : h('div', { className: 'cc-note' }, t('panel.protectedEmpty')))
    }

    /** Absent on an old Host: then nothing renders, so the panel is unchanged. */
    function protectedSection(t, lang, entry) {
      if (!entry || typeof entry !== 'object' || typeof entry.status !== 'string') return null
      return block(t('panel.protected') + ' · ' + protectedStatusLabel(entry, lang),
        h(ProtectedBody, { entry: entry, lang: lang, t: t }))
    }

    function block(title, child) {
      return h('div', { className: 'cc-section' },
        h('div', { className: 'cc-section-title' }, title),
        child)
    }

    function adaptiveSection(lang, entry) {
      if (!entry) return null
      var zh = lang === 'zh'
      var title = zh ? '工具卡片占比' : 'Tool card share'
      var shareText = percent(entry.cardChars, entry.totalChars)
      var target = !entry.enabled ? (zh ? '自适应已关闭' : 'Adaptive mode off')
        : entry.budgetShare === 0 ? (zh ? '二次精简已关闭' : 'Further reductions off')
        : (zh ? '目标 ' : 'Target ') + num(entry.budgetShare) + '%'
      var labels = zh ? ['证据', '标准', '精简', '索引'] : ['Evidence', 'Standard', 'Compact', 'Index']
      return block(title + ' · ' + shareText, h('div', null,
        h('div', { className: 'cc-dim' }, num(entry.cardChars) + (zh ? ' 字符 · ' : ' chars · ') + target),
        h('div', { className: 'cc-rows' }, ['evidence', 'standard', 'compact', 'index'].map(function (key, index) {
          return h('span', { key: key }, labels[index] + ' ' + num(entry[key]))
        }))))
    }

    function PanelBody(props) {
      var snapshot = props.snapshot
      var t = props.t
      if (props.error) return h('div', { className: 'cc-error', role: 'alert' }, t('settings.readFailed') + ': ' + props.error)
      if (!snapshot) {
        return h('div', { className: 'cc-note', role: 'status' }, t('common.loading'))
      }
      return h('div', null,
        h('div', { className: 'cc-rows' },
          h('span', { className: 'cc-dim' }, num(snapshot.nodes) + (props.lang === 'zh' ? ' 个节点' : ' nodes')),
          h('span', { className: 'cc-dim' }, num(snapshot.totalChars) + ' chars'),
          h('span', { className: 'cc-dim' }, '~' + num(snapshot.totalTokens) + ' tok')),
        protectedSection(t, props.lang, snapshot.protected),
        adaptiveSection(props.lang, snapshot.adaptive),
        block(t('panel.lanes'), h(LaneTable, { snapshot: snapshot })),
        (snapshot.kinds || []).length > 0 ? block(t('panel.kinds'), h(KindRows, { kinds: snapshot.kinds })) : null,
        block(t('panel.cards') + ' · ' + snapshot.cardCount, h('div', null,
          h('div', { className: 'cc-note' }, t('panel.cardScope')),
          h(CardTable, { cards: snapshot.cards, count: snapshot.cardCount, t: t }))))
    }

    // ── composer Dock status lifecycle ───────────────────────────────────
    // Chat activity only marks a per-session controller dirty. It never tears
    // down an in-flight status read nor pushes a pending timer back, so a
    // continuously streaming conversation still reads on a fixed cadence.

    var DOCK_ACTIVITY_MIN_MS = 1000

    /** O(1) activity fingerprint: array length plus the tail node only. */
    function dockActivitySignature(nodes) {
      if (!nodes || typeof nodes.length !== 'number' || nodes.length === 0) return '0'
      var length = nodes.length
      var last = nodes[length - 1]
      if (!last || typeof last !== 'object') return String(length)
      var content = last.content
      var contentLength = -1
      if (typeof content === 'string') contentLength = content.length
      else if (content && typeof content.length === 'number') contentLength = content.length
      var blocks = last.blocks
      if ((!blocks || typeof blocks.length !== 'number') &&
        content && typeof content === 'object' && !Array.isArray(content)) {
        blocks = content.blocks
      }
      var blockLength = blocks && typeof blocks.length === 'number' ? blocks.length : -1
      // Assistant streams grow the tail block in place; the array length stays put.
      var tailText = -1
      var tailArgs = -1
      var tail = Array.isArray(blocks) && blocks.length > 0 ? blocks[blocks.length - 1]
        : Array.isArray(content) && content.length > 0 ? content[content.length - 1] : content
      if (tail && typeof tail === 'object') {
        if (typeof tail.text === 'string') tailText = tail.text.length
        else if (tail.text && typeof tail.text.text === 'string') tailText = tail.text.text.length
        if (typeof tail.argsRaw === 'string') tailArgs = tail.argsRaw.length
      }
      var running = 0
      if (last.running === true) running = 1
      else if (last.status === 'running' || last.status === 'streaming' || last.status === 'pending') running = 1
      var outcome = last.outcome
      var outcomeKey = typeof outcome === 'string' || typeof outcome === 'number' ? String(outcome)
        : outcome && typeof outcome === 'object' ? String(outcome.kind || outcome.status || '') : ''
      return length + '|' + String(last.id) + '|' + String(last.seq) + '|' + String(last.kind) + '|' +
        contentLength + '|' + blockLength + '|' + tailText + '|' + tailArgs + '|' + running + '|' + outcomeKey
    }

    function dockController(sessionId, refreshCount, open) {
      return {
        sessionId: sessionId,
        active: true,
        inflight: false,
        dirty: false,
        forced: false,
        timer: null,
        lastStart: 0,
        openSeen: !!open,
        refreshSeen: String(sessionId) + ':' + refreshCount,
      }
    }

    function dockClearTimer(controller) {
      if (controller.timer !== null) {
        clearTimeout(controller.timer)
        controller.timer = null
      }
    }

    // Single-flight scheduler. Activity sets dirty; a pending timer is kept as-is
    // so chunks cannot postpone the read forever, and no dirty means no timer.
    function dockDrain(controller, start) {
      if (!controller.active || controller.inflight) return
      if (!controller.dirty && !controller.forced) return
      if (!controller.forced) {
        var wait = controller.lastStart + DOCK_ACTIVITY_MIN_MS - Date.now()
        if (wait > 0) {
          if (controller.timer === null) {
            controller.timer = setTimeout(function () {
              controller.timer = null
              dockDrain(controller, start)
            }, wait)
          }
          return
        }
      }
      dockClearTimer(controller)
      start(controller)
    }

    function dockPoke(controller, start) {
      if (!controller.active) return
      controller.dirty = true
      dockDrain(controller, start)
    }

    // Opening the panel and manual refresh bypass the cadence, but never start a
    // second parallel read: an in-flight read gets exactly one follow-up.
    function dockForce(controller, start) {
      if (!controller.active) return
      controller.dirty = true
      controller.forced = true
      if (controller.inflight) return
      dockClearTimer(controller)
      dockDrain(controller, start)
    }

    function makeDock(ctx) {
      return function Dock(props) {
        var t = React.useMemo(function () { return translator(ctx) }, [])
        var sessionId = props.sessionId || null
        var lang = languageOf()
        var openState = React.useState(false)
        var open = openState[0]
        var setOpen = openState[1]
        var anchorState = React.useState(null)
        var anchor = anchorState[0]
        var setAnchor = anchorState[1]
        var buttonRef = React.useRef(null)

        // Chat changes trigger a quiet status refresh; chat text is not the model surface.
        var chatNodes = null
        try {
          chatNodes = props.useChat ? props.useChat(function (snapshot) {
            return snapshot && snapshot.legacy ? snapshot.legacy.nodes : null
          }) : null
        } catch {
          chatNodes = null
        }
        var statusState = React.useState({ sessionId: null, snapshot: null, error: '' })
        var status = statusState[0]
        var setStatus = statusState[1]
        var refreshState = React.useState(0)
        var refreshCount = refreshState[0]
        var setRefreshCount = refreshState[1]
        var lifecycleRef = React.useRef(null)

        function startRead(controller) {
          if (!controller.active || controller.inflight) return
          controller.dirty = false
          controller.forced = false
          controller.inflight = true
          controller.lastStart = Date.now()
          setStatus(function (prev) {
            return { sessionId: controller.sessionId, snapshot: prev.sessionId === controller.sessionId ? prev.snapshot : null, error: '' }
          })
          callSettings(ctx, 'status', controller.sessionId).then(function (value) {
            controller.inflight = false
            if (!controller.active) return
            statsFromHost(value, languageOf())
            setStatus({ sessionId: controller.sessionId, snapshot: value, error: '' })
            dockDrain(controller, startRead)
          }).catch(function (failure) {
            controller.inflight = false
            if (!controller.active) return
            setStatus({ sessionId: controller.sessionId, snapshot: null, error: String(failure && failure.message ? failure.message : failure) })
            dockDrain(controller, startRead)
          })
        }

        // Only a session switch or unmount may abandon a read result.
        React.useEffect(function () {
          if (!sessionId) {
            var orphan = lifecycleRef.current
            if (orphan) { orphan.active = false; dockClearTimer(orphan) }
            lifecycleRef.current = null
            return undefined
          }
          var controller = dockController(sessionId, refreshCount, open)
          lifecycleRef.current = controller
          return function () {
            controller.active = false
            dockClearTimer(controller)
            if (lifecycleRef.current === controller) lifecycleRef.current = null
          }
        }, [sessionId])

        // Activity is a stable O(1) fingerprint, never the chat array reference:
        // status rerenders that hand back a fresh array must not schedule reads.
        var activity = dockActivitySignature(chatNodes)
        React.useEffect(function () {
          var controller = lifecycleRef.current
          if (!controller || !controller.active) return undefined
          dockPoke(controller, startRead)
          return undefined
        }, [sessionId, activity])

        // Opening the panel forces one read (now, or once after the in-flight read).
        React.useEffect(function () {
          var controller = lifecycleRef.current
          if (!controller || !controller.active) return undefined
          if (controller.openSeen === open) return undefined
          controller.openSeen = open
          if (open) dockForce(controller, startRead)
          return undefined
        }, [sessionId, open])

        var refreshVersion = String(sessionId) + ':' + refreshCount
        React.useEffect(function () {
          var controller = lifecycleRef.current
          if (!controller || !controller.active) return undefined
          if (controller.refreshSeen === refreshVersion) return undefined
          controller.refreshSeen = refreshVersion
          dockForce(controller, startRead)
          return undefined
        }, [sessionId, refreshVersion])
        var snapshot = status.sessionId === sessionId && status.snapshot ? statsFromHost(status.snapshot, lang) : null
        var error = status.sessionId === sessionId ? status.error : ''

        var toggle = React.useCallback(function () {
          if (open) {
            setOpen(false)
            return
          }
          try {
            var rect = buttonRef.current && buttonRef.current.getBoundingClientRect
              ? buttonRef.current.getBoundingClientRect()
              : null
            setAnchor(rect
              ? {
                  left: Math.max(12, Math.round(rect.left)),
                  bottom: Math.max(12, Math.round(window.innerHeight - rect.top + 8)),
                }
              : { left: 16, bottom: 96 })
          } catch {
            setAnchor({ left: 16, bottom: 96 })
          }
          setOpen(true)
        }, [open])

        React.useEffect(function () {
          if (!open) return undefined
          var onKey = function (event) {
            if (event.key === 'Escape') setOpen(false)
          }
          var onDown = function (event) {
            var panel = document.getElementById('cc-panel')
            if (panel && panel.contains(event.target)) return
            if (buttonRef.current && buttonRef.current.contains(event.target)) return
            setOpen(false)
          }
          document.addEventListener('keydown', onKey)
          document.addEventListener('mousedown', onDown, true)
          return function () {
            document.removeEventListener('keydown', onKey)
            document.removeEventListener('mousedown', onDown, true)
          }
        }, [open])

        if (!sessionId) return null

        var pill = h(Pill, { snapshot: snapshot, open: open, onToggle: toggle, buttonRef: buttonRef, t: t })
        if (!open || !anchor) return h('div', { className: 'cc-anchor' }, pill)

        var panel = h('div', {
          id: 'cc-panel',
          role: 'dialog',
          'aria-label': t('panel.title'),
          className: 'cc-panel',
          style: { left: anchor.left + 'px', bottom: anchor.bottom + 'px' },
        },
        h('div', { className: 'cc-head' },
          h('span', null, t('panel.title')),
          h('button', { type: 'button', className: 'cc-btn', onClick: function () { setOpen(false) } }, t('panel.close'))),
        h('div', { className: 'cc-rule' }),
        h(PanelBody, { snapshot: snapshot, error: error, t: t, lang: lang }),
        h('button', { type: 'button', className: 'cc-btn', onClick: function () { setRefreshCount(function (value) { return value + 1 }) } }, t('settings.reload')))

        if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') {
          return h('div', { className: 'cc-anchor', style: { position: 'relative' } },
            pill,
            h('div', { style: { position: 'absolute', bottom: '24px', left: 0 } }, panel))
        }
        return h('div', { className: 'cc-anchor' }, pill, ReactDOM.createPortal(panel, document.body))
      }
    }

    // Embedded from src/settings-contract.js for the plain-script client loader.
    function settingsRemoteContribution() {
      // Keep this factory self-contained: the plain-JS client embeds the same function.
      function parsePatch(value) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          throw new TypeError('Settings patch must be a flat JSON object')
        }
        const patch = {}
        for (const [key, item] of Object.entries(value)) {
          if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
            throw new TypeError('Invalid settings key: ' + key)
          }
          if (!(item === null || typeof item === 'boolean' ||
              (typeof item === 'number' && Number.isFinite(item)) || typeof item === 'string' ||
              (Array.isArray(item) && item.every(entry => typeof entry === 'string')))) {
            throw new TypeError('Settings values must be JSON scalars or string arrays')
          }
          patch[key] = Array.isArray(item) ? [...item] : item
        }
        return patch
      }
      const patchCodec = {
        mode: 'strict',
        typeSymbol: 'ContextClassificationSettingsPatch',
        create: () => ({ parse: parsePatch }),
        jsonSchema: {
          type: 'object', additionalProperties: { anyOf: [
            { type: 'null' }, { type: 'boolean' }, { type: 'number' }, { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ] },
        },
      }
      const sessionIdCodec = {
        mode: 'strict',
        typeSymbol: 'ContextClassificationSessionId',
        create: () => ({ parse(value) {
          if (typeof value !== 'string' || value.trim().length === 0 || value.length > 1024) {
            throw new TypeError('Session id must be a non-empty string of at most 1024 characters')
          }
          return value
        } }),
        jsonSchema: { type: 'string', minLength: 1, maxLength: 1024, pattern: '\\S' },
      }
      const make = (method, parameters) => ({
        id: 'dsh-context-classification/settings/' + method,
        service: 'contextClassificationSettings',
        namespace: 'contextClassificationSettings',
        method,
        invocation: { kind: 'direct' },
        parameters,
        result: { mode: 'src-json' },
      })
      return {
        package: 'dsh-context-classification-settings',
        descriptors: [
          make('read', []),
          make('update', [{ name: 'patch', wire: 'patch', source: 'json', codec: patchCodec }]),
          make('status', [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec }]),
        ],
      }
    }

    var remoteMounts = new WeakMap()
    function callSettings(ctx, method, argument) {
      var mounted = remoteMounts.get(ctx)
      if (!mounted) {
        mounted = Promise.resolve().then(function () {
          var remote = softGet(ctx, 'remote')
          if (!remote || typeof remote.$mount !== 'function') throw new Error('Settings API unavailable. Reload the plugin on the Host.')
          return remote.$mount(settingsRemoteContribution())
        })
        remoteMounts.set(ctx, mounted)
      }
      return mounted.then(function () {
        var service = softGet(ctx, 'remote.contextClassificationSettings')
        if (!service || typeof service[method] !== 'function') throw new Error('API unavailable. Reload the plugin on the Host.')
        return method === 'read' ? service.read() : service[method](argument)
      }).then(unwrapResult)
    }

    // Settings use a dedicated Remote service and never append conversation commands.
    function unwrapResult(value) {
      if (value && typeof value === 'object' && 'ok' in value) {
        if (value.ok !== true) {
          var error = value.error
          throw new Error(error && error.message ? error.message : String(error || 'Request failed'))
        }
        return value.value
      }
      return value
    }

    // The DSH Menu owns focus, keyboard navigation, selection marks, and theme styling.
    function Select(props) {
      var openState = React.useState(false)
      var open = openState[0]
      var setOpen = openState[1]
      var options = props.options || []
      var current = options.filter(function (option) { return option.value === props.value })[0]
      var Menu = primitives && primitives.Menu
      var Chevron = primitives && primitives.IconChevronDownOutlineRegular
      if (!Menu) {
        return h('select', {
          className: 'cc-select-trigger',
          value: props.value,
          disabled: props.disabled,
          'aria-label': props.label,
          onChange: function (event) { props.onPick(event.target.value) },
        }, options.map(function (option) {
          return h('option', { key: option.value, value: option.value }, option.label)
        }))
      }
      return h(Menu, {
        open: open && !props.disabled,
        onClose: function () { setOpen(false) },
        portal: true,
        align: 'end',
        selectedId: props.value,
        items: options.map(function (option) { return { id: option.value, label: option.label } }),
        onSelect: function (id) {
          setOpen(false)
          if (!props.disabled && id !== props.value) props.onPick(id)
        },
        anchor: h('button', {
          type: 'button',
          className: 'cc-select-trigger',
          'aria-haspopup': 'menu',
          'aria-expanded': open && !props.disabled,
          'aria-label': props.label,
          disabled: props.disabled,
          onClick: function () { setOpen(!open) },
        }, current ? current.label : String(props.value),
        Chevron ? h(Chevron, { 'aria-hidden': true }) : h('span', { 'aria-hidden': true }, '⌄')),
      })
    }

    function PolicyRow(props) {
      var key = props.name
      var control = props.control
      // Optimistic: the control shows the value the person chose at once, and
      // reverts only when the write reports a failure.
      var valueState = React.useState(props.value)
      var value = valueState[0]
      var setValue = valueState[1]
      var draftState = React.useState(String(props.value === undefined ? '' : JSON.stringify(props.value)))
      var draft = draftState[0]
      var setDraft = draftState[1]
      var busyState = React.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var errorState = React.useState('')
      var error = errorState[0]
      var setError = errorState[1]

      React.useEffect(function () {
        setValue(props.value)
        setDraft(JSON.stringify(props.value))
      }, [props.value])

      var run = function (patch, optimistic) {
        setBusy(true)
        setError('')
        if (optimistic !== undefined) setValue(optimistic)
        Promise.resolve().then(function () { return props.write(patch) }).then(function () {
          setBusy(false)
        }).catch(function (failure) {
          setBusy(false)
          setValue(props.value)
          setError(String(failure && failure.message ? failure.message : failure))
        })
      }

      var change = function (next, optimistic) {
        var patch = {}
        patch[key] = next
        run(patch, optimistic)
      }

      var text = draft
      var dirty = draft !== JSON.stringify(props.value)
      var saveDraft = function () {
        if (props.disabled || busy || !dirty) return
        var next
        if (control === 'number') {
          if (!/^\d+$/.test(draft.trim()) || !Number.isSafeInteger(Number(draft))) {
            setError(props.t('settings.invalidNumber'))
            return
          }
          next = Number(draft)
          if (key === 'cards.budgetShare' && next > 100) {
            setError(props.t('settings.invalidShare'))
            return
          }
        } else {
          try { next = JSON.parse(draft) } catch { next = null }
          if (!Array.isArray(next) || !next.every(function (item) { return typeof item === 'string' })) {
            setError(props.t('settings.invalidArray'))
            return
          }
        }
        change(next, next)
      }
      var input
      if (control === 'boolean') {
        input = h(Select, {
          label: props.label,
          disabled: props.disabled || busy,
          value: value ? 'true' : 'false',
          options: [
            { value: 'true', label: props.t('settings.on') },
            { value: 'false', label: props.t('settings.off') },
          ],
          onPick: function (next) { change(next === 'true', next === 'true') },
        })
      } else if (control === 'enum') {
        input = h(Select, {
          label: props.label,
          disabled: props.disabled || busy,
          value: String(value),
          options: [
            { value: 'none', label: props.t('settings.scopeNone') },
            { value: 'family', label: props.t('settings.scopeFamily') },
          ],
          onPick: function (next) { change(next, next) },
        })
      } else {
        input = h('input', {
          className: 'cc-input',
          value: text,
          spellCheck: false,
          name: key,
          autoComplete: 'off',
          inputMode: control === 'number' ? 'numeric' : 'text',
          'aria-label': props.label,
          'aria-invalid': error !== '' ? 'true' : undefined,
          'aria-describedby': 'cc-note-' + key + (error ? ' cc-error-' + key : ''),
          disabled: props.disabled || busy,
          onChange: function (event) {
            setDraft(event.target.value)
            setError('')
          },
          onKeyDown: function (event) {
            if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
              event.preventDefault()
              saveDraft()
            }
          },
        })
      }

      return h('div', { className: 'cc-row' + (control === 'array' ? ' cc-row-wide' : '') },
        h('div', null,
          h('div', { className: 'cc-row-name' }, props.label),
          h('div', { className: 'cc-row-note', id: 'cc-note-' + key },
            props.note + ' · ' + props.t('settings.default') + ' ' + show(props.fallback)),
          error === '' ? null : h('div', { className: 'cc-row-error', id: 'cc-error-' + key, role: 'alert' }, error),
          control === 'number' || control === 'array'
            ? h('div', { className: 'cc-draft-status', role: 'status' }, busy ? props.t('settings.saving') : dirty ? props.t('settings.unsaved') : '')
            : null),
        input,
        h('div', { className: 'cc-actions' },
          control === 'boolean' || control === 'enum' ? null : h('button', {
            type: 'button',
            className: 'cc-btn',
            disabled: props.disabled || busy || !dirty,
            onClick: saveDraft,
          }, busy ? props.t('settings.saving') : props.t('settings.set')),
          h('button', {
            type: 'button',
            className: 'cc-btn',
            disabled: props.disabled || busy || !props.isSet,
            onClick: function () { change(null) },
          }, props.t('settings.reset'))))
    }
    function show(value) {
      if (Array.isArray(value)) return JSON.stringify(value)
      if (typeof value === 'boolean') return value ? 'true' : 'false'
      return String(value)
    }

    function SettingsBody(props) {
      var t = props.t
      var lang = props.lang
      var state = props.state
      var snapshot = state.snapshot
      // Settings use persisted dotted keys; policy contains the effective Host config.
      var policy = (snapshot && snapshot.values) || {}
      if (snapshot && !snapshot.values) {
        var legacy = snapshot.policy || {}
        var legacyKeys = {
          'protected.enabled': 'protectedContextEnabled',
          'protected.maxBytes': 'protectedMaxBytes',
          'protected.files': 'protectedFiles',
          'cards.adaptive': 'adaptiveCards',
          'cards.budgetShare': 'cardBudgetShare',
          'cards.maxPerStep': 'maxCardsPerPass',
          'cards.maxPerSession': 'maxCardsPerSession',
          'cards.maxChars': 'maxCardChars',
          'cards.thresholdChars': 'thresholdChars',
          'lanes.budgetShare': 'l3BudgetShare',
          'lanes.keepRecent': 'keepRecentResults',
          'lanes.protectedTools': 'protectedTools',
          'l1.anchors': 'l1Anchors',
          'l1.anchorMaxIds': 'l1AnchorMaxIds',
          'subagents.allowCards': 'allowSubagentCards',
          'subagents.allowRecall': 'allowSubagentRecall',
          'sharing.scope': 'sharingScope',
          'recall.budgetChars': 'recallBudgetChars',
          'lanes.cacheAware': 'cacheAware',
          'lanes.cacheFactor': 'cacheFactor',
        }
        Object.keys(DEFAULTS).forEach(function (key) {
          if (legacy[key] !== undefined) policy[key] = legacy[key]
          else if (legacy[legacyKeys[key]] !== undefined) policy[key] = legacy[legacyKeys[key]]
        })
        if (policy['cards.maxChars'] === undefined &&
            typeof legacy.headChars === 'number' && typeof legacy.tailChars === 'number') {
          policy['cards.maxChars'] = legacy.headChars + legacy.tailChars
        }
      }
      var defaults = (snapshot && snapshot.defaults) || {}
      var explicit = (snapshot && snapshot.explicit) || []

      var keys = Object.keys(DEFAULTS)
      keysOf(policy).concat(keysOf(defaults)).forEach(function (key) {
        if (keys.indexOf(key) < 0 && GROUPS.indexOf(groupOf(key)) >= 0) keys.push(key)
      })
      var groups = GROUPS.filter(function (group) {
        return keys.some(function (key) { return groupOf(key) === group })
      })

      if (!snapshot) {
        return h('section', { className: 'cc-page', 'aria-busy': state.busy },
          h('div', { className: 'cc-head' }, t('section.title')),
          h('div', { className: state.error ? 'cc-error' : 'cc-note', role: state.error ? 'alert' : 'status' },
            state.error || t('common.loading')),
          state.error ? h('button', { type: 'button', className: 'cc-btn', onClick: props.refresh, disabled: state.busy }, t('settings.reload')) : null)
      }
      return h('section', { className: 'cc-page', 'aria-busy': state.busy },
        h('div', { className: 'cc-head' },
          h('span', null, t('section.title')),
          h('span', { className: 'cc-actions' },
            h('button', { type: 'button', className: 'cc-btn', onClick: props.refresh, disabled: state.busy },
              state.busy ? t('common.loading') : t('settings.reload')))),
        h('div', { className: 'cc-rule' }),
        h('div', { className: 'cc-note' }, t('section.intro')),
        state.error ? h('div', { className: 'cc-error', role: 'status', style: { marginTop: '8px' } }, state.error) : null,
        groups.map(function (group) {
          var names = GROUP_LABELS[group] || [group, group]
          return h('div', { key: group },
            h('div', { className: 'cc-group' }, lang === 'zh' ? names[0] : names[1]),
            h('div', { className: 'cc-settings-grid' },
            keys.filter(function (key) { return groupOf(key) === group }).map(function (key) {
              var label = LABELS[key] || [key, key, '', '']
              var value = policy[key]
              if (value === undefined) value = defaults[key]
              if (value === undefined) value = DEFAULTS[key]
              return h(PolicyRow, {
                key: key,
                name: key,
                t: t,
                control: controlOf(key, value),
                label: lang === 'zh' ? label[0] : label[1],
                note: lang === 'zh' ? label[2] : label[3],
                value: value,
                fallback: defaults[key] === undefined ? DEFAULTS[key] : defaults[key],
                isSet: explicit.indexOf(key) >= 0,
                disabled: state.busy || !props.canWrite,
                write: props.write,
              })
            })))
        }),
        snapshot && snapshot.storeRoot ? h('div', { className: 'cc-note cc-mono', style: { marginTop: '10px' } }, snapshot.storeRoot) : null)
    }

    function makeSettingsPage(ctx) {
      function requestSettings(method, patch) { return callSettings(ctx, method, patch) }
      return function SettingsPage() {
        var t = React.useMemo(function () { return translator(ctx) }, [])
        var stateHook = React.useState({ snapshot: null, error: '', busy: true })
        var state = stateHook[0]
        var setState = stateHook[1]

        var refresh = React.useCallback(function () {
          setState(function (prev) { return { snapshot: prev.snapshot, error: '', busy: true } })
          try {
            return requestSettings('read').then(function (snapshot) {
              setState({ snapshot: snapshot, error: '', busy: false })
              return true
            }).catch(function (error) {
              setState(function (prev) {
                return { snapshot: prev.snapshot, error: t('settings.readFailed') + '：' + String(error && error.message ? error.message : error), busy: false }
              })
              return false
            })
          } catch (error) {
            setState(function (prev) {
              return { snapshot: prev.snapshot, error: t('settings.readFailed') + '：' + String(error && error.message ? error.message : error), busy: false }
            })
            return Promise.resolve(false)
          }
        }, [])

        React.useEffect(function () { refresh() }, [refresh])

        var write = function (patch) {
          return requestSettings('update', patch).then(function (result) {
            var rejected = result && result.rejected
            if (Array.isArray(rejected) && rejected.length > 0) {
              throw new Error(rejected.map(function (entry) { return entry.key + ': ' + entry.note }).join('; '))
            }
            return refresh().then(function (ok) {
              if (!ok) throw new Error(t('settings.readFailed'))
            })
          })
        }

        try {
          return h(SettingsBody, {
            t: t,
            lang: languageOf(),
            state: state,
            canWrite: true,
            refresh: refresh,
            write: write,
          })
        } catch (error) {
          return h('div', { className: 'cc-error' }, t('settings.failed') + ': ' + String(error && error.message ? error.message : error))
        }
      }
    }

    /**
     * Navigation glyph: three lanes that narrow as they go down, stroked in
     * `currentColor` so it is black on a light theme and white on a dark one,
     * on a transparent background. Nothing filled, nothing coloured.
     */
    function SectionIcon(props) {
      var edge = props && typeof props.size === 'number' && props.size > 0 ? props.size : 16
      var dim = props && props.active === false
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        'aria-hidden': 'true',
        style: { display: 'block', opacity: dim ? 0.72 : 1 },
      },
      h('rect', { x: 3.4, y: 4.4, width: 17.2, height: 4.2, rx: 1.6 }),
      h('rect', { x: 3.4, y: 10.3, width: 11.4, height: 4.2, rx: 1.6 }),
      h('rect', { x: 3.4, y: 16.2, width: 6.2, height: 4.2, rx: 1.6 }))
    }

    // ── entry ─────────────────────────────────────────────────────────────

    function apply(ctx) {
      ensureStyles()
      var Dock = makeDock(ctx)
      var SettingsPage = makeSettingsPage(ctx)

      try {
        ctx.effect(function () {
          return ctx.locale.register(NS, STRINGS)
        }, 'context-classification: dictionaries')
      } catch {
        // no locale service: translator() already covers both languages
      }

      ctx.slots.inject(DOCK, function* () {
        yield ctx.slots.register({
          name: DOCK,
          id: 'context-classification.cards',
          order: 2,
          label: 'context',
        }, Dock)
      })

      ctx.slots.inject(SECTION, function* () {
        yield ctx.slots.register({
          name: SECTION,
          id: SECTION_ID,
          order: 30,
          label: function () { return translator(ctx)('section.title') },
          locale: NS,
        }, SettingsPage)
      })

      ctx.slots.inject(SECTION_ICON, function* () {
        yield ctx.slots.register({
          name: SECTION_ICON,
          id: SECTION_ID,
          locale: NS,
        }, SectionIcon)
      })
    }

    return { apply: apply, inject: ['slots', 'remote', 'locale'] }
  },
})
