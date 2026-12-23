/**
 * Protected project rules as durable, required runtime context.
 *
 * A project rule file that survives only as an index card, a summary, or a
 * truncated excerpt has stopped being a rule. This module keeps the *current*
 * contents of `AGENTS.md` / `AGENTS.local.md` (and any configured extras) on
 * every model request by contributing them through the official
 * `systemPrompt.context()` registry:
 *
 * - the context is `required: true`, so optional-context suppression cannot
 *   remove it;
 * - `interpolate: false`, so `{{variable}}` text in a rule file stays literal;
 * - the host materializes the text as a durable **user-role** runtime snapshot
 *   (`RuntimeContextProjection`), which is rebuilt after compaction and never
 *   gains system-prompt authority;
 * - the text is refreshed from disk immediately before each proposed step
 *   (`agent/pre-step`) and before each prompt assembly
 *   (`system-prompt/assemble`), and `refreshContext()` re-runs the text getter
 *   for each actual model attempt, so an attempt never reuses a stale snapshot.
 *
 * What it deliberately does not do:
 *
 * - it never writes a checkpoint copy, never copies user text, and never
 *   rewrites a user message;
 * - it never truncates. A file that does not fit the byte budget, or a
 *   collection/verification error, fails the request instead of silently
 *   shrinking the rules;
 * - it does not touch the harness's native `agent-instructions` baseline. That
 *   baseline may merge user-global files and may truncate, so suppressing it
 *   cannot be proven safe from source metadata alone. {@link analyzeNativeBaseline}
 *   reports a conservative duplicate diagnostic (and whether suppression would
 *   later be provably safe) but this module never mutates native messages;
 * - it does not claim user-global coverage: the collector is project-scoped by
 *   default, so `scopeSupport.userGlobal` stays `false`.
 *
 * State is keyed by the session object, not by the agent wrapper: a rebuilt
 * `Agent` over the same session keeps the prepared snapshot, and a child
 * session never shares it. Status is bounded and metadata-only (paths, scopes,
 * digests, byte counts, trust and error state) — never rule text.
 *
 * @module dsh-context-classification/protected-context
 */

import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'

import { collectProtectedFiles, createProtectedFileCollector } from './protected-files.js'

/** Registered runtime-context name; a duplicate registration throws. */
export const CONTEXT_NAME = 'context-classification.protected'

/**
 * Position among runtime contexts. Deliberately outside the official
 * `CONTEXT_ORDERS` range (100–210) so core operational context stays first.
 */
export const CONTEXT_ORDER = 90

/** Default total budget for raw protected bytes (256 KiB). */
export const DEFAULT_MAX_BYTES = 262144

/** Bounded status cache: one small record per known session id. */
export const DEFAULT_STATUS_LIMIT = 64

/** Bounded per-session change history (metadata only). */
export const MAX_CHANGE_LOG = 32

/** Native baseline source kind owned by `@deepseek-ai/dsh-agent-instructions`. */
export const NATIVE_SOURCE_KIND = 'agent-instructions'

/** Official user-global scope directory keys (never producible by this module). */
const GLOBAL_SCOPE_KEYS = new Set(['user-global', 'agents-global'])

const HEX64 = /^[0-9a-f]{64}$/

/**
 * A protected-context failure. `code` is stable and model-facing diagnostics
 * carry file paths and byte totals only, never file text.
 */
export class ProtectedContextError extends Error {
  /**
   * @param {string} code stable machine-readable code.
   * @param {string} message actionable message without rule text.
   * @param {{cause?: unknown}} [options] standard error options.
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ProtectedContextError'
    this.code = code
  }
}

/** Project-only support matrix; user-global files are native-owned and unclaimed. */
export const SCOPE_SUPPORT = Object.freeze({ project: true, userGlobal: false })

/**
 * Normalize the effective plugin config into the protected sub-config.
 *
 * Accepts either a resolved full plugin config (`protectedContextEnabled`,
 * `protectedMaxBytes`, `protectedFiles`) or the compact shape (`enabled`,
 * `maxBytes`, `files`), so the host may pass `config` directly or a getter that
 * re-reads policy on every request.
 *
 * @param {unknown} raw resolved config or compact protected config.
 * @returns {{enabled: boolean, maxBytes: number, files: readonly string[]}} frozen values.
 * @throws {ProtectedContextError} `config-invalid` for a malformed value.
 */
export function normalizeProtectedConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtectedContextError('config-invalid', 'protected context configuration must be an object')
  }
  const nested = raw.protected !== null && typeof raw.protected === 'object' && !Array.isArray(raw.protected)
    ? raw.protected
    : undefined
  const enabledRaw = raw.protectedContextEnabled ?? nested?.enabled ?? raw.enabled
  const maxRaw = raw.protectedMaxBytes ?? nested?.maxBytes ?? raw.maxBytes
  const filesRaw = raw.protectedFiles ?? nested?.files ?? raw.files

  const enabled = enabledRaw === undefined ? true : enabledRaw
  if (typeof enabled !== 'boolean') {
    throw new ProtectedContextError('config-invalid', 'protected context enabled flag must be a boolean')
  }

  const maxBytes = maxRaw === undefined ? DEFAULT_MAX_BYTES : maxRaw
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new ProtectedContextError('config-invalid', 'protectedMaxBytes must be a positive safe integer')
  }

  const files = filesRaw === undefined ? [] : filesRaw
  if (!Array.isArray(files)) {
    throw new ProtectedContextError('config-invalid', 'protectedFiles must be an array of project-relative paths')
  }
  const normalized = files.map((entry) => {
    if (typeof entry !== 'string') {
      throw new ProtectedContextError('config-invalid', 'protectedFiles entries must be strings')
    }
    const trimmed = entry.trim()
    if (trimmed === '' || trimmed.includes('\u0000')) {
      throw new ProtectedContextError('config-invalid', 'protectedFiles entries must be non-empty paths without NUL')
    }
    return trimmed
  })

  return Object.freeze({ enabled, maxBytes, files: Object.freeze(normalized) })
}

/** Bounded withdrawal receipts (previous active manifests; never grows forever). */
export const MAX_WITHDRAWN = 16

