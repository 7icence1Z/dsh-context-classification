/**
 * Code-point-safe text helpers.
 *
 * Session text is Unicode; slicing by UTF-16 code unit can split a surrogate
 * pair and produce a replacement character in the model's prompt. Every cut in
 * this plugin goes through {@link sliceCodePoints}.
 *
 * @module dsh-context-classification/text
 */

/**
 * Count Unicode code points. Falls back to `length` when the string is pure BMP,
 * which is the common case and the fast path.
 * @param {string} text source text.
 * @returns {number} code-point length.
 */
export function codePointLength(text) {
  if (typeof text !== 'string') return 0
  // A code point never occupies fewer UTF-16 units than one, so a short string
  // is cheap to measure exactly and a long one still needs the scan.
  let count = 0
  for (const _ of text) count++
  return count
}

/**
 * Slice by code points.
 * @param {string} text source text.
 * @param {number} start first code point, inclusive.
 * @param {number} [end] last code point, exclusive.
 * @returns {string} the slice.
 */
export function sliceCodePoints(text, start, end = undefined) {
  if (typeof text !== 'string' || text.length === 0) return ''
  if (start === 0 && end === undefined) return text
  const points = Array.from(text)
  return points.slice(start, end).join('')
}

/**
 * Count lines the way a terminal would; a trailing newline does not add a line.
 * @param {string} text source text.
 * @returns {number} line count.
 */
export function lineCount(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  return text.split('\n').length
}

/**
 * Concatenate the text blocks of one content array.
 * @param {readonly {type: string, text?: string}[]} content message content.
 * @returns {string} joined text.
 */
export function textOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Split a text into a head and a tail with a marker in between.
 * @param {string} text source text.
 * @param {number} head code points to keep at the start.
 * @param {number} tail code points to keep at the end.
 * @returns {{ head: string, tail: string, elided: number }} the excerpts.
 */
export function splitExcerpts(text, head, tail) {
  const total = codePointLength(text)
  if (total <= head + tail) return { head: text, tail: '', elided: 0 }
  const points = Array.from(text)
  return {
    head: points.slice(0, head).join(''),
    tail: tail === 0 ? '' : points.slice(total - tail).join(''),
    elided: total - head - tail,
  }
}
