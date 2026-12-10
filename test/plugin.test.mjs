import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply, inject, name } from '../index.js'
import { lossless } from '../src/tools.js'
import { resolveConfig } from '../src/config.js'
import { writePolicy } from '../src/policy.js'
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
  assert.deepEqual(ctx.tools$.map(tool => tool.name), ['context_recall', 'context_lanes', 'context_supersede', 'context_policy'])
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

test('plugin: saved policy changes affect the next real pre-step without reloading', async t => {
  const { root } = withStore(t, {})
  const ctx = fakeContext()
  apply(ctx, { storeDir: root, thresholdChars: 2048, headChars: 100, tailChars: 50,
    keepRecentResults: 0, maxCardsPerPass: 1, cacheAware: false, l3BudgetShare: 0 })
  const preStep = ctx.listeners$.get('agent/pre-step')
  let counter = 0
  function build(lengths = [6000, 6000]) {
    const session = new FakeSession(`policy-step-${counter++}`)
    session.pushUser('run it')
    lengths.forEach((length, i) => session.pushTool('pwsh', `call-${i}`, `${i}`.repeat(length)))
    return session
  }
  function cardTexts(session) {
    return session.nodes.map(seq => textOf(session.deriveEventMessage(session.eventAt(seq)).content)).filter(isCardText)
  }
  async function run(session) {
    const result = await preStep({ agent: { session } }, () => 'continued')
    assert.equal(result, 'continued')
    assert.equal(ctx.logs$.some(([level]) => level === 'warn'), false)
    return cardTexts(session)
  }
  writePolicy(root, { 'cards.maxPerStep': 0 })
  const paused = build()
  assert.equal((await run(paused)).length, 0)
  writePolicy(root, { 'cards.maxPerStep': 2 })
  assert.equal((await run(paused)).length, 2, 'same live hook picks up restored limit above installed 1')

  writePolicy(root, { 'cards.thresholdChars': 10000 })
  const threshold = build([6000])
  assert.equal((await run(threshold)).length, 0, 'increasing the threshold preserves output')
  writePolicy(root, { 'cards.thresholdChars': 1024 })
  assert.equal((await run(threshold)).length, 1, 'lowering threshold rewrites existing output next step')

  writePolicy(root, { 'lanes.keepRecent': 2 })
  const recent = build()
  assert.equal((await run(recent)).length, 0)
  writePolicy(root, { 'lanes.keepRecent': 0 })
  assert.equal((await run(recent)).length, 2)

  writePolicy(root, { 'lanes.protectedTools': ['pwsh'] })
  const protectedSession = build([6000])
  assert.equal((await run(protectedSession)).length, 0)
  writePolicy(root, { 'lanes.protectedTools': [] })
  assert.equal((await run(protectedSession)).length, 1, 'empty list removes protection')

  writePolicy(root, { 'cards.maxChars': 1600 })
  const largerCard = (await run(build([6000])))[0]
  assert.ok(largerCard.length > 1400, 'saved excerpts exceed the installed 150-character default')
  writePolicy(root, { 'cards.maxChars': 200 })
  const smallerCard = (await run(build([6000])))[0]
  assert.ok(smallerCard.length < largerCard.length - 1000)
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
  // Render output must be content blocks: the harness calls content.some() on it.
  const rendered = tool('context_supersede').output.render({}, result)
  assert.equal(Array.isArray(rendered), true)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, new RegExp(`\\[context_supersede u${target} · superseded\\]`))

  const report = await tool('context_lanes').execute({}, { agent: { session } })
  assert.equal(report.tombstoneNodes, 1)
  assert.equal(report.landed, 1)
  assert.equal(report.stored.count, 1)
  assert.match(tool('context_lanes').output.render({}, report)[0].text, /supersession tombstones: 1/)

  // The scan never points at the newest message; once another turn starts, the
  // reversal becomes a candidate.
  session.pushAssistant('ok')
  session.pushUser('顺便跑一下测试')
  const later = await tool('context_lanes').execute({}, { agent: { session } })
  assert.deepEqual(later.staleCandidates.map(candidate => candidate.id), [`u${by}`])
})

