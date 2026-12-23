/** Semantic priority routing, separate from surface lanes and card tiers. */
export const SEMANTIC_LANES = Object.freeze(['protected', 'critical', 'relevant', 'recent', 'background', 'archive'])
export const REPRESENTATION_TIERS = Object.freeze(['evidence', 'standard', 'compact', 'index'])
const DEFAULT_WEIGHTS = Object.freeze({ protected: 1, critical: 1, relevant: 3, recent: 2, background: 1, archive: 0 })
const VALID = new Set(SEMANTIC_LANES)
function textOfItem(item) {
  if (typeof item?.text === 'string') return item.text
  if (Array.isArray(item?.message?.content)) return item.message.content.map(block => typeof block?.text === 'string' ? block.text : '').join('\n')
  return ''
}
function hasFocus(text, terms) { return Array.isArray(terms) && terms.some(term => typeof term === 'string' && term !== '' && text.includes(term)) }
/** Classify without an LLM call. Explicit lane is trusted metadata only. */
export function classifyContextItem(item = {}, options = {}) {
  const explicit = typeof item.lane === 'string' && VALID.has(item.lane) ? item.lane : null
  if (explicit) return explicit
  if (item.protected === true || item.message?.protected === true || item.message?.role === 'system') return 'protected'
  const text = textOfItem(item)
  if (item.isError === true || item.message?.isError === true || /(?:^|[\s:])(?:ERROR|FATAL|panic|Exception)(?:[\s:]|$)/i.test(text)) return 'critical'
  if (hasFocus(text, options.focusTerms)) return 'relevant'
  if (item.archived === true) return 'archive'
  const age = Number.isFinite(item.age) ? item.age : Number.POSITIVE_INFINITY
  const keepRecent = Number.isFinite(options.keepRecent) ? Math.max(0, options.keepRecent) : 2
  return age < keepRecent ? 'recent' : 'background'
}
/** Re-run classification against a new query while retaining item provenance. */
export function promoteRelevantItems(items, queryTerms = [], options = {}) {
  return (Array.isArray(items) ? items : []).map(item => {
    const locked = item.lane === 'protected' || item.lane === 'critical' || item.laneLocked === true
    const candidate = locked ? item : { ...item, lane: undefined }
    return { ...candidate, lane: classifyContextItem(candidate, { ...options, focusTerms: queryTerms }) }
  })
}
/** Allocate a deterministic hard budget by semantic lane. */
export function allocateLaneBudgets(total, options = {}) {
  const budget = Math.max(0, Math.floor(Number(total) || 0))
  const weights = { ...DEFAULT_WEIGHTS, ...(options.weights ?? {}) }
  const floors = options.floors ?? {}
  const active = SEMANTIC_LANES.filter(lane => Number(weights[lane]) > 0)
  const result = Object.fromEntries(SEMANTIC_LANES.map(lane => [lane, 0]))
  let remaining = budget
  for (const lane of active) {
    const floor = Math.max(0, Math.floor(Number(floors[lane]) || 0))
    result[lane] = Math.min(floor, remaining)
    remaining -= result[lane]
  }
  const totalWeight = active.reduce((sum, lane) => sum + Number(weights[lane]), 0)
  if (remaining === 0 || totalWeight === 0) return result
  const shares = active.map(lane => { const exact = remaining * Number(weights[lane]) / totalWeight; return { lane, whole: Math.floor(exact), fraction: exact - Math.floor(exact) } })
  for (const share of shares) result[share.lane] += share.whole
  let leftover = budget - Object.values(result).reduce((sum, value) => sum + value, 0)
  shares.sort((a, b) => b.fraction - a.fraction || SEMANTIC_LANES.indexOf(a.lane) - SEMANTIC_LANES.indexOf(b.lane))
  for (let i = 0; leftover > 0; i++, leftover--) result[shares[i % shares.length].lane]++
  return result
}
/** Map semantic priority to a rendering tier without mutating the item. */
export function representationForLane(lane, { hasEvidence = false, budget } = {}) {
  if (lane === 'protected' || lane === 'critical') return 'evidence'
  if (lane === 'relevant') return hasEvidence ? 'evidence' : 'standard'
  if (lane === 'recent') return 'standard'
  if (lane === 'archive') return 'index'
  if (lane === 'background' && budget === 0) return 'compact'
  return 'standard'
}
