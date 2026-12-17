/**
 * Real-host test support loader (test-only; not shipped, never imported by src/).
 *
 * Boots the official services straight out of the installed app.asar so tests can
 * assert the protected-context contract against the real SystemPrompt, the real
 * Session, the real RuntimeContextProjection and the real agent event dispatcher:
 *   - official ESM bundles are executed verbatim with vm.SourceTextModule; the only
 *     addition is the in-memory `export { RuntimeContextProjection }` line, because
 *     that internal class is not part of the package's public export map;
 *   - nothing is copied out of the installation and nothing under app.asar is written;
 *   - plain node cannot read inside app.asar, so these helpers only do work when run
 *     with ELECTRON_RUN_AS_NODE=1 plus NODE_OPTIONS=--experimental-vm-modules.
 */
const fs = require('node:fs')
const path = require('node:path')

// The installed bundle root is discovered from DSH_TEST_INSTALL_DIR /
// DSH_INSTALL_DIR by the official loader — see protected-host-official.cjs.
const { ASAR: ASAR_ROOT } = require('./protected-host-official.cjs')

function asarAvailable() {
  if (!ASAR_ROOT) return false
  try {
    return fs.readFileSync(path.join(ASAR_ROOT, 'dsh-system-prompt', 'lib', 'index.js')).length > 0
  } catch {
    return false
  }
}

// Both the bundle root and the Electron runtime are judged from the environment
// and the running tools; no installation directory or executable path is baked in.
function hostAvailable() {
  return asarAvailable() && Boolean(process.versions.electron) && typeof require('node:vm').SourceTextModule === 'function'
}

let loaded = null
async function loadOfficial() {
  if (loaded) return loaded
  const { evaluate } = require('./protected-host-official.cjs')
  const optional = async spec => {
    try {
      return await evaluate(spec)
    } catch {
      return {}
    }
  }
  const loop = await evaluate('@deepseek-ai/dsh-agent-loop', 'export { RuntimeContextProjection };')
  const agent = await evaluate('@deepseek-ai/dsh-agent')
  const prompt = await evaluate('@deepseek-ai/dsh-system-prompt')
  const session = await evaluate('@deepseek-ai/dsh-session')
  const sessionStore = await optional('@deepseek-ai/dsh-session-store')
  const sessionData = await optional('@deepseek-ai/dsh-session-data')
  const llm = await evaluate('@deepseek-ai/dsh-llm')
  const cordis = await evaluate('@deepseek-ai/cordis')
  const filesystem = await evaluate('@deepseek-ai/dsh-fs-local')
  loaded = {
    ...prompt,
    ...session,
    ...sessionStore,
    ...sessionData,
    ...llm,
    ...cordis,
    ...agent,
    ...filesystem,
    RuntimeContextProjection: loop.RuntimeContextProjection,
  }
  return loaded
}

/** Build a real session with a real initial header for `cwd`. */
async function createSession({ cwd, id = `protected-host-${process.pid}-${Math.random().toString(16).slice(2, 8)}` }) {
  const o = await loadOfficial()
  if (typeof o.Session?.fromData === 'function' && typeof o.ArraySessionData === 'function'
    && typeof o.buildSessionHeader === 'function') {
    const sessionId = o.SessionId(id)
    const header = o.buildSessionHeader(sessionId, { cwd, delegationDepth: 0 })
    const log = o.checkSessionLog(sessionId, header, undefined, undefined, 'create')
    const data = new o.ArraySessionData(log, {})
    return o.Session.fromData(data, { mode: 'create' })
  }
  // Older app.asar releases kept Session in dsh-session and took the header directly.
  const header = {
    version: 4,
    id,
    createdAt: Date.now(),
    isSeeded: false,
    cwd,
    config: {},
    delegationDepth: 0,
  }
  return new o.Session(o.SessionId(id), undefined, header, 'snapshot')
}

/**
 * A host slice containing the two services the protected-context contract depends
 * on: the real SystemPrompt and the real RuntimeContextProjection for one session.
 */
async function createHost({ cwd, agent }) {
  const o = await loadOfficial()
  const ctx = new o.Context()
  const session = await createSession({ cwd })
  // Current releases resolve schema defaults (including Volatile getters) before
  // constructing services; older releases accept the plain object directly.
  const promptConfig = typeof o.SystemPrompt.Config === 'function'
    ? o.SystemPrompt.Config({ includeRuntimeContext: true })
    : { includeRuntimeContext: true }
  const systemPrompt = new o.SystemPrompt(ctx, promptConfig)
  const projection = new o.RuntimeContextProjection(ctx, session)
  const fakeAgent = agent ?? { session, cwd, id: 'fake-agent' }
  // The official local filesystem provider, exactly as the app boots it: the
  // protected collector talks to this service (resolve/processPath/stat/readBytes)
  // instead of any host-path fallback.
  const fileSystem = new o.LocalFileSystem(ctx, { diffBasisMaxBytes: 1 << 20 })

  // Mimic the session publication path the agent loop relies on: every accepted
  // event is re-emitted on the agent-scoped context.
  const append = (type, data, opts) => {
    const event = session.append(type, data, opts)
    ctx.emit('session/event', session, event)
    return event
  }

  const assemble = (scopeAgent) => systemPrompt.assemble({
    agent: scopeAgent ?? fakeAgent,
    scope: scopeAgent ?? fakeAgent,
  })

  const project = (assembly) => projection.project(o.renderContextSections(assembly))

  // Mirrors agent.ts:452 — the authoritative per-attempt refresh of the context lane.
  const refresh = (assembly, scopeAgent) => systemPrompt.refreshContext(assembly, {
    agent: scopeAgent ?? fakeAgent,
    scope: scopeAgent ?? fakeAgent,
  })

  // Real agent-subject dispatcher (dsh-agent `agentEvents`). It fuses `agent` into
  // every payload and dispatches through the agent's carrier, so a listener sees
  // both payload.agent and its own `this.agent` — never a hand-built payload.
  const dispatchFor = (scopeAgent) => o.agentEvents(ctx, scopeAgent ?? fakeAgent)

  return {
    official: o,
    ctx,
    session,
    agent: fakeAgent,
    fileSystem,
    systemPrompt,
    projection,
    assemble,
    project,
    refresh,
    dispatchFor,
    append,
    renderSections: assembly => o.renderContextSections(assembly),
    renderPrompt: assembly => o.renderPrompt(assembly),
  }
}

module.exports = { createHost, createSession, loadOfficial, asarAvailable, hostAvailable, ASAR_ROOT }
