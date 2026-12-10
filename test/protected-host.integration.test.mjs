/**
 * Real host-integration proof for the protected project-rules runtime context.
 *
 * This suite does not reimplement the contract: it boots the OFFICIAL services from
 * the installed DSH app.asar (SystemPrompt, Session, RuntimeContextProjection,
 * message factory, agent event dispatcher) — see test/support/ — and drives the
 * real `src/protected-context.js` registration through them, asserting what the
 * model would actually be shown.
 *
 * Plain `node --test` cannot read inside app.asar, so the suite skips there. The
 * real proof run is:
 *
 *   $env:ELECTRON_RUN_AS_NODE='1'
 *   $env:NODE_OPTIONS='--experimental-vm-modules'
 *   $env:DSH_TEST_INSTALL_DIR='<DSH install root, app.asar dir, or dsh package dir>'
 *   & $env:DSH_NODE_EXECUTABLE --test test/protected-host.integration.test.mjs
 *
 * DSH_TEST_INSTALL_DIR (or, inside a running harness, DSH_INSTALL_DIR) tells the
 * loader where the official app.asar bundles live; DSH_NODE_EXECUTABLE is the
 * Electron binary. No user name, drive letter or checkout path is assumed.
 *
 * node --test is available in both modes; the skip condition is the installed
 * runtime, never the assertions.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
let harness = null
let harnessError = null
try {
  harness = require('./support/protected-host-harness.cjs')
} catch (error) {
  harnessError = error
}

const RULES_V1 = [
  '# Project rules',
  '',
  '- Rule one: never print secrets.',
  '- Rule two: answer in the project language.',
  '',
].join('\n')

const RULES_V2 = `${RULES_V1}- Rule three: added after the first snapshot.\n`

const NATIVE_HEADER = 'Instructions from: AGENTS.md\n\n'

const HOST_SKIP = harness === null
  ? `real-host loader unavailable (${harnessError?.message ?? 'unknown error'})`
  : harness.hostAvailable()
    ? false
    : 'requires the installed DSH app.asar and Electron node with --experimental-vm-modules'

function makeProject(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-protected-${label}-`))
  return dir
}

function textsOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => block.text)
    .join('')
}

function protectedContext(assembly) {
  return (assembly?.contexts ?? []).find(entry => entry.name === 'context-classification.protected')
}

async function register(host, { files = [], useProvider = false, control = null } = {}) {
  const { registerProtectedContext } = await import('../src/protected-context.js')
  const state = control ?? { enabled: true, files, maxBytes: 262144 }
  const options = {
    config: () => ({ ...state }),
    workingDirectory: { ensure: async () => host.session.header.cwd },
  }
  if (useProvider) {
    const { createHostRuleCollector } = await import('../src/protected-provider.js')
    options.collector = createHostRuleCollector(host.fileSystem)
  }
  return registerProtectedContext(host.ctx, options)
}

test('protected project rules survive the real prompt/context pipeline', { skip: HOST_SKIP }, async t => {
  await t.test('initial assembly resolves required user context, outside system sections', async () => {
    const cwd = makeProject('initial')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)

    // The first official assemble() runs before any explicit prepare(): a throwing
    // text getter would abort here, which is exactly the failure this asserts away.
    const assembly = await host.assemble()
    const entry = protectedContext(assembly)
    assert.ok(entry, 'protected context is registered on the real assembly')
    assert.match(entry.text, new RegExp(RULES_V1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(host.renderPrompt(assembly).includes('never print secrets'), false,
      'protected rules must never leak into rendered system sections')

    const message = host.project(assembly)
    assert.ok(message, 'first step admits a runtime-context snapshot')
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'runtime-context')
    assert.match(textsOf(message), /never print secrets/)

    const seq = host.append('user/message', message, { surfaceOp: 'append' }).seq
    assert.ok(Number.isSafeInteger(seq))
    assert.equal(host.project(assembly), undefined, 'identical sections must not be re-sent')
    assert.equal(service.status(host.session).state, 'protected')
    service.dispose()
  })

  await t.test('file update supersedes the retained snapshot instead of appending silently', async () => {
    const cwd = makeProject('update')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)

    const first = host.project(await host.assemble())
    host.append('user/message', first, { surfaceOp: 'append' })

    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V2, 'utf8')
    const updated = host.project(await host.assemble())
    assert.ok(updated, 'changed file content must produce a new snapshot')
    const text = textsOf(updated)
    assert.match(text, /added after the first snapshot/)
    assert.match(text, /never print secrets/, 'full current text is re-sent, not a diff')
    service.dispose()
  })

  await t.test('file deletion withdraws the snapshot (CLEARED) and restores it when re-added', async () => {
    const cwd = makeProject('delete')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    host.append('user/message', host.project(await host.assemble()), { surfaceOp: 'append' })

    fs.rmSync(path.join(cwd, 'AGENTS.md'))
    const cleared = host.project(await host.assemble())
    assert.ok(cleared, 'deletion must tell the model the old snapshot no longer applies')
    assert.match(textsOf(cleared), /no longer apply/)
    host.append('user/message', cleared, { surfaceOp: 'append' })

    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const restored = host.project(await host.assemble())
    assert.ok(restored)
    assert.match(textsOf(restored), /never print secrets/)
    service.dispose()
  })

  await t.test('a snapshot compacted away is re-sent in full on the next request', async () => {
    const cwd = makeProject('compact')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    const o = await harness.loadOfficial()

    const first = host.project(await host.assemble())
    const snapshotSeq = host.append('user/message', first, { surfaceOp: 'append' }).seq
    assert.equal(host.project(await host.assemble()), undefined, 'baseline dedupe before compaction')

    const checkpoint = o.createUserMessage({
      content: [{ type: 'text', text: 'Compacted history checkpoint.' }],
      source: { kind: 'compaction', form: 'checkpoint' },
    })
    host.append('user/message', checkpoint, {
      surfaceOp: { op: 'replace', startSeq: snapshotSeq, endSeq: snapshotSeq },
      sourceEventSeqs: [snapshotSeq],
    })

    const resent = host.project(await host.assemble())
    assert.ok(resent, 'the projection must re-emit after its snapshot was replaced')
    assert.match(textsOf(resent), /never print secrets/)
    service.dispose()
  })

  await t.test('suppressRuntimeContext keeps the required context and refreshContext retains it', async () => {
    const cwd = makeProject('suppress')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    await host.assemble()

    host.systemPrompt.suppressRuntimeContext()
    const suppressed = await host.assemble()
    assert.ok(protectedContext(suppressed), 'required context must survive suppression')
    assert.match(protectedContext(suppressed).text, /never print secrets/)

    const refreshed = host.refresh(suppressed)
    const kept = (refreshed.contexts ?? []).find(entry => entry.name === 'context-classification.protected')
    assert.ok(kept, 'refreshContext (the per-attempt admission path) must keep it too')
    assert.match(kept.text, /never print secrets/)
    service.dispose()
  })

  await t.test('child scopes do not inherit the parent prepared snapshot', async () => {
    const cwd = makeProject('isolate')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    await host.assemble()
    assert.match(service.textFor({ agent: host.agent }), /never print secrets/)

    const child = { id: 'child-agent', cwd, session: await harness.createSession({ cwd, id: 'child-session' }) }
    assert.equal(service.textFor({ agent: child }), '', 'child agent must start with no inherited snapshot')
    service.dispose()
  })

  await t.test('real agent/request + agent/pre-step dispatch carries the agent and restores full text', async () => {
    const cwd = makeProject('native')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    const o = await harness.loadOfficial()
    // The genuine dispatcher: fuses `agent` into the payload (dsh-agent dispatch.ts
    // `agentEvents`) and dispatches through the agent's carrier, so a listener gets
    // payload.agent and its own `this.agent`. Call sites never pass agent themselves.
    const dispatch = host.dispatchFor(host.agent)

    const native = o.createUserMessage({
      content: [{ type: 'text', text: `${NATIVE_HEADER}${RULES_V1}` }],
      source: {
        kind: 'agent-instructions',
        form: 'instructions',
        baseline: true,
        changes: [{ action: 'set', scope: 'project', path: 'AGENTS.md' }],
      },
    })
    const nativeSeq = host.append('user/message', native, { surfaceOp: 'append' }).seq

    let preStepCarrier = null
    const offPreStep = host.ctx.on('agent/pre-step', function (payload, next) {
      preStepCarrier = { viaPayload: payload.agent, messages: payload.messages?.length ?? 0 }
      return next()
    })
    await dispatch.waterfall('agent/pre-step', { messages: [native] }, () => undefined)
    offPreStep()
    assert.equal(preStepCarrier.viaPayload, host.agent,
      'dispatcher injects payload.agent even though the call site passed only {messages}')
    assert.equal(preStepCarrier.messages, 1, 'the claimed messages survive dispatch')

    const coveredAssembly = await host.assemble()
    const coveredText = protectedContext(coveredAssembly).text
    assert.equal(coveredText.includes(RULES_V1), false,
      'full verbatim text already visible natively must not be repeated')
    assert.match(coveredText, /Already present verbatim/)

    const checkpoint = o.createUserMessage({
      content: [{ type: 'text', text: 'Compacted history checkpoint.' }],
      source: { kind: 'compaction', form: 'checkpoint' },
    })
    host.append('user/message', checkpoint, {
      surfaceOp: { op: 'replace', startSeq: nativeSeq, endSeq: nativeSeq },
      sourceEventSeqs: [nativeSeq],
    })

    // Act as the per-attempt hook: agent/request is the real event whose listener
    // must prepare again once the native baseline was compacted away. `agent` comes
    // from the dispatcher here, exactly as the shipped compaction plugin receives it.
    // Verified against the installed runtime: a listener registered on the app ctx
    // gets payload.agent but NOT this.agent (`this` is the raw scope-routing target),
    // so payload.agent is the only supported carrier — which is what we use.
    let requestCarrier = null
    const offRequest = host.ctx.on('agent/request', async function (payload, next) {
      requestCarrier = { viaPayload: payload.agent, turn: payload.turn }
      await service.prepare(payload.agent, payload.signal, { messages: [checkpoint] })
      return next()
    })
    const seedConfig = { provider: 'smoke', model: 'smoke' }
    await dispatch.waterfall('agent/request', { turn: 1, step: 2, signal: undefined }, () => seedConfig)
    offRequest()
    assert.equal(requestCarrier.viaPayload, host.agent, 'agent/request injects payload.agent')
    assert.equal(requestCarrier.turn, 1, 'declared payload fields are preserved')

    const refreshed = host.refresh(await host.assemble())
    const restored = (refreshed.contexts ?? []).find(entry => entry.name === 'context-classification.protected')
    assert.ok(restored)
    assert.match(restored.text, /never print secrets/, 'full text returns once the native message is gone')
    assert.equal(restored.text.includes('Already present verbatim'), false)
    service.dispose()
  })

  await t.test('truncated native text never counts as coverage, so the full text is still provided', async () => {
    const cwd = makeProject('truncated')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    const o = await harness.loadOfficial()

    const truncated = o.createUserMessage({
      content: [{ type: 'text', text: `${NATIVE_HEADER}${RULES_V1.slice(0, 30)}` }],
      source: {
        kind: 'agent-instructions',
        form: 'instructions',
        baseline: true,
        changes: [{ action: 'set', scope: 'project', path: 'AGENTS.md' }],
      },
    })
    host.append('user/message', truncated, { surfaceOp: 'append' })
    // Real pre-step event (not a direct service call): the shipped listener prepares
    // from the claimed messages exactly as it does in a live step.
    await host.dispatchFor(host.agent).waterfall('agent/pre-step', { messages: [truncated] }, () => undefined)

    const assembly = await host.assemble()
    assert.match(protectedContext(assembly).text, /never print secrets/,
      'a cut-off native copy must not suppress the authoritative full text')
    service.dispose()
  })

  await t.test('official local FileSystem provider supplies the file bytes, not a host fallback', async () => {
    const cwd = makeProject('provider')
    // On-disk content that a host-path fallback would read.
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# host fallback\n- host rule must never win\n', 'utf8')

    const host = await harness.createHost({ cwd })
    const base = host.fileSystem
    const calls = []
    const service = {
      resolve: (target, options) => {
        calls.push('resolve')
        return base.resolve(target, options)
      },
      processPath: ref => {
        calls.push('processPath')
        return base.processPath(ref)
      },
      stat: ref => {
        calls.push('stat')
        return base.stat(ref)
      },
      // Only the filesystem service knows these bytes; the path itself stays
      // inside the project root so the root-containment check is untouched.
      readBytes: (...args) => {
        calls.push('readBytes')
        return Promise.resolve(Buffer.from(RULES_V1, 'utf8'))
      },
    }
    const { createHostRuleCollector } = await import('../src/protected-provider.js')
    const { registerProtectedContext } = await import('../src/protected-context.js')
    const registered = registerProtectedContext(host.ctx, {
      config: () => ({ enabled: true, files: [], maxBytes: 262144 }),
      collector: createHostRuleCollector(service),
      workingDirectory: { ensure: async () => cwd },
    })

    const text = protectedContext(await host.assemble()).text
    assert.match(text, /never print secrets/, 'bytes come from the filesystem service')
    assert.equal(text.includes('host rule must never win'), false,
      'a host-path fallback must not be able to supply rule content')
    for (const method of ['resolve', 'processPath', 'stat', 'readBytes']) {
      assert.ok(calls.includes(method), `fs.${method}() is the real source of truth`)
    }
    const status = registered.status(host.session)
    assert.equal(status.files[0].path, 'AGENTS.md')
    assert.equal(status.files[0].digest, createHash('sha256').update(RULES_V1).digest('hex'))
    assert.equal(status.files[0].trust, 'verified')
    registered.dispose()
  })

  await t.test('delivered admission follows the real session/event stream', async () => {
    const cwd = makeProject('delivered')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    const o = await harness.loadOfficial()

    const first = host.project(await host.assemble())
    assert.equal(service.status(host.session).delivered, false, 'offered is not admitted')
    const seq = host.append('user/message', first, { surfaceOp: 'append' }).seq
    const admitted = service.status(host.session)
    assert.equal(admitted.delivered, true, 'the emitted session/event is what counts as delivered')
    assert.equal(admitted.deliveredSeq, seq)

    const checkpoint = o.createUserMessage({
      content: [{ type: 'text', text: 'Compacted history checkpoint.' }],
      source: { kind: 'compaction', form: 'checkpoint' },
    })
    host.append('user/message', checkpoint, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    assert.equal(service.status(host.session).delivered, false,
      'a replacement citing the snapshot seq withdraws delivered')

    const again = host.project(await host.assemble())
    assert.ok(again)
    const seq2 = host.append('user/message', again, { surfaceOp: 'append' }).seq
    const readmitted = service.status(host.session)
    assert.equal(readmitted.delivered, true)
    assert.equal(readmitted.deliveredSeq, seq2)
    service.dispose()
  })

  await t.test('deleting a file never rewrites the native baseline message', async () => {
    const cwd = makeProject('native-delete')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    const o = await harness.loadOfficial()
    const dispatch = host.dispatchFor(host.agent)

    const native = o.createUserMessage({
      content: [{ type: 'text', text: `${NATIVE_HEADER}${RULES_V1}` }],
      source: {
        kind: 'agent-instructions',
        form: 'instructions',
        baseline: true,
        changes: [{ action: 'set', scope: 'project', path: 'AGENTS.md' }],
      },
    })
    const nativeSeq = host.append('user/message', native, { surfaceOp: 'append' }).seq
    const nativeBefore = host.session.deriveEventMessage(host.session.eventAt(nativeSeq))
    await dispatch.waterfall('agent/pre-step', { messages: [native] }, () => undefined)

    host.append('user/message', host.project(await host.assemble()), { surfaceOp: 'append' })

    fs.rmSync(path.join(cwd, 'AGENTS.md'))
    await dispatch.waterfall('agent/pre-step', { messages: [native] }, () => undefined)
    const cleared = host.project(await host.assemble())
    assert.ok(cleared)
    assert.match(textsOf(cleared), /no longer apply/i)

    assert.ok(host.session.surface.nodes.includes(nativeSeq), 'the native message stays in the log')
    const nativeAfter = host.session.deriveEventMessage(host.session.eventAt(nativeSeq))
    assert.equal(JSON.stringify(nativeAfter), JSON.stringify(nativeBefore),
      'withdrawing the protected snapshot must not alter the native agent-instructions message')
    service.dispose()
  })

  await t.test('disabled configuration clears the context instead of leaving it behind', async () => {
    const cwd = makeProject('disabled')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const control = { enabled: true, files: [], maxBytes: 262144 }
    const service = await register(host, { control })
    host.append('user/message', host.project(await host.assemble()), { surfaceOp: 'append' })

    control.enabled = false
    const assembly = await host.assemble()
    const disabled = protectedContext(assembly)
    assert.equal(disabled?.text ?? '', '', 'disabled yields no protected text')
    const cleared = host.project(assembly)
    assert.ok(cleared, 'the previous snapshot must be withdrawn, not silently left behind')
    assert.match(textsOf(cleared), /no longer apply/i)
    service.dispose()
  })

  await t.test('a withdrawn file is named by a root-scoped receipt that clears when the file returns', async () => {
    const cwd = makeProject('withdraw-receipt')
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const host = await harness.createHost({ cwd })
    const service = await register(host)
    host.append('user/message', host.project(await host.assemble()), { surfaceOp: 'append' })

    fs.rmSync(path.join(cwd, 'AGENTS.md'))
    const assembly = await host.assemble()
    assert.notEqual(protectedContext(assembly)?.text ?? '', '',
      'an empty active set with a pending receipt still injects text')
    const receiptMessage = host.project(assembly)
    const text = textsOf(receiptMessage)
    assert.match(text, /<protected-project-rules source="project" root="[^"]+">/)
    assert.match(text, /Previous versions of the project rule files listed below no longer apply\./)
    assert.match(text, /- withdrawn path="AGENTS\.md" root="[^"]+" digest="[0-9a-f]{64}" bytes="\d+"/)
    assert.match(text, /does not retract current user instructions or user-global instructions/)
    assert.equal(text.includes('never print secrets'), false, 'the withdrawn body is not re-sent')
    host.append('user/message', receiptMessage, { surfaceOp: 'append' })

    const first = service.status(host.session)
    assert.ok(path.isAbsolute(first.root))
    assert.equal(path.resolve(first.root), path.resolve(fs.realpathSync(cwd)))
    assert.equal(first.withdrawn.length, 1)
    const receipt = first.withdrawn[0]
    assert.equal(receipt.path, 'AGENTS.md')
    assert.equal(receipt.root, first.root)
    assert.equal(receipt.digest, createHash('sha256').update(RULES_V1).digest('hex'))
    assert.equal(receipt.bytes, Buffer.byteLength(RULES_V1))
    assert.equal('text' in receipt, false, 'status exposes metadata only, never rule text')

    // Repeated prepare keeps one bounded receipt instead of accumulating copies.
    const repeated = service.status(host.session)
    await host.assemble()
    const afterRepeat = service.status(host.session)
    assert.equal(afterRepeat.withdrawn.length, 1)
    assert.deepEqual(afterRepeat.withdrawn, repeated.withdrawn)

    // Restoring the file withdraws the receipt and re-sends the full text.
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), RULES_V1, 'utf8')
    const restoredText = textsOf(host.project(await host.assemble()))
    assert.match(restoredText, /never print secrets/)
    assert.equal(/withdrawn path=/.test(restoredText), false)
    assert.equal(service.status(host.session).withdrawn.length, 0)
    service.dispose()
  })
})