/** How many distinct withdrawn roots a receipt names explicitly. */
export const MAX_WITHDRAWN_ROOTS = 8

/**
 * Render the model-facing snapshot. The same snapshot always renders the same
 * text (no timestamps), so the host's runtime projection only replaces it when
 * content, cwd, root, or the file set actually changed.
 *
 * `root` is the absolute project root in the wrapper (not just in the digest):
 * two repositories with byte-identical AGENTS.md must not look interchangeable,
 * and a withdrawal must name the root whose files it retracts.
 *
 * The wording intentionally makes no privilege claim: this is a current
 * project-file snapshot, not a replacement for the user's instructions.
 *
 * @param {{root: string, cwd: string, files: readonly object[], withdrawn?: readonly object[]}} snapshot - verified snapshot.
 * @returns {string} full verbatim text; `''` only when there is nothing to say.
 */
export function renderProtectedText(snapshot) {
  const withdrawn = Array.isArray(snapshot.withdrawn) ? snapshot.withdrawn : []
  if (snapshot.files.length === 0 && withdrawn.length === 0) return ''
  const covered = Array.isArray(snapshot.covered) ? snapshot.covered : []
  const coveredByPath = new Map(covered.map(entry => [entry.relPath, entry]))
  const lines = []
  lines.push(`<protected-project-rules source="project" root="${escapeAttribute(snapshot.root)}">`)
  if (snapshot.files.length > 0) {
    lines.push('Current project rule files for this session, reproduced verbatim and in full.')
    lines.push('This snapshot replaces earlier versions of the same files. It does not override higher-priority or current user instructions.')
    lines.push(`cwd: ${displayRelative(snapshot.root, snapshot.cwd)}`)
    if (covered.length > 0) {
      lines.push('')
      lines.push('Already present verbatim in this conversation (native agent instructions); their text is not repeated below:')
      for (const entry of covered) lines.push(`- ${entry.relPath} digest=${entry.digest} bytes=${entry.bytes}`)
    }
    for (const file of snapshot.files) {
      if (coveredByPath.has(file.relPath)) continue
      lines.push('')
      lines.push(`<file path="${escapeAttribute(file.relPath)}" scope="${escapeAttribute(file.scope)}" digest="${file.digest}" bytes="${file.bytes}">`)
      lines.push(file.text)
      lines.push('</file>')
    }
  }
  if (withdrawn.length > 0) {
    lines.push('')
    lines.push('Previous versions of the project rule files listed below no longer apply.')
    lines.push('This withdrawal covers only these project-file paths (and the named root); it does not retract current user instructions or user-global instructions.')
    for (const entry of withdrawn) {
      lines.push(`- withdrawn path="${escapeAttribute(entry.path)}" root="${escapeAttribute(entry.root)}" digest="${entry.digest}" bytes="${entry.bytes}"`)
    }
    // Root-wide closure: the per-path list is bounded, so a dropped entry must
    // never silently keep an old rule authoritative. Any earlier project-rule
    // snapshot under a root other than the current one is out of scope, and all
    // files under the named roots (listed or not) are out of scope as well.
    const roots = [...new Set(withdrawn.map(entry => entry.root))]
    const named = roots.slice(0, MAX_WITHDRAWN_ROOTS)
    lines.push('')
    lines.push(`Earlier project rule files under ${named.map(root => `root="${escapeAttribute(root)}"`).join(', ')} that are not listed above are also out of scope for this session.`)
    if (roots.length > named.length || withdrawn.length >= MAX_WITHDRAWN) {
      lines.push('Any other earlier protected project-rule snapshot from a root other than the current root is also out of scope for this session.')
    }
  }
  lines.push('</protected-project-rules>')
  return lines.join('\n')
}

/**
 * Derive the model-facing snapshot digest from the verified manifest.
 * @param {{root: string, cwd: string, files: readonly object[], withdrawn?: readonly object[]}} snapshot - verified snapshot.
 * @returns {string} 64-character hexadecimal digest.
 */
export function snapshotDigest(snapshot) {
  const withdrawn = Array.isArray(snapshot.withdrawn) ? snapshot.withdrawn : []
  const manifest = JSON.stringify({
    version: 2,
    // Absolute root: identical rule bytes in two repositories are different
    // snapshots. cwd stays root-relative so moving within one project only
    // changes this field when the root itself changes.
    root: snapshot.root,
    cwd: displayRelative(snapshot.root, snapshot.cwd),
    files: snapshot.files.map(file => [file.relPath, file.scope, file.digest, file.bytes]),
    withdrawn: withdrawn.map(entry => [entry.root, entry.path, entry.digest, entry.bytes]),
  })
  return sha256Hex(manifest)
}

/**
 * Conservatively compare one pre-step batch against the protected registry.
 *
 * This is a *diagnostic*: it never mutates or filters a message. `canSuppress`
 * is true only when every native non-remove change maps to a protected file,
 * every protected file is represented, and no user-global scope is involved.
 * Even then suppression is intentionally left to a later, separately tested
 * integration; overlay text is the current snapshot either way.
 *
 * @param {readonly object[]} messages - messages claimed for this step.
 * @param {{files: readonly {relPath: string}[]}} snapshot - verified snapshot.
 * @returns {object} metadata-only diagnostic.
 */
