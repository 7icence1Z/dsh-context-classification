import assert from 'node:assert/strict'
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { OriginalStore } from '../src/store.js'

/**
 * A store whose read-only filesystem calls are observable. `clock` starts in
 * the future so prune cutoffs are deterministic regardless of real mtimes.
 */
function harness(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cc-store-'))
  const reads = { files: 0, bytes: 0 }
  const clock = { now: Date.now() + 120_000 }
  const store = new OriginalStore(root, {
    io: {
      readFileSync(file, encoding) {
        reads.files++
        const text = readFileSync(file, encoding)
        reads.bytes += text.length
        return text
      },
    },
    clock: () => clock.now,
    metaTtlMs: options.ttl ?? 500,
    metaCacheLimit: options.limit,
  }).ensure()
  return { root, store, reads, clock, dispose: () => rmSync(root, { recursive: true, force: true }) }
}

function record(sessionId, n, overrides = {}) {
  const text = overrides.text ?? `original ${sessionId}/${n} ${'-'.repeat(20)}`
  return {
    id: `r${n}`,
    sessionId,
    seq: n,
    callId: `call-${n}`,
    tool: 'read',
    turn: n,
    step: 1,
    chars: text.length,
    lines: 1,
    at: n,
    text,
    ...overrides,
  }
}

function sessionDir(root, sessionId) {
  return join(root, sessionId)
}

function visible(store, sessionId) {
  const files = [...store._sessions.values()].filter(session => session.sessionId === sessionId)
  return files.length === 0 ? [] : [...files[0].files.values()]
}

test('store: cold ledger and inventory share one metadata read per record, warm calls read nothing', () => {
  const h = harness()
  try {
    for (let i = 0; i < 5; i++) h.store.save(record('sess', i))
    const cold = h.store.ledger('sess', 100)
    assert.equal(cold.length, 5)
    assert.deepEqual(cold.map(row => row.at), [4, 3, 2, 1, 0])
    assert.equal(h.reads.files, 5, 'cold ledger reads each record exactly once')
    assert.ok(h.reads.bytes > 0, 'cold path paid for the record bodies')

    const beforeShared = h.reads.files
    assert.deepEqual(h.store.inventory('sess'), {
      count: 5,
      chars: [0, 1, 2, 3, 4].reduce((sum, n) => sum + record('sess', n).chars, 0),
    })
    assert.equal(h.reads.files, beforeShared, 'inventory reuses the ledger snapshot')

    const hot = h.store.ledger('sess', 2)
    assert.equal(h.reads.files, beforeShared, 'warm ledger reads nothing')
    const coldStore = new OriginalStore(h.root)
    assert.deepEqual(hot, coldStore.ledger('sess', 2), 'limit still selects from the name tail, then sorts by at')
  } finally {
    h.dispose()
  }
})

test('store: save refreshes a warm snapshot without rereading and never overwrites', () => {
  const h = harness()
  try {
    const first = record('sess', 1, { text: 'first body' })
    h.store.save(first)
    h.store.ledger('sess')
    const base = h.reads.files

    const second = record('sess', 2, { text: 'second body' })
    assert.deepEqual(h.store.save(second), { path: join(h.root, 'sess', 'r2.json'), written: true })
    assert.equal(h.reads.files, base, 'save updates metadata from the record it already holds')
    assert.deepEqual(h.store.ledger('sess').map(row => row.id).sort(), ['r1', 'r2'])
    assert.deepEqual(h.store.inventory('sess'), { count: 2, chars: first.text.length + second.text.length })

    const losing = h.store.save(record('sess', 2, { text: 'a later write must lose' }))
    assert.equal(losing.written, false)
    assert.equal(h.store.load('sess', 'r2').record.text, 'second body')
    assert.equal(h.reads.files, base + 1, 'only the explicit load reads the stored body')
  } finally {
    h.dispose()
  }
})

test('store: hasLocal answers existence without reading or parsing the record', () => {
  const h = harness()
  try {
    h.store.save(record('sess', 1))
    assert.equal(h.store.has('sess', 'r1'), true)
    assert.equal(h.store.has('sess', 'r2'), false)
    assert.equal(h.store.has('sess', 'r1'), h.store.hasLocal('sess', 'r1'))
    assert.equal(h.reads.files, 0, 'existence never touches the record body')

    const corrupt = join(sessionDir(h.root, 'sess'), 'r7.json')
    writeFileSync(corrupt, '{ this is not json', 'utf8')
    assert.equal(h.store.has('sess', 'r7'), true, 'a damaged record still occupies its path')
    assert.equal(h.reads.files, 0)
    assert.equal(h.store.save(record('sess', 7, { text: 'must not replace it' })).written, false)
    assert.equal(readFileSync(corrupt, 'utf8'), '{ this is not json')
    assert.equal(h.reads.files, 0, 'idempotent save checks existence only')
  } finally {
    h.dispose()
  }
})

