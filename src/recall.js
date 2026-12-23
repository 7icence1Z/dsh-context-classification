/**
 * Retrieval over the elided originals: full text, bounded slices, or grep.
 *
 * Every mode is budgeted. A recall that returns 500k characters would rebuild
 * the exact pressure the card removed, so the budget is enforced here rather
 * than trusted to the caller.
 *
 * @module dsh-context-classification/recall
 */

import { parseCardId } from './cards.js'
import { codePointLength, sliceCodePoints } from './text.js'

/** Maximum matching lines one grep may return. */
export const MAX_GREP_MATCHES = 200

/** Maximum pattern length: a longer pattern is a ReDoS risk, not a query. */
export const MAX_PATTERN_CHARS = 200

/** Maximum characters one grep may scan; the rest is reported as unscanned. */
export const MAX_SCAN_CHARS = 1_000_000

/**
 * Regex is model-supplied input. A bounded pattern can still trigger
 * catastrophic backtracking (for example, /(a+)+$/), which would block the
 * harness event loop. Reject the common nested-quantifier shape and treat it
 * as a literal query instead of executing it.
 */
const NESTED_QUANTIFIER = /(?:[+*?]|\{\d+(?:,\d*)?\})(?:[^\\]|\\.){0,64}(?:[+*?]|\{\d+(?:,\d*)?\})/

/** Do not feed an untrusted regex an arbitrarily long single line. */
export const MAX_REGEX_LINE_CHARS = 4096

/**
 * @typedef {object} RecallRequest
 * @property {string} id card id, e.g. `r4213`.
 * @property {'full'|'grep'|'slice'} [mode] default `full`.
 * @property {string} [pattern] grep pattern (JavaScript regular expression, case-insensitive).
 * @property {number} [offset] code-point offset for `slice`, and page start for a budgeted `full`.
 * @property {number} [limit] code-point length for `slice`, and page size for a budgeted `full`.
 * @property {number} [maxMatches] grep cap.
 */

/**
 * @typedef {object} RecallResult
 * @property {string} id
 * @property {boolean} found
 * @property {string} [tool]
 * @property {number} [chars]
 * @property {number} [lines]
 * @property {string} [text]
 * @property {{ line: number, text: string }[]} [matches]
 * @property {boolean} [truncated]
 * @property {string} [note]
 * @property {string} [source] `local` or the foreign session id the record came from.
 */

