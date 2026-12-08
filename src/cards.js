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

/**
 * Stable recall id for one surface node. The session log is append-only, so a
 * seq identifies the original forever, and a forked session inherits the same
 * card text with the same id.
 * @param {number} seq the shadowed event's seq.
 * @returns {string} recall id, e.g. `r4213`.
 */
export function cardId(seq) {
  return `r${seq}`
}

/**
 * Parse a recall id back to a surface seq.
 * @param {string} id `r4213`, `4213`, or `  r4213 ` .
 * @returns {number | undefined} the seq, or undefined when malformed.
 */
export function parseCardId(id) {
  if (typeof id !== 'string') return undefined
  const match = /^\s*r?(\d{1,12})\s*$/i.exec(id)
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
  const lines$ = [
    `${CARD_PREFIX}${id}] ${who} elided — ${chars.toLocaleString('en-US')} chars / ${lines.toLocaleString('en-US')} lines (${where})`,
    `Original stored verbatim outside the window. Read it: context_recall {"id": "${id}"} `
      + `— or search it: {"id": "${id}", "mode": "grep", "pattern": "..."}`,
    `--- first ${headChars} chars ---`,
    head,
  ]
  if (tail.length > 0) {
    lines$.push(`--- last ${tailChars} chars ---`, tail)
  }
  lines$.push(`[cc-card ${id} end]`)
  return lines$.join('\n')
}
