/**
 * The index card: what the model sees in place of an elided tool result.
 *
 * A card is deliberately self-describing. It names its own recall id, states
 * the original size, and shows the head and tail so a model that never calls
 * `context_recall` still sees how the output began and ended. The format is
 * stable because it is written into the durable log and replayed.
 *
 * @module dsh-context-classification/cards
 */

import { splitExcerpts } from './text.js'

/** First characters of every card; also the idempotence marker. */
export const CARD_PREFIX = '[cc-card '

/** Lane prefix for a card id: one letter, so `u12` and `r12` never collide. */
export const PREFIX_BY_TYPE = Object.freeze({
  'tool/result': 'r',
  'user/message': 'u',
  'assistant/message': 'a',
  'system/message': 's',
})

/**
 * Stable recall id for one surface node. The session log is append-only, so a
 * seq identifies the original forever, and a forked session inherits the same
 * card text with the same id.
 * @param {number} seq the shadowed event's seq.
 * @param {string} [prefix] lane prefix, `r` (tool result) by default.
 * @returns {string} recall id, e.g. `r4213`.
 */
export function cardId(seq, prefix = 'r') {
  return `${prefix}${seq}`
}

/**
 * Parse a recall id back to a surface seq.
 * @param {string} id `r4213`, `u31`, `4213`, or `  r4213 ` .
 * @returns {number | undefined} the seq, or undefined when malformed.
 */
export function parseCardId(id) {
  if (typeof id !== 'string') return undefined
  const match = /^\s*[a-z]?(\d{1,12})\s*$/i.exec(id)
  if (match === null) return undefined
  const seq = Number(match[1])
  return Number.isSafeInteger(seq) ? seq : undefined
}

/**
 * Whether one tool result already holds a card.
 * @param {string} text result text.
 * @returns {boolean} true for a card.
 */
export function isCardText(text) {
  return typeof text === 'string' && text.startsWith(CARD_PREFIX)
}

/**
 * Build the model-facing card text.
 * @param {object} input card facts.
 * @param {string} input.id recall id.
 * @param {string} input.tool tool name, or '' when unknown.
 * @param {number} input.chars original code-point length.
 * @param {number} input.lines original line count.
 * @param {number} input.turn turn the result belongs to.
 * @param {number} input.step step the result belongs to.
 * @param {string} input.text the original text.
 * @param {number} input.headChars leading characters to keep.
 * @param {number} input.tailChars trailing characters to keep.
 * @returns {string} card text.
 */
export function buildCard({ id, tool, chars, lines, turn, step, text, headChars, tailChars }) {
  const { head, tail } = splitExcerpts(text, headChars, tailChars)
  const where = Number.isFinite(turn) && Number.isFinite(step) ? `turn ${turn}, step ${step}` : 'earlier in this session'
  const who = tool === '' ? 'tool output' : `${tool} output`
  const facts = extractFacts(text)
  const lines$ = [
    `${CARD_PREFIX}${id}] ${who} elided — ${chars.toLocaleString('en-US')} chars / ${lines.toLocaleString('en-US')} lines (${where})`,
    `Original stored verbatim outside the window. Read it: context_recall {"id": "${id}"} `
      + `— or search it: {"id": "${id}", "mode": "grep", "pattern": "..."}`,
  ]
  if (facts.length > 0) lines$.push(`facts: ${facts.join(' · ')}`)
  // A stub card keeps no excerpt: it exists because the lane is over budget, not
  // because one result was too big. Its whole value is the recall id.
  if (headChars > 0) lines$.push(`--- first ${headChars} chars ---`, head)
  if (tailChars > 0 && tail.length > 0) lines$.push(`--- last ${tailChars} chars ---`, tail)
  lines$.push(`[cc-card ${id} end]`)
  return lines$.join('\n')
}

/**
 * Deterministic facts that survive carding.
 *
 * A card hides the body, and a model that cannot see the body may re-run the
 * work that produced it. These are the few readings a person would quote when
 * summarizing a result — exit status, the leading error, test tallies, touched
 * paths, the longest duration — extracted by pattern, never by a model, and
 * bounded so the facts line stays smaller than the excerpt it replaces.
 *
 * @param {string} text original result text.
 * @returns {string[]} short fact strings, in a stable order.
 */
