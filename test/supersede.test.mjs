/**
 * Supersession: a later message overrides an earlier one.
 *
 * These tests pin the parts that are easy to get wrong and expensive to debug
 * live: the tombstone stays in place, the original stays recallable, the
 * relation (superseded vs narrowed) follows the scope, and a live instruction is
 * never hidden.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { isCardText, parseCardId } from '../src/cards.js'
import { resolveConfig } from '../src/config.js'
import { formatReport, measureSession } from '../src/lanes.js'
import { recallOriginal } from '../src/recall.js'
import { OriginalStore } from '../src/store.js'
import { staleCandidates, supersede } from '../src/supersede.js'
import { textOf } from '../src/text.js'
import { FakeSession } from './fake-session.mjs'

const clock = { now: () => 1_700_000_000_000 }

function harness(t, rawConfig = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cc-supersede-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = resolveConfig({ storeDir: root, ...rawConfig })
  const store = new OriginalStore(root).ensure()
  return { root, config, store }
}

/**
 * Build a session where u0 was answered and then overridden by u4.
 * @param {object} t test context.
 * @param {{ scope?: string, answer?: boolean, first?: string, second?: string }} [options] scenario shape.
 * @returns {{ session: FakeSession, target: number, by: number }} fixture.
 */
function scenario(t, options = {}) {
  const session = new FakeSession()
  const target = session.pushUser(options.first ?? 'You can rewrite src/. Change whatever you like.').seq
  if (options.answer !== false) {
    session.pushAssistant('Understood — I will rewrite src/math.js.')
    session.pushTool('pwsh', 'call-1', 'ok', {})
    session.pushTool('pwsh', 'call-2', 'more', {})
  }
  const by = session.pushUser(options.second ?? '改为不要动 src/，只改测试。').seq
  return { session, target, by }
}

test('supersede: tombstones in place, saves the original, keeps the surface order', (t) => {
  const { config, store } = harness(t)
  const { session, target, by } = scenario(t)
  const indexBefore = session.surface.nodes.indexOf(target)
  const originalText = textOf(session.deriveEventMessage(session.eventAt(target)).content)

  const result = supersede(session, config, store, { id: `u${target}`, by: `u${by}` }, clock)

  assert.equal(result.ok, true)
  assert.equal(result.kind, 'superseded')
  assert.equal(result.id, `u${target}`)
  assert.equal(result.chars, 47)

  // Order is untouched: the node keeps its position and only its seq advances.
  const surface = session.surface.nodes
  assert.equal(surface.length, 5)
  assert.equal(session.events[surface[indexBefore]].type, 'user/message')
  assert.notEqual(surface[indexBefore], target)
  assert.ok(surface[indexBefore] > target)

  const message = session.deriveEventMessage(session.eventAt(surface[indexBefore]))
  const text = textOf(message.content)
  assert.ok(isCardText(text))
  assert.match(text, new RegExp(`\\[cc-card u${target} · superseded\\]`))
  assert.match(text, new RegExp(`superseded by u${by}`))
  assert.equal(message.role, 'user', 'the role never changes, only the content')

  // The original is on disk and served by the same recall path as a tool card.
  const recalled = recallOriginal(store, session.id, { id: `u${target}` }, { budgetChars: 20_000 })
  assert.equal(recalled.found, true)
  assert.equal(recalled.kind, 'user')
  assert.equal(recalled.text, originalText)
  assert.equal(store.readLocal(session.id, `u${target}`).supersede.bySeq, by)
})

test('supersede: a non-empty scope is recorded as narrowed, not superseded', (t) => {
  const { config, store } = harness(t)
  const { session, target, by } = scenario(t)

  const result = supersede(
    session,
    config,
    store,
    { id: `u${target}`, by: `u${by}`, scope: 'changing src/', reason: 'user narrowed it' },
    clock,
  )

  assert.equal(result.ok, true)
  assert.equal(result.kind, 'narrowed')
  const seq = session.surface.nodes.find(node => session.events[node].seq !== undefined && node > target)
  const text = textOf(session.deriveEventMessage(session.eventAt(seq ?? target)).content)
  assert.match(text, /· narrowed\]/)
  assert.match(text, /scope: changing src\//)
  assert.match(text, /still in force/)
  assert.match(text, /reason: user narrowed it/)
  assert.doesNotMatch(text, /now in force/)
})

test('supersede: refuses to hide an instruction the agent has not answered', (t) => {
  const { config, store } = harness(t)
  const { session, target, by } = scenario(t, { answer: false })

  const result = supersede(session, config, store, { id: `u${target}`, by: `u${by}` }, clock)
  assert.equal(result.ok, false)
  assert.match(result.note, /still a live instruction/)
  assert.equal(store.readLocal(session.id, `u${target}`), null, 'a refusal writes nothing')
  const text = textOf(session.deriveEventMessage(session.eventAt(session.surface.nodes[0])).content)
  assert.equal(isCardText(text), false)
})

test('supersede: refuses tool output, harness-owned messages, stale or unknown ids', (t) => {
  const { config, store } = harness(t)
  const { session, target, by } = scenario(t)
  const toolSeq = session.surface.nodes.find(seq => session.events[seq]?.type === 'tool/result')
  const injected = session.pushUser('Runtime context: workspace is D:/x', { source: { kind: 'runtime-context' } }).seq
  session.pushAssistant('ok')
  const later = session.pushUser('fine').seq

  const cases = [
    [{ id: `r${toolSeq}`, by: `u${later}` }, /only user and assistant messages/],
    [{ id: `u${injected}`, by: `u${later}` }, /harness-owned/],
    [{ id: `u${later}`, by: `u${target}` }, /later message/],
    [{ id: 'u99999', by: `u${by}` }, /no surface node/],
    [{ id: 'nonsense', by: `u${by}` }, /`id` must be a node id/],
  ]
  for (const [request, expected] of cases) {
    const result = supersede(session, config, store, request, clock)
    assert.equal(result.ok, false, JSON.stringify(request))
    assert.match(result.note, expected, JSON.stringify(request))
  }
  assert.equal(config.enabled, true)
  assert.equal(supersede(session, { ...config, enabled: false }, store, { id: `u${target}`, by: `u${by}` }, clock).ok, false)
})

