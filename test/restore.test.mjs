import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeSession } from './fake-session.mjs'
import { OriginalStore } from '../src/store.js'
import { resolveConfig } from '../src/config.js'
import { applyPass } from '../src/surface.js'
import { archiveCommand } from '../src/restore.js'
import { registerCommands } from '../src/commands.js'
import { recallOriginal } from '../src/recall.js'
import { renderRecall } from '../src/tools.js'
import { textOf } from '../src/text.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'cc-restore-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new OriginalStore(root).ensure()
  const session = new FakeSession()
  const config = { ...resolveConfig(), cacheAware: false, keepRecentResults: 0, l3BudgetShare: 0 }
  const original = '诊断 🧪\r\n'.repeat(700) + 'private marker'
  session.pushTool('run', 'test-call', original, { isError: true })
  const pass = (extra = {}) => applyPass(session, { ...config, ...extra }, store)
  const { id, seq } = pass().landed[0]
  const file = store.pathFor(session.id, id)
  const save = record => writeFileSync(file, JSON.stringify(record))
  const verify = mode => recallOriginal(store, session.id, { id, mode, pattern: 'marker' }, { budgetChars: 20000 })
  const restore = options => archiveCommand(session, store, { ...config, ...options }, 'restore', id)
  const visible = () => session.surface.nodes.map(n => session.eventAt(n)).find(e => e.type === 'tool/result')
  let command
  registerCommands({ commands: { register(spec) { command = spec } } }, { store, config })
  const run = rawInput => command.handler({ agent: { session }, rawInput })
  return { session, store, config, original, id, seq, file, pass, save, verify, restore, visible, run, record: store.readLocal(session.id, id) }
}

test('check and expand a card without echoing its contents in the command result', async t => {
  const f = setup(t)
  const status = f.verify('verify')
  assert.equal(status.integrity, 'verified')
  assert.match(renderRecall(status)[0].text, /SHA-256 verified/)
  assert.equal(status.text, undefined)
  const verified = await f.run(`verify ${f.id} --json`)
  assert.equal(JSON.parse(verified.text).integrity, 'verified')
  assert.equal((await f.run('restore ../other')).kind, 'error')
  const result = await f.run(`restore ${f.id}`)
  assert.equal(result.kind, 'success', result.text)
  assert.doesNotMatch(result.text, /private marker/)
  assert.equal(textOf(f.visible().data.message.content), f.original)
  assert.equal(f.visible().data.message.isError, true)
  assert.equal(f.pass({ l3BudgetShare: 1 }).landed.length, 0)
  assert.throws(() => f.restore(), /No matching/)
  f.session.pushAssistant('read the expanded log')
  assert.equal(f.pass().landed.length, 1)
  assert.equal(f.verify('full').text, f.original)
})

test('a damaged local record blocks every read mode and cannot expand a card', async t => {
  const f = setup(t)
  const before = f.visible()
  for (const bad of [{ ...f.record, text: f.original.replace('诊','判') }, { ...f.record, sessionId: 'other' }, { ...f.record, id: 'r700' }, { ...f.record, textSha256: null }]) {
    f.save(bad)
    for (const mode of ['full', 'slice', 'grep', 'verify']) {
      const value = f.verify(mode)
      assert.equal(value.integrity, 'invalid')
      assert.equal(value.found, false)
      assert.doesNotMatch(JSON.stringify(value), /private marker/)
    }
    assert.throws(() => f.restore(), /invalid/)
  }
  writeFileSync(f.file, '{')
  assert.equal(f.verify('verify').integrity, 'invalid')
  assert.equal((await f.run(`restore ${f.id}`)).kind, 'error')
  assert.equal(f.visible(), before)
})

test('missing local archive never expands from a family member and a broken copy blocks fallback', t => {
  const f = setup(t)
  f.store.save({ ...f.record, family: 'shared', sessionId: 'sibling', text: 'sibling text' })
  writeFileSync(f.file, '{')
  const shared = () => recallOriginal(f.store, f.session.id, { id: f.id }, { family: 'shared', budgetChars: 100 })
  assert.equal(shared().integrity, 'invalid')
  rmSync(f.file)
  assert.equal(shared().text, 'sibling text')
  assert.equal(f.verify('verify').integrity, 'missing')
  assert.throws(() => f.restore(), /missing/)
})

test('legacy text remains readable and has to match the original event before restoration', t => {
  const f = setup(t)
  const { textSha256, ...legacy } = f.record
  assert.match(textSha256, /^[a-f0-9]{64}$/)
  f.save({ ...legacy, text: 'unrelated' })
  assert.throws(() => f.restore(), /does not match/)
  f.save(legacy)
  assert.equal(f.verify('verify').integrity, 'legacy')
  assert.equal(f.verify('full').text, f.original)
  assert.equal(f.restore().matchedOriginal, true)
})

test('reject oversized, unrelated or untraceable expansions without touching the surface', t => {
  const f = setup(t)
  const before = [...f.session.surface.nodes]
  assert.throws(() => f.restore({ recallBudgetChars: 100 }), /restore limit/)
  assert.throws(() => f.restore({ hardLimitChars: 100 }), /restore limit/)
  assert.throws(() => f.restore({ maxSurfaceTokens: 2 }), /context budget/)
  f.save({ ...f.record, callId: 'another tool' })
  assert.throws(() => f.restore(), /does not match/)
  f.save(f.record)
  f.visible().sourceEventSeqs = []
  assert.throws(() => f.restore(), /No matching/)
  assert.deepEqual(f.session.surface.nodes, before)
})
