import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { registerSettings } from '../src/settings.js'
import { settingsRemoteContribution } from '../src/settings-contract.js'
import { resolveConfig } from '../src/config.js'
import { policyPath } from '../src/policy.js'
import { OriginalStore } from '../src/store.js'
import { applyPass } from '../src/surface.js'
import { FakeSession } from './fake-session.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const services = new Map()
  const contributions = []
  const ctx = {
    provide: (name, value) => services.set(name, value),
    typert: { register: contribution => contributions.push(contribution) },
    // No Session and no commands service exist in this fixture.
  }
  const config = resolveConfig({ headChars: 300, tailChars: 200, protectedTools: ['pwsh'], keepRecentResults: 4 })
  const service = registerSettings(ctx, { config, store: { root } })
  return { root, service, services, contributions }
}

test('settings: registers a session-independent service and explicit Host descriptors', t => {
  const { service, services, contributions } = setup(t)
  assert.equal(services.get('contextClassificationSettings'), service)
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.namespace, 'contextClassificationSettings')
  assert.equal(contributions.length, 1)
  assert.equal(contributions[0].face, 'host')
  assert.deepEqual(contributions[0].schemas, [])
  assert.deepEqual(contributions[0].invocations.map(item => item.method), ['read', 'update', 'status'])
  assert.deepEqual(contributions[0].invocations[1].parameters.map(item => item.wire), ['patch'])
})

test('settings: reads effective installation defaults, saves and resets policy without commands', t => {
  const { root, service } = setup(t)
  const initial = service.read()
  assert.equal(initial.defaults['cards.maxChars'], 500)
  assert.equal(initial.values['lanes.keepRecent'], 4)
  assert.deepEqual(initial.explicit, [])
  const saved = service.update({ 'cards.maxChars': 1800, 'lanes.protectedTools': [], 'cards.maxPerStep': 2 })
  assert.equal(saved.values['cards.maxChars'], 1800)
  assert.deepEqual(saved.values['lanes.protectedTools'], [])
  assert.equal(JSON.parse(readFileSync(policyPath(root), 'utf8'))['cards.maxPerStep'], 2)
  assert.deepEqual(service.read(), saved)
  const reset = service.update({ 'cards.maxChars': null })
  assert.equal(reset.values['cards.maxChars'], 500)
  assert.equal(reset.explicit.includes('cards.maxChars'), false)
})

test('settings: mixed invalid patches never persist their valid subset', t => {
  const { root, service } = setup(t)
  service.update({ 'cards.maxPerStep': 2 })
  const before = readFileSync(policyPath(root), 'utf8')
  for (const bad of [
    { 'cards.maxPerStep': 3, unknown: true },
    { 'cards.maxPerStep': 3, 'cards.maxChars': -1 },
    { 'cards.maxPerStep': 3, 'lanes.protectedTools': [1] },
    { 'cards.maxPerStep': 3, 'l1.anchors': 'yes' },
    { 'cards.maxPerStep': 3, 'sharing.scope': 'all' },
    { unknown: null },
  ]) {
    assert.throws(() => service.update(bad))
    assert.equal(readFileSync(policyPath(root), 'utf8'), before)
  }
})

test('settings: patch codec validates flat JSON and does not mutate inputs', () => {
  const descriptor = settingsRemoteContribution().descriptors[1]
  const codec = descriptor.parameters[0].codec
  assert.equal(codec.mode, 'strict')
  assert.equal(codec.jsonSchema.type, 'object')
  const parse = codec.create().parse
  const input = { 'lanes.protectedTools': ['read'] }
  const output = parse(input)
  output['lanes.protectedTools'].push('pwsh')
  assert.deepEqual(input['lanes.protectedTools'], ['read'])
  for (const bad of [null, [], 'no', { a: undefined }, { a: Infinity }, { a: {} }, { a: [1] }, JSON.parse('{"__proto__":null}')]) {
    assert.throws(() => parse(bad))
  }
})

test('settings: repeated status calls reuse a snapshot and mutations invalidate it', t => {
  const root = mkdtempSync(join(tmpdir(), 'cc-status-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new OriginalStore(root).ensure()
  const config = resolveConfig({ thresholdChars: 2048, headChars: 300, tailChars: 200, keepRecentResults: 0 })
  const session = new FakeSession('status-cache')
  session.pushUser('inspect')
  let inventoryReads = 0
  const inventory = store.inventory.bind(store)
  store.ledger = () => { throw new Error('automatic status must not scan archived records') }
  store.inventory = (...args) => { inventoryReads++; return inventory(...args) }
  const service = registerSettings({
    provide() {}, typert: { register() {} }, sessions: { get: () => session },
  }, { config, store })
  const first = service.status(session.id)
  for (let i = 0; i < 20; i++) assert.equal(service.status(session.id), first)
  assert.equal(inventoryReads, 0, 'automatic UI reads never scan original archives')
  session.pushTool('pwsh', 'cache-call', 'a'.repeat(12000))
  const landed = applyPass(session, config, store)
  assert.equal(landed.landed.length, 1)
  const updated = service.status(session.id)
  assert.notEqual(updated, first)
  assert.equal(updated.cardNodes, 1)
  assert.equal(inventoryReads, 0)
  service.update({ 'cards.maxPerStep': 0 })
  const saved = service.status(session.id)
  assert.notEqual(saved, updated)
  assert.equal(saved.values['cards.maxPerStep'], 0)
})

test('settings: status reads actual carded surfaces and keeps sessions isolated without commands', t => {
  const root = mkdtempSync(join(tmpdir(), 'cc-status-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new OriginalStore(root).ensure()
  const config = resolveConfig({ thresholdChars: 2048, headChars: 300, tailChars: 200, keepRecentResults: 0 })
  const a = new FakeSession('status-a')
  const b = new FakeSession('status-b')
  a.pushUser('inspect output')
  a.pushTool('pwsh', 'status-call-a', 'a'.repeat(12000))
  b.pushUser('another session')
  const landed = applyPass(a, config, store)
  assert.equal(landed.landed.length, 1)
  const sessions = new Map([[a.id, a], [b.id, b]])
  const beforeA = a.events.length
  const beforeB = b.events.length
  const service = registerSettings({
    provide() {},
    typert: { register() {} },
    sessions: { get: id => sessions.get(id) },
    commands: { execute() { assert.fail('status must never execute a command') } },
  }, { config, store })
  const first = service.status(a.id)
  assert.ok(first.cardNodes > 0, 'count model surface cards rather than original GUI messages')
  assert.equal(first.cards.length, landed.landed.length)
  assert.equal(first.cards[0].id, landed.landed[0].id)
  const second = service.status(b.id)
  assert.equal(second.cardNodes, 0)
  assert.deepEqual(second.cards, [])
  assert.equal(a.events.length, beforeA)
  assert.equal(b.events.length, beforeB)
  assert.throws(() => service.status('missing-session'), /Session is not loaded/)
  for (const invalid of ['', '   ', null, 1, 'x'.repeat(1025)]) {
    assert.throws(() => service.status(invalid), /Session id/)
  }
})

test('settings: contribution factory is self-contained for the plain-JS client', () => {
  const embedded = new Function('return (' + settingsRemoteContribution.toString() + ')')()
  const contribution = embedded()
  assert.equal(contribution.descriptors[0].invocation.kind, 'direct')
  assert.deepEqual(contribution.descriptors[1].parameters[0].codec.create().parse({ 'cards.maxPerStep': 3 }), { 'cards.maxPerStep': 3 })
})
