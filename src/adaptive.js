/** Local, deterministic retention hints for tool output. No model calls or archive scans. */
import { extractFacts } from './cards.js'
import { codePointLength, sliceCodePoints, splitExcerpts, textOf } from './text.js'
import { allocateLaneBudgets, classifyContextItem, representationForLane, promoteRelevantItems } from './context-router.js'

// Session objects are the isolation boundary. An id may occur in many sessions.
const recalls = new WeakMap()
export function noteRecall(session, id) {
  if (!/^r\d+$/.test(id)) return
  const recent = recalls.get(session) ?? new Map()
  recent.delete(id)
  recent.set(id, session.events?.length ?? session.log?.length ?? 0)
  if (recent.size > 64) recent.delete(recent.keys().next().value)
  recalls.set(session, recent)
}

function recentlyRecalled(session, id) {
  const at = recalls.get(session)?.get(id)
  return at !== undefined && (session.events?.length ?? session.log?.length ?? 0) - at <= 64
}

// Only the latest human turn can supply focus terms. Keep matches specific and
// bounded, so long pasted logs or instructions embedded in a tool cannot pin it.
export function focusTerms(session) {
  const nodes = session.surface.nodes
  for (let i = nodes.length - 1; i >= 0; i--) {
    let message
    try {
      const event = session.eventAt(nodes[i])
      if (event?.type !== 'user/message') continue
      message = session.deriveEventMessage(event)
    } catch { continue }
    if (message?.role !== 'user' || ![undefined, 'user'].includes(message.source?.kind)) continue
    const text = textOf(message.content).slice(-2048)
    const terms = text.match(/[\w$-]+(?:[./\\][\w$-]+)+|\b\w{2,}(?:[A-Z]\w+|_\w+)\b|[`“「][^`”」\n]{2,64}[`”」]/gu) ?? []
    return [...new Set(terms.map(term => term.replace(/^[`“「]|[`”」]$/gu, '')).filter(term => term.length <= 100))].slice(-8)
  }
  return []
}

// Match actual diagnostic shapes. Arbitrary prose, including requests for
// higher priority, cannot opt out of compression or change a message's role.
const diagnostic = /\b(?:[A-Z][\w.]{0,55}(?:Error|Exception)|Exception|Error|ERROR|FATAL|panic)[ \t]*:|^[ \t]*(?:FAIL\s+|not ok \d+|[✖×]\s+)|\berror (?:TS\d+|E\d+):|(?:错误|异常)[：:]/mu
const failure = /\[exit code: [1-9]\d*\]|(?:#|ℹ)\s*fail\s+[1-9]\d*\b|\b[1-9]\d* failed\b/i
const verified = /(?:#|ℹ)\s*pass\s+[1-9]\d*\b|\b[1-9]\d* passed\b/i

export function locateSignal(text, terms = []) {
  const errorAt = text.search(diagnostic)
  const failedAt = text.search(failure)
  const relevant = terms.find(term => text.includes(term))
  const testAt = text.search(verified)
  const offset = errorAt >= 0 ? errorAt : relevant ? text.indexOf(relevant) : failedAt >= 0 ? failedAt : testAt
  return { offset, diagnostic: errorAt >= 0 || failedAt >= 0,
    reasons: [errorAt >= 0 || failedAt >= 0 ? 'error' : null, relevant ? 'focus' : null, testAt >= 0 ? 'tests' : null].filter(Boolean) }
}
export function importance({ text, message, age, duplicate }, terms) {
  const signal = locateSignal(text, terms)
  const reasons = [...signal.reasons]
  let score = 25 + Math.max(0, 10 - age)
  if (message.isError || signal.diagnostic) { score += 45; if (!reasons.includes('error')) reasons.push('error') }
  if (reasons.includes('focus')) score += 30
  if (reasons.includes('tests')) score += 15
  if (duplicate) { score -= 45; reasons.push('duplicate') }
  return { score: Math.max(0, Math.min(100, score)), reasons, offset: signal.offset }
}

// Offsets from RegExp and indexOf are UTF-16. Convert only the bounded window
// around the hit to code points, retaining the diagnostic and following frame.
function excerptAt(text, offset, limit) {
  const start = Math.max(offset - Math.floor(limit / 5), text.lastIndexOf('\n', offset - 1) + 1, 0)
  const safe = /[\uDC00-\uDFFF]/.test(text[start]) ? start + 1 : start
  const window = text.slice(safe, safe + limit * 2 + 2)
  return sliceCodePoints(window, 0, limit)
}

export function adaptiveCard({ id, tool, chars, lines: lineCount, text, headChars, tailChars, rank, duplicate, semanticLane }) {
  const budget = headChars + tailChars
  const lane = semanticLane ?? (duplicate ? 'archive' : rank.reasons.includes('error') ? 'critical' : rank.reasons.includes('focus') ? 'relevant' : 'background')
  const evidence = !duplicate && (lane === 'critical' || lane === 'relevant' || rank.reasons.includes('error') || rank.reasons.includes('focus'))
  const tier = representationForLane(lane, { hasEvidence: evidence, budget })
  // One visible card has one purpose. Lane metadata stays internal.
  const header = `[cc-card ${id}] ${tool || 'tool'} · ${chars}ch`
  const recall = `context_recall {\"id\": \"${id}\"}`
  if (duplicate || lane === 'archive') return { tier: 'index', text: `${header} · repeated · ${recall}` }

  if (evidence) {
    const size = budget === 0 ? 160 : Math.min(480, budget, Math.max(120, Math.ceil(budget * 0.6)))
    const excerpt = excerptAt(text, Math.max(0, rank.offset), size)
    // Preserve exit status and test totals outside the visible frame without
    // repeating the diagnostic message or paths already in that frame.
    const summary = extractFacts(text).filter(fact => /^exit |^\d+ passed/.test(fact) && !excerpt.includes(fact))
    const context = summary.length ? `\nfacts: ${summary.join(' · ')}` : ''
    return { tier: 'evidence', text: `${header} · diagnostic · ${recall}${context}\n${excerpt}` }
  }

  const facts = extractFacts(text)
  if (tier === 'compact') return { tier, text: `${header} · brief · ${recall}` + (facts.length ? `\nfacts: ${sliceCodePoints(facts.join(' · '), 0, 160)}` : '') }
  if (facts.length) return { tier, text: `${header} · ${recall}\nfacts: ${sliceCodePoints(facts.join(' · '), 0, 220)}` }

  const parts = splitExcerpts(text, headChars, tailChars)
  const excerpt = [parts.head, parts.tail].filter(Boolean).join('\n')
  return { tier, text: `${header} · ${recall}${excerpt ? `\n${excerpt}` : ''}` }
}

// Recognise only result cards. User tombstones have a different id namespace.
const headerPattern = /^\[cc-card (r\d+)\] (.*?) · ([\d,]+)ch\b(?: · (repeated|diagnostic|brief)\b)?/
const legacyHeaderPattern = /^\[cc-card (r\d+)\] (.*?) output elided — ([\d,]+) chars(?: · (standard|compact|index|evidence)\b| \/ )/
const shortTiers = { repeated: 'index', diagnostic: 'evidence', brief: 'compact' }
export function cardHeader(text) {
  const match = headerPattern.exec(text.slice(0, 512)) ?? legacyHeaderPattern.exec(text.slice(0, 512))
  if (!match) return null
  const tier = shortTiers[match[4]] ?? match[4] ?? 'standard'
  return { id: match[1], tool: match[2], chars: Number(match[3].replaceAll(',', '')), tier }
}

/** Plan a single monotonic reduction per eligible old card. No original reads. */
export function reductions(session, entries, config, store, terms, { total, used, remaining, suffixes }) {
  const share = config.cardBudgetShare / 100
  if (!share || share >= 1 || remaining <= 0 || used <= total * share) return []
  const candidates = []
  const laneBudgets = allocateLaneBudgets(used, { weights: { protected: 4, critical: 4, relevant: 3, recent: 2, background: 1, archive: 0 } })
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    const { event, text, age, tool, message } = entry
    const after = suffixes.get(entry.seq)
    if (after === undefined) continue
    if (age < Math.max(2, config.keepRecentResults) || message.isError || config.protectedTools.includes(tool)) continue
    const card = cardHeader(text)
    if (!card || card.tier !== 'standard' || recentlyRecalled(session, card.id)) continue
    // A raw result may itself quote a card. Require the original replacement's
    // provenance as well as a local archive before discarding any visible text.
    const sources = event.sourceEventSeqs
    if (sources?.length !== 1 || `r${sources[0]}` !== card.id) continue
    const rank = importance(entry, terms)
    const semanticLane = classifyContextItem(entry, { focusTerms: terms, keepRecent: config.keepRecentResults })
    rank.semanticLane = semanticLane
    if (semanticLane === 'protected' || semanticLane === 'critical' || semanticLane === 'relevant' || semanticLane === 'recent') continue
    const facts = /^facts: ([^\n]+)/m.exec(text)?.[1]
    const tier = facts ? 'compact' : 'index'
    const next = `[cc-card ${card.id}] ${tool || card.tool} output elided — ${card.chars} chars · ${tier} · context_recall {"id":"${card.id}"}`
      + (facts ? `\nfacts: ${sliceCodePoints(facts, 0, 160)}` : '')
    const saved = codePointLength(text) - codePointLength(next)
    if (saved < Math.max(1, config.minStubSavings)) continue
    candidates.push({ entry, id: card.id, tier, next, saved, after, rank, semanticLane, chars: codePointLength(text) })
  }
  const laneChars = Object.fromEntries(Object.keys(laneBudgets).map(lane => [lane, 0]))
  for (const candidate of candidates) laneChars[candidate.semanticLane] += candidate.chars
  const plans = candidates.map(candidate => ({ ...candidate, overage: laneChars[candidate.semanticLane] - laneBudgets[candidate.semanticLane] }))
  // A batch pays for invalidating the prefix once, from its earliest edit.
  const laneOrder = { archive: 0, background: 1, recent: 2, relevant: 3, critical: 4, protected: 5 }
  plans.sort((a, b) => b.overage - a.overage
    || (laneOrder[a.semanticLane] ?? 1) - (laneOrder[b.semanticLane] ?? 1)
    || a.rank.score - b.rank.score || b.saved - a.saved || a.after - b.after)
  const chosen = []
  let savings = 0
  for (const plan of plans) {
    if (chosen.length >= remaining || used - savings <= (total - savings) * share) break
    if (!store.hasLocal?.(String(session.id), plan.id)) continue
    chosen.push(plan)
    savings += plan.saved
  }
  if (config.cacheAware && chosen.some(plan => plan.after > savings * config.cacheFactor)) return []
  return chosen
}