export function analyzeNativeBaseline(messages, snapshot) {
  const result = {
    present: false,
    baselines: 0,
    changes: 0,
    coverage: 'none',
    canSuppress: false,
    reason: null,
    nativePaths: [],
    coveredPaths: [],
    uncoveredNativePaths: [],
    missingProtectedPaths: [],
    globalScopes: [],
  }
  if (!Array.isArray(messages)) return result
  const protectedByPath = new Map(snapshot.files.map(fileEntry => [
    normalizeDisplayPath(fileEntry.relPath ?? fileEntry.path),
    fileEntry.relPath ?? fileEntry.path,
  ]))
  const represented = new Set()
  const uncovered = new Set()
  const globalScopes = new Set()
  const nativePaths = new Set()

  for (const message of messages) {
    const source = message !== null && typeof message === 'object' ? message.source : undefined
    if (source === null || typeof source !== 'object' || source.kind !== NATIVE_SOURCE_KIND) continue
    result.present = true
    if (source.baseline === true) result.baselines++
    const changes = Array.isArray(source.changes) ? source.changes : []
    for (const change of changes) {
      if (change === null || typeof change !== 'object') continue
      if (change.action !== 'set' && change.action !== 'replace' && change.action !== 'remove') continue
      if (typeof change.path !== 'string' || typeof change.scope !== 'string') continue
      result.changes++
      if (GLOBAL_SCOPE_KEYS.has(change.scope)) globalScopes.add(change.scope)
      if (change.action === 'remove') continue
      const display = normalizeDisplayPath(change.path)
      nativePaths.add(display)
      const protectedPath = protectedByPath.get(display)
      if (protectedPath === undefined) uncovered.add(display)
      else represented.add(protectedPath)
    }
  }

  result.nativePaths = [...nativePaths].sort()
  result.coveredPaths = [...represented].sort()
  result.globalScopes = [...globalScopes].sort()
  result.uncoveredNativePaths = [...uncovered].sort()
  result.missingProtectedPaths = snapshot.files
    .map(fileEntry => fileEntry.relPath ?? fileEntry.path)
    .filter(path => !represented.has(path))
    .sort()

  if (!result.present) {
    result.reason = 'no-native-baseline'
  } else if (result.globalScopes.length > 0) {
    result.coverage = 'partial'
    result.reason = 'native-includes-user-global'
  } else if (result.uncoveredNativePaths.length > 0) {
    result.coverage = 'partial'
    result.reason = 'native-includes-unprotected-files'
  } else if (result.missingProtectedPaths.length > 0) {
    result.coverage = 'partial'
    result.reason = 'native-misses-protected-files'
  } else if (result.baselines === 0) {
    result.coverage = 'partial'
    result.reason = 'native-increment-without-baseline'
  } else {
    result.coverage = 'complete'
    result.reason = 'paths-covered-by-protected-snapshot'
  }
  result.canSuppress = result.coverage === 'complete'
  return result
}

/**
 * Which protected files are already reproduced verbatim by the *current*
 * visible native instruction messages?
 *
 * Proof requires both the exact `Instructions from: <path>` section header and
 * the complete current file text immediately after it, plus a matching
 * non-remove `source.changes` entry. A truncated, stale, or global-only native
 * section therefore never covers a file. The scan is read-only.
 *
 * @param {object} session live session (`surface.nodes`, `eventAt`, `deriveEventMessage`).
 * @param {{root: string, files: readonly object[]}} snapshot verified snapshot.
 * @returns {{visible: boolean, seqs: number[], covered: object[], nativePaths: string[]}} coverage metadata.
 */
export function scanNativeCoverage(session, snapshot) {
  const result = { visible: false, seqs: [], covered: [], nativePaths: [] }
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
  if (nodes.length === 0 || typeof session?.eventAt !== 'function' || typeof session?.deriveEventMessage !== 'function') {
    return result
  }
  const nativeTexts = []
  const nativePaths = new Set()
  for (const seq of nodes) {
    let message
    try {
      message = session.deriveEventMessage(session.eventAt(seq))
    } catch {
      continue
    }
    const source = message !== null && typeof message === 'object' ? message.source : undefined
    if (source === null || typeof source !== 'object' || source.kind !== NATIVE_SOURCE_KIND) continue
    result.visible = true
    result.seqs.push(seq)
    nativeTexts.push(messageText(message))
    const changes = Array.isArray(source.changes) ? source.changes : []
    for (const change of changes) {
      if (change !== null && typeof change === 'object' && change.action !== 'remove' && typeof change.path === 'string') {
        nativePaths.add(normalizeDisplayPath(change.path))
      }
    }
  }
  result.nativePaths = [...nativePaths].sort()
  for (const file of snapshot.files) {
    const relPath = file.relPath ?? displayRelative(snapshot.root, file.path)
    const displayPath = normalizeDisplayPath(relPath)
    if (!nativePaths.has(displayPath)) continue
    const header = `Instructions from: ${displayPath}\n\n`
    const marker = `${header}${file.text}`
    if (!nativeTexts.some(text => text.includes(marker))) continue
    result.covered.push({ relPath, digest: file.digest, bytes: file.bytes, seqs: [...result.seqs] })
  }
  return result
}

/** Extract plain text from a message's content blocks. */
function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * Register the protected-project-rules runtime context and its refresh hooks.
 *
 * @param {object} ctx cordis plugin context with `systemPrompt`, `workingDirectory`, `on`.
 * @param {object} options registration options.
 * @param {object|Function} options.config effective config or `() => effectiveConfig`.
 * @param {Function} [options.collector] collection override (tests / alternate discovery).
 * @param {{ensure: Function}} [options.workingDirectory] working-directory override.
 * @param {object} [options.store] accepted for host symmetry; unused (no copies are stored).
 * @param {number} [options.statusLimit] bounded status records (default 64).
 * @param {object} [options.logger] optional logger override.
 * @returns {object} service `{ prepare, status, textFor, available, dispose }`.
 */
