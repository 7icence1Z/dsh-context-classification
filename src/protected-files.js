/**
 * Protected project rule files: discovery, scope, and content versions.
 *
 * `AGENTS.md` is a contract, not evidence: a rule file that survives only as a
 * summary or an ellipsis has stopped being a rule. This module is a pure
 * discovery engine — it reports exact text, a SHA-256 version, and the source
 * scope of each protected file so a host layer can inject them verbatim or fail
 * closed. It never writes, truncates, trims, or touches the session/store.
 *
 * Scope: project only. The chain runs root -> cwd, so a nested subagent inherits
 * parent rules and never a sibling's. `AGENTS.md` + `AGENTS.local.md` are both
 * applicable; `CLAUDE.md` / `CLAUDE.local.md` are per-level fallbacks only.
 * `extraFiles` are explicit root-relative paths that may not escape the root,
 * lexically or through a symlink.
 *
 * Execution world: all IO goes through an injected adapter, so a remote world is
 * read through the provider's own filesystem and never this process's disk. The
 * bundled `node:fs` adapter declares `local: true`; a caller with a non-local
 * world injects its provider adapter (or sets `requireAdapter: true` to make a
 * missing adapter a hard failure). `createProtectedFileCollector` binds one
 * adapter and one cache, so providers cannot share records.
 *
 * Content: strict UTF-8, one leading BOM stripped, nothing else changed; binary
 * is refused (`not-utf8`) instead of injected lossily. `digest` is SHA-256 of the
 * UTF-8 encoding of `text`. `maxBytes` (default 256 KiB, configurable up to a
 * 4 MiB memory bound) bounds the collection and every read before it is issued;
 * content that does not fit is reported metadata-only
 * (`text: null`, `overBudget: true`) with a `budget-exceeded` error and is never
 * sliced. Callers must treat any error as fail-closed.
 *
 * Cache: one stat per candidate per collection, so updates and deletions are
 * visible; an unchanged `size:mtimeMs` reuses the immutable record. Returned
 * records are copies, so a mutated result cannot poison the cache. Adapters with
 * no `stat` cannot prove freshness and are never cached.
 *
 * @module dsh-context-classification/protected-files
 */

