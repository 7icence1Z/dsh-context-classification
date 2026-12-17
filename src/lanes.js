/**
 * Typed lanes: classify what the current surface actually holds.
 *
 * The lane taxonomy is the product vocabulary, not a rendering detail:
 *
 * | lane | holds | policy |
 * |---|---|---|
 * | L1 user intent | `user/message` from the person | never rewritten |
 * | L2 decisions | compaction summaries and checkpoints | never rewritten by this plugin |
 * | L3 tool output | `tool/result` text | replaced by an index card |
 * | L3b call arguments | `tool-call` blocks inside assistant messages | untouched |
 * | assistant | assistant prose | untouched |
 * | thinking | reasoning blocks | untouched |
 * | system | `system/message` | untouched |
 * | cards | L3 nodes this plugin already elided | untouched |
 *
 * Measurement is derived from the live surface, so it answers "what is in the
 * window right now", not "what was written historically".
 *
 * @module dsh-context-classification/lanes
 */

import { isCardText } from './cards.js'
import { cardHeader } from './adaptive.js'
import { codePointLength, textOf } from './text.js'

/** Ordered lane catalog; the report prints in this order. */
export const LANES = Object.freeze([
  { key: 'tool-output', label: 'L3 tool output', policy: 'card-ified' },
  { key: 'tool-call-args', label: 'L3b call arguments', policy: 'kept' },
  { key: 'user', label: 'L1 user intent', policy: 'kept' },
  { key: 'summary', label: 'L2 summaries', policy: 'kept' },
  { key: 'system', label: 'system prompt', policy: 'kept' },
  { key: 'assistant', label: 'assistant prose', policy: 'kept' },
  { key: 'thinking', label: 'reasoning', policy: 'kept' },
  { key: 'cards', label: 'index cards', policy: 'kept' },
  { key: 'images', label: 'images', policy: 'kept' },
  { key: 'other', label: 'other', policy: 'kept' },
])

const LANE_LABEL = new Map(LANES.map(lane => [lane.key, lane.label]))

/**
 * Rough token estimate for mixed Chinese/English text.
 *
 * Tokenizers differ, so this is a heuristic: CJK code points cost about half a
 * token each, Latin text about a third. It exists to make the report readable,
 * not to replace `ctx.tokenMeter`.
 *
 * @param {string} text sample text.
 * @returns {number} estimated tokens.
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  const sample = text.length > 6000 ? text.slice(0, 6000) : text
  let cjk = 0
  let total = 0
  for (const char of sample) {
    total++
    const code = char.codePointAt(0) ?? 0
    if (
      (code >= 0x3040 && code <= 0x30ff) // kana
      || (code >= 0x3400 && code <= 0x4dbf) // CJK ext A
      || (code >= 0x4e00 && code <= 0x9fff) // CJK
      || (code >= 0xac00 && code <= 0xd7af) // hangul
      || (code >= 0xf900 && code <= 0xfaff) // CJK compatibility
      || (code >= 0xff00 && code <= 0xffef) // fullwidth forms
    ) cjk++
  }
  if (total === 0) return 0
  const sampleTokens = cjk * 0.55 + (total - cjk) / 3.6
  // Extrapolate the sample's density to the whole string.
  const scale = codePointLength(text) / total
  return Math.max(1, Math.round(sampleTokens * scale))
}

/**
 * Bucket one content block by lane.
 * @param {{ type?: string, text?: string, arguments?: unknown }} block content block.
 * @param {string} role owning message role.
 * @param {string} sourceKind message `source.kind`, when known.
 * @returns {string} lane key.
 */
export function laneOfBlock(block, role, sourceKind) {
  if (block === null || typeof block !== 'object') return 'other'
  const type = typeof block.type === 'string' ? block.type : ''
  if (type === 'text') {
    // A card belongs to the lane that replaced it, not to the lane it came
    // from: otherwise the report would claim L3 is huge after it was fixed.
    if (isCardText(block.text ?? '')) return 'cards'
    if (role === 'tool') return 'tool-output'
    if (role === 'user') return sourceKind === undefined || sourceKind === 'user' ? 'user' : 'summary'
    if (role === 'assistant') return 'assistant'
    if (role === 'system') return 'system'
    if (role === 'developer') return 'system'
    return 'other'
  }
  if (type === 'image' || type === 'image_url') return 'images'
  if (type === 'reasoning' || type === 'thinking' || type === 'reasoning_text') return 'thinking'
  if (type === 'tool-call' || type === 'tool_call' || type === 'tool-use' || type === 'function_call') {
    return 'tool-call-args'
  }
  // Unknown block that still carries call arguments is L3b by shape.
  if (block.arguments !== undefined) return 'tool-call-args'
  return 'other'
}

