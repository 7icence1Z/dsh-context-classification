import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import {
  CONTEXT_NAME,
  CONTEXT_ORDER,
  ProtectedContextError,
  analyzeNativeBaseline,
  registerProtectedContext,
  renderProtectedText,
  scanNativeCoverage,
} from '../src/protected-context.js'

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

function file(path, text, extra = {}) {
  return {
    path,
    realPath: path,
    scope: 'project',
    dir: '',
    kind: 'agents',
    fallback: false,
    digest: sha256(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    text,
    overBudget: false,
    ...extra,
  }
}

function makeHarness({ enabled = true, files = [], errors = [], cwd = 'C:\\repo', limit = 64, config, collector: injected } = {}) {
  const contexts = []
  const handlers = new Map()
  const calls = { collect: 0, registered: 0 }
  const ctx = {
    logger: { warn() {} },
    systemPrompt: {
      context(def) {
        calls.registered++
        contexts.push(def)
        return () => {}
      },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {}
    },
    workingDirectory: {
      async ensure() {
        return cwd
      },
    },
  }
  const collector = injected ?? (async options => {
    calls.collect++
    return { cwd: options.cwd, root: options.cwd, files: [...files], errors: [...errors] }
  })
  const service = registerProtectedContext(ctx, {
    config: config ?? (() => ({ enabled, maxBytes: 262144, files: [] })),
    collector,
    statusLimit: limit,
  })
  const text = agent => contexts[0].text({ agent })
  const emit = async (event, session, payload) => {
    const list = handlers.get(event) ?? []
    return list[0](session, payload)
  }
  return { ctx, service, contexts, handlers, calls, collector, text, emit, get files() { return files }, get errors() { return errors } }
}

function makeAgent(id, extras = {}) {
  const events = []
  const session = {
    id,
    events,
    surface: { nodes: [] },
    eventAt(seq) {
      return events[seq]
    },
    deriveEventMessage(event) {
      if (event?.type === 'user/message') return event.data
      return event?.data?.message ?? null
    },
  }
  return { id, session, ...extras }
}

function nativeMessage(seq, path, text, scope = 'project') {
  return {
    type: 'user/message',
    seq,
    data: {
      id: 'm' + seq,
      role: 'user',
      content: [{ type: 'text', text: `Instructions from: ${path}\n\n${text}` }],
      source: {
        kind: 'agent-instructions',
        form: 'instructions',
        baseline: true,
        changes: [{ action: 'set', path, scope }],
      },
    },
  }
}

test('registers one required, non-interpolated context and returns full verbatim text', async () => {
  const body = '# Rules\n\nAlways run tests.\n'
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', body)] })
  const agent = makeAgent('s1')
  assert.equal(h.contexts.length, 1)
  assert.equal(h.contexts[0].name, CONTEXT_NAME)
  assert.equal(h.contexts[0].order, CONTEXT_ORDER)
  assert.equal(h.contexts[0].required, true)
  assert.equal(h.contexts[0].interpolate, false)
  assert.equal(h.text(agent), '')

  await h.service.prepare(agent)
  const text = h.text(agent)
  assert.ok(text.includes('<protected-project-rules'))
  assert.ok(text.includes(body))
  assert.ok(text.includes('AGENTS.md'))
  assert.ok(text.includes('does not override higher-priority or current user instructions'))
  // Repeated prepare must not re-register the context.
  await h.service.prepare(agent)
  assert.equal(h.calls.registered, 1)
})

test('full text survives a compaction-like removal and is not a receipt', async () => {
  const body = 'FULL RULES ' + 'x'.repeat(200)
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', body)] })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  const first = h.text(agent)
  // Simulate compaction: state remains, context must still be full.
  assert.ok(first.includes(body))
  await h.service.prepare(agent)
  assert.equal(h.text(agent), first)
})

test('updated, removed and cwd changes are classified without losing current text', async () => {
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', 'one')] })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  h.files[0] = file('C:\\repo\\AGENTS.md', 'two')
  await h.service.prepare(agent)
  assert.match(h.text(agent), /two/)
  assert.ok(!h.text(agent).includes('\none\n'))
  let status = h.service.status(agent.session)
  assert.equal(status.changes.at(-1).change, 'updated')

  h.files.splice(0, 1, file('C:\\repo\\AGENTS.local.md', 'local'))
  await h.service.prepare(agent)
  status = h.service.status(agent.session)
  assert.equal(status.changes.at(-1).change, 'updated')
  assert.match(h.text(agent), /local/)

  h.ctx.workingDirectory.ensure = async () => 'C:\\repo\\sub'
  h.files[0] = file('C:\\repo\\sub\\AGENTS.local.md', 'sub')
  await h.service.prepare(agent)
  status = h.service.status(agent.session)
  assert.equal(status.changes.at(-1).change, 'cwd')
  assert.match(h.text(agent), /sub/)
})

test('agents and sessions never share prepared text', async () => {
  const a = makeAgent('a')
  const b = makeAgent('b')
  let current = 'A rules'
  const harness = makeHarness({
    collector: async options => ({
      cwd: options.cwd,
      root: options.cwd,
      files: [file('C:\\repo\\AGENTS.md', current)],
      errors: [],
    }),
  })
  const service = harness.service
  await service.prepare(a)
  current = 'B rules'
  await service.prepare(b)
  assert.match(harness.text(a), /A rules/)
  assert.doesNotMatch(harness.text(a), /B rules/)
  assert.match(harness.text(b), /B rules/)
})

test('fails closed on collector errors, budget, digest mismatch and oversize totals', async () => {
  const h = makeHarness({ errors: [{ code: 'io-error', path: 'C:\\repo\\AGENTS.md', message: 'denied' }], files: [] })
  const agent = makeAgent('s1')
  await assert.rejects(() => h.service.prepare(agent), error => error instanceof ProtectedContextError)
  assert.equal(h.service.status(agent.session).status, 'failed')
  assert.equal(h.text(agent), '')

  const over = makeHarness({ files: [file('C:\\repo\\AGENTS.md', 'big', { text: null, overBudget: true })] })
  await assert.rejects(() => over.service.prepare(agent), error => error.code === 'budget-exceeded')

  const bad = makeHarness({ files: [file('C:\\repo\\AGENTS.md', 'changed', { digest: '0'.repeat(64) })] })
  await assert.rejects(() => bad.service.prepare(agent), error => error.code === 'digest-mismatch')

  const huge = makeHarness({
    config: () => ({ enabled: true, maxBytes: 10, files: [] }),
    files: [file('C:\\repo\\AGENTS.md', 'a'.repeat(20))],
  })
  await assert.rejects(() => huge.service.prepare(agent), error => error.code === 'budget-exceeded')
})

test('disabled clears the contribution and a later enable restores full text', async () => {
  let enabled = true
  const h = makeHarness({
    config: () => ({ enabled, maxBytes: 262144, files: [] }),
    files: [file('C:\\repo\\AGENTS.md', 'rules')],
  })
  const service = h.service
  const agent = makeAgent('s1')
  await service.prepare(agent)
  assert.match(service.textFor({ agent }), /rules/)
  enabled = false
  await service.prepare(agent)
  assert.equal(service.textFor({ agent }), '')
  assert.equal(service.status(agent.session).status, 'disabled')
  enabled = true
  await service.prepare(agent)
  assert.match(service.textFor({ agent }), /rules/)
  assert.equal(service.status(agent.session).status, 'ready')
})

test('status is metadata-only and never contains rule text', async () => {
  const secret = 'SECRET_RULE_TEXT_0123456789'
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', secret)] })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  h.text(agent)
  const status = h.service.status(agent.session)
  const serialized = JSON.stringify(status)
  assert.ok(!serialized.includes(secret))
  assert.ok(Array.isArray(status.files))
  assert.equal(status.digest.length, 64)
  assert.equal(status.bytes, status.totalBytes)
  assert.equal(status.budgetBytes, status.maxBytes)
  assert.equal(status.delivered, false)
  assert.equal(status.verified, true)
})

test('native coverage omits only files proven verbatim; compaction restores full text', async () => {
  const body = 'Rule from AGENTS'
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', body), file('C:\\repo\\sub\\AGENTS.md', 'Sub rule')] })
  const agent = makeAgent('s1')
  const event = nativeMessage(0, 'AGENTS.md', body)
  agent.session.events.push(event)
  agent.session.surface.nodes.push(0)
  await h.service.prepare(agent)
  const covered = h.text(agent)
  assert.ok(!covered.includes(body))
  assert.match(covered, /Already present verbatim/)
  assert.match(covered, /AGENTS\.md digest=/)
  assert.match(covered, /Sub rule/)

  agent.session.events.length = 0
  agent.session.surface.nodes.length = 0
  await h.service.prepare(agent)
  assert.ok(h.text(agent).includes(body))
  assert.doesNotMatch(h.text(agent), /Already present verbatim/)
})

test('coverage requires exact current text and path metadata', () => {
  const body = 'Current rule'
  const session = makeAgent('s').session
  session.events.push(nativeMessage(0, 'AGENTS.md', 'Stale rule'))
  session.surface.nodes.push(0)
  const snapshot = { root: 'C:\\repo', cwd: 'C:\\repo', files: [file('C:\\repo\\AGENTS.md', body)] }
  assert.equal(scanNativeCoverage(session, snapshot).covered.length, 0)
  session.events[0] = nativeMessage(0, 'AGENTS.md', body)
  assert.equal(scanNativeCoverage(session, snapshot).covered.length, 1)
})

test('delivered becomes true only for the committed runtime snapshot, false on replace', async () => {
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', 'rules')] })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  const text = h.text(agent)
  const sessions = h.handlers.get('session/event')
  assert.ok(sessions && sessions.length === 1)
  sessions[0](agent.session, {
    type: 'user/message',
    seq: 5,
    data: { source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: CONTEXT_NAME, text }] } },
  })
  let status = h.service.status(agent.session)
  assert.equal(status.delivered, true)
  assert.equal(status.requestDigest, status.digest)
  sessions[0](agent.session, { type: 'compaction/checkpoint', seq: 6, sourceEventSeqs: [5], data: {} })
  status = h.service.status(agent.session)
  assert.equal(status.delivered, false)
})

