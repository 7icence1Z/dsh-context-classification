import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { resolveConfig } from '../src/config.js'
import { OriginalStore } from '../src/store.js'
import { applyPass } from '../src/surface.js'
import { textOf } from '../src/text.js'
import { FakeSession } from './fake-session.mjs'

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-budget-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return new OriginalStore(root).ensure()
}

/** Text of the one surface node at `seq`. */
function surfaceText(session, seq) {
  return textOf(session.deriveEventMessage(session.eventAt(seq)).content)
}

/** Every tool result still on the surface, as { seq, chars }. */
function l3(session) {
  return session.resultSeqs().map(seq => ({
    seq,
    chars: textOf(session.deriveEventMessage(session.eventAt(seq)).content).length,
  }))
}

test('budget: the long tail of medium results is carded once L3 outgrows its share', (t) => {
  const store = makeStore(t)
  const config = resolveConfig({
    thresholdChars: 4096,
    headChars: 700,
    tailChars: 300,
    keepRecentResults: 1,
    maxCardsPerPass: 6,
    l3BudgetShare: 40,
    minStubSavings: 200,
    // This test isolates the budget pass; cache economics have their own test.
    cacheAware: false,
  })
  const session = new FakeSession()
  for (let index = 0; index < 10; index++) {
    session.pushTool('pwsh', `call-${index}`, String(index).repeat(900))
  }

  const before = l3(session).reduce((sum, entry) => sum + entry.chars, 0)
  const result = applyPass(session, config, store)

  assert.equal(result.landed.length, 6)
  assert.equal(result.landed.every(entry => entry.reason === 'over L3 budget'), true)
  // Every one of them was below thresholdChars: the budget pass, not the
  // threshold pass, is what fired.
  assert.equal(result.landed.every(entry => entry.chars <= 4096), true)
  const after = l3(session).reduce((sum, entry) => sum + entry.chars, 0)
  assert.equal(after < before, true)
  assert.equal(result.charsSaved, before - after)
})

test('budget: a stub card keeps no excerpt and still names the recall id', (t) => {
  const store = makeStore(t)
  const config = resolveConfig({ thresholdChars: 4096, keepRecentResults: 0, l3BudgetShare: 1, maxCardsPerPass: 1 })
  const session = new FakeSession()
  // Below thresholdChars on purpose: only the budget pass can produce a stub.
  session.pushTool('pwsh', 'call-1', 'y'.repeat(2000))

  const result = applyPass(session, config, store)
  assert.equal(result.landed.length, 1)
  const card = surfaceText(session, session.surface.nodes[0])
  assert.match(card, /^\[cc-card r\d+\] pwsh · 2000ch · brief/)
  assert.doesNotMatch(card, /--- first /)
  assert.doesNotMatch(card, /--- last /)
  assert.match(card, /context_recall \{"id": "r\d+"\}/)
  assert.equal(store.readLocal(String(session.id), result.landed[0].id).text.length, 2000)
})

test('budget: a result too small to pay for its own card is left alone', (t) => {
  const store = makeStore(t)
  const config = resolveConfig({ thresholdChars: 4096, keepRecentResults: 0, l3BudgetShare: 1, minStubSavings: 200 })
  const session = new FakeSession()
  // A lean stub saves more than 200 characters on a 300-character body.
  // Leave less than a header's worth above the configured savings floor.
  session.pushTool('pwsh', 'call-1', 'z'.repeat(config.minStubSavings + 10))

  const result = applyPass(session, config, store)
  assert.deepEqual(result.landed, [])
  assert.equal(result.skipped.some(entry => entry.reason === 'savings below the floor for this pass'), true)
})

test('budget: protected tools and the newest results are never carded by the budget pass', (t) => {
  const store = makeStore(t)
  const config = resolveConfig({
    thresholdChars: 4096,
    keepRecentResults: 2,
    l3BudgetShare: 1,
    minStubSavings: 0,
    protectedTools: ['context_lanes'],
  })
  const session = new FakeSession()
  session.pushTool('context_lanes', 'call-1', 'a'.repeat(4000))
  session.pushTool('pwsh', 'call-2', 'b'.repeat(4000))
  session.pushTool('pwsh', 'call-3', 'c'.repeat(4000))

  applyPass(session, config, store)
  const remaining = l3(session)
  const cards = remaining.filter(entry => surfaceText(session, entry.seq).includes('[cc-card '))
  assert.equal(cards.length, 0, 'all three are protected or recent')
})

test('budget: a second pass over the same surface lands nothing new', (t) => {
  const store = makeStore(t)
  const config = resolveConfig({ thresholdChars: 4096, keepRecentResults: 0, l3BudgetShare: 1, minStubSavings: 100 })
  const session = new FakeSession()
  for (let index = 0; index < 4; index++) session.pushTool('pwsh', `call-${index}`, 'w'.repeat(2000))

  const first = applyPass(session, config, store)
  assert.equal(first.landed.length > 0, true)
  const second = applyPass(session, config, store)
  assert.deepEqual(second.landed, [])
})

test('budget: share 0 disables the pass entirely', (t) => {
  const store = makeStore(t)
  const config = resolveConfig({ thresholdChars: 4096, keepRecentResults: 0, l3BudgetShare: 0 })
  const session = new FakeSession()
  for (let index = 0; index < 5; index++) session.pushTool('pwsh', `call-${index}`, 'v'.repeat(3000))

  assert.deepEqual(applyPass(session, config, store).landed, [])
})

test('budget: cache economics defer a rewrite whose tail is larger than the saving', (t) => {
  const store = makeStore(t)
  const build = (cacheAware) => {
    const config = resolveConfig({
      thresholdChars: 4096,
      headChars: 700,
      tailChars: 300,
      keepRecentResults: 1,
      maxCardsPerPass: 6,
      l3BudgetShare: 40,
      minStubSavings: 200,
      cacheAware,
      cacheFactor: 3,
    })
    const session = new FakeSession()
    for (let index = 0; index < 10; index++) {
      session.pushTool('pwsh', `call-${index}`, String(index).repeat(900))
    }
    return applyPass(session, config, store).landed.length
  }
  const without = build(false)
  const guarded = build(true)
  assert.equal(without > 0, true)
  // Each medium result frees a few hundred chars, while the tail behind it is
  // thousands: the deep ones are deferred, only those with a short tail land.
  assert.equal(guarded > 0, true)
  assert.equal(guarded < without, true)
})