test('plugin: every tool output survives a JSON round-trip (lossless)', async (t) => {
  const lost = []
  // The harness rejects a result that JSON cannot carry unchanged: an
  // `undefined` member is dropped (or becomes `null` inside an array).
  const carriesUndefined = value => {
    if (value === undefined) return true
    if (Array.isArray(value)) return value.some(carriesUndefined)
    if (value !== null && typeof value === 'object') return Object.values(value).some(carriesUndefined)
    return false
  }
  const check = async (label, entry, promise) => {
    const value = await promise
    const carried = JSON.stringify(JSON.parse(JSON.stringify(value)))
    if (carriesUndefined(value) || carried !== JSON.stringify(value)) lost.push(`${label} (json)`)
    // Render must be content blocks: the harness runs content.some() on it.
    const blocks = entry.output.render({}, value)
    const shaped = Array.isArray(blocks) && blocks.length > 0
      && blocks.every(block => block?.type === 'text' && typeof block.text === 'string')
    if (!shaped) lost.push(`${label} (render)`)
    return value
  }

  assert.deepEqual(lossless({ a: 1, b: undefined, c: [undefined, { d: undefined, e: 2 }] }), { a: 1, c: [{ e: 2 }] })

  const { root } = withStore(t, { thresholdChars: 1024, headChars: 100, tailChars: 50, keepRecentResults: 0 })
  const ctx = fakeContext()
  apply(ctx, { storeDir: root, thresholdChars: 1024, headChars: 100, tailChars: 50, keepRecentResults: 0 })
  const tool = name => ctx.tools$.find(entry => entry.name === name)
  const exec = session => ({ agent: { session } })

  const session = new FakeSession()
  session.pushTool('pwsh', 'call-1', 'FAIL src/math.js\n'.repeat(400), {})
  const preStep = ctx.listeners$.get('agent/pre-step')
  await preStep({ agent: { session }, signal: undefined }, () => undefined)

  const cardSeq = session.surface.nodes[0]
  const cardText = textOf(session.deriveEventMessage(session.eventAt(cardSeq)).content)
  const id = /\[cc-card ([a-z]?\d+)/.exec(cardText)[1]
  assert.equal(cardSeq > 0, true, 'the tool result was replaced by a card')

  await check('recall full', tool('context_recall'), tool('context_recall').execute({ id }, exec(session)))
  await check('recall grep hit', tool('context_recall'), tool('context_recall').execute({ id, mode: 'grep', pattern: 'FAIL' }, exec(session)))
  await check('recall grep miss', tool('context_recall'), tool('context_recall').execute({ id, mode: 'grep', pattern: 'not-there-at-all' }, exec(session)))
  await check('recall slice', tool('context_recall'), tool('context_recall').execute({ id, mode: 'slice', offset: 10, limit: 20 }, exec(session)))
  await check('recall unknown id', tool('context_recall'), tool('context_recall').execute({ id: 'r999999' }, exec(session)))
  await check('recall missing id', tool('context_recall'), tool('context_recall').execute({}, exec(session)))

  const target = session.pushUser('You may rewrite src/.').seq
  session.pushAssistant('ok')
  const by = session.pushUser('改为不要动 src/。').seq
  await check('supersede refused', tool('context_supersede'), tool('context_supersede').execute({ id: `u${target}`, by: `u${target}` }, exec(session)))
  await check('supersede ok', tool('context_supersede'), tool('context_supersede').execute({ id: `u${target}`, by: `u${by}` }, exec(session)))
  await check('supersede again', tool('context_supersede'), tool('context_supersede').execute({ id: `u${target}`, by: `u${by}` }, exec(session)))
  await check('policy read', tool('context_policy'), tool('context_policy').execute({}, exec(session)))
  await check('policy write', tool('context_policy'), tool('context_policy').execute({ set: { 'cards.maxPerStep': 3 } }, exec(session)))
  await check('policy bad key', tool('context_policy'), tool('context_policy').execute({ set: { 'nope.nope': 1 } }, exec(session)))
  await check('policy reset', tool('context_policy'), tool('context_policy').execute({ reset: ['cards.maxPerStep'] }, exec(session)))
  await check('lanes', tool('context_lanes'), tool('context_lanes').execute({}, exec(session)))

  assert.deepEqual(lost, [])
})
test('plugin: the pre-step hook archives L1 and leaves the checkpoint untouched', async (t) => {
  const { root } = withStore(t, {})
  const ctx = fakeContext()
  apply(ctx, { storeDir: root })
  const tool = name => ctx.tools$.find(entry => entry.name === name)
  const exec = session => ({ agent: { session } })
  const preStep = ctx.listeners$.get('agent/pre-step')
  const step = async session => preStep({ agent: { session }, signal: undefined }, () => undefined)

  const session = new FakeSession()
  session.pushUser('Keep the version at 0.1.0.')
  await step(session)

  // Archived on sight, before anything can shadow it.
  const archived = await tool('context_recall').execute({ id: 'u0' }, exec(session))
  assert.equal(archived.found, true)
  assert.equal(archived.text, 'Keep the version at 0.1.0.')

  // Compaction removes the turn and leaves a checkpoint behind.
  session.nodes.splice(session.nodes.indexOf(0), 1)
  const checkpointEvent = session.pushUser('# Summary', { source: { kind: 'compact-checkpoint' } })
  await step(session)

  // The checkpoint is the harness's replacement event, owned by its
  // compaction bracket; the pre-step must not rewrite it into a user copy.
  assert.equal(session.eventAt(checkpointEvent.seq), checkpointEvent)
  assert.equal(checkpointEvent.data.source.kind, 'compact-checkpoint')
  assert.equal(
    textOf(session.deriveEventMessage(session.eventAt(session.nodes[0])).content),
    '# Summary',
  )
  assert.equal(session.events.some(event => event.surfaceOp !== undefined), false)

  // L1 anchors are separate from L3 cards: no tool output was touched here.
  const report = await tool('context_lanes').execute({}, exec(session))
  assert.equal(report.cardNodes, 0)
  assert.equal(report.stored.count, 1)
})