test('analyzeNativeBaseline reports partial coverage instead of guessing', () => {
  const snapshot = { files: [file('C:\\repo\\AGENTS.md', 'rules')] }
  const message = nativeMessage(0, 'AGENTS.md', 'rules')
  message.data.source.changes.push({ action: 'set', path: 'user-global/AGENTS.md', scope: 'user-global' })
  const analysis = analyzeNativeBaseline([message.data], snapshot)
  assert.equal(analysis.coverage, 'partial')
  assert.equal(analysis.canSuppress, false)
  assert.deepEqual(analysis.globalScopes, ['user-global'])
})

test('renderProtectedText is stable and keeps an empty file as a valid zero-byte rule', () => {
  const snapshot = { root: 'C:\\repo', cwd: 'C:\\repo', files: [file('C:\\repo\\AGENTS.md', '')] }
  const empty = renderProtectedText(snapshot)
  assert.ok(empty.includes('bytes="0"'))
  assert.equal(empty, renderProtectedText(snapshot))
})

test('deletion emits a scoped withdrawal receipt while the old native text can remain', async () => {
  const body = 'OLD PROJECT RULE BODY'
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', body)] })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  assert.ok(h.text(agent).includes(body))

  h.files.splice(0)
  await h.service.prepare(agent)
  const withdrawn = h.text(agent)
  assert.equal(h.service.status(agent.session).status, 'ready')
  assert.ok(!withdrawn.includes(body))
  assert.match(withdrawn, /Previous versions of the project rule files listed below no longer apply/)
  assert.match(withdrawn, /does not retract current user instructions or user-global instructions/)
  assert.match(withdrawn, /withdrawn path="AGENTS\.md"/)
  assert.ok(withdrawn.includes('root="C:\\repo"'))

  // Still absent: the receipt persists and must not accumulate duplicates.
  await h.service.prepare(agent)
  assert.equal(h.text(agent), withdrawn)
  assert.equal((h.text(agent).match(/withdrawn path=/g) ?? []).length, 1)

  // Re-added: withdrawal is retracted implicitly by the full current snapshot.
  h.files.push(file('C:\\repo\\AGENTS.md', 'NEW RULES'))
  await h.service.prepare(agent)
  const readded = h.text(agent)
  assert.ok(readded.includes('NEW RULES'))
  assert.doesNotMatch(readded, /Previous versions of the project rule files/)
})