test('supersede: is idempotent and can be upgraded by an even later message', (t) => {
  const { config, store } = harness(t)
  const { session, target, by } = scenario(t)
  const first = supersede(session, config, store, { id: `u${target}`, by: `u${by}` }, clock)
  assert.equal(first.ok, true)
  const eventsAfterFirst = session.events.length

  const again = supersede(session, config, store, { id: `u${target}`, by: `u${by}` }, clock)
  assert.equal(again.ok, true)
  assert.equal(again.alreadyDone, true)
  assert.equal(again.saved, 0)
  assert.equal(session.events.length, eventsAfterFirst, 'no second replacement event')

  session.pushTool('pwsh', 'call-3', 'done', {})
  const newer = session.pushUser('不算了，随便改。').seq
  const upgrade = supersede(session, config, store, { id: `u${target}`, by: `u${newer}` }, clock)
  assert.equal(upgrade.ok, true)
  assert.equal(upgrade.alreadyDone, false)
  const tombSeq = session.surface.nodes.find(seq => seq > by)
  const text = textOf(session.deriveEventMessage(session.eventAt(tombSeq)).content)
  assert.match(text, new RegExp(`superseded by u${newer}`))
  assert.equal(store.readLocal(session.id, `u${target}`).supersede.bySeq, newer)
})

test('supersede: a short statement still gets a link, and the cost is reported honestly', (t) => {
  const { config, store } = harness(t)
  const { session, target, by } = scenario(t, { first: 'ok' })

  const result = supersede(session, config, store, { id: `u${target}`, by: `u${by}` }, clock)
  assert.equal(result.ok, true)
  assert.equal(result.chars, 2)
  assert.ok(result.saved < 0, 'a two-character statement cannot pay for its own tombstone')
  assert.equal(result.grew, true)
  assert.match(result.note, /buys correctness, not budget/)
  assert.equal(store.readLocal(session.id, `u${target}`).supersede.bySeq, by, 'the audit link is still recorded')
})

test('supersede: keeps non-text blocks of the original visible', (t) => {
  const { config, store } = harness(t)
  const session = new FakeSession()
  const image = { type: 'image', source: { kind: 'attachment', id: 'img-1' } }
  const target = session.pushUser('Look at this screenshot and fix the layout', { rich: [image] }).seq
  session.pushAssistant('ok')
  session.pushTool('pwsh', 'call-1', 'ok', {})
  const by = session.pushUser('改为不要改布局，只改颜色。').seq

  assert.equal(supersede(session, config, store, { id: `u${target}`, by: `u${by}` }, clock).ok, true)
  const message = session.deriveEventMessage(session.eventAt(session.surface.nodes[0]))
  assert.equal(message.content[0].type, 'text')
  assert.ok(isCardText(message.content[0].text))
  assert.deepEqual(message.content[1], image)
})

test('stale candidates: lists earlier change-of-mind wording, never the newest message', (t) => {
  const { store } = harness(t)
  const session = new FakeSession()
  const first = session.pushUser('You may rewrite src/math.js freely.').seq
  session.pushAssistant('ok')
  const second = session.pushUser('改为不要动 src/，只改测试。').seq
  session.pushAssistant('ok')
  session.pushUser('顺便跑一下测试').seq

  const candidates = staleCandidates(session, store)
  // The scan is wording-based, so it points at the reversal, not at the neutral
  // statement that got reversed — the agent reads the neighbourhood itself.
  assert.deepEqual(candidates.map(candidate => candidate.id), [`u${second}`])
  assert.match(candidates[0].gist, /改为不要动/)
  assert.equal(candidates.some(candidate => candidate.id === `u${first}`), false)

  const injected = session.pushUser('Time context: now', { source: { kind: 'time-context' } }).seq
  assert.equal(staleCandidates(session, store).some(candidate => candidate.id === `u${injected}`), false)
})

test('lanes report: counts tombstones and prints the change candidates as advisory only', (t) => {
  const { config, store } = harness(t)
  const { session, target, by } = scenario(t)
  supersede(session, config, store, { id: `u${target}`, by: `u${by}` }, clock)
  session.pushAssistant('ok')
  session.pushUser('顺便跑一下测试')

  const measurement = measureSession(session)
  assert.equal(measurement.tombstoneNodes, 1)
  assert.equal(measurement.cardNodes, 1)

  const stale = staleCandidates(session, store)
  assert.deepEqual(stale.map(candidate => candidate.id), [`u${by}`])
  const report = formatReport(measurement, {
    stored: store.inventory(session.id),
    storeRoot: store.root,
    enabled: config.enabled,
    stale,
  })
  assert.match(report, /supersession tombstones: 1/)
  assert.match(report, /L1 change candidates/)
  assert.match(report, /context_supersede/)
})

test('cards: ids round-trip through every lane prefix', () => {
  assert.equal(parseCardId('r4213'), 4213)
  assert.equal(parseCardId('u12'), 12)
  assert.equal(parseCardId('a7'), 7)
  assert.equal(parseCardId('  u12 '), 12)
  assert.equal(parseCardId('x12'), 12)
  assert.equal(parseCardId('u'), undefined)
  assert.equal(parseCardId(''), undefined)
  assert.equal(parseCardId('r1.5'), undefined)
})
