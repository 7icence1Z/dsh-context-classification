import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { recallOriginal } from '../src/recall.js'
import { OriginalStore } from '../src/store.js'

function makeStore(text) {
  const root = mkdtempSync(join(tmpdir(), 'cc-recall-'))
  const store = new OriginalStore(root).ensure()
  store.save({
    id: 'r1',
    sessionId: 'sess',
    seq: 1,
    callId: 'call-1',
    tool: 'read',
    turn: 1,
    step: 1,
    chars: text.length,
    lines: text.split('\n').length,
    at: 1,
    text,
  })
  return { store, root }
}

test('recall: nested quantifiers are treated literally instead of running a blocking regexp', { timeout: 2_000 }, () => {
  const { store, root } = makeStore('a'.repeat(50_000) + 'b')
  try {
    const result = recallOriginal(store, 'sess', {
      id: 'r1',
      mode: 'grep',
      pattern: '(a+)+$',
    }, { budgetChars: 2_000 })

    assert.equal(result.found, true)
    assert.deepEqual(result.matches, [])
    assert.match(result.note, /nested quantifiers/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('recall: ordinary regular expressions still match', () => {
  const { store, root } = makeStore('first line\nneedle here\nlast line')
  try {
    const result = recallOriginal(store, 'sess', {
      id: 'r1',
      mode: 'grep',
      pattern: '^needle',
    }, { budgetChars: 2_000 })

    assert.equal(result.found, true)
    assert.deepEqual(result.matches.map(match => match.text), ['needle here'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('recall: line splitting preserves ordinary newlines and multiline anchors', () => {
  const { store, root } = makeStore('first line\nneedle here\nlast needle')
  try {
    const result = recallOriginal(store, 'sess', { id: 'r1', mode: 'grep', pattern: '^needle' }, { budgetChars: 2_000 })
    assert.deepEqual(result.matches.map(match => match.line), [2])
    const end = recallOriginal(store, 'sess', { id: 'r1', mode: 'grep', pattern: 'needle$' }, { budgetChars: 2_000 })
    assert.deepEqual(end.matches.map(match => match.line), [3])
  } finally { rmSync(root, { recursive: true, force: true }) }
})