test('root change withdraws only the old root files and the digest includes the absolute root', async () => {
  const body = 'SAME BYTES'
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', body)] })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  const first = h.service.status(agent.session)

  h.ctx.workingDirectory.ensure = async () => 'C:\\other'
  h.files[0] = file('C:\\other\\AGENTS.md', body)
  await h.service.prepare(agent)
  const second = h.service.status(agent.session)

  // Identical file bytes under a different root must not reuse the snapshot.
  assert.notEqual(second.digest, first.digest)
  assert.equal(second.root, 'C:\\other')
  const text = h.text(agent)
  assert.ok(text.includes('root="C:\\other"'))
  assert.ok(text.includes('withdrawn path="AGENTS.md" root="C:\\repo"'))
  assert.ok(text.includes(body))
})

test('withdrawal receipts are bounded but close over the whole root (no silent retention)', async () => {
  const files = Array.from({ length: 20 }, (_, index) => file(`C:\\repo\\AGENTS${index}.md`, 'rule' + index))
  const h = makeHarness({ files })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  h.files.splice(0)
  await h.service.prepare(agent)
  const status = h.service.status(agent.session)
  const text = h.text(agent)
  assert.equal(status.withdrawn.length, 16)
  assert.equal(status.withdrawnTruncated, true)
  assert.deepEqual(status.withdrawnRoots, ['C:\\repo'])
  assert.ok(status.withdrawn.every(entry => typeof entry.root === 'string' && typeof entry.path === 'string'))
  // Even entries dropped by the 16-entry cap are declared out of scope.
  assert.ok(text.includes('that are not listed above are also out of scope for this session'))
  assert.ok(text.includes('Any other earlier protected project-rule snapshot from a root other than the current root is also out of scope'))
})