test('store: external additions and deletions show up through the directory mtime', () => {
  const h = harness()
  try {
    h.store.save(record('sess', 1))
    h.store.ledger('sess')
    assert.equal(h.reads.files, 1)

    const dir = sessionDir(h.root, 'sess')
    writeFileSync(join(dir, 'r9.json'), JSON.stringify(record('sess', 9)), 'utf8')
    const future = new Date(Date.now() + 5_000)
    utimesSync(dir, future, future)
    assert.deepEqual(h.store.ledger('sess').map(row => row.id).sort(), ['r1', 'r9'])
    assert.equal(h.reads.files, 2, 'only the new file is read')

    unlinkSync(join(dir, 'r9.json'))
    const later = new Date(Date.now() + 10_000)
    utimesSync(dir, later, later)
    assert.deepEqual(h.store.ledger('sess').map(row => row.id), ['r1'])
    assert.equal(h.reads.files, 2, 'deletion costs no record read')
  } finally {
    h.dispose()
  }
})

test('store: an in-place rewrite is caught by the TTL signature check', () => {
  const h = harness()
  try {
    h.store.save(record('sess', 1))
    h.store.save(record('sess', 2))
    h.store.ledger('sess')
    assert.equal(h.reads.files, 2)

    const file = join(sessionDir(h.root, 'sess'), 'r1.json')
    const rewritten = record('sess', 1, { at: 99, text: 'rewritten body is longer than before' })
    writeFileSync(file, `${JSON.stringify(rewritten)}   `, 'utf8')
    const future = new Date(Date.now() + 5_000)
    utimesSync(file, future, future)

    h.clock.now += 1_000
    const rows = h.store.ledger('sess')
    assert.equal(rows[0].id, 'r1')
    assert.equal(rows[0].at, 99)
    assert.equal(h.reads.files, 3, 'only the rewritten file is read; the unchanged one is reused')

    const stable = h.reads.files
    h.store.ledger('sess')
    assert.equal(h.reads.files, stable, 'signatures keep unchanged files from being read again')
  } finally {
    h.dispose()
  }
})

test('store: a corrupt record is ignored and cached, then picked up once repaired', () => {
  const h = harness()
  try {
    h.store.save(record('sess', 1))
    h.store.ledger('sess')
    assert.equal(h.reads.files, 1)

    const dir = sessionDir(h.root, 'sess')
    const bad = join(dir, 'r5.json')
    writeFileSync(bad, 'not json at all', 'utf8')
    h.clock.now += 1_000
    assert.deepEqual(h.store.ledger('sess').map(row => row.id), ['r1'])
    assert.deepEqual(h.store.inventory('sess'), { count: 1, chars: record('sess', 1).chars })
    assert.equal(h.reads.files, 2, 'the broken file was read once')

    h.store.ledger('sess')
    h.store.inventory('sess')
    assert.equal(h.reads.files, 2, 'a broken file is not reparsed every call')

    const fixed = record('sess', 5, { text: 'repaired body, now valid' })
    writeFileSync(bad, JSON.stringify(fixed), 'utf8')
    const future = new Date(Date.now() + 5_000)
    utimesSync(bad, future, future)
    h.clock.now += 1_000
    assert.deepEqual(h.store.ledger('sess').map(row => row.id).sort(), ['r1', 'r5'])
    assert.equal(h.reads.files, 3)
  } finally {
    h.dispose()
  }
})

test('store: sessions stay isolated and the cache is LRU-bounded', () => {
  const h = harness({ limit: 2 })
  try {
    h.store.save(record('alpha', 1))
    h.store.save(record('beta', 1))
    h.store.save(record('gamma', 1))

    assert.deepEqual(h.store.ledger('alpha').map(row => row.id), ['r1'])
    assert.deepEqual(h.store.ledger('beta').map(row => row.id), ['r1'])
    assert.deepEqual(h.store.inventory('alpha'), { count: 1, chars: record('alpha', 1).chars })
    assert.deepEqual(h.store.inventory('beta'), { count: 1, chars: record('beta', 1).chars })
    assert.equal(h.reads.files, 2)

    // alpha is now the most recently used of {alpha, beta}.
    h.store.ledger('alpha')
    assert.equal(h.reads.files, 2)

    // gamma evicts beta (the least recently used), keeping alpha warm.
    h.store.ledger('gamma')
    assert.equal(h.reads.files, 3)
    h.store.ledger('alpha')
    assert.equal(h.reads.files, 3, 'the recent session survived eviction')

    h.store.ledger('beta')
    assert.equal(h.reads.files, 4, 'the evicted session is read again')
  } finally {
    h.dispose()
  }
})

