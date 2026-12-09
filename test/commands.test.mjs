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

test('command: registers /cc and returns a parsed snapshot', async () => {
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

test('command: successful reports expose a multiline body for the DSH disclosure', async () => {
  const { store, config } = setup()
  const session = new FakeSession('cmd-disclosure')
  const registered = []
  registerCommands({ commands: { register: spec => registered.push(spec) } }, { config, store })
  for (const rawInput of ['', '--json', 'set cards.maxPerStep 2', 'reset cards.maxPerStep']) {
    const result = await registered[0].handler({ agent: { session }, rawInput })
    assert.equal(result.kind, 'success', rawInput)
    // GenericCommandCard only renders an expandable body when text includes a newline.
    assert.ok(result.text.includes('\n'), `${rawInput || '/cc'} must be expandable`)
    assert.ok(result.text.trim().length > 0)
    if (rawInput !== '') assert.equal(typeof JSON.parse(result.text), 'object')
  }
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

test('command: values carries the saved policy in dotted keys, policy stays the live config', async () => {
  const { store, config } = setup()
  const session = new FakeSession('cmd-values')
  const { writePolicy } = await import('../src/policy.js')
  writePolicy(store.root, { 'cards.maxPerStep': 2, 'lanes.protectedTools': ['pwsh'] })

  const snapshot = contextSnapshot({ config, store }, session)

  // The settings page reads the effective configuration through dotted keys.
  // Unset keys inherit installation defaults rather than schema defaults.
  assert.equal(snapshot.values['cards.maxPerStep'], 2)
  assert.deepEqual(snapshot.values['lanes.protectedTools'], ['pwsh'])
  assert.equal(snapshot.values['cards.maxChars'], 500, 'unset keys inherit the installed head/tail lengths')
  assert.equal(snapshot.defaults['cards.maxChars'], 500)
  assert.equal(snapshot.values['cards.maxChars'], snapshot.policy.headChars + snapshot.policy.tailChars)
  assert.equal(snapshot.values['maxCardsPerPass'], undefined, 'internal names stay out of values')

  // `policy` is still the live config other callers use; the two views coexist.
  assert.equal(snapshot.policy.maxCardsPerPass, 2)
  assert.deepEqual(snapshot.policy.protectedTools, ['pwsh'])

  const roundTrip = JSON.parse(JSON.stringify(snapshot))
  assert.equal(roundTrip.values['cards.maxPerStep'], 2, 'values survives the JSON bridge')
  assert.equal(roundTrip.policy.maxCardsPerPass, 2)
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