/**
 * Measure the current surface by lane.
 * @param {object} session live session (anything with `surface.nodes`, `eventAt`, `deriveEventMessage`).
 * @returns {{
 *   lanes: { key: string, label: string, policy: string, nodes: number, chars: number, tokens: number }[],
 *   totalChars: number,
 *   totalTokens: number,
 *   nodes: number,
 *   cardNodes: number,
 *   tombstoneNodes: number,
 * }} measurement.
 */
export function measureSession(session, visibleSizes) {
  const totals = new Map(LANES.map(lane => [lane.key, { nodes: 0, chars: 0, tokens: 0 }]))
  let totalChars = 0
  let totalTokens = 0
  let nodes = 0
  let cardNodes = 0
  const surfaceCards = []
  const retention = { evidence: 0, standard: 0, compact: 0, index: 0, cardChars: 0 }
  let tombstoneNodes = 0
  // "summary" is a catch-all for user-role messages the harness wrote itself. A
  // compaction checkpoint is one of those, but so are goal rounds, schedule
  // deliveries and approval echoes — and a surface holds at most one checkpoint,
  // so a large summary lane is usually notices, not compaction. Keep the kinds
  // apart before blaming compaction for it.
  const sourceKinds = new Map()

  const seqs = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
  for (const seq of seqs) {
    let event
    let message
    try {
      event = session.eventAt(seq)
      if (event === undefined || event === null) continue
      message = session.deriveEventMessage(event)
    } catch {
      continue
    }
    if (message === null || message === undefined) continue
    nodes++
    const sourceKind = typeof message.source?.kind === 'string' ? message.source.kind : undefined
    const blocks = Array.isArray(message.content) ? message.content : []
    let messageChars = 0
    let primary = 'other'
    let primaryChars = -1
    for (const block of blocks) {
      const lane = laneOfBlock(block, message.role, sourceKind)
      const text = textOf([block])
      const chars = text.length > 0 ? codePointLength(text) : 0
      const bucket = totals.get(lane) ?? totals.get('other')
      bucket.nodes++
      bucket.chars += chars
      bucket.tokens += estimateTokens(text)
      messageChars += chars
      if (chars > primaryChars) { primaryChars = chars; primary = lane }
    }
    if (primary === 'cards') {
      cardNodes++
      const header = textOf(message.content).split('\n', 1)[0]
      const card = message.role === 'tool' && cardHeader(header)
      if (card) {
        retention[card.tier]++
        retention.cardChars += messageChars
        visibleSizes?.set(card.id, messageChars)
      }
      const match = /^\[cc-card\s+([^\s\]·]+)[^\]]*\]\s*(.*)$/.exec(header)
      const original = /([\d,]+)\s+chars/.exec(header)
      surfaceCards.push({
        id: match?.[1] ?? String(seq),
        tool: match?.[2]?.split(/\s+output\b/, 1)[0] ?? '',
        chars: original ? Number(original[1].replaceAll(',', '')) : messageChars,
        cardChars: messageChars,
      })
    }
    if (primary === 'summary') {
      const kind = sourceKind ?? 'unknown'
      const entry = sourceKinds.get(kind) ?? { nodes: 0, chars: 0 }
      entry.nodes++
      entry.chars += messageChars
      sourceKinds.set(kind, entry)
    }
    if (/^\[cc-card [^\]]*· (?:superseded|narrowed)\]/.test(textOf(blocks))) tombstoneNodes++
    totalChars += messageChars
    totalTokens += estimateTokens(textOf(blocks))
  }

  const lanes = LANES.map(lane => ({
    key: lane.key,
    label: LANE_LABEL.get(lane.key) ?? lane.key,
    policy: lane.policy,
    nodes: totals.get(lane.key)?.nodes ?? 0,
    chars: totals.get(lane.key)?.chars ?? 0,
    tokens: totals.get(lane.key)?.tokens ?? 0,
  }))
  const summaryKinds = [...sourceKinds.entries()]
    .map(([kind, entry]) => ({ kind, nodes: entry.nodes, chars: entry.chars }))
    .sort((a, b) => b.chars - a.chars)
  return { lanes, totalChars, totalTokens, nodes, cardNodes, tombstoneNodes, summaryKinds, retention, surfaceCards: surfaceCards.slice(-60).reverse() }
}

