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

/**
 * A compaction checkpoint is a replacement event owned by the
 * `compaction/start..end` window that produced it. Both the session format and
 * every client consumer identify it through that source kind, and the format
 * refuses a checkpoint replacement outside its bracket, so rewriting the node
 * with a late copy is a one-way loss: the log keeps two copies of the summary
 * and the surface keeps none of the checkpoint identity.
 */
test('anchors: a compaction checkpoint is preserved, never replaced', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Deploy to staging only.')
  session.pushUser('And keep the version at 0.1.0.')
  const absorbed = session.nodes.slice()

  // Archive first: the words are saved while they are still on the surface.
  archiveIntent(session, store)
  dropFromSurface(session, absorbed)
  const checkpoint = session.pushUser('# Summary\n\nThe user asked about deployment and versions.', {
    source: { kind: 'compact-checkpoint', compactionId: 'c1' },
  })
  const eventsBefore = session.events.length
  const surfaceBefore = session.surface.nodes.slice()

  assert.deepEqual(anchorSummaries(session, store, config), [])

  assert.equal(session.events.length, eventsBefore, 'no user-source copy is appended')
  assert.deepEqual(session.surface.nodes, surfaceBefore, 'the checkpoint keeps its surface node')
  assert.equal(session.surface.nodes[0], checkpoint.seq)

  const original = session.eventAt(checkpoint.seq)
  assert.equal(original.data.source.kind, 'compact-checkpoint')
  assert.equal(original.data.source.compactionId, 'c1')
  assert.equal(
    textOf(session.deriveEventMessage(original).content),
    '# Summary\n\nThe user asked about deployment and versions.',
  )
  const replacementEvents = session.events.filter((event) => event.surfaceOp !== undefined)
  assert.deepEqual(replacementEvents, [], 'no replacement copy exists at all')
})

test('anchors: archived messages stay recallable after compaction', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Deploy to staging only.')
  session.pushUser('And keep the version at 0.1.0.')
  const absorbed = session.nodes.slice()
  archiveIntent(session, store)
  dropFromSurface(session, absorbed)
  session.pushUser('# Summary', { source: { kind: 'compact-checkpoint' } })

  anchorSummaries(session, store, config)

  const recalled = recallOriginal(store, String(session.id), { id: 'u1' }, { budgetChars: config.recallBudgetChars })
  assert.equal(recalled.found, true)
  assert.equal(recalled.text, 'And keep the version at 0.1.0.')
})

test('anchors: repeated passes leave the checkpoint and the log untouched', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('First.')
  const absorbed = session.nodes.slice()
  archiveIntent(session, store)
  dropFromSurface(session, absorbed)
  session.pushUser('# Summary', { source: { kind: 'compact-checkpoint' } })
  const eventsBefore = session.events.length

  assert.deepEqual(anchorSummaries(session, store, config), [])
  assert.deepEqual(anchorSummaries(session, store, config), [])
  assert.equal(session.events.length, eventsBefore, 'never a replacement, never a stacked anchor line')
})

test('anchors: a legacy user-source anchor copy is not archived as the person', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Use pnpm.')
  archiveIntent(session, store)

  // Shape written by older plugin versions: a copy of the checkpoint, re-sourced
  // as a user message, replacing the official checkpoint node.
  const checkpoint = session.pushUser('# Summary\n\nUse pnpm.', { source: { kind: 'compact-checkpoint' } })
  session.append(
    'user/message',
    {
      ...checkpoint.data,
      source: { kind: 'user' },
      content: [{ type: 'text', text: `# Summary\n\nUse pnpm.\n\n${ANCHOR_MARK} 1 earlier user message(s) ...` }],
    },
    { surfaceOp: { op: 'replace', startSeq: checkpoint.seq, endSeq: checkpoint.seq }, sourceEventSeqs: [checkpoint.seq] },
  )

  // The copy quotes a summary, not the person's lane: archiveIntent must skip it.
  assert.deepEqual(archiveIntent(session, store), [])
  assert.deepEqual(store.ids(String(session.id)), ['u0'])
})

test('anchors: a checkpoint with no archived ids is still left untouched', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('# Summary of a session this plugin never saw', { source: { kind: 'compact-checkpoint' } })
  const eventsBefore = session.events.length

  assert.deepEqual(archiveIntent(session, store), [])
  assert.deepEqual(anchorSummaries(session, store, config), [])
  assert.equal(session.events.length, eventsBefore)
  assert.deepEqual(session.surface.nodes, [0])
})

test('anchors: archive re-checks presence without reading stored originals', (t) => {
  const store = makeStore(t)
  const session = new FakeSession()
  session.pushUser('Keep the build script.')
  archiveIntent(session, store)

  // Every pre-step asks "is this id already stored?" for messages that are
  // already archived, and the stored record may be megabytes. That question must
  // be answered by the path existence check, never by reading the record.
  let reads = 0
  const readLocal = store.readLocal
  store.readLocal = function countingReadLocal(...args) {
    reads++
    return readLocal.apply(this, args)
  }
  t.after(() => {
    store.readLocal = readLocal
  })

  assert.deepEqual(archiveIntent(session, store), [])
  assert.equal(reads, 0)
  assert.equal(store.readLocal(String(session.id), 'u0').text, 'Keep the build script.')
})