test('store: mark refreshes the warm snapshot and keeps the original text intact', () => {
  const h = harness()
  try {
    const original = record('sess', 1, { text: 'line one\nline two' })
    h.store.save(original)
    h.store.ledger('sess')
    const base = h.reads.files

    const marked = h.store.mark('sess', 'r1', { supersededBy: 'r2', scope: 'user' })
    assert.equal(marked.updated, true)
    const afterMark = h.reads.files
    assert.equal(afterMark, base + 1, 'mark reads the record it updates, as before')

    assert.equal(h.store.load('sess', 'r1').record.text, original.text)
    assert.deepEqual(h.store.load('sess', 'r1').record.supersede, { supersededBy: 'r2', scope: 'user' })

    const afterLoads = h.reads.files
    h.store.ledger('sess')
    h.store.inventory('sess')
    assert.equal(h.reads.files, afterLoads, 'the marked record is reused from the snapshot')
  } finally {
    h.dispose()
  }
})

test('store: prune drops deleted records from the warm snapshot', () => {
  const h = harness()
  try {
    h.store.save(record('sess', 1))
    h.store.save(record('sess', 2))
    h.store.ledger('sess')
    assert.equal(h.reads.files, 2)

    assert.equal(h.store.prune(86_400_000), 0)
    h.store.ledger('sess')
    assert.equal(h.reads.files, 2, 'nothing pruned, snapshot still warm')

    assert.equal(h.store.prune(0), 2)
    assert.deepEqual(h.store.inventory('sess'), { count: 0, chars: 0 })
    assert.deepEqual(h.store.ledger('sess'), [])
    assert.equal(h.reads.files, 2, 'deleted records are not read on the way out')
  } finally {
    h.dispose()
  }
})

test('store: the metadata snapshot never retains record text', () => {
  const h = harness()
  try {
    const marker = 'SECRET-TEXT-MARKER'
    const text = `${marker}${'x'.repeat(5_000)}`
    h.store.save(record('sess', 1, { text }))
    h.store.ledger('sess')

    const size = h.store.inventory('sess')
    assert.deepEqual(size, { count: 1, chars: text.length })

    const cached = visible(h.store, 'sess')
    assert.equal(cached.length, 1)
    assert.equal(cached[0].meta.row.id, 'r1')
    const serialized = JSON.stringify(cached.map(entry => entry.meta))
    assert.equal(serialized.includes(marker), false, 'the 5k text never entered the cache')
    assert.ok(serialized.length < 1_000, `cached metadata stays small (${serialized.length} chars)`)
    for (const entry of cached) {
      assert.equal('text' in entry.meta.row, false)
      assert.equal('text' in entry.meta, false)
    }
  } finally {
    h.dispose()
  }
})

test('store: ten status rounds over 100 originals are 2000 legacy reads but 100 snapshot reads', () => {
  const h = harness()
  try {
    for (let i = 0; i < 100; i++) h.store.save(record('sess', i))

    // What the old ledger+inventory pair did on every /cc status or status call:
    // ledger(400) parsed all 100 files, inventory parsed all 100 again.
    let legacy = 0
    const files = readdirSync(sessionDir(h.root, 'sess')).map(name => join(sessionDir(h.root, 'sess'), name))
    for (let round = 0; round < 10; round++) {
      for (const file of files) {
        JSON.parse(readFileSync(file, 'utf8'))
        legacy++
        JSON.parse(readFileSync(file, 'utf8'))
        legacy++
      }
    }
    assert.equal(legacy, 2_000)

    for (let round = 0; round < 10; round++) {
      h.store.ledger('sess', 400)
      h.store.inventory('sess')
    }
    assert.equal(h.reads.files, 100, 'one cold scan shared by both readers for all ten rounds')
    assert.ok(existsSync(join(h.root, 'sess', 'r0.json')))
  } finally {
    h.dispose()
  }
})
