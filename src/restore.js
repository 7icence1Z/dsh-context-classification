import { cardHeader } from './adaptive.js'
import { archiveStatus } from './integrity.js'
import { estimateTokens, measureSession } from './lanes.js'
import { sessionScope } from './scope.js'
import { codePointLength, textOf } from './text.js'

// Keep a manual expansion visible through pre-request passes (including retries).
// The next assistant response ends the grace period. Nothing is pinned on disk.
const expanded = new WeakMap()
export function pendingExpansions(session) {
  const pending = expanded.get(session)
  if (!pending) return undefined
  const active = new Set(session.surface.nodes)
  let lastReply = -1
  for (const seq of active) {
    if (session.eventAt(seq)?.type === 'assistant/message') lastReply = Math.max(lastReply, seq)
  }
  for (const seq of pending) if (!active.has(seq) || lastReply > seq) pending.delete(seq)
  if (!pending.size) expanded.delete(session)
  return pending
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

// Follow the single-source replacement chain back through any secondary card.
// A tool printing a card-shaped string is not a plugin replacement.
function locate(session, record) {
  const { id, seq, callId } = record
  check(Number.isSafeInteger(seq) && id === `r${seq}` && callId, 'Invalid tool archive identity')
  // Older hosts can materialize replacements in eventAt. Use the append-only
  // log for the original and intermediate events when it is exposed.
  const history = n => session.events?.[n]?.seq === n ? session.events[n] : session.eventAt(n)
  const original = history(seq)
  const sameCall = event => {
    if (event?.type !== 'tool/result') return false
    const message = session.deriveEventMessage(event)
    return message?.role === 'tool' && (message.toolCallId ?? message.source?.callId) === callId
      && (message.isError === true) === record.isError && event.data.message.id === original?.data?.message?.id
  }
  check(sameCall(original) && textOf(original.data.message.content) === record.text, 'Original message does not match the archive')
  let target
  for (const visible of session.surface.nodes) {
    if (visible <= seq) continue
    let current = visible
    while (current > seq) {
      const event = current === visible ? session.eventAt(current) : history(current)
      if (!sameCall(event) || cardHeader(textOf(event.data.message.content))?.id !== id) break
      const sources = event.sourceEventSeqs
      if (sources?.length !== 1 || !Number.isSafeInteger(sources[0]) || sources[0] >= current) break
      current = sources[0]
    }
    if (current === seq) {
      check(!target, 'Multiple matching cards')
      target = session.eventAt(visible)
    }
  }
  check(target, 'No matching visible tool card in this session')
  return { target, original }
}

/** Manual, session-local command. Never emit the archived body in the command response. */
export function archiveCommand(session, store, live, action, id) {
  check(session?.id && /^r\d{1,12}$/.test(id), `Use /cc ${action} r42 in the owning session`)
  check(!(sessionScope(session).isSubagent && live.allowSubagentRecall === false), 'Subagent recall is disabled')
  const owner = String(session.id)
  const record = store.readLocal(owner, id)
  const integrity = !record && !store.hasLocal(owner, id) ? 'missing' : archiveStatus(record, id, owner)
  check(integrity !== 'invalid' && integrity !== 'missing', `${id} archive ${integrity}`)
  const chars = codePointLength(record.text)
  if (action === 'verify') return { id, integrity, chars }
  check(action === 'restore' && live.enabled, 'Restoration is disabled')
  check(chars <= live.recallBudgetChars && (!live.hardLimitChars || chars <= live.hardLimitChars), 'Output exceeds the restore limit. Use context_recall slice instead.')
  const { target, original } = locate(session, record)
  const projected = measureSession(session).totalTokens - estimateTokens(textOf(target.data.message.content)) + estimateTokens(record.text)
  check(!live.maxSurfaceTokens || projected <= live.maxSurfaceTokens, 'Restoration would exceed the context budget')
  const seq = target.seq
  const restored = session.append('tool/result', { ...target.data, message: { ...target.data.message, content: original.data.message.content } },
    { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
  const pending = expanded.get(session) ?? new Set()
  pending.add(restored.seq)
  expanded.set(session, pending)
  return { id, integrity, chars, restored: true, matchedOriginal: true, projectedTokens: projected }
}
