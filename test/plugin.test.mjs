import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply, inject, name } from '../index.js'
import { resolveConfig } from '../src/config.js'
import { isCardText } from '../src/cards.js'
import { textOf } from '../src/text.js'
import { FakeSession } from './fake-session.mjs'

/** The smallest cordis context that can host this plugin. */
function fakeContext() {
  const tools = []
  const listeners = new Map()
  const logs = []
  return {
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
    on: (event, handler) => { listeners.set(event, handler); return () => {} },
    logger: { info: message => logs.push(['info', message]), warn: message => logs.push(['warn', message]) },
    tools$: tools,
    listeners$: listeners,
    logs$: logs,
  }
}

function withStore(t, rawConfig) {
  const root = mkdtempSync(join(tmpdir(), 'cc-plugin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = resolveConfig({ storeDir: root, ...rawConfig })
  return { root, config }
}

test('plugin: identity and injected services are stable', () => {
  assert.equal(name, 'context-classification')
  assert.deepEqual(inject, ['tools'])
})

test('plugin: registers both tools and the pre-step hook', () => {
  const ctx = fakeContext()
  apply(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'cc-activate-')) })
  assert.deepEqual(ctx.tools$.map(tool => tool.name), ['context_recall', 'context_lanes'])
  for (const tool of ctx.tools$) {
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.output.schema.type, 'object')
  }
  assert.deepEqual([...ctx.listeners$.keys()], ['agent/pre-step'])
})

test('plugin: a pre-step pass elides oversized output, then continues the waterfall', async (t) => {
  const { root } = withStore(t, { thresholdChars: 512, headChars: 60, tailChars: 20, keepRecentResults: 0 })
  const ctx = fakeContext()
  apply(ctx, { storeDir: root, thresholdChars: 512, headChars: 60, tailChars: 20, keepRecentResults: 0 })
  const preStep = ctx.listeners$.get('agent/pre-step')
  const session = new FakeSession()
  session.pushUser('run it')
  session.pushTool('pwsh', 'call-1', 'Z'.repeat(6000))

  let continued = 0
  const result = await preStep({ agent: { session }, signal: undefined }, () => { continued++; return 'next-result' })
  assert.equal(result, 'next-result')
  assert.equal(continued, 1)
  assert.equal(ctx.logs$.some(([level]) => level === 'info'), true)
  const cardSeq = session.nodes.at(-1)
  assert.ok(isCardText(textOf(session.deriveEventMessage(session.eventAt(cardSeq)).content)))
})

test('plugin: a failing rewrite keeps the turn alive and reports a warning', async (t) => {
  const { root } = withStore(t, { thresholdChars: 512, headChars: 60, tailChars: 20, keepRecentResults: 0 })
  const ctx = fakeContext()
  apply(ctx, { storeDir: root, thresholdChars: 512, headChars: 60, tailChars: 20, keepRecentResults: 0 })
  const preStep = ctx.listeners$.get('agent/pre-step')
  class Exploding extends FakeSession {
    append() {
      throw new Error('surface refused the replacement')
    }
  }
  const session = new Exploding()
  session.events.push({ seq: 0, type: 'tool/call', data: { callId: 'call-1', name: 'pwsh' } })
  session.events.push({
    seq: 1,
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { id: 't1', role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'Y'.repeat(4000) }], source: { kind: 'tool', callId: 'call-1' } } },
  })
  session.nodes.push(1)

  let continued = 0
  await preStep({ agent: { session }, signal: undefined }, () => { continued++; return undefined })
  assert.equal(continued, 1, 'the waterfall must continue after a rewrite failure')
  assert.equal(ctx.logs$.some(([level, message]) => level === 'warn' && message.includes('surface refused')), true)
})

test('plugin: disabled turns the hook into a pass-through', async (t) => {
  const { root } = withStore(t, { enabled: false })
  const ctx = fakeContext()
  apply(ctx, { storeDir: root, enabled: false })
  const preStep = ctx.listeners$.get('agent/pre-step')
  const session = new FakeSession()
  session.pushTool('pwsh', 'call-1', 'W'.repeat(20000))
  const before = session.events.length
  await preStep({ agent: { session }, signal: undefined }, () => undefined)
  assert.equal(session.events.length, before)
})

test('plugin: bad config fails at activation, not mid-turn', () => {
  const ctx = fakeContext()
  assert.throws(() => apply(ctx, { nope: 1 }), /unknown config key/)
})
