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

test('plugin: registers every tool and the pre-step hook', () => {
  const ctx = fakeContext()
  apply(ctx, { storeDir: mkdtempSync(join(tmpdir(), 'cc-activate-')) })
  assert.deepEqual(ctx.tools$.map(tool => tool.name), ['context_recall', 'context_lanes', 'context_supersede'])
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

test('plugin: context_supersede runs through the registry and shows up in context_lanes', async (t) => {
  const { root } = withStore(t, {})
  const ctx = fakeContext()
  apply(ctx, { storeDir: root })
  const tool = name => ctx.tools$.find(entry => entry.name === name)

  const session = new FakeSession()
  const target = session.pushUser('You may rewrite src/ freely.').seq
  session.pushAssistant('Sure.')
  session.pushTool('pwsh', 'call-1', 'ok', {})
  const by = session.pushUser('改为不要动 src/。').seq

  const refused = await tool('context_supersede').execute({ id: `u${by}`, by: `u${target}` }, { agent: { session } })
  assert.equal(refused.ok, false)

  const result = await tool('context_supersede').execute({ id: `u${target}`, by: `u${by}` }, { agent: { session } })
  assert.equal(result.ok, true)
  assert.equal(result.kind, 'superseded')
  assert.match(
    tool('context_supersede').output.render(result),
    new RegExp(`\\[context_supersede u${target} · superseded\\]`),
  )

  const report = await tool('context_lanes').execute({}, { agent: { session } })
  assert.equal(report.tombstoneNodes, 1)
  assert.equal(report.landed, 1)
  assert.equal(report.stored.count, 1)
  const rendered = tool('context_lanes').output.render({}, report)[0].text
  assert.match(rendered, /supersession tombstones: 1/)

  // The scan never points at the newest message; once another turn starts, the
  // reversal becomes a candidate.
  session.pushAssistant('ok')
  session.pushUser('顺便跑一下测试')
  const later = await tool('context_lanes').execute({}, { agent: { session } })
  assert.deepEqual(later.staleCandidates.map(candidate => candidate.id), [`u${by}`])
})