export function registerProtectedContext(ctx, options = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new TypeError('registerProtectedContext requires the plugin context')
  }
  const registry = getRegistry(ctx)
  const existing = registry.services.get(ctx)
  if (existing !== undefined) return existing

  const statusLimit = Number.isSafeInteger(options.statusLimit) && options.statusLimit > 0
    ? options.statusLimit
    : DEFAULT_STATUS_LIMIT
  const logger = options.logger ?? ctx.logger

  // Session-keyed so a reconstructed Agent wrapper keeps the prepared state;
  // sessions never share text, which is what "not across agents" requires.
  const states = new WeakMap()
  // All refresh hooks for one session share this queue. Without serialization,
  // a slower collection started earlier could finish last and overwrite a newer
  // snapshot, leaving stale or cross-request rules active.
  const prepareQueue = new WeakMap()
  const statuses = new Map()
  const deliveredTotals = { count: 0 }

  const service = {
    name: CONTEXT_NAME,
    order: CONTEXT_ORDER,
    available: false,
    prepare: async (agent, signal, extra = {}) => prepare(agent, signal, { ...extra, trigger: 'explicit' }),
    status: session => status(session),
    textFor: assembleContext => textFor(assembleContext),
    dispose,
  }

  const systemPrompt = ctx.systemPrompt
  if (typeof systemPrompt?.context !== 'function') {
    // Do not pretend protection exists. Requests fail closed in prepare(); the
    // plugin itself still loads so tools and settings keep working.
    service.available = false
  } else {
    systemPrompt.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      required: true,
      interpolate: false,
      // Called synchronously by assemble() and again by refreshContext() for
      // every attempt. It must never await; it reads the last prepared state
      // and records delivery only when a real snapshot is handed out.
      text: assembleContext => textFor(assembleContext),
    })
    service.available = true
  }

  const disposers = []
  if (typeof ctx.on === 'function') {
    // Delivery evidence: only the committed runtime-context snapshot counts.
    // A text getter call (preview/assembly) is NOT proof of admission.
    disposers.push(ctx.on('session/event', (session, event) => trackDelivery(session, event)))
  }
  if (service.available && typeof ctx.on === 'function') {
    disposers.push(ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      if (context?.agent === undefined) return next()
      const state = await prepare(context.agent, context.signal, { trigger: 'assemble' })
      const result = await next()
      if (!isAssembly(result)) return result
      const contexts = Array.isArray(result.contexts) ? result.contexts : []
      const entry = contexts.find(item => item?.name === CONTEXT_NAME)
      if (entry === undefined) {
        contexts.unshift({ name: CONTEXT_NAME, text: state.text, interpolate: false })
      } else {
        entry.text = state.text
        entry.interpolate = false
      }
      state.freshForPreStep = true
      return result
    }, { prepend: true }))

    disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
      const agent = payload?.agent
      const state = stateOf(agent)
      if (state !== undefined && state.freshForPreStep === true) {
        // The assemble hook already refreshed this very request cycle.
        state.freshForPreStep = false
      } else {
        await prepare(agent, payload?.signal, { trigger: 'pre-step', messages: payload?.messages })
      }
      return next()
    }))

    // Per model attempt, before refreshContext(): this is the hook that sees a
    // compaction (and the native text it removed, or kept) from the current
    // surface. The payload carries the agent on this event.
    disposers.push(ctx.on('agent/request', async (payload, next) => {
      if (payload?.agent !== undefined) {
        await prepare(payload.agent, payload.signal, { trigger: 'request' })
      }
      return next()
    }))
  }

  /** Mark delivery only when a committed runtime snapshot contains our exact text. */
  function trackDelivery(session, event) {
    // Event shape is host-owned; a malformed or future event must never throw
    // through the event bus or interrupt an unrelated admission.
    try {
      if (session === null || typeof session !== 'object') return
      const state = states.get(session)
      if (state === undefined) return
      const replacedSeqs = Array.isArray(event?.sourceEventSeqs) ? event.sourceEventSeqs : []
      if (state.deliveredSeq !== null && replacedSeqs.includes(state.deliveredSeq)) {
        // Our snapshot was replaced or compacted away; delivered is no longer true.
        state.delivered = false
        state.deliveredSeq = null
        state.requestDigest = null
      }
      if (event?.type !== 'user/message') return
      const source = event?.data?.source
      if (source === null || typeof source !== 'object') return
      if (source.kind !== 'runtime-context' || source.form !== 'snapshot' || !Array.isArray(source.sections)) return
      const section = source.sections.find(entry => entry !== null && typeof entry === 'object' && entry.name === CONTEXT_NAME)
      const contributes = state.status === 'protected' || (state.status === 'empty' && state.text.length > 0)
      const matches = section !== undefined && typeof section.text === 'string'
        && contributes && section.text === state.text
      state.delivered = matches
      state.deliveredSeq = matches ? event.seq : null
      state.requestDigest = matches ? state.digest : null
      state.deliveredAt = matches ? Date.now() : null
    } catch (error) {
      logger?.warn?.('context-classification: ignored malformed protected-context event: %o', error)
    }
  }

  function dispose() {
    while (disposers.length > 0) {
      try {
        disposers.pop()()
      } catch (error) {
        logger?.warn?.('context-classification: protected context disposer failed: %o', error)
      }
    }
    statuses.clear()
    registry.services.delete(ctx)
  }

  /**
   * Read config freshly on every call so policy changes apply next request.
   * @returns {{enabled: boolean, maxBytes: number, files: readonly string[]}} effective values.
   */
  function readConfig() {
    let raw
    try {
      raw = typeof options.config === 'function' ? options.config() : options.config ?? {}
    } catch (error) {
      throw new ProtectedContextError('config-unreadable', `protected context config getter failed: ${messageOf(error)}`, { cause: error })
    }
    return normalizeProtectedConfig(raw)
  }

  /**
   * Collect, verify, and install the full snapshot for one agent/session.
   * @param {object} agent live Agent (must carry `.session`).
   * @param {AbortSignal} [signal] step cancellation.
   * @param {{trigger?: string, messages?: readonly object[]}} [extra] trigger and native-baseline batch.
   * @returns {Promise<object>} internal prepared state (text included).
   */
  async function prepare(agent, signal, extra = {}) {
    const session = sessionOf(agent)
    const previous = prepareQueue.get(session) ?? Promise.resolve()
    // A failed refresh must not poison later requests; each queued run starts
    // after the prior one settles, then observes its own AbortSignal.
    const run = previous.catch(() => {}).then(() => prepareNow(agent, signal, extra))
    prepareQueue.set(session, run)
    try {
      return await run
    } finally {
      if (prepareQueue.get(session) === run) prepareQueue.delete(session)
    }
  }

  async function prepareNow(agent, signal, extra = {}) {
    signal?.throwIfAborted?.()
    const session = sessionOf(agent)
    const config = readConfig()
    const existingState = states.get(session)
    const trigger = extra.trigger ?? 'explicit'

    if (!config.enabled) {
      const text = ''
      const state = {
        status: 'disabled',
        enabled: false,
        cwd: existingState?.cwd ?? null,
        root: existingState?.root ?? null,
        files: existingState?.files ?? [],
        totalBytes: 0,
        maxBytes: config.maxBytes,
        text,
        digest: null,
        preparedAt: Date.now(),
        freshForPreStep: false,
        verified: false,
        delivered: false,
        deliveredAt: null,
        deliveredSeq: null,
        requestDigest: null,
        error: null,
        native: existingState?.native ?? null,
        changes: existingState?.changes ?? [],
        trust: existingState?.trust ?? new Map(),
        transport: existingState?.transport ?? 'protected-files',
        retracted: existingState?.retracted ?? [],
      }
      if (existingState?.status !== 'disabled') {
        recordChange(state, 'disabled', config, existingState)
      }
      return install(session, state)
    }

    if (!service.available) {
      const state = failedState(existingState, config, new ProtectedContextError(
        'system-prompt-unavailable',
        'protected project rules are enabled but this host provides no systemPrompt.context() registry; refusing to run unprotected',
      ))
      state.freshForPreStep = false
      install(session, state)
      throw state.error
    }

    const workingDirectory = options.workingDirectory ?? ctx.workingDirectory
    if (typeof workingDirectory?.ensure !== 'function') {
      const state = failedState(existingState, config, new ProtectedContextError(
        'working-directory-unavailable',
        'protected project rules require ctx.workingDirectory.ensure(agent, signal)',
      ))
      install(session, state)
      throw state.error
    }

    let cwd
    try {
      cwd = await workingDirectory.ensure(agent, signal)
    } catch (error) {
      if (isAbort(error)) throw error
      const state = failedState(existingState, config, new ProtectedContextError(
        'cwd-unavailable',
        `protected project rules could not resolve the working directory: ${messageOf(error)}`,
        { cause: error },
      ))
      install(session, state)
      throw state.error
    }

    const collector = resolveCollector(options.collector)
    let collection
    try {
      collection = await collector({
        cwd,
        extraFiles: [...config.files],
        maxBytes: config.maxBytes,
      })
    } catch (error) {
      if (isAbort(error)) throw error
      const state = failedState(existingState, config, collectorError(error, cwd))
      install(session, state)
      throw state.error
    }

    let verified
    try {
      verified = verifyCollection(collection, { cwd, maxBytes: config.maxBytes, previous: existingState })
    } catch (error) {
      const state = failedState(existingState, config, error instanceof ProtectedContextError
        ? error
        : new ProtectedContextError('collector-invalid', `protected rule collection was invalid: ${messageOf(error)}`, { cause: error }))
      install(session, state)
      throw state.error
    }

    // Per-request native coverage: only a file whose exact current text and
    // path metadata are already present verbatim in a visible native
    // agent-instructions message may be omitted from the overlay. Nothing is
    // written to the surface; when compaction removes the native message this
    // scan sees nothing and the overlay carries the full text again.
    const coverage = scanNativeCoverage(session, verified)
    const withdrawn = nextWithdrawn(existingState, verified)
    const rendered = { ...verified, covered: coverage.covered, withdrawn }
    const text = renderProtectedText(rendered)
    const digest = snapshotDigest(rendered)
    const previous = existingState !== undefined
      && (existingState.status === 'protected' || existingState.status === 'empty')
      ? existingState
      : undefined
    const state = {
      status: verified.files.length === 0 ? 'empty' : 'protected',
      enabled: true,
      cwd: verified.cwd,
      root: verified.root,
      files: verified.files,
      totalBytes: verified.totalBytes,
      maxBytes: config.maxBytes,
      text,
      digest,
      retracted: withdrawn,
      preparedAt: Date.now(),
      freshForPreStep: trigger === 'assemble',
      verified: false,
      delivered: false,
      deliveredAt: null,
      deliveredSeq: null,
      requestDigest: null,
      error: null,
      native: coverage,
      changes: previous?.changes ?? [],
      trust: verified.trust,
      transport: options.collector === undefined ? 'protected-files' : 'injected',
    }

    const change = classifyChange(previous, state)
    if (change !== null) recordChange(state, change.kind, config, previous, change.paths)
    if (Array.isArray(extra.messages) && extra.messages.length > 0) {
      // Claimed-batch diagnostic (metadata only); coverage above is authoritative.
      state.native.batch = analyzeNativeBaseline(extra.messages, verified)
    }
    return install(session, state)
  }

  /**
   * Synchronous provider used by assemble() and refreshContext().
   * @param {{agent?: object}} context assembly context.
   * @returns {string} prepared text, or `''` when there is nothing to add.
   */
  function textFor(assembleContext) {
    const agent = assembleContext?.agent
    if (agent === undefined) return ''
    const state = stateOf(agent)
    if (state === undefined) return ''
    const contributes = state.status === 'protected' || (state.status === 'empty' && state.text.length > 0)
    if (!contributes) return ''
    if (typeof state.text !== 'string' || state.text.length === 0) return ''
    // A provider call only proves the text was offered; it is not admission.
    state.verified = true
    state.providerCalls = (state.providerCalls ?? 0) + 1
    deliveredTotals.count++
    return state.text
  }

  /**
   * Metadata-only status for the settings/command surface.
   * @param {object|string} target Session object, Agent (uses `.session`), or id.
   * @returns {object} metadata record; never rule text.
   */
  function status(target) {
    const session = target !== null && typeof target === 'object' && typeof target.session === 'object' && target.session !== null
      ? target.session
      : target
    const sessionId = sessionIdOf(session)
    if (sessionId === null) return baseStatus('session-invalid', 'status requires a Session object or session id')
    const state = typeof session === 'object' && session !== null ? states.get(session) : undefined
    if (state !== undefined) {
      const record = describe(state)
      applyLiveConfig(record)
      rememberStatus(sessionId, record)
      return cloneStatus(record)
    }
    const cached = statuses.get(sessionId)
    if (cached !== undefined) {
      // LRU touch.
      statuses.delete(sessionId)
      statuses.set(sessionId, cached)
      const record = cloneStatus(cached)
      applyLiveConfig(record)
      return record
    }
    let enabled
    let configError = null
    try {
      enabled = readConfig().enabled
    } catch (error) {
      configError = error instanceof ProtectedContextError ? error.message : messageOf(error)
    }
    const record = baseStatus('pending', 'no protected snapshot has been prepared for this session yet')
    record.enabled = enabled ?? null
    record.available = service.available
    record.scopeSupport = { ...SCOPE_SUPPORT }
    if (configError !== null) {
      record.status = 'failed'
      record.state = 'config-error'
      record.error = configError
      record.errorCode = 'config-invalid'
      record.reason = configError
    } else if (enabled === true && !service.available) {
      record.status = 'failed'
      record.state = 'unavailable'
      record.error = 'host provides no systemPrompt.context() registry'
      record.errorCode = 'system-prompt-unavailable'
      record.reason = record.error
    }
    rememberStatus(sessionId, record)
    return cloneStatus(record)
  }

  /** Overlay live policy so status never claims protection that was just disabled. */
  function applyLiveConfig(record) {
    let enabled
    try {
      enabled = readConfig().enabled
    } catch {
      enabled = undefined
    }
    if (enabled === undefined) return
    record.enabled = enabled
    if (!enabled) {
      record.status = 'disabled'
      if (record.state === 'protected' || record.state === 'empty') record.state = 'disabled'
      record.reason = 'protected rules are disabled; the next request clears the snapshot'
    } else if (record.status === 'disabled') {
      record.status = 'pending'
      record.reason = 'protected rules are enabled; awaiting the next prepare'
    }
  }

  function rememberStatus(sessionId, record) {
    statuses.delete(sessionId)
    statuses.set(sessionId, record)
    while (statuses.size > statusLimit) {
      const oldest = statuses.keys().next().value
      statuses.delete(oldest)
    }
  }

  function install(session, state) {
    states.set(session, state)
    const sessionId = sessionIdOf(session)
    if (sessionId !== null) rememberStatus(sessionId, describe(state))
    if (state.status === 'failed') {
      logger?.warn?.('context-classification: protected rules blocked this request: %s', state.error?.message ?? 'unknown error')
    }
    return state
  }

  function stateOf(agent) {
    const session = agent?.session
    return session === undefined || session === null ? undefined : states.get(session)
  }

  registry.services.set(ctx, service)
  return service
}

