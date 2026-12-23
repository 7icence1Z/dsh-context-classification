import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { DEFAULTS, resolveConfig } from '../src/config.js'
import { buildCard, cardId, isCardText, parseCardId } from '../src/cards.js'
import { OriginalStore } from '../src/store.js'
import { codePointLength, lineCount, sliceCodePoints, splitExcerpts, textOf } from '../src/text.js'

test('config: defaults resolve and freeze', () => {
  const config = resolveConfig({})
  assert.equal(config.thresholdChars, DEFAULTS.thresholdChars)
  assert.equal(config.enabled, true)
  assert.ok(Object.isFrozen(config))
})

test('config: unknown key fails loudly', () => {
  assert.throws(() => resolveConfig({ tresholdChars: 100 }), /unknown config key/)
})

test('config: a card that would not be smaller than its trigger is rejected', () => {
  assert.throws(() => resolveConfig({ thresholdChars: 900, headChars: 600, tailChars: 300 }), /must stay below/)
})

test('config: numbers must be non-negative integers', () => {
  assert.throws(() => resolveConfig({ thresholdChars: 4096.5 }), /integer/)
  assert.throws(() => resolveConfig({ headChars: -1 }), />= 0/)
  assert.throws(() => resolveConfig({ protectedTools: 'read' }), /array of tool names/)
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /boolean/)
})

test('text: code-point length and slicing never split a surrogate pair', () => {
  const emoji = 'ok 😀 done'
  assert.equal(codePointLength(emoji), 9)
  assert.equal(emoji.length, 10)
  assert.equal(sliceCodePoints(emoji, 3, 4), '😀')
  assert.equal(codePointLength('中文abc'), 5)
})

test('text: excerpts keep the requested code-point budgets', () => {
  const text = 'a'.repeat(50) + 'b'.repeat(50)
  const parts = splitExcerpts(text, 10, 5)
  assert.equal(parts.head, 'a'.repeat(10))
  assert.equal(parts.tail, 'b'.repeat(5))
  assert.equal(parts.elided, 85)
  assert.deepEqual(splitExcerpts('short', 10, 5), { head: 'short', tail: '', elided: 0 })
})

test('text: textOf joins text blocks and ignores rich blocks', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(textOf(undefined), '')
  assert.equal(lineCount('a\nb\nc'), 3)
})

test('cards: id round-trips and the marker is unambiguous', () => {
  assert.equal(cardId(4213), 'r4213')
  assert.equal(parseCardId('r4213'), 4213)
  assert.equal(parseCardId(' 4213 '), 4213)
  assert.equal(parseCardId('nope'), undefined)
  assert.equal(parseCardId('r1e3'), undefined)
  assert.equal(isCardText('[cc-card r1] x'), true)
  assert.equal(isCardText('plain'), false)
})

test('cards: the card names its id, size, and how to recall it', () => {
  const text = `${'head'.repeat(10)}${'middle'.repeat(100)}${'tail'.repeat(10)}`
  const card = buildCard({
    id: 'r7', tool: 'pwsh', chars: codePointLength(text), lines: 1, turn: 3, step: 2,
    text, headChars: 20, tailChars: 10,
  })
  assert.match(card, /^\[cc-card r7\] pwsh output elided/)
  assert.match(card, /context_recall \{"id": "r7"\}/)
  assert.match(card, /turn 3, step 2/)
  assert.match(card, /\[cc-card r7 end\]$/)
  assert.ok(codePointLength(card) < codePointLength(text) / 2)
  assert.equal(card.includes('middlemiddle'), false)
})

test('store: originals round-trip, stay inside their session, and share only by family', () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-store-'))
  try {
    const store = new OriginalStore(root, { family: 'proj-1' }).ensure()
    const record = { id: 'r1', sessionId: 'sess/with:odd chars', seq: 1, chars: 5, text: 'hello' }
    assert.deepEqual(store.save(record), { path: store.pathFor('sess/with:odd chars', 'r1'), written: true })
    assert.equal(store.save(record).written, false, 'the first write wins')
    const hit = store.load('sess/with:odd chars', 'r1')
    assert.equal(hit.record.text, 'hello')
    assert.equal(hit.crossSession, null)
    // Isolation is the default: a foreign session cannot read the record even
    // when it guesses the id, because no sharing key was named.
    assert.equal(store.load('another-session', 'r1'), null)
    const shared = store.load('another-session', 'r1', { family: 'proj-1' })
    assert.equal(shared.record.text, 'hello')
    assert.notEqual(shared.crossSession, null)
    assert.equal(store.load('another-session', 'r1', { family: 'proj-2' }), null, 'another project never matches')
    assert.equal(store.load('another-session', 'r999'), null)
    assert.deepEqual(store.inventory('sess/with:odd chars'), { count: 1, chars: 5 })
    const leftovers = readdirSync(join(root, readdirSync(root)[0])).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('store: sanitized session-id collisions never leak a local archive', () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-store-collision-'))
  try {
    const store = new OriginalStore(root).ensure()
    const owner = { id: 'a/b' }
    const colliding = { id: 'a_b' }
    store.save({ id: 'r1', sessionId: owner.id, seq: 1, chars: 5, text: 'secret' })
    const hit = store.load(colliding.id, 'r1')
    assert.equal(hit?.integrity, 'invalid')
    assert.equal(store.readLocal(colliding.id, 'r1'), null)
    assert.deepEqual(store.ledger(colliding.id), [])
    assert.deepEqual(store.inventory(colliding.id), { count: 0, chars: 0 })
    assert.equal(store.readLocal(owner.id, 'r1').text, 'secret')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