import { createHash } from 'node:crypto'
import { access as fsAccess, open, readFile, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Default total budget for protected content: 256 KiB (configurable up to 4 MiB). */
export const DEFAULT_MAX_BYTES = 262144

/** Child names that identify a project root; both files and directories count. */
export const DEFAULT_ROOT_MARKERS = Object.freeze(['.git'])

/** Upper bound on cached content records, per content cache. */
export const MAX_CACHED_FILES = 64

/** Memory bound for an explicit `maxBytes`: a larger value is a configuration error. */
const MEMORY_MAX_BYTES = 4 * 1024 * 1024

/** Total resident bytes a single content cache may hold. */
const MAX_CACHED_BYTES = 16 * 1024 * 1024

/** Level candidates that are always applicable when present. */
export const DEFAULT_CANDIDATES = Object.freeze({
  primary: Object.freeze(['AGENTS.md']),
  local: Object.freeze(['AGENTS.local.md']),
})

/** Fallback candidates, used only when the matching candidate is absent. */
export const DEFAULT_FALLBACKS = Object.freeze({
  primary: Object.freeze(['CLAUDE.md']),
  local: Object.freeze(['CLAUDE.local.md']),
})

const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR'])
const WINDOWS = process.platform === 'win32'
const ADAPTER_MARK = Symbol('dsh-context-classification/protected-files-adapter')
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const COLLECTOR_FIXED_OPTIONS = Object.freeze(['io', 'adapter', 'read', 'readFile', 'stat', 'realpath', 'access', 'cache'])

/**
 * One content cache per adapter identity, so ad-hoc calls that read different
 * execution worlds can never reuse each other's records for the same path.
 */
const adapterCaches = new WeakMap()

/** Shared node adapter instance, so repeated calls reuse one cache identity. */
const sharedNodeAdapter = nodeFileSystemAdapter()

/** Sum of the content bytes already held by a cache. */
function residentBytes(cache) {
  let total = 0
  for (const entry of cache.values()) total += entry?.bytes ?? 0
  return total
}

/** Picks the cache for an adapter identity. */
function defaultCacheFor(adapter) {
  const existing = adapterCaches.get(adapter)
  if (existing !== undefined) return existing
  const created = new Map()
  adapterCaches.set(adapter, created)
  return created
}

/**
 * Lowercase SHA-256 hex of a UTF-8 string.
 * @param {string} text - exact text, hashed without normalization.
 * @returns {string} 64-character hexadecimal digest.
 */
export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

/**
 * The bundled local filesystem adapter. `local: true` is a capability claim: this
 * adapter reads *this* process's disk and must not be used for a session whose
 * execution world lives elsewhere.
 * @returns {{kind: string, local: boolean, stat: Function, readFile: Function, realpath: Function, access: Function}}
 *   a fresh adapter instance.
 */
export function nodeFileSystemAdapter() {
  return decorateAdapter({
    kind: 'node-fs',
    local: true,
    stat: defaultStat,
    readFile: defaultRead,
    realpath: defaultRealpath,
    access: defaultAccess,
  })
}

/**
 * Bind one filesystem adapter and one content cache for a provider or session.
 *
 * The closure is the isolation boundary: `collect()` can change the directory,
 * candidates, extras, and budget, but never the adapter or the cache, so two
 * providers running concurrently cannot inherit each other's content records.
 *
 * @param {object} [options] - the same options as `collectProtectedFiles`.
 * @returns {{cache: Map, adapter: {kind: string, local: boolean|null},
 *   collect: (overrides?: object) => Promise<{cwd: string, root: string, files: object[], errors: object[]}>}}
 *   a collector bound to its provider.
 */
export function createProtectedFileCollector(options = {}) {
  const base = { ...(options ?? {}) }
  const cache = base.cache instanceof Map ? base.cache : new Map()
  const adapter = resolveIo({ ...base, cache })

  return {
    cache,
    adapter: { kind: adapter.kind, local: adapter.local },
    async collect(overrides = {}) {
      const extra = overrides ?? {}
      const rejected = COLLECTOR_FIXED_OPTIONS.filter((key) => extra[key] !== undefined)
      if (rejected.length > 0) {
        throw new TypeError(
          `collector.collect cannot override ${rejected.join(', ')}: the provider adapter and cache are fixed per collector`,
        )
      }
      return collectProtectedFiles({ ...base, ...extra, cache, io: adapter })
    },
  }
}

/**
 * Walk upward from `cwd` to the nearest directory holding a root marker.
 * @param {string} cwd - directory where the walk begins.
 * @param {object} [options] - `markers`, `io`, `stat`, `access`, and an `errors` sink.
 * @returns {Promise<string>} the discovered root, or `cwd` when no marker exists.
 */
export async function findProjectRoot(cwd, options = {}) {
  const opts = options ?? {}
  const start = resolve(requirePath(cwd, 'cwd'))
  const markers = normalizeMarkerList(opts.markers)
  const io = probeIo(opts)
  const errors = Array.isArray(opts.errors) ? opts.errors : []
  let current = start
  for (;;) {
    for (const marker of markers) {
      const probeResult = await probePath(join(current, marker), io, errors, { scope: 'root', dir: null })
      if (probeResult.stat !== undefined) return current
    }
    const parent = dirname(current)
    if (parent === current) return start
    current = parent
  }
}

/**
 * Collect the protected files visible from `cwd`, with content versions.
 * @param {object} options - collection options.
 * @param {string} options.cwd - session working directory; the chain ends here.
 * @param {string} [options.projectRoot] - explicit root override.
 * @param {object|string[]} [options.candidates] - level candidate lists, or a
 *   primary-name array shorthand; `{ primary, local, fallback }` is accepted.
 * @param {string[]} [options.extraFiles] - explicit paths relative to the root.
 * @param {number} [options.maxBytes] - total content budget; never per file.
 * @param {object} [options.adapter] - filesystem adapter (`io` is an alias):
 *   `{ stat?, access?, readFile?, read?, realpath?, kind?, local? }`.
 * @param {boolean} [options.requireAdapter] - refuse the bundled local adapter.
 * @param {Function} [options.stat] - top-level adapter alias.
 * @param {Function} [options.readFile] - top-level adapter alias (`read` too).
 * @param {Function} [options.realpath] - top-level adapter alias.
 * @param {Function} [options.access] - top-level adapter alias.
 * @param {Map} [options.cache] - content cache to use instead of the shared one.
 * @returns {Promise<{cwd: string, root: string, files: object[], errors: object[]}>}
 *   exact text, digest, and scope per file; every error is fail-closed for the
 *   caller. `files[].text === null` means the file was reported, not injected.
 */
export async function collectProtectedFiles(options = {}) {
  const opts = options ?? {}
  const cwd = resolve(requirePath(opts.cwd, 'cwd'))
  const maxBytes = resolveMaxBytes(opts.maxBytes)
  const io = resolveIo(opts)
  const cache = opts.cache instanceof Map ? opts.cache : defaultCacheFor(io)

  const state = {
    io,
    cache,
    maxBytes,
    errors: [],
    files: [],
    seen: new Set(),
    totalBytes: 0,
    cacheBytes: residentBytes(cache),
    root: cwd,
    rootCanonical: undefined,
  }

  const groups = resolveCandidateGroups(opts.candidates, state.errors)
  const extras = normalizeExtras(opts.extraFiles, state.errors)

  let root
  if (opts.projectRoot !== undefined && opts.projectRoot !== null) {
    root = resolve(requirePath(opts.projectRoot, 'projectRoot'))
  } else {
    root = await findProjectRoot(cwd, { io, errors: state.errors })
  }
  if (!isWithin(root, cwd)) {
    state.errors.push({
      code: 'invalid-project-root',
      scope: 'root',
      dir: null,
      path: root,
      message: `cwd ${cwd} is not inside project root ${root}`,
    })
    root = cwd
  }
  state.root = root
  state.rootCanonical = await canonicalProjectRoot(root, state)
  if (io.realpath === undefined) {
    // Containment, including symlink escapes, cannot be proven without a
    // canonicalizer. Say so instead of silently trusting the lexical path.
    state.errors.push({
      code: 'realpath-unavailable',
      scope: 'root',
      dir: null,
      path: root,
      message: 'filesystem adapter provides no realpath: protected-file containment (including symlink escapes) '
        + 'cannot be verified, so this collection must be treated as fail-closed',
    })
  }

  for (const dir of ancestorChain(root, cwd)) {
    const dirScope = posixRelative(root, dir)
    for (const group of [groups.primary, groups.local]) {
      const found = await resolveLevelFiles(dir, group, dirScope, state)
      for (const entry of found) await includeFile(entry, { scope: 'project', dir: dirScope }, state)
    }
  }

  for (const raw of extras) await includeExtra(raw, state)

  return { cwd, root, files: state.files, errors: state.errors }
}

/* -------------------------------------------------------------------------- */
/* Discovery                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Inclusive root-to-cwd directory chain, broadest first.
 * @param {string} root - project root.
 * @param {string} cwd - most specific directory.
 * @returns {string[]} directories in inheritance order.
 */
function ancestorChain(root, cwd) {
  const chain = []
  let current = resolve(cwd)
  const resolvedRoot = resolve(root)
  while (current !== resolvedRoot) {
    chain.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  chain.push(resolvedRoot)
  return chain.reverse()
}

/**
 * Resolve the candidates present at one level, applying the fallback rule.
 * @param {string} dir - directory being inspected.
 * @param {{names: string[], fallback: string[], local: boolean}} group - group.
 * @param {string} dirScope - the level's root-relative scope label.
 * @param {object} state - collection state (io and error sink).
 * @returns {Promise<object[]>} present, regular files in candidate order.
 */
async function resolveLevelFiles(dir, group, dirScope, state) {
  const found = []
  let anyExists = false
  let probeFailed = false

  for (const name of group.names) {
    const path = join(dir, name)
    const probeResult = await probePath(path, state.io, state.errors, { scope: 'project', dir: dirScope })
    if (probeResult.missing) continue
    anyExists = true
    if (probeResult.failed) {
      probeFailed = true
      continue
    }
    if (!probeResult.stat.isFile) {
      state.errors.push({
        code: 'not-a-file',
        scope: 'project',
        dir: dirScope,
        path,
        message: `${name} at ${dirScope} is not a regular file`,
      })
      continue
    }
    found.push({ path, kind: candidateKind(name, group), fallback: false, stat: probeResult.stat })
  }

  // The fallback is a substitute, never an addition: it applies only when no
  // candidate of this group exists and no probe was inconclusive.
  if (found.length === 0 && !anyExists && !probeFailed) {
    for (const name of group.fallback) {
      const path = join(dir, name)
      const probeResult = await probePath(path, state.io, state.errors, { scope: 'project', dir: dirScope })
      if (probeResult.missing || probeResult.failed) continue
      if (!probeResult.stat.isFile) {
        state.errors.push({
          code: 'not-a-file',
          scope: 'project',
          dir: dirScope,
          path,
          message: `${name} at ${dirScope} is not a regular file`,
        })
        continue
      }
      found.push({ path, kind: candidateKind(name, group), fallback: true, stat: probeResult.stat })
    }
  }

  return found
}

function candidateKind(name, group) {
  const claude = name.toLowerCase().includes('claude')
  if (group.local) return claude ? 'claude-local' : 'agents-local'
  return claude ? 'claude' : 'agents'
}

/**
 * Include an explicit caller file, enforcing root containment.
 * @param {string} raw - caller-provided path.
 * @param {object} state - collection state.
 * @returns {Promise<void>} resolves once the file is reported or rejected.
 */
async function includeExtra(raw, state) {
  const lexical = isAbsolute(raw) ? resolve(raw) : resolve(state.root, raw)
  const dir = posixRelative(state.root, dirname(lexical))
  const meta = { scope: 'extra', dir }

  if (!isWithin(state.root, lexical)) {
    state.errors.push({
      code: 'outside-root',
      scope: 'extra',
      dir,
      path: raw,
      message: `extra file ${raw} is outside the project root ${state.root}`,
    })
    return
  }

  const probeResult = await probePath(lexical, state.io, state.errors, meta)
  if (probeResult.missing) {
    state.errors.push({
      code: 'missing',
      scope: 'extra',
      dir,
      path: raw,
      message: `extra file ${raw} does not exist under ${state.root}`,
    })
    return
  }
  if (probeResult.failed) return
  if (!probeResult.stat.isFile) {
    state.errors.push({
      code: 'not-a-file',
      scope: 'extra',
      dir,
      path: raw,
      message: `extra file ${raw} is not a regular file`,
    })
    return
  }

  await includeFile({ path: lexical, kind: 'extra', fallback: false, stat: probeResult.stat }, meta, state)
}

/**
 * Validate a discovered file, reject symlink escapes, then report its content.
 * @param {{path: string, kind: string, fallback: boolean, stat: object}} entry - file.
 * @param {{scope: string, dir: string}} meta - source scope.
 * @param {object} state - collection state.
 * @returns {Promise<void>} resolves once reported, deduplicated, or rejected.
 */
async function includeFile(entry, meta, state) {
  const lexical = entry.path
  let canonical = lexical

  if (state.io.realpath !== undefined) {
    try {
      const resolvedPath = await state.io.realpath(lexical)
      if (typeof resolvedPath === 'string' && resolvedPath.length > 0) canonical = resolve(resolvedPath)
    } catch (error) {
      // The file disappeared between stat and canonicalization: a deletion, not a
      // failure. Every other error is preserved.
      if (isMissingError(error)) return
      state.errors.push(ioErrorRecord(meta, lexical, error))
      return
    }
  }

  if (state.rootCanonical !== undefined && state.io.realpath !== undefined && !isWithin(state.rootCanonical, canonical)) {
    state.errors.push({
      code: 'symlink-escape',
      scope: meta.scope,
      dir: meta.dir,
      path: lexical,
      realPath: canonical,
      message: `protected file ${lexical} resolves outside the project root (${canonical})`,
    })
    return
  }

  if (state.seen.has(canonical)) return
  state.seen.add(canonical)

  await reportFile(entry, meta, state, canonical)
}

/**
 * Report one file, enforcing the total budget without ever truncating text.
 * @param {{path: string, kind: string, fallback: boolean, stat: object}} entry - file.
 * @param {{scope: string, dir: string}} meta - source scope.
 * @param {object} state - collection state.
 * @param {string} realPath - canonical identity used for deduplication.
 * @returns {Promise<void>} resolves once the record is pushed or skipped.
 */
async function reportFile(entry, meta, state, realPath) {
  const size = entry.stat?.size
  const record = {
    path: entry.path,
    realPath,
    scope: meta.scope,
    dir: meta.dir,
    kind: entry.kind,
    fallback: entry.fallback,
    digest: null,
    bytes: typeof size === 'number' ? size : null,
    text: null,
    overBudget: false,
  }

  const remaining = state.maxBytes - state.totalBytes
  if (typeof size === 'number' && size > remaining) {
    // Metadata only. A digest is computed when the file alone could still fit the
    // budget; a file larger than the whole budget is never read, and nothing is
    // sliced to make it fit.
    if (size <= state.maxBytes) {
      const outcome = await readContent(entry.path, entry.stat, meta, state, state.maxBytes)
      if (outcome.record !== undefined) {
        record.digest = outcome.record.digest
        record.bytes = outcome.record.bytes
      }
    }
    record.overBudget = true
    state.errors.push(budgetError(meta, entry.path, record.bytes, state.maxBytes, remaining))
    state.files.push(record)
    return
  }

  const outcome = await readContent(entry.path, entry.stat, meta, state, Math.max(remaining, 0))
  if (outcome.overLimit === true) {
    record.overBudget = true
    record.bytes = outcome.bytes
    record.digest = outcome.record?.digest ?? null
    state.errors.push(budgetError(meta, entry.path, outcome.bytes, state.maxBytes, remaining))
    state.files.push(record)
    return
  }
  if (outcome.record === undefined) return

  const cached = outcome.record
  if (state.totalBytes + cached.bytes > state.maxBytes) {
    record.digest = cached.digest
    record.bytes = cached.bytes
    record.overBudget = true
    state.errors.push(budgetError(meta, entry.path, cached.bytes, state.maxBytes, remaining))
    state.files.push(record)
    return
  }

  state.totalBytes += cached.bytes
  record.digest = cached.digest
  record.bytes = cached.bytes
  record.text = cached.text
  state.files.push(record)
}

function budgetError(meta, path, bytes, maxBytes, remaining) {
  return {
    code: 'budget-exceeded',
    scope: meta.scope,
    dir: meta.dir,
    path,
    bytes,
    maxBytes,
    message: `protected content budget exceeded: ${path} needs ${bytes} bytes, ${remaining} remain (maxBytes=${maxBytes}); content is not truncated`,
  }
}

/**
 * Read a file's exact text and version under the remaining budget.
 *
 * The budget is applied before the read when the stat size is known, and the
 * adapter is asked for at most `limit` bytes in every case, so an oversized file
 * is never fully allocated only to be thrown away.
 *
 * @param {string} path - absolute path.
 * @param {{size?: number, mtimeMs?: number}} info - the fresh stat result.
 * @param {{scope: string, dir: string}} meta - source scope for errors.
 * @param {object} state - collection state.
 * @param {number} limit - maximum bytes this read may return.
 * @returns {Promise<{record?: object, overLimit?: true, bytes?: number}>} outcome.
 */
async function readContent(path, info, meta, state, limit) {
  const signature = signatureOf(info)

  if (signature !== undefined) {
    const hit = state.cache.get(path)
    if (hit !== undefined && hit.signature === signature) {
      // A hit is still subject to the caller's remaining budget: reuse must not
      // become a way to skip the bound.
      if (hit.bytes > limit) return { overLimit: true, bytes: hit.bytes, record: hit }
      state.cache.delete(path)
      state.cache.set(path, hit)
      return { record: hit }
    }
  }

  let raw
  try {
    raw = await state.io.readFile(path, { maxBytes: limit, encoding: 'utf8' })
  } catch (error) {
    if (isMissingError(error)) return {}
    state.errors.push(ioErrorRecord(meta, path, error))
    return {}
  }
  if (raw === undefined || raw === null) return {}

  const rawBytes = byteLengthOf(raw)
  // The adapter returns at most `limit + 1` bytes: one extra byte is enough to
  // prove the file outgrew the budget between stat and read (TOCTOU), and the
  // read itself never allocates beyond that bound.
  if (rawBytes > limit) {
    const statSize = typeof info?.size === 'number' ? info.size : 0
    return { overLimit: true, bytes: Math.max(statSize, rawBytes) }
  }

  const decoded = decodeStrictText(raw)
  if (decoded.error !== undefined) {
    state.errors.push({
      code: 'not-utf8',
      scope: meta.scope,
      dir: meta.dir,
      path,
      message: `protected file ${path} is not valid UTF-8 text (${decoded.error}); it is never injected as lossy content`,
    })
    return {}
  }

  const text = decoded.text
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > limit) return { overLimit: true, bytes }

  const record = Object.freeze({ signature, digest: sha256Hex(text), bytes, text })

  if (signature !== undefined) {
    state.cache.set(path, record)
    state.cacheBytes += record.bytes
    // Bound both entry count and resident bytes: a raised `maxBytes` must not turn
    // into an unbounded cache (64 paths x 4 MiB would be 256 MiB).
    while (
      state.cache.size > MAX_CACHED_FILES
      || state.cacheBytes > MAX_CACHED_BYTES
    ) {
      const oldest = state.cache.keys().next()
      if (oldest.done === true) break
      const dropped = state.cache.get(oldest.value)
      state.cache.delete(oldest.value)
      state.cacheBytes = Math.max(0, state.cacheBytes - dropped.bytes)
    }
  }
  return { record }
}

async function canonicalProjectRoot(root, state) {
  if (state.io.realpath === undefined) return undefined
  try {
    const value = await state.io.realpath(root)
    return typeof value === 'string' && value.length > 0 ? resolve(value) : undefined
  } catch (error) {
    if (isMissingError(error)) return undefined
    state.errors.push({
      code: 'io-error',
      scope: 'root',
      dir: null,
      path: root,
      errno: errorCodeOf(error),
      message: `unable to canonicalize project root ${root}: ${errorMessageOf(error)}`,
    })
    return undefined
  }
}

/* -------------------------------------------------------------------------- */
/* Adapter, options, and IO                                                    */
/* -------------------------------------------------------------------------- */

function decorateAdapter(adapter) {
  Object.defineProperty(adapter, ADAPTER_MARK, { value: true, enumerable: false })
  return adapter
}

/**
 * Resolve the injected adapter, or the bundled local-only one.
 * @param {object} options - collection options.
 * @returns {{stat?: Function, access?: Function, readFile: Function,
 *   realpath?: Function, kind: string, local: boolean|null}} adapter.
 */
function resolveIo(options) {
  const source = options.adapter ?? options.io ?? {}
  if (source !== null && typeof source === 'object' && source[ADAPTER_MARK] === true) return source

  const readFile = firstFunction(options.readFile, options.read, source.readFile, source.read)
  const stat = firstFunction(options.stat, source.stat)
  const realpath = firstFunction(options.realpath, source.realpath)
  const access = firstFunction(options.access, source.access)
  const injected = readFile !== undefined || stat !== undefined || realpath !== undefined || access !== undefined

  if (!injected) {
    if (options.requireAdapter === true) {
      throw new TypeError(
        'requireAdapter is set but no filesystem adapter was supplied: the bundled node:fs adapter is local-only '
          + 'and must not be used for a non-local execution world',
      )
    }
    return sharedNodeAdapter
  }

  if (readFile === undefined) {
    throw new TypeError('filesystem adapter must provide readFile (or read)')
  }
  if (stat === undefined && access === undefined) {
    throw new TypeError('filesystem adapter must provide stat or access for existence probing')
  }

  const declaredLocal = source.local ?? options.local
  const declaredKind = source.kind ?? options.adapterKind
  return decorateAdapter({
    stat,
    access,
    readFile,
    realpath,
    kind: typeof declaredKind === 'string' && declaredKind.length > 0 ? declaredKind : 'custom',
    local: typeof declaredLocal === 'boolean' ? declaredLocal : null,
  })
}

function probeIo(options) {
  const source = options.adapter ?? options.io ?? {}
  if (source !== null && typeof source === 'object' && source[ADAPTER_MARK] === true) return source
  const stat = firstFunction(options.stat, source.stat)
  const access = firstFunction(options.access, source.access)
  if (stat !== undefined || access !== undefined) return { stat, access }
  return nodeFileSystemAdapter()
}

function firstFunction(...values) {
  return values.find((value) => typeof value === 'function')
}

async function defaultStat(path) {
  try {
    const info = await fsStat(path)
    return { size: info.size, mtimeMs: info.mtimeMs, isFile: info.isFile() }
  } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

/**
 * Host read returning at most `options.maxBytes + 1` bytes, so a file that grew
 * after its stat (or a lying stat) can never be fully allocated: one extra byte
 * is enough to detect the overflow. Without a bound the whole file is returned.
 * @param {string} path - absolute path.
 * @param {{maxBytes?: number}} [options] - read bound requested by the caller.
 * @returns {Promise<Buffer>} raw content, possibly truncated at the bound + 1.
 */
async function defaultRead(path, options = {}) {
  const limit = options?.maxBytes
  if (typeof limit !== 'number' || limit < 0) return readFile(path)

  const handle = await open(path, 'r')
  try {
    const capacity = limit + 1
    const buffer = Buffer.allocUnsafe(capacity)
    let offset = 0
    while (offset < capacity) {
      const { bytesRead } = await handle.read(buffer, offset, capacity - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function defaultRealpath(path) {
  try {
    return await fsRealpath(path)
  } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

async function defaultAccess(path) {
  try {
    await fsAccess(path)
    return true
  } catch (error) {
    if (isMissingError(error)) return false
    throw error
  }
}

async function probePath(path, io, errors, meta) {
  if (io.stat !== undefined) {
    try {
      const raw = await io.stat(path)
      const info = normalizeStat(raw)
      return info === undefined ? { missing: true } : { stat: info }
    } catch (error) {
      if (isMissingError(error)) return { missing: true }
      errors.push(ioErrorRecord(meta, path, error))
      return { failed: true }
    }
  }

  if (io.access !== undefined) {
    try {
      const present = await io.access(path)
      if (present === false) return { missing: true }
      return { stat: { size: undefined, mtimeMs: 0, isFile: true } }
    } catch (error) {
      if (isMissingError(error)) return { missing: true }
      errors.push(ioErrorRecord(meta, path, error))
      return { failed: true }
    }
  }

  throw new TypeError('filesystem adapter must provide stat or access for existence probing')
}

function normalizeStat(value) {
  if (value === undefined || value === null || value === false) return undefined
  if (typeof value === 'number') return { size: value, mtimeMs: 0, isFile: true }
  if (typeof value !== 'object') return undefined

  let isFile = true
  if (typeof value.isFile === 'function') isFile = value.isFile() !== false
  else if (typeof value.isFile === 'boolean') isFile = value.isFile
  else if (value.isDirectory === true) isFile = false
  else if (value.type === 'dir' || value.type === 'directory') isFile = false

  const size = typeof value.size === 'number' && value.size >= 0 ? value.size : undefined
  const mtimeMs = typeof value.mtimeMs === 'number'
    ? value.mtimeMs
    : value.mtime instanceof Date
      ? value.mtime.getTime()
      : 0

  return { size, mtimeMs, isFile }
}

function signatureOf(info) {
  if (info === undefined || typeof info.size !== 'number') return undefined
  if (typeof info.mtimeMs !== 'number' || !Number.isFinite(info.mtimeMs) || info.mtimeMs <= 0) return undefined
  return `${info.size}:${info.mtimeMs}`
}

function byteLengthOf(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (value instanceof Uint8Array) return value.byteLength
  if (typeof value === 'object' && value !== null && typeof value.text === 'string') {
    return Buffer.byteLength(value.text, 'utf8')
  }
  return 0
}

function decodeStrictText(value) {
  if (typeof value === 'string') {
    if (value.includes('\u0000')) return { error: 'NUL bytes indicate binary content' }
    return { text: stripBom(value) }
  }
  if (value instanceof Uint8Array) {
    let decoded
    try {
      decoded = UTF8_FATAL.decode(value)
    } catch {
      return { error: 'invalid UTF-8 byte sequence' }
    }
    if (decoded.includes('\u0000')) return { error: 'NUL bytes indicate binary content' }
    return { text: stripBom(decoded) }
  }
  if (typeof value === 'object' && value !== null && typeof value.text === 'string') {
    if (value.text.includes('\u0000')) return { error: 'NUL bytes indicate binary content' }
    return { text: stripBom(value.text) }
  }
  return { error: 'adapter returned an undecodable read result' }
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function resolveMaxBytes(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_BYTES
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`maxBytes must be a positive integer, received ${String(value)}`)
  }
  if (value > MEMORY_MAX_BYTES) {
    throw new TypeError(
      `maxBytes ${value} exceeds the ${MEMORY_MAX_BYTES}-byte memory bound for one collection; `
        + 'raise the budget in steps instead of allocating that much at once',
    )
  }
  return value
}

function resolveCandidateGroups(candidates, errors) {
  if (candidates === undefined || candidates === null) {
    return {
      primary: { names: [...DEFAULT_CANDIDATES.primary], fallback: [...DEFAULT_FALLBACKS.primary], local: false },
      local: { names: [...DEFAULT_CANDIDATES.local], fallback: [...DEFAULT_FALLBACKS.local], local: true },
    }
  }

  const spec = Array.isArray(candidates) ? { primary: candidates } : candidates
  if (typeof spec !== 'object' || spec === null) {
    throw new TypeError('candidates must be an array of names or an object with primary/local lists')
  }

  const primaryNames = normalizeCandidateNames(spec.primary, 'candidates.primary', errors) ?? [...DEFAULT_CANDIDATES.primary]
  const localNames = normalizeCandidateNames(spec.local, 'candidates.local', errors) ?? [...DEFAULT_CANDIDATES.local]
  const fallbacks = spec.fallback ?? {}

  const primaryFallback = fallbacks.primary === undefined
    ? (sameNames(primaryNames, DEFAULT_CANDIDATES.primary) ? [...DEFAULT_FALLBACKS.primary] : [])
    : normalizeCandidateNames(fallbacks.primary, 'candidates.fallback.primary', errors) ?? []
  const localFallback = fallbacks.local === undefined
    ? (sameNames(localNames, DEFAULT_CANDIDATES.local) ? [...DEFAULT_FALLBACKS.local] : [])
    : normalizeCandidateNames(fallbacks.local, 'candidates.fallback.local', errors) ?? []

  return {
    primary: { names: primaryNames, fallback: primaryFallback, local: false },
    local: { names: localNames, fallback: localFallback, local: true },
  }
}

function normalizeCandidateNames(value, label, errors) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of file names`)
  const names = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      errors.push({ code: 'invalid-candidate', scope: 'config', dir: null, path: null, message: `${label} entries must be non-empty strings` })
      continue
    }
    if (isAbsolute(item) || item.split(/[\\/]/).includes('..')) {
      errors.push({ code: 'invalid-candidate', scope: 'config', dir: null, path: item, message: `${label} may not contain absolute or parent-traversing names` })
      continue
    }
    names.push(item)
  }
  if (names.length === 0) throw new TypeError(`${label} must contain at least one usable file name`)
  return names
}

function normalizeExtras(value, errors) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new TypeError('extraFiles must be an array of paths')
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      errors.push({ code: 'invalid-extra', scope: 'extra', dir: null, path: null, message: 'extraFiles entries must be non-empty strings' })
      continue
    }
    out.push(item)
  }
  return out
}

function normalizeMarkerList(value) {
  if (value === undefined || value === null) return [...DEFAULT_ROOT_MARKERS]
  if (!Array.isArray(value) || value.length === 0) throw new TypeError('markers must be a non-empty array of child names')
  return value.map((marker) => {
    if (typeof marker !== 'string' || marker.length === 0) throw new TypeError('markers must be non-empty strings')
    return marker
  })
}

/* -------------------------------------------------------------------------- */
/* Path and error helpers                                                      */
/* -------------------------------------------------------------------------- */

function isWithin(parent, child) {
  const base = pathKey(parent)
  const target = pathKey(child)
  if (base === target) return true
  return target.startsWith(base.endsWith('/') ? base : `${base}/`)
}

function pathKey(value) {
  const slashed = resolve(String(value)).split(sep).join('/')
  return WINDOWS ? slashed.toLowerCase() : slashed
}

function posixRelative(root, dir) {
  const rel = relative(resolve(root), resolve(dir))
  return rel === '' ? '.' : rel.split(sep).join('/')
}

function sameNames(left, right) {
  return left.length === right.length && left.every((name, index) => name === right[index])
}

function isMissingError(error) {
  return typeof error === 'object' && error !== null && MISSING_CODES.has(error.code)
}

function ioErrorRecord(meta, path, error) {
  return {
    code: 'io-error',
    scope: meta.scope,
    dir: meta.dir ?? null,
    path,
    errno: errorCodeOf(error),
    message: errorMessageOf(error),
  }
}

function errorCodeOf(error) {
  return typeof error === 'object' && error !== null && typeof error.code === 'string' ? error.code : null
}

function errorMessageOf(error) {
  if (typeof error === 'object' && error !== null && typeof error.message === 'string' && error.message.length > 0) {
    return error.message
  }
  return String(error)
}

function requirePath(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}