/**
 * Describe one internal state as a metadata-only status record.
 * @param {object} state prepared state.
 * @returns {object} status record without rule text.
 */
function describe(state) {
  return {
    status: publicStatus(state.status),
    state: state.status,
    enabled: state.enabled,
    available: true,
    cwd: state.cwd,
    root: state.root,
    files: state.files.map(file => ({
      path: file.relPath,
      scope: file.scope,
      dir: file.dir,
      digest: file.digest,
      bytes: file.bytes,
      trust: file.trust ?? 'verified',
    })),
    totalBytes: state.totalBytes,
    maxBytes: state.maxBytes,
    // Withdrawal receipts are metadata-visible (path/root/digest only).
    withdrawn: (state.retracted ?? []).map(entry => ({
      path: entry.path,
      root: entry.root,
      digest: entry.digest,
      bytes: entry.bytes,
    })),
    withdrawnRoots: [...new Set((state.retracted ?? []).map(entry => entry.root))].slice(0, MAX_WITHDRAWN_ROOTS),
    withdrawnTruncated: (state.retracted ?? []).length >= MAX_WITHDRAWN,
    // Client-facing aliases (bytes / budgetBytes) plus the canonical names.
    bytes: state.totalBytes,
    budgetBytes: state.maxBytes,
    renderedBytes: Buffer.byteLength(state.text, 'utf8'),
    digest: state.digest,
    preparedAt: state.preparedAt,
    prepared: true,
    // `verified` means the synchronous text provider handed this snapshot out;
    // `delivered` additionally requires the session snapshot that contains the
    // exact same section text to have been admitted.
    verified: state.verified === true,
    delivered: state.delivered === true,
    deliveredAt: state.deliveredAt ?? null,
    deliveredSeq: state.deliveredSeq ?? null,
    requestDigest: state.requestDigest ?? null,
    error: state.error === null ? null : state.error.message,
    errorCode: state.error === null ? null : state.error.code,
    transport: state.transport ?? null,
    native: state.native === null ? null : stripNative(state.native),
    changes: state.changes.map(entry => ({ ...entry, paths: [...entry.paths] })),
    scopeSupport: { ...SCOPE_SUPPORT },
  }
}