function clampInt(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/**
 * Resolve one recall request against the store.
 * @param {import('./store.js').OriginalStore} store originals store.
 * @param {string} sessionId current session id.
 * @param {RecallRequest} request caller request.
 * @param {{ budgetChars: number, family?: string | null }} limits resolved plugin limits.
 *   `family` is present only when the policy shares one index across a
 *   conversation and its subagents; without it a lookup stays inside the
 *   calling session's own directory.
 * @returns {RecallResult} the recall outcome.
 */
export function recallOriginal(store, sessionId, request, limits) {
  const id = typeof request.id === 'string' ? request.id.trim() : ''
  if (id === '') return { id, found: false, note: 'missing `id`; use the id printed on the card, e.g. "r4213"' }
  if (parseCardId(id) === undefined) {
    return { id, found: false, note: `"${id}" is not a card id; copy it from a card line "[cc-card r4213]"` }
  }
  const hit = store.load(sessionId, id, { family: limits.family ?? null })
  if (hit?.integrity === 'invalid') return { id, found: false, integrity: 'invalid', note: 'archive unreadable or integrity check failed' }
  if (hit === null) {
    return {
      id,
      found: false, integrity: 'missing',
      note: 'no stored original for this id in this session; it was never elided, or its store was pruned',
    }
  }
  const record = hit.record
  const kind = typeof record.kind === 'string' ? record.kind : 'tool'
  const fullText = typeof record.text === 'string' ? record.text : ''
  const chars = codePointLength(fullText)
  if (request.mode === 'verify') {
    const integrity = hit.integrity ?? 'legacy'
    return { id, found: true, kind, chars, integrity, note: integrity === 'verified' ? 'SHA-256 verified' : 'legacy archive without checksum' }
  }
  const budget = limits.budgetChars
  const mode = request.mode === 'grep' || request.mode === 'slice' ? request.mode : 'full'
  const source = hit.crossSession === null ? 'local' : hit.crossSession

  if (mode === 'grep') {
    const pattern = typeof request.pattern === 'string' ? request.pattern : ''
    if (pattern === '') {
      return { id, found: true, tool: record.tool, kind, chars, lines: record.lines, note: 'mode "grep" needs a `pattern`' }
    }
    // Check the length before even running the heuristic or compiling a
    // model-supplied expression. The guard itself is bounded, but an attacker
    // should not be able to spend CPU scanning an arbitrarily long pattern.
    if (pattern.length > MAX_PATTERN_CHARS) {
      return { id, found: true, tool: record.tool, kind, chars, lines: record.lines, matches: [], truncated: true, source,
        note: `pattern is ${pattern.length} characters; the limit is ${MAX_PATTERN_CHARS}` }
    }
    let matcher
    let literal = false
    let patternNote
    if (NESTED_QUANTIFIER.test(pattern)) {
      matcher = null
      literal = true
      patternNote = 'pattern contains nested quantifiers; matched as literal text to avoid excessive backtracking'
    } else {
      try {
        matcher = new RegExp(pattern, 'i')
      } catch {
        matcher = null
        literal = true
      }
    }
    const needle = pattern.toLowerCase()
    const matches = []
    const wanted = clampInt(request.maxMatches, 40, 1, MAX_GREP_MATCHES)
    let used = 0
    let truncated = false
    // A pattern supplied by the model runs in this process: bound both the
    // pattern and the text it is applied to, so one pathological regexp cannot
    // freeze a turn.
    const scanned = fullText.length > MAX_SCAN_CHARS ? fullText.slice(0, MAX_SCAN_CHARS) : fullText
    const lines = scanned.split('\\n')
    let regexInputClipped = false
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]
      let regexInput = line
      if (matcher !== null && regexInput.length > MAX_REGEX_LINE_CHARS) {
        regexInput = regexInput.slice(0, MAX_REGEX_LINE_CHARS)
        regexInputClipped = true
      }
      const hitLine = matcher === null ? line.toLowerCase().includes(needle) : matcher.test(regexInput)
      if (!hitLine) continue
      if (matches.length >= wanted) { truncated = true; break }
      const clipped = line.length > 300 ? `${line.slice(0, 300)}…` : line
      if (used + clipped.length > budget) { truncated = true; break }
      used += clipped.length
      matches.push({ line: index + 1, text: clipped })
    }
    return {
      id,
      found: true,
      tool: record.tool,
      kind,
      chars,
      lines: record.lines,
      matches,
      truncated,
      source,
      note: [patternNote,
        literal && patternNote === undefined ? 'pattern was not a valid regular expression; matched as literal text' : undefined,
        regexInputClipped ? `regular-expression matching was limited to the first ${MAX_REGEX_LINE_CHARS} characters of long lines` : undefined,
        fullText.length > MAX_SCAN_CHARS ? `scanned the first ${MAX_SCAN_CHARS} of ${chars} code points` : undefined].filter(Boolean).join('; ') || undefined,
    }
  }

  if (mode === 'slice') {
    const offset = clampInt(request.offset, 0, 0, Math.max(0, chars))
    const limit = clampInt(request.limit, Math.min(8000, budget), 1, budget)
    const text = sliceCodePoints(fullText, offset, offset + limit)
    return {
      id,
      found: true,
      tool: record.tool,
      kind,
      chars,
      lines: record.lines,
      text,
      truncated: offset + limit < chars,
      source,
      note: offset + limit < chars ? `slice ${offset}..${offset + limit} of ${chars} code points` : undefined,
    }
  }

  // full: the whole text when it fits, otherwise head/tail of the budget.
  if (chars <= budget) {
    return { id, found: true, tool: record.tool, kind, chars, lines: record.lines, text: fullText, truncated: false, source }
  }
  if (request.offset !== undefined || request.limit !== undefined) {
    const offset = clampInt(request.offset, 0, 0, Math.max(0, chars))
    const limit = clampInt(request.limit, budget, 1, budget)
    return {
      id,
      found: true,
      tool: record.tool,
      kind,
      chars,
      lines: record.lines,
      text: sliceCodePoints(fullText, offset, offset + limit),
      truncated: offset + limit < chars,
      source,
      note: `page ${offset}..${offset + limit} of ${chars} code points; page again or use mode "grep"`,
    }
  }
  const head = Math.floor(budget * 0.6)
  const tail = budget - head
  const text = `${sliceCodePoints(fullText, 0, head)}\n\n[... ${chars - head - tail} code points elided: call context_recall with `
    + `{"id": "${id}", "offset": ${head}} to continue, or mode "grep" to search ...]\n\n`
    + sliceCodePoints(fullText, chars - tail)
  return {
    id,
    found: true,
    tool: record.tool,
    kind,
    chars,
    lines: record.lines,
    text,
    truncated: true,
    source,
    note: `original is ${chars} code points, above the ${budget}-character recall budget; returned head and tail`,
  }
}
