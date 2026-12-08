import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ANCHOR_MARK, anchorSummaries, archiveIntent } from '../src/anchors.js'
import { resolveConfig } from '../src/config.js'
import { recallOriginal } from '../src/recall.js'
import { OriginalStore } from '../src/store.js'
import { textOf } from '../src/text.js'
import { FakeSession } from './fake-session.mjs'

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-anchor-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return new OriginalStore(root).ensure()
}

/**
 * Simulate compaction: the turns the checkpoint absorbed leave the surface.
 * `surface` is a getter that copies the list, so the session's own `nodes`
 * array is what has to change.
 */
function dropFromSurface(session, seqs) {
  const nodes = session.nodes
  for (let index = nodes.length - 1; index >= 0; index--) {
    if (seqs.includes(nodes[index])) nodes.splice(index, 1)
  }
}

const config = resolveConfig({ l1Anchors: true, l1AnchorMaxIds: 12 })

test('anchors: L1 messages are archived verbatim before anything can shadow them', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Use pnpm, not npm.')
  session.pushUser('Also: never touch src/generated.')
  session.pushUser('What does the harness do on compaction?', { source: { kind: 'runtime-context' } })

  const archived = archiveIntent(session, store)
  assert.deepEqual(archived, ['u0', 'u1'])
  assert.equal(store.readLocal(String(session.id), 'u0').text, 'Use pnpm, not npm.')
  // The harness's own words are not the person's intent.
  assert.equal(store.readLocal(String(session.id), 'u2'), null)

  // Idempotent: the authoritative copy is the first one written.
  assert.deepEqual(archiveIntent(session, store), [])
  assert.equal(store.ids(String(session.id)).length, 2)
})

test('anchors: a checkpoint names the archived messages it absorbed', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Deploy to staging only.')
  session.pushUser('And keep the version at 0.1.0.')
  const absorbed = session.nodes.slice()

  // Archive first: the words are saved while they are still on the surface.
  archiveIntent(session, store)
  // Compaction: those turns leave the surface, a checkpoint takes their place.
  dropFromSurface(session, absorbed)
  const checkpoint = session.pushUser('# Summary\n\nThe user asked about deployment and versions.', {
    source: { kind: 'compact-checkpoint' },
  })

  const anchored = anchorSummaries(session, store, config)
  assert.equal(anchored.length, 1)
  assert.deepEqual(anchored[0].ids, ['u0', 'u1'])

  const text = textOf(session.deriveEventMessage(session.eventAt(session.surface.nodes[0])).content)
  assert.equal(text.startsWith('# Summary'), true, 'the summary itself is untouched')
  assert.equal(text.includes(`${ANCHOR_MARK} 2 earlier user message(s)`), true)
  assert.equal(text.includes('u0, u1'), true)

  // The point of the anchor: the words come back.
  const recalled = recallOriginal(store, String(session.id), { id: 'u1' }, { budgetChars: config.recallBudgetChars })
  assert.equal(recalled.found, true)
  assert.equal(recalled.text, 'And keep the version at 0.1.0.')
  assert.equal(checkpoint.type, 'user/message')
})

test('anchors: the copy never claims to be a checkpoint', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Only touch src/.')
  const absorbed = session.nodes.slice()
  archiveIntent(session, store)
  dropFromSurface(session, absorbed)
  session.pushUser('# Summary\n\nEdited src/.', { source: { kind: 'compact-checkpoint', compactionId: 'c1' } })

  anchorSummaries(session, store, config)

  // A session log only accepts a `compact-checkpoint` message inside its own
  // compaction/start..end window. This copy is written after that window closed,
  // so keeping the source kind rewrote a healthy log into an unloadable one
  // ("compaction checkpoint has no matching compaction/start"). Exactly one
  // checkpoint may ever exist on the log: the one compaction itself wrote.
  const checkpoints = session.events.filter(event => event.data?.source?.kind === 'compact-checkpoint')
  assert.equal(checkpoints.length, 1, 'only the original checkpoint survives')
  const checkpointSeq = checkpoints[0].seq
  assert.equal(session.events[checkpointSeq].type, 'user/message')

  const copies = session.events.filter(event => event.surfaceOp !== undefined && event.seq > checkpointSeq)
  assert.equal(copies.length, 1)
  assert.equal(copies[0].data.source.kind, 'user')
  assert.equal('compactionId' in copies[0].data.source, false, 'the id would collide with the original transaction')
})

test('anchors: a second run does not stack anchor lines', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('First.')
  const absorbed = session.nodes.slice()
  archiveIntent(session, store)
  dropFromSurface(session, absorbed)
  session.pushUser('# Summary', { source: { kind: 'compact-checkpoint' } })

  assert.equal(anchorSummaries(session, store, config).length, 1)
  assert.equal(anchorSummaries(session, store, config).length, 0)
  const text = textOf(session.deriveEventMessage(session.eventAt(session.surface.nodes[0])).content)
  assert.equal(text.split(ANCHOR_MARK).length - 1, 1)
})

test('anchors: messages still on the surface are not listed', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Old instruction.')
  const absorbed = session.nodes.slice()
  archiveIntent(session, store)
  dropFromSurface(session, absorbed)
  session.pushUser('Fresh instruction, still visible.')
  session.pushUser('# Summary', { source: { kind: 'compact-checkpoint' } })

  archiveIntent(session, store)
  const [anchor] = anchorSummaries(session, store, config)
  assert.deepEqual(anchor.ids, ['u0'])
})

test('anchors: nothing is appended when there is nothing archived', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('# Summary of a session this plugin never saw', { source: { kind: 'compact-checkpoint' } })

  assert.deepEqual(archiveIntent(session, store), [])
  assert.deepEqual(anchorSummaries(session, store, config), [])
  assert.deepEqual(session.surface.nodes, [0])
})

test('anchors: the id list is capped at l1AnchorMaxIds, newest kept', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  for (let index = 0; index < 20; index++) session.pushUser(`instruction ${index}`)
  const absorbed = session.nodes.slice()
  archiveIntent(session, store)
  dropFromSurface(session, absorbed)
  session.pushUser('# Summary', { source: { kind: 'compact-checkpoint' } })
  const [anchor] = anchorSummaries(session, store, resolveConfig({ l1AnchorMaxIds: 5 }))
  assert.equal(anchor.ids.length, 5)
  assert.deepEqual(anchor.ids, ['u15', 'u16', 'u17', 'u18', 'u19'])
})