/** Public status vocabulary consumed by the settings page and `/cc`. */
function publicStatus(internal) {
  switch (internal) {
    case 'protected':
    case 'empty':
      return 'ready'
    case 'disabled':
      return 'disabled'
    case 'failed':
      return 'failed'
    case 'unprepared':
      return 'pending'
    default:
      return 'failed'
  }
}

/** Keep status bounded: native diagnostics are already small, but never leak text. */
function stripNative(native) {
  const copy = { ...native }
  delete copy.text
  return copy
}

function baseStatus(status, reason) {
  return {
    status,
    state: status,
    enabled: null,
    available: false,
    cwd: null,
    root: null,
    files: [],
    totalBytes: 0,
    maxBytes: DEFAULT_MAX_BYTES,
    bytes: 0,
    budgetBytes: DEFAULT_MAX_BYTES,
    renderedBytes: 0,
    digest: null,
    preparedAt: null,
    prepared: false,
    verified: false,
    delivered: false,
    deliveredAt: null,
    deliveredSeq: null,
    requestDigest: null,
    error: null,
    errorCode: null,
    transport: null,
    native: null,
    changes: [],
    withdrawn: [],
    withdrawnRoots: [],
    withdrawnTruncated: false,
    reason,
    scopeSupport: { ...SCOPE_SUPPORT },
  }
}

