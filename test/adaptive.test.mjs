import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeSession } from './fake-session.mjs'
import { resolveConfig } from '../src/config.js'
import { OriginalStore } from '../src/store.js'
import { textOf } from '../src/text.js'
import { cardHeader } from '../src/adaptive.js'
import { applyPass } from '../src/surface.js'
import { measureSession } from '../src/lanes.js'
import { contextSnapshot } from '../src/commands.js'
import { registerTools } from '../src/tools.js'
import { recallOriginal } from '../src/recall.js'

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cards-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new OriginalStore(root).ensure()
  const session = new FakeSession()
  const config = { ...resolveConfig(), adaptiveCards: true, cardBudgetShare: 15, cacheAware: false,
    keepRecentResults: 0, l3BudgetShare: 0, ...options }
  const pass = override => applyPass(session, { ...config, ...override }, store)
  const surface = () => session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq)))
    .filter(msg => msg?.role === 'tool').map(msg => textOf(msg.content))
  return { session, config, store, pass, surface }
}

const log = marker => 'prefix 🧪\n'.repeat(500) + marker + '\n' + 'end\n'.repeat(1000)

test('adaptive: same-size results keep the middle failure and its next frame under pressure', t => {
  const { pass, session, surface, store } = fixture(t, { maxCardsPerPass: 1 })
  const error = log('TypeError: null input\n  at parseToken (parser.js:472)')
  session.pushTool('run', 'error', error, { isError: true })
  session.pushTool('run', 'noise', 'x'.repeat(error.length))
  const first = pass()
  assert.equal(first.landed[0].tier, 'standard')
  assert.equal(surface()[0], error)
  const [card] = pass().landed
  assert.equal(card.tier, 'evidence')
  assert.ok(card.importance > first.landed[0].importance)
  assert.match(surface()[0], /TypeError: null input\n  at parseToken \(parser.js:472\)/)
  assert.equal(surface()[0].isWellFormed(), true)
  assert.equal(store.readLocal(session.id, card.id).text, error)
})

test('adaptive: only the most recent human focus contributes, including quoted Chinese text', t => {
  const { session, pass, surface } = fixture(t)
  session.pushUser('inspect oldFile.js')
  session.pushUser('核对 `校验逻辑` 和 parseToken')
  session.pushUser('inspect oldFile.js', { source: { kind: 'runtime-context' } })
  session.pushTool('read', 'a', log('IMPORTANT: oldFile.js'))
  session.pushTool('read', 'b', log('校验逻辑需要调整'))
  session.pushTool('read', 'c', log('function parseToken(x) {}'))
  pass()
  assert.equal(cardHeader(surface()[0]).tier, 'standard')
  assert.match(surface()[1], /校验逻辑需要调整/)
  assert.match(surface()[2], /function parseToken/)
})

test('adaptive: duplicates retain independent recall ids and do not cross tools or outcomes', t => {
  const { session, pass, surface, store } = fixture(t)
  const text = log('repeated')
  session.pushTool('run', 'one', text)
  session.pushTool('read', 'other', text)
  session.pushTool('run', 'failed', text, { isError: true })
  session.pushTool('run', 'two', text)
  const result = pass()
  assert.equal(result.landed.length, 4)
  assert.deepEqual(surface().map(s => cardHeader(s).tier === 'index'), [true, false, false, false])
  assert.equal(new Set(result.landed.map(card => card.id)).size, 4)
  for (const card of result.landed) assert.equal(store.readLocal(session.id, card.id).text, text)
})

test('adaptive: monotone reductions preserve identity, recent recalls, evidence, and the original archive', async t => {
  const { session, pass, store, surface, config } = fixture(t)
  for (let i = 0; i < 7; i++) session.pushTool('run', `job${i}`, log(i === 1 ? 'ERROR: bad input' : `result ${i}`))
  pass({ cardBudgetShare: 0 })
  const before = surface()
  const id = before[0].match(/r\d+/)[0]
  const tools = new Map()
  registerTools({ tools: { register: tool => tools.set(tool.name, tool) } }, { config, store })
  const recall = args => tools.get('context_recall').execute(args, { agent: { session } })
  await recall({ id, mode: 'slice', limit: 20 })
  await recall({ id: before[3].match(/r\d+/)[0], mode: 'grep', pattern: 'no-such-string' })
  assert.equal(pass({ cardBudgetShare: 0 }).landed.length, 0)
  assert.equal(pass({ adaptiveCards: false }).landed.length, 0)
  const result = pass()
  assert.equal(result.landed.length, 3)
  assert.equal(result.landed.every(c => c.reason === 'over card budget'), true)
  const after = surface()
  assert.deepEqual(after.slice(0, 2), before.slice(0, 2))
  assert.deepEqual(after.slice(-2), before.slice(-2))
  for (const i of [2, 3, 4]) {
    const id = before[i].match(/r\d+/)[0]
    assert.equal(after[i].match(/r\d+/)[0], id)
    assert.equal(recallOriginal(store, session.id, { id }, { budgetChars: 20000 }).text, log(`result ${i}`))
  }
  assert.deepEqual(pass().landed, [])
  const status = contextSnapshot({ store, config }, session, { includeArchive: false }).adaptive
  assert.equal(status.index, 3)
  assert.equal(status.evidence, 1)
  assert.equal(status.standard, 3)
  assert.equal(status.cardChars, measureSession(session).totalChars)
  assert.ok(!JSON.stringify(status).includes('bad input'))
  const report = contextSnapshot({ store, config }, session)
  const reduced = result.landed[0]
  assert.equal(report.cards.find(card => card.id === reduced.id).cardChars, reduced.cardChars)
  for (let i = 0; i < 65; i++) session.append('step/start', {})
  assert.deepEqual(pass().landed.map(card => card.id), [id], 'recall boost expires')
})