test('a receipt with many roots names a bounded set and still closes over the rest', () => {
  const withdrawn = Array.from({ length: 10 }, (_, index) => ({
    root: `C:\\old${index}`,
    path: 'AGENTS.md',
    digest: 'a'.repeat(64),
    bytes: 1,
  }))
  const text = renderProtectedText({ root: 'C:\\new', cwd: 'C:\\new', files: [], withdrawn })
  const clause = text.slice(text.indexOf('Earlier project rule files under'))
  assert.equal((clause.match(/root="C:\\old\d"/g) ?? []).length, 8)
  assert.ok(text.includes('Any other earlier protected project-rule snapshot from a root other than the current root is also out of scope'))
})

test('malformed runtime events never throw through the event bus', async () => {
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', 'rules')] })
  const agent = makeAgent('s1')
  await h.service.prepare(agent)
  const handler = (h.handlers.get('session/event') ?? [])[0]
  assert.equal(typeof handler, 'function')
  const malformed = [
    undefined,
    null,
    {},
    { type: 'user/message' },
    { type: 'user/message', data: null },
    { type: 'user/message', data: { source: null } },
    { type: 'user/message', data: { source: { kind: 'runtime-context', form: 'snapshot', sections: 'nope' } } },
    { type: 'user/message', data: { source: { kind: 'runtime-context', form: 'snapshot', sections: [null, 1, { name: CONTEXT_NAME }] } } },
    { type: 'compaction/checkpoint', sourceEventSeqs: 'not-an-array' },
  ]
  for (const event of malformed) {
    assert.doesNotThrow(() => handler(agent.session, event))
    assert.doesNotThrow(() => handler(null, event))
  }
})

test('a host without optional listeners still registers without throwing', () => {
  const ctx = { workingDirectory: { async ensure() { return 'C:\\repo' } } }
  const service = registerProtectedContext(ctx, {
    config: () => ({ enabled: true, maxBytes: 262144, files: [] }),
    collector: async options => ({ cwd: options.cwd, root: options.cwd, files: [], errors: [] }),
  })
  assert.equal(service.available, false)
  assert.equal(typeof service.dispose, 'function')
  assert.doesNotThrow(() => service.dispose())
})

test('agent/request prepares before next() and leaves the proposed config untouched', async () => {
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', 'fresh rules')] })
  const agent = makeAgent('s1')
  const request = (h.handlers.get('agent/request') ?? [])[0]
  assert.equal(typeof request, 'function')
  const seed = { provider: 'p', model: 'm' }
  const before = h.calls.collect
  const decision = await request({ agent, signal: undefined, turn: 1, step: 0 }, async () => seed)
  assert.equal(decision, seed)
  assert.ok(h.calls.collect > before)
  assert.match(h.text(agent), /fresh rules/)
})

test('pre-step prepares and forwards the next decision unchanged', async () => {
  const h = makeHarness({ files: [file('C:\\repo\\AGENTS.md', 'prestep rules')] })
  const agent = makeAgent('s1')
  const preStep = (h.handlers.get('agent/pre-step') ?? [])[0]
  const next = async () => ({ messages: [{ id: 'u1' }] })
  const decision = await preStep({ agent, signal: undefined, messages: [] }, next)
  assert.deepEqual(decision, { messages: [{ id: 'u1' }] })
  assert.match(h.text(agent), /prestep rules/)
})

test('serializes overlapping refreshes so an older snapshot cannot overwrite a newer one', async () => {
  let calls = 0
  let releaseFirst
  const firstBlocked = new Promise(resolve => { releaseFirst = resolve })
  const h = makeHarness({
    collector: async options => {
      calls++
      if (calls === 1) await firstBlocked
      const body = calls === 1 ? 'older rules' : 'newer rules'
      return { cwd: options.cwd, root: options.cwd, files: [file('C:\\repo\\AGENTS.md', body)], errors: [] }
    },
  })
  const agent = makeAgent('s1')
  const first = h.service.prepare(agent)
  await new Promise(resolve => setImmediate(resolve))
  const second = h.service.prepare(agent)
  releaseFirst()
  await first
  await second
  assert.equal(calls, 2)
  assert.match(h.text(agent), /newer rules/)
  assert.doesNotMatch(h.text(agent), /older rules/)
})
