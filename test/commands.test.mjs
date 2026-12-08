import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { COMMAND_NAME, contextSnapshot, registerCommands } from '../src/commands.js'
import { resolveConfig } from '../src/config.js'
import { OriginalStore } from '../src/store.js'
import { FakeSession } from './fake-session.mjs'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cc-cmd-'))
  const store = new OriginalStore(root).ensure()
  const config = resolveConfig({ thresholdChars: 2048, headChars: 300, tailChars: 200 })
  return { store, config }
}

test('command: registers /context and returns a parsed snapshot', async () => {
  const { store, config } = setup()
  const session = new FakeSession('cmd-session')
  session.pushUser('do the thing')

  const registered = []
  registerCommands({ commands: { register: spec => registered.push(spec) } }, { config, store })

  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, COMMAND_NAME)
  assert.equal(registered[0].definitionId, 'context-classification.context')

  const ok = await registered[0].handler({ agent: { session }, rawInput: '--json' })
  assert.equal(ok.kind, 'success')
  const snapshot = JSON.parse(ok.text)
  assert.equal(snapshot.nodes, 1)
  assert.ok(Array.isArray(snapshot.lanes) && snapshot.lanes.length > 0)
  assert.equal(typeof snapshot.storeKey, 'string')
  assert.equal(snapshot.explicit.length, 0, 'nothing is set before the policy file exists')

  const human = await registered[0].handler({ agent: { session }, rawInput: '' })
  assert.equal(human.kind, 'success')
  assert.match(human.text, /index cards/)
  assert.doesNotMatch(human.text, /^\{/, 'the plain form is text, not json')
})

test('command: an error is reported, never thrown at the caller', async () => {
  const { store, config } = setup()
  const registered = []
  registerCommands({ commands: { register: spec => registered.push(spec) } }, { config, store })
  // A session that throws while being read must not take the command down: the
  // caller is a UI button, and a thrown error there is an unhandled rejection.
  const broken = { get surface() { throw new Error('boom') }, deriveEventMessage: () => ({}) }
  const result = await registered[0].handler({ agent: { session: broken } })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /^context: boom/)
})

test('command: the snapshot follows the policy document', async () => {
  const { store, config } = setup()
  const session = new FakeSession('cmd-policy')
  const { writePolicy } = await import('../src/policy.js')
  writePolicy(store.root, { 'cards.maxPerStep': 2 })
  const snapshot = contextSnapshot({ config, store }, session)
  assert.equal(snapshot.policy.maxCardsPerPass, 2)
  assert.deepEqual(snapshot.explicit, ['cards.maxPerStep'])
})

test('command: set and reset write the policy document, and refuse nonsense', async () => {
  const { store, config } = setup()
  const session = new FakeSession('cmd-set')
  const registered = []
  registerCommands({ commands: { register: spec => registered.push(spec) } }, { config, store })
  const run = rawInput => registered[0].handler({ agent: { session }, rawInput })

  const set = await run('set cards.maxPerStep 2 --json')
  assert.equal(set.kind, 'success')
  const setBody = JSON.parse(set.text)
  assert.deepEqual(setBody.changed, ['cards.maxPerStep'])
  assert.equal(setBody.policy['cards.maxPerStep'], 2)

  const list = await run('set lanes.protectedTools ["pwsh","read"] --json')
  assert.deepEqual(JSON.parse(list.text).policy['lanes.protectedTools'], ['pwsh', 'read'])

  const bad = await run('set cards.maxPerStep nope --json')
  assert.equal(bad.kind, 'error', 'a rejected value is an error, not a silent no-op')
  assert.equal(JSON.parse(bad.text).rejected[0].key, 'cards.maxPerStep')
  assert.equal(contextSnapshot({ config, store }, session).policy.maxCardsPerPass, 2, 'the rejected write left the earlier value alone')

  const reset = await run('reset cards.maxPerStep --json')
  assert.equal(reset.kind, 'success')
  assert.deepEqual(JSON.parse(reset.text).changed, ['cards.maxPerStep'])
  assert.equal(contextSnapshot({ config, store }, session).explicit.includes('cards.maxPerStep'), false)
})