export function adaptiveStatus(measurement, live) {
  return { enabled: Boolean(live.enabled && live.adaptiveCards), budgetShare: live.cardBudgetShare,
    totalChars: measurement.totalChars, ...measurement.retention }
}

/**
 * Render a measurement as a fixed-width report for the model and the person.
 * @param {ReturnType<typeof measureSession>} measurement measured lanes.
 * @param {{ stored: { count: number, chars: number }, storeRoot: string, enabled: boolean,
 *   stale?: { id: string, turn: number | null, gist: string }[] }} extra store facts.
 * @returns {string} report text.
 */
export function formatReport(measurement, extra) {
  const rows = measurement.lanes.filter(lane => lane.chars > 0)
  const width = Math.max(...rows.map(row => row.label.length), 12)
  const lines = [
    `context lanes — ${measurement.nodes} surface nodes, ~${measurement.totalTokens.toLocaleString('en-US')} tokens`,
    '',
    `${'lane'.padEnd(width)}  ${'nodes'.padStart(6)}  ${'chars'.padStart(10)}  ${'tokens'.padStart(9)}  share`,
  ]
  for (const row of rows) {
    const share = measurement.totalChars === 0 ? 0 : (row.chars / measurement.totalChars) * 100
    lines.push(
      `${row.label.padEnd(width)}  ${String(row.nodes).padStart(6)}  `
      + `${row.chars.toLocaleString('en-US').padStart(10)}  ${String(row.tokens).padStart(9)}  ${share.toFixed(1)}%`
    )
  }
  const kinds = Array.isArray(measurement.summaryKinds) ? measurement.summaryKinds : []
  if (kinds.length > 0) {
    // Which harness-written messages make up the catch-all lane. A compaction
    // checkpoint can only be present once, so a long list of other kinds means
    // the lane is notices, and eliding those is a different decision from
    // shrinking a checkpoint.
    const parts = kinds.map(entry => `${entry.kind} ${entry.nodes}n/${entry.chars.toLocaleString('en-US')}c`)
    lines.push(`  summary lane by source kind: ${parts.join(' · ')}`)
  }
  lines.push('')
  lines.push(`index cards on the surface: ${measurement.cardNodes} (of which supersession tombstones: ${measurement.tombstoneNodes})`)
  lines.push(`originals stored for this session: ${extra.stored.count} (${extra.stored.chars.toLocaleString('en-US')} chars)`)
  lines.push(`store: ${extra.storeRoot}`)
  lines.push(`rewriting: ${extra.enabled ? 'enabled' : 'disabled'}`)
  const stale = Array.isArray(extra.stale) ? extra.stale : []
  if (stale.length > 0) {
    lines.push('')
    lines.push('L1 change candidates (wording only — nothing was changed; record it with context_supersede):')
    for (const entry of stale) {
      const where = entry.turn === null || entry.turn === undefined ? '' : ` (turn ${entry.turn})`
      lines.push(`  ${entry.id}${where}: ${entry.gist}`)
    }
  }
  lines.push('')
  lines.push('Token counts are estimates (CJK ≈ 0.55, Latin ≈ 1/3.6 per character); the harness token meter remains authoritative.')
  const ledger = Array.isArray(extra.cardLedger) ? extra.cardLedger : []
  if (ledger.length > 0) {
    const width = Math.max(...ledger.map(card => card.id.length), 6)
    lines.push('')
    lines.push(`card ledger (newest first): ${ledger.length} card(s)`)
    for (const card of ledger) {
      const label = card.tool !== '' ? card.tool : card.kind
      // A user archive is not a card, and a record written before card sizes were
      // stored has no number to show. Say so instead of printing a fake 0.
      const outcome = card.kind === 'user'
        ? 'archived verbatim'
        : card.cardChars === 0
          ? 'card size not recorded'
          : `${card.cardChars.toLocaleString('en-US').padStart(5)} card  (-${Math.max(0, card.chars - card.cardChars).toLocaleString('en-US')})`
      lines.push(`${card.id.padEnd(width)}  ${label.padEnd(12)}  ${card.chars.toLocaleString('en-US').padStart(9)} chars  ${outcome}`)
    }
  }
  if (extra.reportPath) {
    lines.push('')
    lines.push(`report: ${extra.reportPath}`)
  }
  return lines.join('\n')
}
