/**
 * Model-facing tools: `context_recall` and `context_lanes`.
 *
 * These are registered as plain tool definitions (no `defineTool` import) so
 * the plugin keeps zero runtime dependencies on harness packages and installs
 * into a profile without resolution ambiguity.
 *
 * @module dsh-context-classification/tools
 */

import { recallOriginal } from './recall.js'
import { adaptiveStatus, formatReport, measureSession } from './lanes.js'
import { noteRecall } from './adaptive.js'
import { staleCandidates, supersede } from './supersede.js'
import { POLICY_SCHEMA, MODEL_FORBIDDEN_KEYS, applyPolicy, valuesForConfig, policyPath as policyPathOf, readPolicy, writePolicy } from './policy.js'
import { renderReportHtml } from './report.js'
import { sessionScope, storeKeyFor } from './scope.js'

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Write the HTML report beside this session's originals and return its path. */
function writeReport(model) {
  const dir = join(model.storeRoot, String(model.storeKey).replace(/[^A-Za-z0-9._-]/g, '_'))
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'report.html')
  writeFileSync(target, renderReportHtml(model), 'utf8')
  return target
}

/**
 * Render one recall result as model-facing text.
 * @param {import('./recall.js').RecallResult} value recall outcome.
 * @returns {{ type: 'text', text: string }[]} content blocks.
 */