export function extractFacts(text) {
  const flat = String(text ?? '').replace(/\r/g, '')
  const facts = []
  const exit = /\[exit code: (\d+)\]/i.exec(flat)
    ?? /\bexit(?:ed)?(?: with)? (?:code|status) (\d+)\b/i.exec(flat)
  if (exit !== null) facts.push(`exit ${exit[1]}`)

  const error = /\b([A-Za-z_$][\w.$]*(?:Error|Exception))\b(?::\s*([^\n]{0,90}))?/.exec(flat)
  if (error !== null) {
    const detail = error[2] === undefined ? '' : `: ${error[2].trim()}`
    facts.push(`${error[1]}${detail}`.slice(0, 130))
  }

  const fail = /#\s*fail(?:ed)? (\d+)/i.exec(flat) ?? /\b(\d+) (?:tests? )?failing\b/i.exec(flat)
  const pass = /#\s*pass(?:ed)? (\d+)/i.exec(flat)
  const tally = [pass === null ? '' : `${pass[1]} passed`, fail === null ? '' : `${fail[1]} failed`]
    .filter(part => part !== '')
  if (tally.length > 0) facts.push(tally.join(', '))

  const paths = new Set()
  const pathPattern = /(?:[A-Za-z]:\\[^\s"'`,;|]+|(?:src|test|docs|lib|scripts)\/[\w./@-]+)/g
  for (const match of flat.matchAll(pathPattern)) {
    paths.add(match[0].replace(/[.:]+$/, ''))
    if (paths.size >= 3) break
  }
  if (paths.size > 0) facts.push(`paths: ${[...paths].join(', ')}`)

  const duration = /\b(\d+(?:\.\d+)?)\s?(ms|s|sec|seconds)\b/i.exec(flat)
  if (duration !== null) facts.push(`took ${duration[1]}${duration[2].toLowerCase()}`)
  return facts
}
/** Clip a quoted line so a tombstone never quotes more than it removed. */
export function gist(text, limit = 160) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${Array.from(flat).slice(0, limit).join('')}…`
}

/**
 * Build a tombstone: the card left in place of a message that a later message
 * overrode.
 *
 * Two shapes, because they mean different things:
 * - `superseded` — the whole statement is dead; do not follow it.
 * - `narrowed` — part of it still applies; follow the remainder, not the rest.
 *
 * The superseder is always named, so a later turn can explain why the agent
 * stopped following an instruction, and so the link stays auditable.
 *
 * @param {object} input tombstone facts.
 * @param {string} input.id target id, e.g. `u12`.
 * @param {'superseded'|'narrowed'} input.kind which relation holds.
 * @param {string} input.byId superseding id, e.g. `u31`.
 * @param {string} input.byGist clipped text of the superseding message.
 * @param {number} input.byTurn turn of the superseding message.
 * @param {string} [input.scope] non-empty scope for `narrowed`.
 * @param {string} [input.reason] optional recorded reason.
 * @param {number} input.chars original code-point length.
 * @param {string} [input.role] `user` or `assistant`.
 * @returns {string} tombstone text.
 */
export function buildTombstoneCard({ id, kind, byId, byGist, byTurn, scope, reason, chars, role }) {
  const who = role === 'assistant' ? 'assistant message' : 'user message'
  const where = Number.isFinite(byTurn) ? ` (turn ${byTurn})` : ''
  const lines = kind === 'narrowed'
    ? [
        `${CARD_PREFIX}${id} · narrowed] ${who} narrowed by ${byId}${where}`,
        `still in force: everything outside the scope below`,
        `scope: ${scope}`,
        `narrowed by ${byId}: "${byGist}"`,
      ]
    : [
        `${CARD_PREFIX}${id} · superseded] ${who} superseded by ${byId}${where}`,
        `now in force: "${byGist}"`,
      ]
  if (typeof reason === 'string' && reason.trim() !== '') lines.push(`reason: ${gist(reason, 120)}`)
  lines.push(`original ${chars.toLocaleString('en-US')} chars stored verbatim: context_recall {"id": "${id}"}`)
  return lines.join('\n')
}
