import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { OriginalStore } from '../src/store.js'
import { resolveConfig } from '../src/config.js'
import { readPolicy, writePolicy } from '../src/policy.js'
import { recallOriginal } from '../src/recall.js'
import { supersede } from '../src/supersede.js'
import { FakeSession } from './fake-session.mjs'

/** The smallest cordis context that can host this plugin. */
function fakeContext() {
  const tools = []
  return {
    tools: { register: definition => { tools.push(definition); return () => {} } },
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
    tools$: tools,
  }
}

function harness(t, rawConfig = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cc-guards-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = resolveConfig({ storeDir: root, thresholdChars: 2048, keepRecentResults: 1, ...rawConfig })
  const ctx = fakeContext()
  apply(ctx, config)
  const tool = name => ctx.tools$.find(definition => definition.name === name)
  return { root, config, ctx, tool }
}

test('guards: the policy tool refuses writes until the policy opts in', async t => {
  const { root, tool } = harness(t)
  const policyTool = tool('context_policy')
  const refused = await policyTool.execute({ set: { 'cards.maxChars': 400 } }, { agent: {} })
  assert.equal(refused.ok, false)
  assert.equal(refused.changed.length, 0)
  assert.equal(readPolicy(root).explicit.includes('cards.maxChars'), false, 'nothing reached the file')
  assert.match(refused.rejected[0].note, /disabled/)

  writePolicy(root, { 'tools.allowPolicyWrites': true })
  const accepted = await policyTool.execute({ set: { 'cards.maxChars': 400 } }, { agent: {} })
  assert.equal(accepted.ok, true)
  assert.equal(readPolicy(root).values['cards.maxChars'], 400)
})

test('guards: the policy tool can never move a guarantee key, even when enabled', async t => {
  const { root, tool } = harness(t)
  writePolicy(root, { 'tools.allowPolicyWrites': true })
  const policyTool = tool('context_policy')
  const attempt = await policyTool.execute({
    set: { 'l1.anchors': false, 'sharing.scope': 'family', 'subagents.allowCards': true, 'cards.maxChars': 800 },
  }, { agent: {} })
  assert.equal(attempt.ok, false)
  const rejectedKeys = attempt.rejected.map(entry => entry.key).sort()
  assert.deepEqual(rejectedKeys, ['l1.anchors', 'sharing.scope', 'subagents.allowCards'])
  const saved = readPolicy(root)
  assert.equal(saved.explicit.includes('l1.anchors'), false)
  assert.equal(saved.explicit.includes('sharing.scope'), false)
  assert.equal(saved.values['cards.maxChars'], 800, 'the harmless key still landed')
})

test('guards: an assistant reply cannot tombstone a user instruction', t => {
  const { config, root } = harness(t)
  const store = new OriginalStore(root).ensure()
  const session = new FakeSession()
  session.pushUser('never push to main without asking')
  session.pushAssistant('done')
  const target = session.events[0].seq
  const by = session.events[1].seq
  const outcome = supersede(session, config, store, { id: `r${target}`, by: `r${by}` })
  assert.equal(outcome.ok, false)
  assert.match(outcome.note, /user message/)
})

test('guards: a user message may still supersede an earlier one', t => {
  const { config, root } = harness(t)
  const store = new OriginalStore(root).ensure()
  const session = new FakeSession()
  session.pushUser('you can push when the tests pass')
  session.pushAssistant('noted')
  session.pushUser('never push')
  const target = session.events[0].seq
  const by = session.events[2].seq
  const outcome = supersede(session, config, store, { id: `r${target}`, by: `r${by}` })
  assert.equal(outcome.ok, true, outcome.note)
})

test('guards: grep refuses an over-long pattern instead of running it', t => {
  const { root } = harness(t)
  const store = new OriginalStore(root).ensure()
  store.save({ id: 'r7', sessionId: 's1', seq: 7, chars: 10, tool: 'pwsh', text: 'hello world' })
  const outcome = recallOriginal(store, 's1', { id: 'r7', mode: 'grep', pattern: 'a'.repeat(400) }, { budgetChars: 1000 })
  assert.equal(outcome.found, true)
  assert.deepEqual(outcome.matches, [])
  assert.match(outcome.note, /limit/)
})