export function renderRecall(value) {
  if (value.integrity && value.found && value.text === undefined && !value.matches) {
    return [{ type: 'text', text: `[${value.id}] ${value.integrity} · ${value.chars} chars · ${value.note}` }]
  }
  const lines = []
  if (!value.found) {
    lines.push(`[context_recall] not found: ${value.id ?? '(no id)'}`)
    if (value.note !== undefined) lines.push(value.note)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const source = value.source !== undefined && value.source !== 'local' ? ` · inherited from session ${value.source}` : ''
  const label = value.kind === 'user' || value.kind === 'assistant'
    ? `${value.kind} message`
    : value.tool === '' || value.tool === undefined ? 'tool output' : `${value.tool} output`
  lines.push(
    `[context_recall ${value.id}] ${label}`
    + ` · ${(value.chars ?? 0).toLocaleString('en-US')} chars · ${(value.lines ?? 0).toLocaleString('en-US')} lines${source}`,
  )
  if (value.matches !== undefined) {
    lines.push(`${value.matches.length} matching line(s)${value.truncated === true ? ' (capped)' : ''}:`)
    for (const match of value.matches) lines.push(`L${match.line}: ${match.text}`)
    if (value.matches.length === 0) lines.push('(no line matched; try a shorter pattern or mode "slice")')
  } else if (typeof value.text === 'string') {
    lines.push(value.text)
    if (value.truncated === true) lines.push('[truncated]')
  }
  if (typeof value.note === 'string' && value.note.length > 0) lines.push(`note: ${value.note}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Register both tools on the tool registry.
 * @param {object} ctx plugin context carrying `tools`.
 * @param {object} deps resolved dependencies.
 * @param {object} deps.config resolved plugin config.
 * @param {import('./store.js').OriginalStore} deps.store originals store.
 * @param {{ stats: () => { landed: number, charsSaved: number, passes: number } }} deps.telemetry process-wide counters.
 * @returns {void}
 */
/**
 * Drop `undefined` members before a value crosses the tool boundary.
 *
 * The harness validates tool output as *lossless* JSON: an `undefined` property
 * disappears on `JSON.stringify`, so a result like `{ note: undefined }` is
 * rejected at runtime even though it looks harmless here.
 *
 * @param {unknown} value result about to be returned from `execute`.
 * @returns {unknown} the same shape without undefined members.
 */
export function lossless(value) {
  // `undefined` in an array would serialize as `null`, which is just as lossy.
  if (Array.isArray(value)) return value.filter(item => item !== undefined).map(lossless)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = lossless(item)
    }
    return out
  }
  return value
}

export function registerTools(ctx, { config, store, telemetry, getProtectedStatus }) {
  /**
   * The config in force *now*: installed config, live policy on top, and the store
   * key this agent should read and write through.
   *
   * Read per call rather than cached, so a settings change lands on the next tool
   * call without a reload. One small JSON read is cheaper than a stale answer.
   */
  const liveFor = session => {
    const policy = readPolicy(store.root)
    const live = applyPolicy(config, policy.values, policy.explicit)
    const values = valuesForConfig(live)
    return {
      ...live,
      storeKey: storeKeyFor(store.root, session, values),
      policy: values,
      explicit: policy.explicit,
      rejected: policy.rejected,
    }
  }

  ctx.tools.register({
    name: 'context_recall',
    description:
      'Read back the verbatim original of one elided tool output. Cards in the conversation look like '
      + '"[cc-card r4213] … elided"; pass that id here. Use mode "grep" to find a line instead of reading '
      + 'a huge result, or mode "slice" with offset/limit to page through it. Results are budgeted.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card id exactly as printed on the card, e.g. "r4213".' },
        mode: {
          type: 'string',
          enum: ['full', 'grep', 'slice', 'verify'],
          description: 'full returns the text or its head and tail, grep finds matching lines, slice pages by offset, verify checks integrity without returning text.',
        },
        pattern: { type: 'string', description: 'grep mode: JavaScript regular expression, case-insensitive.' },
        offset: { type: 'integer', description: 'slice mode, and page start for a budgeted full read: code-point offset.' },
        limit: { type: 'integer', description: 'slice mode, and page size for a budgeted full read: code points.' },
        maxMatches: { type: 'integer', description: 'grep mode: maximum matching lines, default 40, max 200.' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          found: { type: 'boolean' },
          integrity: { type: 'string', enum: ['verified', 'legacy', 'invalid', 'missing'] },
          tool: { type: 'string' },
          chars: { type: 'integer' },
          lines: { type: 'integer' },
          text: { type: 'string' },
          matches: {
            type: 'array',
            items: { type: 'object', properties: { line: { type: 'integer' }, text: { type: 'string' } } },
          },
          truncated: { type: 'boolean' },
          note: { type: 'string' },
          source: { type: 'string' },
        },
        required: ['id', 'found'],
        additionalProperties: true,
      },
      render: (_args, value) => renderRecall(value),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined || session === null) {
        throw new Error('context_recall needs a calling agent session; it cannot run outside one')
      }
      const live = liveFor(session)
      if (sessionScope(session).isSubagent && live.allowSubagentRecall === false) {
        return lossless({ id: args?.id, found: false, note: 'policy: recall is disabled for subagents (subagents.allowRecall)' })
      }
      const family = live.policy?.['sharing.scope'] === 'family' ? live.storeKey : null
      const value = recallOriginal(store, live.storeKey, args, { budgetChars: live.recallBudgetChars, family })
      if (live.adaptiveCards && value.found && value.source === 'local' && (value.text || value.matches?.length)
          && live.storeKey === String(session.id)) noteRecall(session, value.id)
      return lossless(value)
    },
  })

  ctx.tools.register({
    name: 'context_lanes',
    description:
      'Report how the current context window is actually composed: characters and estimated tokens per typed lane '
      + '(user intent, tool output, call arguments, summaries, system prompt, reasoning, index cards), plus how many '
      + 'originals this plugin has elided. Use it to decide whether tool output or history is filling the window.',
    parameters: {
      type: 'object',
      properties: {
        cards: {
          type: 'boolean',
          description: 'Also list the index cards this session holds: id, tool, original characters, card size, and what each saved.',
        },
        html: {
          type: 'boolean',
          description: 'Write a self-contained report.html next to the originals and return its path: lanes, cards, and the policy in force.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          nodes: { type: 'integer' },
          summaryKinds: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string' },
                nodes: { type: 'integer' },
                chars: { type: 'integer' },
              },
            },
          },
          reportPath: { type: 'string' },
          cardLedger: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                kind: { type: 'string' },
                tool: { type: 'string' },
                chars: { type: 'integer' },
                cardChars: { type: 'integer' },
                at: { type: 'integer' },
              },
            },
          },
          totalChars: { type: 'integer' },
          totalTokens: { type: 'integer' },
          cardNodes: { type: 'integer' },
          tombstoneNodes: { type: 'integer' },
          lanes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
                policy: { type: 'string' },
                nodes: { type: 'integer' },
                chars: { type: 'integer' },
                tokens: { type: 'integer' },
              },
            },
          },
          stored: { type: 'object', properties: { count: { type: 'integer' }, chars: { type: 'integer' } } },
          storeRoot: { type: 'string' },
          enabled: { type: 'boolean' },
          protected: { type: 'object', additionalProperties: true },
          adaptive: { type: 'object', additionalProperties: true },
        },
        required: ['nodes', 'totalChars', 'lanes'],
        additionalProperties: true,
      },
      render: (_args, value) => [{
        type: 'text',
        text: formatReport(
          {
            lanes: value.lanes,
            totalChars: value.totalChars,
            totalTokens: value.totalTokens,
            nodes: value.nodes,
            cardNodes: value.cardNodes,
            tombstoneNodes: value.tombstoneNodes ?? 0,
          },
          {
            stored: value.stored,
            storeRoot: value.storeRoot,
            cardLedger: value.cardLedger,
            reportPath: value.reportPath,
            enabled: value.enabled,
            stale: value.staleCandidates ?? [],
          },
        ) + (value.adaptive?.enabled ? '\ncard retention: ' + JSON.stringify(value.adaptive) : '')
          + (value.protected ? '\nprotected context: ' + JSON.stringify(value.protected) : ''),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('context_lanes needs a calling agent session; it cannot run outside one')
      const live = liveFor(session)
      const visibleSizes = new Map()
      const measurement = measureSession(session, visibleSizes)
      const counts = telemetry.stats()
      const ledger = store.ledger(live.storeKey, 400).map(card => live.storeKey === String(session.id) && visibleSizes.has(card.id)
        ? { ...card, cardChars: visibleSizes.get(card.id) } : card)
      const reportPath = args?.html === true
        ? writeReport({
          measurement,
          stored: store.inventory(live.storeKey),
          cards: ledger,
          policy: live.policy,
          explicit: live.explicit,
          storeRoot: store.root,
          schema: POLICY_SCHEMA,
          storeKey: live.storeKey,
        })
        : ''
      return lossless({
        ...measurement,
        adaptive: adaptiveStatus(measurement, live),
        ...(typeof getProtectedStatus === 'function' ? { protected: getProtectedStatus(session) } : {}),
        stored: store.inventory(live.storeKey),
        cardLedger: args?.cards === true ? ledger.slice(0, 40) : [],
        reportPath,
        storeRoot: store.root,
        storeKey: live.storeKey,
        enabled: live.enabled,
        landed: counts.landed,
        charsSaved: counts.charsSaved,
        passes: counts.passes,
        staleCandidates: staleCandidates(session, store),
      })
    },
  })

  ctx.tools.register({
    name: 'context_supersede',
    description:
      'Record that a later message in this session overrides an earlier one, and replace the earlier text with a one-line tombstone. '
      + 'Both messages stay in their original order, so the newest statement is still read last; what this adds is that the dead text stops '
      + 'competing for attention, while its original stays recallable through context_recall. '
      + 'Use it when the person changes their mind: "you can do X" then "never do X". The target must be a user or assistant message (tool '
      + 'output is carded automatically) that the agent has already answered. A non-empty `scope` records the weaker relation — narrowing: '
      + 'only the part inside the scope is void, the rest still applies. Nothing is deleted, and the tombstone names the message that '
      + 'overrides it, so a later turn can audit the change.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Id of the message to tombstone: lane prefix plus surface seq, e.g. "u12". context_lanes lists candidates.',
        },
        by: {
          type: 'string',
          description: 'Id of the later message that overrides it, e.g. "u31". Must be newer than `id`.',
        },
        scope: {
          type: 'string',
          description:
            'Optional. The part that is now void. Leave empty when the whole statement is void (superseded); set it when only part of it '
            + 'is void (narrowed), e.g. "changing src/".',
        },
        reason: {
          type: 'string',
          description: 'Optional one-line reason kept in the store for audit; not shown in the window.',
        },
      },
      required: ['id', 'by'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', description: 'False when the request was refused; `note` says why.' },
          id: { type: 'string', description: 'Target id that was tombstoned.' },
          by: { type: 'string', description: 'Superseding id recorded in the link.' },
          kind: { type: 'string', description: 'superseded (whole statement void) or narrowed (only `scope` is void).' },
          chars: { type: 'number', description: 'Code-point length of the original text.' },
          tombstoneChars: { type: 'number', description: 'Code-point length of the tombstone that replaced it.' },
          saved: { type: 'number', description: 'Characters removed from the window; negative when a short statement costs more to tombstone than it occupied.' },
          grew: { type: 'boolean', description: 'True when this tombstone made the window slightly larger.' },
          alreadyDone: { type: 'boolean', description: 'True when the link was already recorded as at least this new.' },
          note: { type: 'string', description: 'Plain explanation of the outcome.' },
        },
        required: ['ok'],
        additionalProperties: false,
      },
      // Render output is a list of content blocks, never a bare string: the
      // harness reads `content.some(...)` on it and throws otherwise.
      render: (_args, value) => [{
        type: 'text',
        text: [
          value.ok === false
            ? `[context_supersede refused] ${value.note ?? 'no reason given'}`
            : `[context_supersede ${value.id} · ${value.kind}] overridden by ${value.by}`
              + (value.alreadyDone === true
                ? ' — already recorded, nothing changed'
                : ` · ${(value.saved ?? 0).toLocaleString('en-US')} chars`),
          ...(value.ok === false ? [] : [`original kept verbatim: context_recall {"id": "${value.id}"}`]),
        ].join('\n'),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined || session === null) {
        throw new Error('context_supersede requires a session; it only runs inside an agent turn')
      }
      const result = supersede(session, liveFor(session), store, args ?? {})
      if (result.ok === true && result.alreadyDone !== true) telemetry.recordTombstone?.(result.saved ?? 0)
      return lossless(result)
    },
  })

  ctx.tools.register({
    name: 'context_policy',
    description:
      'Read or change how context classification behaves at runtime — how many cards a step may make, how big a card '
      + 'may be, the L3 lane budget, whether subagents may make cards, and whether subagents share the index. '
      + 'Call with no arguments to read; pass "set" to change keys; pass "reset" to put keys back to their defaults. '
      + 'Changes apply from the next step and survive reloads. Writes are disabled by default: the policy belongs to the person and may be edited on its settings page, while the guarantee keys (anchors, sharing scope, subagent containment) are never model-writable.',
    parameters: {
      type: 'object',
      properties: {
        set: {
          type: 'object',
          description: 'Flat key/value pairs to change, e.g. {"cards.maxPerStep": 3, "sharing.scope": "family"}.',
          additionalProperties: true,
        },
        reset: {
          type: 'array',
          items: { type: 'string' },
          description: 'Keys to put back to their default values.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          changed: { type: 'array', items: { type: 'string' } },
          rejected: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, note: { type: 'string' } } } },
          values: { type: 'object', additionalProperties: true },
          explicit: { type: 'array', items: { type: 'string' } },
          schema: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => {
      const lines = [value.changed?.length > 0
        ? `[context_policy] ${value.changed.length} key(s) updated`
        : '[context_policy] no change']
      if (value.changed?.length > 0) lines.push(`  changed: ${value.changed.join(', ')}`)
      for (const entry of value.rejected ?? []) lines.push(`  rejected ${entry.key}: ${entry.note}`)
      lines.push('')
      lines.push('effective policy (default unless listed as set):')
      const explicit = new Set(value.explicit ?? [])
      for (const [key, spec] of Object.entries(value.schema ?? {})) {
        const mark = explicit.has(key) ? 'set' : 'default'
        lines.push(`  ${key.padEnd(24)} ${String(value.values?.[key] ?? spec.default).padEnd(10)} ${mark}`)
      }
      lines.push('')
      lines.push(`document: ${value.path}`)
      return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const patch = {}
      if (args?.set !== undefined && args.set !== null) {
        if (typeof args.set !== 'object' || Array.isArray(args.set)) throw new Error('`set` must be an object of policy keys')
        Object.assign(patch, args.set)
      }
      for (const key of args?.reset ?? []) patch[`reset.${key}`] = true
      const hasPatch = Object.keys(patch).length > 0

      // Policy is the person's document, not the model's. A tool result the
      // model reads can ask it to "call context_policy", and the keys that
      // matter most are the ones that weaken a guarantee: turning off user-
      // intent anchors hides instructions, widening the sharing scope exposes
      // other sessions, and relaxing subagent containment reaches into child
      // transcripts. Writes are therefore off unless the policy file itself
      // says otherwise, and even then the guarantee keys stay unwritable.
      const current = readPolicy(store.root)
      const effective = valuesForConfig(applyPolicy(config, current.values, current.explicit))
      const rejected = []
      let gated = patch
      if (hasPatch) {
        if (effective['tools.allowPolicyWrites'] !== true) {
          for (const entry of Object.entries(patch)) rejected.push({ key: entry[0].replace(/^reset\./, ''), note: 'policy writes are disabled; the person edits the policy, not the model (set tools.allowPolicyWrites to enable)' })
          gated = {}
        } else {
          gated = {}
          for (const [key, value] of Object.entries(patch)) {
            const bare = key.replace(/^reset\./, '')
            if (MODEL_FORBIDDEN_KEYS.includes(bare)) rejected.push({ key: bare, note: 'this key changes a guarantee, so only the settings page may change it' })
            else gated[key] = value
          }
        }
      }
      const wrote = Object.keys(gated).length > 0
      const write = wrote ? writePolicy(store.root, gated) : readPolicy(store.root)
      const saved = wrote ? readPolicy(store.root) : write
      return lossless({
        ok: rejected.length === 0,
        path: policyPathOf(store.root),
        changed: write.changed ?? [],
        rejected: [...rejected, ...(write.rejected ?? [])],
        values: valuesForConfig(applyPolicy(config, saved.values, saved.explicit)),
        explicit: saved.explicit,
        schema: POLICY_SCHEMA,
      })
    },
  })
}
