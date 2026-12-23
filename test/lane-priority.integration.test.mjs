import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeSession } from './fake-session.mjs'
import { resolveConfig } from '../src/config.js'
import { OriginalStore } from '../src/store.js'
import { applyPass } from '../src/surface.js'
import { textOf } from '../src/text.js'

const payload = marker => `prefix\\n${'trace ${marker}\\n'.repeat(700)}${marker}\\n${'tail\\n'.repeat(700)}`

function run(order, t) {
  const root = mkdtempSync(join(tmpdir(), 'lane-replay-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new OriginalStore(root).ensure()
  const session = new FakeSession()
  const config = { ...resolveConfig(), adaptiveCards: true, cacheAware: false, keepRecentResults: 0,
    l3BudgetShare: 0, cardBudgetShare: 0, maxCardsPerPass: 1 }
  session.pushUser('inspect `relevant.log`')
  for (const marker of order) session.pushTool('run', marker, payload(marker), { isError: marker === 'critical' })
  const pass = override => applyPass(session, { ...config, ...override }, store)
  for (let i = 0; i < order.length; i++) pass()
  const before = session.surface.nodes.map(seq => textOf(session.deriveEventMessage(session.eventAt(seq)).content))
  const result = pass({ cardBudgetShare: 15 })
  const chosen = result.landed[0]
  return { result, chosenText: chosen ? store.readLocal(session.id, chosen.id).text : '', before }
}

test('lane-aware replay protects relevant and critical cards while reducing background first', t => {
  const first = run(['background-a', 'relevant.log', 'background-b', 'critical', 'background-c'], t)
  assert.equal(first.result.landed.length, 1)
  assert.equal(first.result.landed[0].reason, 'over card budget')
  assert.match(first.chosenText, /^prefix/)
  assert.equal(first.chosenText.includes('relevant.log'), false)
  assert.equal(first.chosenText.includes('critical'), false)
})

test('lane priority is stable when input order changes', t => {
  const a = run(['background-a', 'relevant.log', 'background-b', 'critical', 'background-c'], t)
  const b = run(['critical', 'background-c', 'relevant.log', 'background-a', 'background-b'], t)
  assert.equal(a.result.landed[0].reason, 'over card budget')
  assert.equal(b.result.landed[0].reason, 'over card budget')
  for (const chosen of [a.chosenText, b.chosenText]) {
    assert.match(chosen, /background-[abc]/)
    assert.equal(chosen.includes('relevant.log'), false)
    assert.equal(chosen.includes('critical'), false)
  }
})