test('adaptive: the hard limit overrides recent protection, while excluded tools stay untouched', t => {
  const { session, pass, surface } = fixture(t, { keepRecentResults: 4, protectedTools: ['private'] })
  const text = 'a'.repeat(32000) + '\nERROR: quota exhausted\n' + 'b'.repeat(32000)
  session.pushTool('private', 'a', text)
  session.pushTool('run', 'b', text)
  session.pushTool('run', 'c', log('recent'))
  assert.equal(pass().landed.length, 1)
  assert.equal(surface()[0], text)
  assert.match(surface()[1], /ERROR: quota exhausted/)
  assert.equal(surface()[2], log('recent'))
})

test('adaptive: ignore quoted cards, missing local originals and expensive prefix edits', t => {
  const { session, store, pass, surface } = fixture(t)
  const quote = '[cc-card r1] run output elided — 5000 chars · standard\n' + 'z'.repeat(1000)
  session.pushTool('run', 'quote', quote)
  for (let i = 0; i < 5; i++) session.pushTool('run', `job${i}`, log(`x${i}`))
  pass()
  const before = surface()
  assert.deepEqual(pass({ cacheAware: true, cacheFactor: 0 }).landed, [])
  store.hasLocal = () => false
  assert.deepEqual(pass().landed, [])
  assert.deepEqual(surface(), before)
  assert.equal(surface()[0], quote)
})

test('adaptive: replay 60 tool calls, compare visible size, diagnostic lines and every original', t => {
  function replay(adaptiveCards) {
    const { session, pass, surface, store } = fixture(t, { ...resolveConfig(), adaptiveCards })
    session.pushUser('排查 parseToken 报错')
    const originals = []
    for (let i = 0; i < 60; i++) {
      const middle = i === 3 ? 'ERROR: validation failed\n at parseToken (parser.js:724)' : `job ${i}`
      const text = 'progress | build | running\n'.repeat(130) + middle + '\n' + 'complete\n'.repeat(300)
      originals.push(text)
      session.pushTool('run', `call${i}`, text, { isError: i === 3 })
      pass()
    }
    const visible = surface()
    assert.equal(visible.length, originals.length)
    for (const [index, text] of visible.entries()) {
      const id = text.match(/^\[cc-card (r\d+)\]/)?.[1]
      assert.equal(id ? store.readLocal(session.id, id).text : text, originals[index])
    }
    const { retention, totalTokens } = measureSession(session)
    return { cardChars: retention.cardChars, totalTokens, frame: visible[3].includes('parser.js:724') }
  }
  const before = replay(false), after = replay(true)
  t.diagnostic(JSON.stringify({ before, after }))
  assert.equal(before.frame, false)
  assert.equal(after.frame, true)
  assert.ok(after.cardChars < before.cardChars / 2)
})


test('adaptive: Exception diagnostics retain the middle evidence frame', t => {
  const { session, pass, surface } = fixture(t, { maxCardsPerPass: 1 })
  const text = 'prefix\n'.repeat(900) + 'Exception: unavailable\n at loader (runtime.js:91)\n' + 'suffix\n'.repeat(900)
  session.pushTool('run', 'exception', text)
  const result = pass()
  assert.equal(result.landed.length, 1)
  assert.equal(result.landed[0].tier, 'evidence')
  assert.match(surface()[0], /Exception: unavailable\n at loader \(runtime.js:91\)/)
})


test('adaptive: visible cards use one representation without duplicate evidence blocks', t => {
  const { session, pass, surface } = fixture(t, { maxCardsPerPass: 1 })
  const text = 'prefix\n'.repeat(900) + 'ERROR: unavailable\n at loader (runtime.js:91)\n' + 'suffix\n'.repeat(900)
  session.pushTool('run', 'error', text, { isError: true })
  const result = pass()
  assert.equal(result.landed.length, 1)
  const card = surface()[0]
  assert.equal((card.match(/--- evidence ---/g) ?? []).length, 0)
  assert.equal((card.match(/facts:/g) ?? []).length, 0)
  assert.equal(card.includes('[cc-card '), true)
  assert.equal(card.includes('context_recall'), true)
  assert.doesNotMatch(card, / · (standard|compact|index|evidence)\b/)
  assert.match(card, /ERROR: unavailable\n at loader/)
  assert.equal(cardHeader(card).tier, 'evidence')
})

test('lean headers parse independently of excerpts and preserve prior release IDs', () => {
  const legacy = '[cc-card r14] run output elided — 5,000 chars · evidence · 27 lines'
  assert.deepEqual(cardHeader(legacy), { id: 'r14', tool: 'run', chars: 5000, tier: 'evidence' })
  const lean = '[cc-card r15] run · 5000ch · context_recall {"id": "r15"}\n· repeated ·'
  assert.equal(cardHeader(lean).tier, 'standard')
  assert.equal(cardHeader('[cc-card u12] run · 3000ch'), null)
})