function cloneStatus(record) {
  return {
    ...record,
    files: record.files.map(file => ({ ...file })),
    error: record.error === null ? null : { ...record.error },
    native: record.native === null ? null : {
      ...record.native,
      nativePaths: [...(record.native.nativePaths ?? [])],
      coveredPaths: [...(record.native.coveredPaths ?? [])],
      uncoveredNativePaths: [...(record.native.uncoveredNativePaths ?? [])],
      missingProtectedPaths: [...(record.native.missingProtectedPaths ?? [])],
      globalScopes: [...(record.native.globalScopes ?? [])],
    },
    changes: record.changes.map(entry => ({ ...entry, paths: [...entry.paths] })),
    withdrawn: (record.withdrawn ?? []).map(entry => ({ ...entry })),
    withdrawnRoots: [...(record.withdrawnRoots ?? [])],
    scopeSupport: { ...record.scopeSupport },
  }
}

/**
 * Verify collection shape, text/digest/byte agreement, and the raw byte budget.
 *
 * Unchanged files reuse the previous run's verification (collector digests are
 * content hashes, so re-hashing every unchanged file each request would only
 * burn CPU). New or changed digests are re-hashed before they are trusted.
 *
 * @param {unknown} collection collector result.
 * @param {{cwd: string, maxBytes: number, previous?: object}} input verification inputs.
 * @returns {object} verified snapshot `{cwd, root, files, totalBytes, trust}`.
 */
function verifyCollection(collection, input) {
  if (collection === null || typeof collection !== 'object' || !Array.isArray(collection.files)) {
    throw new ProtectedContextError('collector-invalid', 'protected rule collector returned no files array')
  }
  const errors = Array.isArray(collection.errors) ? collection.errors : []
  if (errors.length > 0) {
    const first = errors[0] ?? {}
    const code = typeof first.code === 'string' && first.code !== '' ? first.code : 'collector-error'
    const where = typeof first.path === 'string' ? ` (${first.path})` : ''
    throw new ProtectedContextError(
      code === 'budget-exceeded' ? 'budget-exceeded' : 'collector-error',
      `protected rule collection failed${where}: ${typeof first.message === 'string' ? first.message : code}`,
      { cause: first },
    )
  }

  const root = typeof collection.root === 'string' && collection.root !== '' ? collection.root : input.cwd
  const cwd = typeof collection.cwd === 'string' && collection.cwd !== '' ? collection.cwd : input.cwd
  const previousTrust = input.previous?.trust instanceof Map ? input.previous.trust : new Map()
  const trust = new Map()
  const files = []
  const seen = new Set()
  let totalBytes = 0

  for (const record of collection.files) {
    if (record === null || typeof record !== 'object') {
      throw new ProtectedContextError('collector-invalid', 'protected rule collector returned a non-object file record')
    }
    if (typeof record.path !== 'string' || record.path === '') {
      throw new ProtectedContextError('collector-invalid', 'protected rule record is missing its path')
    }
    if (record.overBudget === true || record.text === null || record.text === undefined) {
      throw new ProtectedContextError(
        'budget-exceeded',
        `protected rule file ${displayRelative(root, record.path)} does not fit in protectedMaxBytes (${input.maxBytes})`,
      )
    }
    if (typeof record.text !== 'string') {
      throw new ProtectedContextError('collector-invalid', `protected rule file ${displayRelative(root, record.path)} has no text`)
    }
    if (!isWellFormedUtf16(record.text)) {
      throw new ProtectedContextError('encoding-invalid', `protected rule file ${displayRelative(root, record.path)} is not valid UTF-8 text`)
    }
    if (typeof record.digest !== 'string' || !HEX64.test(record.digest)) {
      throw new ProtectedContextError('digest-invalid', `protected rule file ${displayRelative(root, record.path)} has no valid SHA-256 digest`)
    }
    if (!Number.isSafeInteger(record.bytes) || record.bytes < 0) {
      throw new ProtectedContextError('bytes-invalid', `protected rule file ${displayRelative(root, record.path)} has no byte count`)
    }
    const actualBytes = Buffer.byteLength(record.text, 'utf8')
    if (actualBytes !== record.bytes) {
      throw new ProtectedContextError(
        'bytes-invalid',
        `protected rule file ${displayRelative(root, record.path)} reports ${record.bytes} bytes but its text is ${actualBytes} bytes`,
      )
    }
    const relPath = displayRelative(root, record.path)
    if (seen.has(relPath)) {
      throw new ProtectedContextError('duplicate-file', `protected rule file ${relPath} was collected twice`)
    }
    seen.add(relPath)

    const previous = previousTrust.get(relPath)
    const unchanged = previous !== undefined && previous.digest === record.digest && previous.bytes === record.bytes
    if (!unchanged) {
      const actualDigest = sha256Hex(record.text)
      if (actualDigest !== record.digest) {
        throw new ProtectedContextError(
          'digest-mismatch',
          `protected rule file ${relPath} changed while it was being collected (digest mismatch); retry the request`,
        )
      }
    }
    trust.set(relPath, { digest: record.digest, bytes: record.bytes })
    totalBytes += record.bytes
    files.push({
      path: record.path,
      relPath,
      trust: unchanged ? 'cached' : 'verified',
      realPath: typeof record.realPath === 'string' ? record.realPath : record.path,
      scope: typeof record.scope === 'string' ? record.scope : 'project',
      dir: typeof record.dir === 'string' ? record.dir : '',
      kind: typeof record.kind === 'string' ? record.kind : 'agent',
      fallback: record.fallback === true,
      digest: record.digest,
      bytes: record.bytes,
      text: record.text,
    })
  }

  if (totalBytes > input.maxBytes) {
    throw new ProtectedContextError(
      'budget-exceeded',
      `protected rules total ${totalBytes} bytes, over protectedMaxBytes ${input.maxBytes}; raise the budget or remove protectedFiles`,
    )
  }

  return { cwd, root, files, totalBytes, trust }
}

/**
 * Carry bounded withdrawal receipts for project files that disappeared from the
 * active manifest (deleted, renamed, or no longer visible under the root).
 *
 * Official runtime-context CLEARED only retracts runtime snapshots; a native
 * `agent-instructions` baseline already on the surface is not retracted by it.
 * The receipt therefore names the exact previous paths/roots so the model can
 * treat their earlier text as void. It is scoped to project files only, carried
 * while the file stays absent, and capped by {@link MAX_WITHDRAWN}.
 *
 * @param {object|undefined} previous previous prepared state.
 * @param {{root: string, files: readonly object[]}} next next verified snapshot.
 * @returns {object[]} bounded withdrawn entries `{root, path, digest, bytes, scope}`.
 */
