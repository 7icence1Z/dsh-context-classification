/**
 * Real-host integration proof for adaptive secondary card compaction.
 *
 * The Session, message factories and surface replacement validation come from
 * the installed DSH app.asar via test/support/. Normal `node --test` cannot
 * execute those bundles, so this suite skips there like the protected-host suite.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { cardHeader } from '../src/adaptive.js'
import { resolveConfig } from '../src/config.js'
import { recallOriginal } from '../src/recall.js'
import { OriginalStore } from '../src/store.js'
import { applyPass } from '../src/surface.js'
import { archiveCommand } from '../src/restore.js'
import { textOf } from '../src/text.js'

const require = createRequire(import.meta.url)
let harness = null
let harnessError = null
try {
  harness = require('./support/protected-host-harness.cjs')
} catch (error) {
  harnessError = error
}

const HOST_SKIP = harness === null
  ? `real-host loader unavailable (${harnessError?.message ?? 'unknown error'})`
  : harness.hostAvailable()
    ? false
    : 'requires the installed DSH app.asar and Electron node with --experimental-vm-modules'

function largeFixtureOutput(label) {
  const rows = []
  for (let index = 0; index < 80; index++) {
    rows.push(`${label} row ${String(index).padStart(4, '0')}: payload=${'abcdefghij'.repeat(4)} value=${(index * 37) % 997}`)
  }
  return rows.join('\n')
}

function surfaceTools(session) {
  return session.surface.nodes
    .map(seq => {
      const event = session.eventAt(seq)
      const message = session.deriveEventMessage(event)
      if (message?.role !== 'tool') return null
      return { seq, event, message, text: textOf(message.content) }
    })
    .filter(Boolean)
}

test('adaptive secondary compaction preserves card identity, pairing, errors, originals and history', { skip: HOST_SKIP }, async t => {
  const o = await harness.loadOfficial()
  const root = mkdtempSync(join(tmpdir(), 'dsh-adaptive-host-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  mkdirSync(cwd, { recursive: true })
  const session = await harness.createSession({ cwd })
  const store = new OriginalStore(join(root, 'originals'))
  const config = {
    ...resolveConfig({
      thresholdChars: 2048,
      keepRecentResults: 1,
      l3BudgetShare: 0,
    }),
    adaptiveCards: true,
    cardBudgetShare: 1,
    cacheAware: false,
  }

  session.append('user/message', o.createUserMessage({
    content: [{ type: 'text', text: 'please continue' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })

  // The oldest result is an error so it must survive secondary compaction.
  // Four newer distinct outputs leave two non-error old cards with at least
  // two newer results beyond keepRecentResults.
  const labels = ['older-error', 'alpha', 'beta', 'gamma', 'recent']
  const originals = []
  const resultSeqs = []
  for (let index = 0; index < labels.length; index++) {
    const callId = `fixture-call-${index + 1}`
    const turn = index + 1
    const text = largeFixtureOutput(labels[index])
    originals.push(text)
    session.append('assistant/message', {
      turn,
      step: 1,
      message: o.createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'fixture_run', arguments: '{}' }],
        source: { provider: 'fixture-provider', model: 'fixture-model' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('tool/call', {
      turn,
      step: 1,
      callId,
      name: 'fixture_run',
      arguments: '{}',
    })
    const result = session.append('tool/result', {
      turn,
      step: 1,
      message: o.createToolResultMessage({
        callId,
        content: [{ type: 'text', text }],
        isError: index === 0,
      }),
    }, { surfaceOp: 'append' })
    resultSeqs.push(result.seq)
  }

  const first = applyPass(session, config, store)
  assert.equal(first.landed.length, 4, JSON.stringify(first.skipped))
  assert.equal(first.landed.every(entry => entry.reason === 'above threshold'), true)
  assert.equal(session.surface.nodes.length > 0, true)
  const originalIds = resultSeqs.map(seq => `r${seq}`)
  const afterFirst = surfaceTools(session)
  assert.equal(afterFirst.length, 5)

  const byIdAfterFirst = new Map()
  for (let index = 0; index < afterFirst.length; index++) {
    const entry = afterFirst[index]
    assert.equal(entry.event.type, 'tool/result')
    assert.equal(entry.message.toolCallId, `fixture-call-${index + 1}`)
    assert.equal(entry.message.isError, index === 0)
    if (index < 4) {
      const card = cardHeader(entry.text)
      assert.ok(card, entry.text.slice(0, 160))
      assert.equal(card.id, originalIds[index])
      assert.equal(card.tier, index === 0 ? 'evidence' : 'standard')
      assert.equal(entry.text.length < originals[index].length, true)
      assert.deepEqual(entry.event.sourceEventSeqs, [resultSeqs[index]])
      assert.equal(entry.message.isError, entry.event.data.message.isError)
      assert.equal(store.hasLocal(String(session.id), card.id), true)
      byIdAfterFirst.set(card.id, entry)
    } else {
      assert.equal(entry.text, originals[index])
    }
    assert.deepEqual(session.eventAt(resultSeqs[index]).data.message.content, [{ type: 'text', text: originals[index] }])
  }
  const errorId = originalIds[0]
  const eligibleIds = originalIds.slice(1, 3)

  const beforeSecond = {
    nodes: [...session.surface.nodes],
    eventBySeq: new Map(session.surface.nodes.map(seq => [seq, session.eventAt(seq)])),
  }
  const second = applyPass(session, config, store)
  assert.deepEqual(second.landed.map(entry => entry.id).sort(), [...eligibleIds].sort())
  assert.equal(second.landed.every(entry => entry.reason === 'over card budget'), true)
  assert.equal(second.charsSaved > 0, true)
  assert.equal(session.surface.nodes.length, beforeSecond.nodes.length)
  assert.equal(session.surface.nodes.every(seq => typeof seq === 'number'), true)

  const afterSecond = surfaceTools(session)
  assert.equal(afterSecond.length, 5)
  for (let index = 0; index < 4; index++) {
    assert.equal(cardHeader(afterSecond[index].text)?.id, originalIds[index])
  }
  assert.equal(afterSecond[4].text, originals[4])
  const byIdAfterSecond = new Map(afterSecond.slice(0, 4).map(entry => [cardHeader(entry.text).id, entry]))

  for (const id of eligibleIds) {
    const before = byIdAfterFirst.get(id)
    const after = byIdAfterSecond.get(id)
    assert.ok(before && after)
    assert.notEqual(after.seq, before.seq, 'the reduced card is a new surface replacement')
    assert.equal(session.eventAt(before.seq).type, 'tool/result')
    assert.deepEqual(after.event.sourceEventSeqs, [before.seq])
    assert.equal(after.event.type, 'tool/result')
    assert.match(after.text, new RegExp(`^\\[cc-card ${id}\\]`))
    assert.notEqual(cardHeader(after.text).tier, 'standard')
    assert.equal(after.text.length < before.text.length, true, 'secondary card must be smaller')
    assert.equal(after.message.toolCallId, before.message.toolCallId)
    assert.equal(after.message.toolCallId, after.event.data.message.toolCallId)
    assert.equal(after.message.id, before.message.id)
    assert.equal(after.message.isError, before.message.isError)
    assert.deepEqual(after.event.data.message.content[0].text, after.text)

    assert.equal(store.hasLocal(String(session.id), id), true)
    const recalled = recallOriginal(store, String(session.id), { id }, { budgetChars: 100000 })
    assert.equal(recalled.found, true)
    assert.equal(recalled.truncated, false)
    assert.equal(recalled.text, originals[originalIds.indexOf(id)])
  }

  // Secondary compaction skips the error card and the youngest standard card;
  // the newest raw result and all non-tool surface history stay where they were.
  for (const id of [errorId, originalIds[3]]) {
    const before = byIdAfterFirst.get(id)
    const after = byIdAfterSecond.get(id)
    assert.ok(before && after)
    assert.equal(after.seq, before.seq)
    assert.deepEqual(after.event, before.event)
    assert.equal(after.text, before.text)
    if (id === errorId) {
      assert.equal(cardHeader(after.text).tier, 'evidence')
      assert.equal(after.message.isError, true)
      assert.equal(after.event.data.message.isError, true)
      assert.equal(second.landed.some(entry => entry.id === errorId), false)
      assert.deepEqual(after.event.sourceEventSeqs, [resultSeqs[0]])
    }
  }
  assert.equal(afterSecond[4].seq, afterFirst[4].seq)
  assert.deepEqual(afterSecond[4].event, afterFirst[4].event)
  assert.equal(afterSecond[4].text, originals[4])
  for (const [seq, event] of beforeSecond.eventBySeq) {
    if (eligibleIds.some(id => byIdAfterFirst.get(id).seq === seq)) continue
    assert.ok(session.surface.nodes.includes(seq))
    assert.equal(session.eventAt(seq), event)
  }
  for (let index = 0; index < originals.length; index++) {
    assert.deepEqual(session.eventAt(resultSeqs[index]).data.message.content, [{ type: 'text', text: originals[index] }])
  }
  const restored = archiveCommand(session, store, config, 'restore', eligibleIds[0])
  assert.equal(restored.restored, true)
  assert.equal(surfaceTools(session)[1].text, originals[1])
  assert.equal(surfaceTools(session)[1].message.toolCallId, 'fixture-call-2')
  applyPass(session, config, store)
  assert.equal(surfaceTools(session)[1].text, originals[1])
  assert.throws(() => archiveCommand(session, store, config, 'restore', eligibleIds[0]), /No matching/)
})
