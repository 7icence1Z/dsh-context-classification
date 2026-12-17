import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { resolveConfig } from '../src/config.js'
import { policyPath, applyPolicy, MODEL_FORBIDDEN_KEYS, policyDefaults, policyValuesFor, valuesForConfig, readPolicy, validatePolicyValue, writePolicy } from '../src/policy.js'
import { familyRoot, sessionScope, storeKeyFor } from '../src/scope.js'
import { OriginalStore } from '../src/store.js'
import { applyPass } from '../src/surface.js'

import { FakeSession } from './fake-session.mjs'

test('adaptive cards inherit installed settings and accept independent budget and mode overrides', () => {
  const defaults = resolveConfig()
  assert.equal(defaults.adaptiveCards, true)
  assert.equal(defaults.cardBudgetShare, 15)
  const config = resolveConfig({ adaptiveCards: false, cardBudgetShare: 37 })
  const inherited = applyPolicy(config, policyDefaults(), [])
  assert.equal(inherited.adaptiveCards, false)
  assert.equal(valuesForConfig(inherited)['cards.budgetShare'], 37)
  const overrides = { 'cards.adaptive': true, 'cards.budgetShare': 0 }
  const live = applyPolicy(config, overrides, Object.keys(overrides))
  assert.equal(live.adaptiveCards, true)
  assert.equal(live.cardBudgetShare, 0)
  for (const cardBudgetShare of [-1, 101, 1.5]) assert.throws(() => resolveConfig({ cardBudgetShare }))
  assert.throws(() => resolveConfig({ adaptiveCards: 1 }))
})

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), 'cc-policy-'))
  return { store: new OriginalStore(root).ensure(), root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** A subagent session: own id, parent recorded in the header. */
function subSession(parent, depth = 1) {
  const session = new FakeSession(`child-${Math.random().toString(36).slice(2, 8)}`)
  session.header = { parentSession: parent, delegationDepth: depth }
  return session
}

test('policy: an absent document leaves the installed config exactly as it is', () => {
  const { root, cleanup } = makeStore()
  try {
    const config = resolveConfig({ thresholdChars: 2048, maxCardsPerPass: 2 })
    const policy = readPolicy(root)
    assert.equal(policy.exists, false)
    assert.deepEqual(policy.explicit, [])
    const live = applyPolicy(config, policy.values, policy.explicit)
    assert.equal(live.thresholdChars, 2048)
    assert.equal(live.maxCardsPerPass, 2)
  } finally {
    cleanup()
  }
})

test('policy: only keys the document sets override config', () => {
  const { root, cleanup } = makeStore()
  try {
    writePolicy(root, { 'cards.thresholdChars': 8192 })
    const policy = readPolicy(root)
    const live = applyPolicy(resolveConfig({ thresholdChars: 2048, maxCardsPerPass: 2 }), policy.values, policy.explicit)
    assert.equal(live.thresholdChars, 8192, 'an explicit key wins')
    assert.equal(live.maxCardsPerPass, 2, 'an untouched key keeps its config value')
  } finally {
    cleanup()
  }
})

test('policy: effective settings inherit config and saved values can widen it', () => {
  const { root, cleanup } = makeStore()
  try {
    const config = resolveConfig({ headChars: 300, tailChars: 200, thresholdChars: 2048,
      maxCardsPerSession: 7, protectedTools: ['read'], keepRecentResults: 4 })
    assert.deepEqual(policyValuesFor(config, readPolicy(root)), valuesForConfig(config))
    const unchanged = applyPolicy(config, readPolicy(root).values, [])
    assert.equal(unchanged.headChars, 300)
    assert.equal(unchanged.tailChars, 200)
    assert.equal(unchanged.maxCardsPerSession, 7)
    assert.deepEqual(unchanged.protectedTools, ['read'])
    writePolicy(root, { 'cards.maxChars': 3000, 'lanes.protectedTools': [], 'cards.thresholdChars': 8192 })
    const policy = readPolicy(root)
    const live = applyPolicy(config, policy.values, policy.explicit)
    assert.equal(live.headChars + live.tailChars, 3000, 'saved size may exceed installed excerpts')
    assert.deepEqual(live.protectedTools, [], 'an explicit empty list clears protected tools')
    assert.equal(live.maxCardsPerSession, 7, 'schema default zero does not override installation')
    assert.equal(live.keepRecentResults, 4)
    assert.equal(policyValuesFor(config, policy)['cards.maxChars'], 3000)
    assert.equal(policyValuesFor(config, policy)['lanes.keepRecent'], 4)
    writePolicy(root, { 'reset.cards.maxChars': true, 'reset.lanes.protectedTools': true })
    const reset = policyValuesFor(config, readPolicy(root))
    assert.equal(reset['cards.maxChars'], 500)
    assert.deepEqual(reset['lanes.protectedTools'], ['read'])
  } finally { cleanup() }
})

test('policy: values are validated, and a bad one is reported instead of stored', () => {
  const { root, cleanup } = makeStore()
  try {
    assert.throws(() => validatePolicyValue('nope.nope', 1), /unknown policy key/)
    assert.throws(() => validatePolicyValue('cards.maxPerStep', 1.5), /integer/)
    assert.throws(() => validatePolicyValue('cards.maxPerStep', 999), /between 0 and 64/)
    assert.throws(() => validatePolicyValue('sharing.scope', 'yes'), /one of: none, family/)
    assert.throws(() => validatePolicyValue('lanes.protectedTools', [1]), /list of tool names/)

    const result = writePolicy(root, { 'cards.maxPerStep': 3, 'cards.maxChars': 5, 'nope.nope': true })
    assert.deepEqual(result.changed, ['cards.maxPerStep'])
    assert.equal(result.rejected.length, 2)
    assert.equal(readPolicy(root).values['cards.maxPerStep'], 3)
    assert.equal(readPolicy(root).values['cards.maxChars'], 1200, 'a rejected value keeps its default')
  } finally {
    cleanup()
  }
})

test('policy: reset puts a key back, and a corrupt document falls back to defaults', () => {
  const { root, cleanup } = makeStore()
  try {
    writePolicy(root, { 'cards.maxPerStep': 1, 'sharing.scope': 'family' })
    writePolicy(root, { 'reset.cards.maxPerStep': true, 'reset.sharing.scope': true })
    const values = readPolicy(root).values
    assert.equal(values['cards.maxPerStep'], policyDefaults()['cards.maxPerStep'])
    assert.equal(values['sharing.scope'], 'none')

    writeFileSync(policyPath(root), '{ not json', 'utf8')
    const broken = readPolicy(root)
    assert.equal(broken.rejected[0].key, '*')
    assert.deepEqual(broken.values, policyDefaults())
  } finally {
    cleanup()
  }
})

test('policy: the per-session card cap stops the pass, and 0 means no cap', () => {
  const { store, cleanup } = makeStore()
  try {
    const build = () => {
      const session = new FakeSession()
      session.pushUser('go')
      for (let index = 0; index < 8; index++) session.pushTool('pwsh', `call-${index}`, 'A'.repeat(3000))
      return session
    }
    const capped = build()
    const three = applyPass(capped, resolveConfig({ thresholdChars: 2048, keepRecentResults: 0, maxCardsPerPass: 6, maxCardsPerSession: 3 }), store)
    assert.equal(three.landed.length, 3)
    assert.ok(three.skipped.some(entry => entry.reason === 'session card limit reached'))

    const uncapped = build()
    const six = applyPass(uncapped, resolveConfig({ thresholdChars: 2048, keepRecentResults: 0, maxCardsPerPass: 6 }), store)
    assert.equal(six.landed.length, 6)
  } finally {
    cleanup()
  }
})

test('policy: a subagent is recognised from the header, and depth 0 is a normal agent', () => {
  const { cleanup } = makeStore()
  try {
    const root = new FakeSession('root')
    assert.deepEqual(sessionScope(root).isSubagent, false)
    const child = subSession('root')
    assert.equal(sessionScope(child).isSubagent, true)
    assert.equal(sessionScope(child).parent, 'root')
    const grandchild = subSession(child.id, 2)
    assert.equal(sessionScope(grandchild).depth, 2)
  } finally {
    cleanup()
  }
})

test('policy: sharing "family" gives a grandchild one index with the root, "none" keeps them apart', () => {
  const { store, root, cleanup } = makeStore()
  try {
    const top = new FakeSession('root')
    const child = subSession('root')
    const grandchild = subSession(child.id, 2)

    assert.equal(storeKeyFor(root, top, { 'sharing.scope': 'family' }), 'root')
    assert.equal(storeKeyFor(root, child, { 'sharing.scope': 'family' }), 'root')
    assert.equal(familyRoot(root, grandchild), 'root', 'the parent map is followed two levels up')

    assert.equal(storeKeyFor(root, grandchild, { 'sharing.scope': 'none' }), grandchild.id)

    // A card made by the child is readable by the root, and vice versa.
    const shared = {
      ...resolveConfig({ thresholdChars: 2048, keepRecentResults: 0 }),
      storeKey: storeKeyFor(root, child, { 'sharing.scope': 'family' }),
    }
    child.pushUser('go')
    child.pushTool('pwsh', 'call-1', 'B'.repeat(4000))
    const landed = applyPass(child, shared, store)
    assert.equal(landed.landed.length, 1)
    const id = landed.landed[0].id
    // Filed under the producer, readable across the family: two logs may reuse a
    // seq, so a shared directory may not key files by seq alone.
    assert.equal(store.readLocal(child.id, id).text.length, 4000)
    assert.equal(store.readLocal('root', id), null, 'the root directory holds only its own files')
    assert.equal(store.load('root', id), null, 'without a family key a foreign id is not readable')
    assert.equal(store.load('root', id, { family: 'root' }).record.text.length, 4000, 'the family read finds it by lineage')
    assert.equal(store.load('root', id, { family: 'some-other-project' }), null, 'a different family never sees it')
  } finally {
    cleanup()
  }
})

test('config: protected context defaults come from installation config and are validated', () => {
  const config = resolveConfig({})
  assert.equal(config.protectedContextEnabled, true)
  assert.equal(config.protectedMaxBytes, 262144)
  assert.deepEqual(config.protectedFiles, [])
  assert.deepEqual(resolveConfig({ protectedFiles: [' AGENTS.md '] }).protectedFiles, ['AGENTS.md'])
  assert.throws(() => resolveConfig({ protectedFiles: 'AGENTS.md' }), /array of project-relative paths/)
  assert.throws(() => resolveConfig({ protectedFiles: [''] }), /must not be empty/)
  assert.throws(() => resolveConfig({ protectedFiles: ['a\u0000b'] }), /NUL/)
  assert.throws(() => resolveConfig({ protectedContextEnabled: 'yes' }), /must be a boolean/)
  assert.throws(() => resolveConfig({ protectedMaxBytes: 512 }), /between 1024 and 4194304/)
  assert.throws(() => resolveConfig({ protectedMaxBytes: 4194305 }), /between 1024 and 4194304/)
})

test('policy: protected keys inherit config, map to settings, and stay project-relative', () => {
  const { root, cleanup } = makeStore()
  try {
    const config = resolveConfig({})
    assert.equal(valuesForConfig(config)['protected.maxBytes'], 262144, 'the settings page inherits the installation default')
    assert.equal(valuesForConfig(config)['protected.enabled'], true)
    assert.deepEqual(valuesForConfig(config)['protected.files'], [])

    writePolicy(root, {
      'protected.enabled': false,
      'protected.maxBytes': 65536,
      'protected.files': ['AGENTS.md', ' docs/RULES.md '],
    })
    const policy = readPolicy(root)
    const live = applyPolicy(config, policy.values, policy.explicit)
    assert.equal(live.protectedContextEnabled, false)
    assert.equal(live.protectedMaxBytes, 65536)
    assert.deepEqual(live.protectedFiles, ['AGENTS.md', 'docs/RULES.md'], 'paths are never resolved against a root here')
    assert.equal(config.protectedContextEnabled, true, 'the installed config stays untouched')
    assert.deepEqual(applyPolicy(config, policy.values, []).protectedFiles, [], 'an untouched key keeps config')
  } finally {
    cleanup()
  }
})

test('policy: protected keys are model-forbidden and schema-checked', () => {
  for (const key of ['protected.enabled', 'protected.maxBytes', 'protected.files']) {
    assert.ok(MODEL_FORBIDDEN_KEYS.includes(key), `${key} is a guarantee the model may not change`)
  }
  assert.throws(() => validatePolicyValue('protected.enabled', 'no'), /true or false/)
  assert.throws(() => validatePolicyValue('protected.maxBytes', 1023), /between 1024 and 4194304/)
  assert.throws(() => validatePolicyValue('protected.maxBytes', 4194305), /between 1024 and 4194304/)
  assert.throws(() => validatePolicyValue('protected.files', ['ok', 3]), /list of project-relative paths/)
  assert.throws(() => validatePolicyValue('protected.files', ['']), /must not be empty/)
  assert.throws(() => validatePolicyValue('protected.files', ['a\u0000b']), /must not contain NUL/)
  assert.deepEqual(validatePolicyValue('protected.files', ['AGENTS.md']), ['AGENTS.md'])
})
