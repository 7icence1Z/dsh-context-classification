import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { resolveConfig } from '../src/config.js'
import { isCardText } from '../src/cards.js'
import { recallOriginal } from '../src/recall.js'
import { OriginalStore } from '../src/store.js'
import { applyPass, decide } from '../src/surface.js'
import { renderRecall } from '../src/tools.js'
import { codePointLength, textOf } from '../src/text.js'

import { FakeSession } from './fake-session.mjs'

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), 'cc-pass-'))
  return { store: new OriginalStore(root).ensure(), root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('pass: low runtime thresholds shrink excerpts and preserve verbatim originals', () => {
  const { store, cleanup } = makeStore()
  try {
    // Install with a valid large threshold, then emulate a lower runtime policy.
    const config = { ...resolveConfig({ thresholdChars: 4096, headChars: 840, tailChars: 360, keepRecentResults: 2, l3BudgetShare: 0, cacheAware: true }), thresholdChars: 1000 }
    for (const length of [1001, 1100, 1300]) {
      const session = new FakeSession('low-threshold-' + length)
      const original = '甲🙂'.repeat(Math.floor(length / 2)) + (length % 2 ? '乙' : '')
      assert.equal(codePointLength(original), length)
      session.pushTool('read', 'old', original)
      session.pushTool('read', 'recent-1', 'recent one')
      session.pushTool('read', 'recent-2', 'recent two')
      const result = applyPass(session, config, store)
      assert.equal(result.landed.length, 1, `length ${length} must trigger`)
      const replacement = session.deriveEventMessage(session.eventAt(session.resultSeqs()[0]))
      const card = textOf(replacement.content)
      assert.ok(isCardText(card))
      assert.ok(codePointLength(card) <= length - 200, 'adaptive saving remains positive')
      assert.equal(store.load(session.id, result.landed[0].id).record.text, original)
      const recalled = recallOriginal(store, session.id, { id: result.landed[0].id }, { budgetChars: 20000 })
      assert.equal(recalled.found, true)
      assert.equal(recalled.text, original)
      const recent = session.resultSeqs().slice(-2).map(seq => textOf(session.deriveEventMessage(session.eventAt(seq)).content))
      assert.deepEqual(recent, ['recent one', 'recent two'])
    }
    for (const length of [999, 1000]) {
      const session = new FakeSession('below-' + length)
      session.pushTool('read', 'short', 'x'.repeat(length))
      assert.equal(applyPass(session, { ...config, keepRecentResults: 0 }, store).landed.length, 0)
    }
  } finally { cleanup() }
})

test('pass: adaptive excerpts keep configured limits for large output and preserve guards', () => {
  const config = { ...resolveConfig({ headChars: 840, tailChars: 360 }), thresholdChars: 1000 }
  const base = { text: 'x'.repeat(10000), tool: 'read', indexFromEnd: 2, config }
  const large = decide(base)
  assert.equal(large.cardify, true)
  assert.equal(large.headChars, 840)
  assert.equal(large.tailChars, 360)
  assert.equal(decide({ ...base, indexFromEnd: 0 }).cardify, false)
  assert.equal(decide({ ...base, config: { ...config, protectedTools: ['read'] } }).cardify, false)
})

test('pass: an old oversized result becomes a card, the newest stay verbatim', () => {
  const { store, cleanup } = makeStore()
  try {
    const config = resolveConfig({ keepRecentResults: 2, thresholdChars: 1024, headChars: 100, tailChars: 50 })
    const session = new FakeSession()
    session.pushUser('do the thing')
    const big = 'A'.repeat(9000)
    const first = session.pushTool('pwsh', 'call-1', big)
    session.pushTool('read', 'call-2', 'small output')
    session.pushTool('read', 'call-3', 'another small output')

    const outcome = applyPass(session, config, store)
    assert.equal(outcome.landed.length, 1, JSON.stringify(outcome.skipped))
    assert.equal(outcome.landed[0].id, `r${first.seq}`)
    assert.equal(outcome.landed[0].tool, 'pwsh')
    assert.ok(outcome.charsSaved > 8000)

    const cardSeq = session.surface.nodes.find(seq => session.eventAt(seq)?.data?.message?.toolCallId === 'call-1')
    assert.notEqual(cardSeq, undefined, JSON.stringify(session.events.map(event => [event.seq, event.type, event.data?.message?.toolCallId ?? event.data?.callId])))
    const card = session.deriveEventMessage(session.eventAt(cardSeq))
    const cardText = textOf(card.content)
    assert.ok(isCardText(cardText), JSON.stringify(cardText.slice(0, 120)))
    assert.match(cardText, /^\[cc-card r\d+\] pwsh · \d+ch · /)
    assert.ok(cardText.length < 900, `card was ${cardText.length} chars`)

    // Pairing identity, error marker, and tool-private meta survive untouched.
    const replacement = session.events.at(-1)
    assert.equal(replacement.data.message.id, first.data.message.id)
    assert.equal(replacement.data.message.toolCallId, 'call-1')
    assert.equal(replacement.data.step, 1)
    assert.deepEqual(replacement.sourceEventSeqs, [first.seq])

    assert.equal(store.load('sess-1', `r${first.seq}`).record.text, big)
  } finally {
    cleanup()
  }
})

test('pass: nothing is rewritten when every result is below the threshold', () => {
  const { store, cleanup } = makeStore()
  try {
    // l3BudgetShare: 0 isolates the threshold pass; the budget pass has its own
    // tests, and by design it would fire on this single 4000-char result.
    const config = resolveConfig({ thresholdChars: 4096, keepRecentResults: 0, l3BudgetShare: 0 })
    const session = new FakeSession()
    session.pushTool('read', 'call-1', 'x'.repeat(4000))
    assert.deepEqual(applyPass(session, config, store).landed, [])
    assert.equal(session.resultSeqs().length, 1)
  } finally {
    cleanup()
  }
})

test('pass: a second pass over the same surface is a no-op', () => {
  const { store, cleanup } = makeStore()
  try {
    const config = resolveConfig({ thresholdChars: 1024, keepRecentResults: 0, headChars: 100, tailChars: 50 })
    const session = new FakeSession()
    session.pushTool('pwsh', 'call-1', 'B'.repeat(8000))
    assert.equal(applyPass(session, config, store).landed.length, 1)
    const before = session.events.length
    const second = applyPass(session, config, store)
    assert.deepEqual(second.landed, [])
    assert.equal(session.events.length, before, 'an idempotent pass appends nothing')
  } finally {
    cleanup()
  }
})

test('pass: the hard limit rewrites a result even while it is recent', () => {
  const { store, cleanup } = makeStore()
  try {
    const config = resolveConfig({
      thresholdChars: 1024, headChars: 100, tailChars: 50, keepRecentResults: 5,
      hardLimitChars: 20000, hardLimitHeadChars: 500, hardLimitTailChars: 200,
    })
    const session = new FakeSession()
    session.pushTool('pwsh', 'call-1', 'C'.repeat(50000))
    const outcome = applyPass(session, config, store)
    assert.equal(outcome.landed.length, 1)
    assert.ok(outcome.landed[0].cardChars < 1200)
  } finally {
    cleanup()
  }
})

test('pass: protected tools and per-pass caps are honored', () => {
  const { store, cleanup } = makeStore()
  try {
    const config = resolveConfig({
      thresholdChars: 1024, headChars: 100, tailChars: 50, keepRecentResults: 0,
      maxCardsPerPass: 2, protectedTools: ['secret'],
    })
    const session = new FakeSession()
    session.pushTool('secret', 'call-1', 'D'.repeat(5000))
    session.pushTool('pwsh', 'call-2', 'E'.repeat(5000))
    session.pushTool('read', 'call-3', 'F'.repeat(5000))
    session.pushTool('read', 'call-4', 'G'.repeat(5000))
    const outcome = applyPass(session, config, store)
    assert.equal(outcome.landed.length, 2)
    assert.equal(outcome.skipped.some(item => item.reason === 'protected tool'), true)
    assert.equal(outcome.landed.some(item => item.tool === 'secret'), false)
  } finally {
    cleanup()
  }
})

test('pass: rich blocks and error markers survive the rewrite', () => {
  const { store, cleanup } = makeStore()
  try {
    const config = resolveConfig({ thresholdChars: 512, keepRecentResults: 0, headChars: 60, tailChars: 20 })
    const session = new FakeSession()
    session.pushTool('screenshot', 'call-1', 'H'.repeat(4000), {
      rich: [{ type: 'image', attachmentId: 'sha256:abc' }],
      isError: true,
      meta: { diff: 'x' },
    })
    const outcome = applyPass(session, config, store)
    assert.equal(outcome.landed.length, 1)
    const replacement = session.events.at(-1)
    const content = replacement.data.message.content
    assert.equal(content.length, 2)
    assert.equal(content[1].type, 'image')
    assert.equal(replacement.data.message.isError, true)
    assert.deepEqual(replacement.data.error, { name: 'Boom', code: 'E_BOOM' })
    assert.deepEqual(replacement.data.meta, { diff: 'x' })
  } finally {
    cleanup()
  }
})

test('recall: full, grep, slice, budget paging, and misses', () => {
  const { store, cleanup } = makeStore()
  try {
    const lines = Array.from({ length: 400 }, (_, index) => `line ${index} value=${index % 7}`)
    const text = lines.join('\n')
    store.save({ id: 'r42', sessionId: 's1', seq: 42, tool: 'pwsh', chars: text.length, lines: lines.length, text })

    const full = recallOriginal(store, 's1', { id: 'r42' }, { budgetChars: 100000 })
    assert.equal(full.found, true)
    assert.equal(full.truncated, false)
    assert.equal(full.text, text)

    const capped = recallOriginal(store, 's1', { id: 'r42' }, { budgetChars: 2000 })
    assert.equal(capped.truncated, true)
    assert.ok(capped.text.length <= 2200)

    const grep = recallOriginal(store, 's1', { id: 'r42', mode: 'grep', pattern: 'value=3', maxMatches: 5 }, { budgetChars: 20000 })
    assert.equal(grep.matches.length, 5)
    assert.equal(grep.matches[0].line, 4)
    assert.equal(grep.truncated, true)

    const badRegex = recallOriginal(store, 's1', { id: 'r42', mode: 'grep', pattern: 'value=[' }, { budgetChars: 20000 })
    assert.equal(badRegex.note.includes('literal'), true)

    const slice = recallOriginal(store, 's1', { id: 'r42', mode: 'slice', offset: 5, limit: 10 }, { budgetChars: 20000 })
    assert.equal(slice.text, text.slice(5, 15))

    const missing = recallOriginal(store, 's1', { id: 'r999' }, { budgetChars: 20000 })
    assert.equal(missing.found, false)
    assert.match(missing.note, /no stored original/)

    const malformed = recallOriginal(store, 's1', { id: 'nope' }, { budgetChars: 20000 })
    assert.equal(malformed.found, false)
    assert.match(malformed.note, /not a card id/)

    const rendered = renderRecall(grep)
    assert.match(rendered[0].text, /^\[context_recall r42\] pwsh output/)
    assert.match(rendered[0].text, /L4: line 3 value=3/)
  } finally {
    cleanup()
  }
})

test('pass: a carded result keeps its deterministic facts on the surface', () => {
  const { store, cleanup } = makeStore()
  try {
    const config = resolveConfig({ keepRecentResults: 1, thresholdChars: 1024, headChars: 80, tailChars: 40 })
    const session = new FakeSession()
    session.pushUser('run the suite')
    const body = [
      'Running tests...',
      '[exit code: 1]',
      'TypeError: cannot read properties of undefined (reading charAt)',
      '# pass 61',
      '# fail 2',
      'C:\\work\\src\\store.js',
    ].join('\n') + '\n' + 'x'.repeat(2000)
    session.pushTool('pwsh', 'call-1', body)
    session.pushTool('read', 'call-2', 'small')
    const result = applyPass(session, config, store)
    assert.equal(result.landed.length, 1)
    const text = session.events
      .map(event => textOf(event.data?.message?.content))
      .find(candidate => isCardText(candidate))
    assert.equal(typeof text, 'string')
    assert.match(text, /facts: exit 1/)
    assert.match(text, /TypeError: cannot read properties of undefined/)
    assert.match(text, /61 passed, 2 failed/)
    assert.match(text, /store\.js/)
  } finally {
    cleanup()
  }
})


test('bounded research and recall pages survive their first model-visible batch, even under L3 pressure',()=>{
 const {store,cleanup}=makeStore()
 try {
   const config=resolveConfig({thresholdChars:1024,headChars:100,tailChars:50,keepRecentResults:0,l3BudgetShare:5,hardLimitChars:2048,cacheAware:false})
   const session=new FakeSession('research-batch')
   const older=session.pushTool('read','old','old'.repeat(3000))
   session.turn++
   const source='source line\n'.repeat(500),recall='archived page\n'.repeat(600)
   session.pushTool('research_read','read-page',source)
   session.pushTool('context_recall','recall-page',recall)
   const diagnostic='compile evidence\n'.repeat(300)
   session.pushTool('worker_diagnostic','diag-page',diagnostic)
   const first=applyPass(session,config,store)
   assert.ok(first.landed.some(x=>x.seq===older.seq))
   const read=()=>session.resultSeqs().slice(-3).map(seq=>textOf(session.deriveEventMessage(session.eventAt(seq)).content))
   assert.deepEqual(read(),[source,recall,diagnostic])
   assert.ok(applyPass(session,config,store).landed.every(x=>x.tool==='read'))
   assert.deepEqual(read(),[source,recall,diagnostic])
   session.turn++
   session.pushTool('research_status','next-batch','next')
   const later=applyPass(session,config,store)
   assert.ok(later.landed.some(x=>x.tool==='research_read'))
   assert.ok(later.landed.some(x=>x.tool==='context_recall'))
   assert.ok(later.landed.some(x=>x.tool==='worker_diagnostic'))
 } finally {cleanup()}
})