function nextWithdrawn(previous, next) {
  if (previous === undefined) return []
  const active = new Set(next.files.map(file => pathKey(next.root, file.relPath)))
  const carried = (previous.retracted ?? [])
    .filter(entry => !active.has(pathKey(entry.root, entry.path)))
  const carriedKeys = new Set(carried.map(entry => pathKey(entry.root, entry.path)))
  const removed = []
  for (const file of previous.files ?? []) {
    const key = pathKey(previous.root, file.relPath)
    if (active.has(key) || carriedKeys.has(key)) continue
    removed.push({
      root: previous.root,
      path: file.relPath,
      digest: file.digest,
      bytes: file.bytes,
      scope: file.scope,
    })
  }
  const merged = [...removed, ...carried]
  return merged.slice(0, MAX_WITHDRAWN)
}

/** Stable identity for one project-file path scoped to its absolute root. */
function pathKey(root, path) {
  return `${root}\u0000${path}`
}

/**
 * Classify how a snapshot changed relative to the previous one.
 * @param {object|undefined} previous previous prepared state.
 * @param {object} next next prepared state.
 * @returns {{kind: string, paths: string[]}|null} change kind and affected paths.
 */
function classifyChange(previous, next) {
  if (previous === undefined) return { kind: 'initial', paths: next.files.map(file => file.relPath) }
  if (previous.cwd !== next.cwd || previous.root !== next.root) {
    return { kind: 'cwd', paths: next.files.map(file => file.relPath) }
  }
  const before = new Map(previous.files.map(file => [file.relPath, file]))
  const after = new Map(next.files.map(file => [file.relPath, file]))
  const added = [...after.keys()].filter(path => !before.has(path))
  const removed = [...before.keys()].filter(path => !after.has(path))
  const modified = [...after.keys()].filter(path => before.has(path) && before.get(path).digest !== after.get(path).digest)
  if (added.length === 0 && removed.length === 0 && modified.length === 0) return null
  const kind = added.length > 0 && removed.length === 0 && modified.length === 0
    ? 'added'
    : removed.length > 0 && added.length === 0 && modified.length === 0
      ? 'removed'
      : 'updated'
  return { kind, paths: [...added, ...removed, ...modified].sort() }
}

/**
 * Append one bounded change record, declaring which earlier snapshot is
 * retracted. The host's runtime projection performs the actual replacement;
 * this module never writes a message itself.
 */
function recordChange(state, kind, config, previous, paths = []) {
  state.changes.push({
    at: state.preparedAt,
    change: kind,
    digest: state.digest,
    previousDigest: previous?.digest ?? null,
    cwd: state.cwd,
    previousCwd: previous?.cwd ?? null,
    maxBytes: config.maxBytes,
    paths: [...paths],
    retracted: previous?.digest !== null && previous?.digest !== undefined,
  })
  if (state.changes.length > MAX_CHANGE_LOG) state.changes.splice(0, state.changes.length - MAX_CHANGE_LOG)
}

function failedState(previous, config, error) {
  return {
    status: 'failed',
    enabled: true,
    cwd: previous?.cwd ?? null,
    root: previous?.root ?? null,
    files: previous?.files ?? [],
    totalBytes: previous?.totalBytes ?? 0,
    maxBytes: config.maxBytes,
    text: '',
    digest: null,
    preparedAt: Date.now(),
    freshForPreStep: false,
    verified: false,
    delivered: false,
    deliveredAt: null,
    deliveredSeq: null,
    requestDigest: null,
    error,
    native: previous?.native ?? null,
    changes: previous?.changes ?? [],
    trust: previous?.trust ?? new Map(),
    transport: previous?.transport ?? 'protected-files',
    retracted: previous?.retracted ?? [],
  }
}

function collectorError(error, cwd) {
  if (error instanceof ProtectedContextError) return error
  const message = messageOf(error)
  return new ProtectedContextError(
    'collector-error',
    `protected rule collection failed for ${cwd}: ${message}`,
    { cause: error },
  )
}

function resolveCollector(override) {
  if (typeof override === 'function') return override
  if (override !== null && typeof override === 'object' && typeof override.collectProtectedFiles === 'function') {
    return override.collectProtectedFiles
  }
  return collectProtectedFiles
}

function sessionOf(agent) {
  const session = agent?.session
  if (session === undefined || session === null || typeof session !== 'object') {
    throw new ProtectedContextError('agent-unavailable', 'protected project rules require a live Agent with a Session')
  }
  return session
}

function sessionIdOf(session) {
  if (typeof session === 'string') return session.trim() === '' ? null : session
  if (session === null || typeof session !== 'object') return null
  const id = session.id
  return typeof id === 'string' && id !== '' ? id : null
}

function isAssembly(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value.contexts)
}

function isAbort(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}

function isWellFormedUtf16(text) {
  // Lone surrogates do not survive a UTF-8 round-trip; collector text must be
  // byte-faithful before it is trusted as verbatim rule content.
  return Buffer.from(text, 'utf8').toString('utf8') === text
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function displayRelative(root, path) {
  if (typeof path !== 'string' || path === '') return ''
  if (!isAbsolute(path)) return normalizeDisplayPath(path)
  const rel = relative(root, path)
  return rel === '' ? '.' : normalizeDisplayPath(rel)
}

function normalizeDisplayPath(path) {
  return String(path).replaceAll(sep, '/').replace(/^\.\//, '')
}

function escapeAttribute(value) {
  return String(value).replace(/[&<>"]/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
  })[character])
}

function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

function getRegistry(ctx) {
  let registry = ctx[REGISTRY_KEY]
  if (registry === undefined || registry === null || typeof registry !== 'object') {
    // Non-enumerable and per-context so two plugin rows never collide.
    registry = { services: new WeakMap() }
    Object.defineProperty(ctx, REGISTRY_KEY, { value: registry, configurable: true })
  }
  return registry
}

const REGISTRY_KEY = Symbol.for('dsh-context-classification/protected-context-registry')
