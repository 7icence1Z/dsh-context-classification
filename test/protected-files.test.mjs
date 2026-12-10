import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

import {
  DEFAULT_MAX_BYTES,
  collectProtectedFiles,
  createProtectedFileCollector,
  findProjectRoot,
  nodeFileSystemAdapter,
  sha256Hex,
} from '../src/protected-files.js'

/**
 * A real on-disk repository with a `.git` marker, removed after the test.
 * @param {import('node:test').TestContext} t - test context for cleanup.
 * @returns {string} repository root.
 */
function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-protected-'))
  mkdirSync(join(root, '.git'), { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/**
 * Write a file relative to a root, creating parents.
 * @param {string} root - base directory.
 * @param {string} rel - relative path.
 * @param {string} text - exact content.
 * @returns {string} absolute path written.
 */
function write(root, rel, text) {
  const target = join(root, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text, 'utf8')
  return target
}

/**
 * In-memory IO adapter recording every call, so cache behavior is observable.
 * @param {Record<string, string>} initial - absolute path to text.
 * @param {object} [options] - `mtimes`, `realPaths`, `failures` seeds.
 * @returns {object} adapter plus mutation helpers.
 */
function fakeIo(initial, options = {}) {
  const files = new Map(Object.entries(initial ?? {}))
  const mtimes = new Map(Object.entries(options.mtimes ?? {}))
  const realPaths = new Map(Object.entries(options.realPaths ?? {}))
  const failures = options.failures ?? new Map()
  const calls = { stat: [], read: [], realpath: [] }

  const io = {
    async stat(path) {
      calls.stat.push(path)
      const failure = failures.get(`stat:${path}`)
      if (failure !== undefined) throw failure
      const text = files.get(path)
      if (text === undefined) return undefined
      return { size: Buffer.byteLength(text, 'utf8'), mtimeMs: mtimes.get(path) ?? 1, isFile: () => true }
    },
    async read(path) {
      calls.read.push(path)
      const failure = failures.get(`read:${path}`)
      if (failure !== undefined) throw failure
      const text = files.get(path)
      if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), { code: 'ENOENT' })
      return text
    },
    async realpath(path) {
      calls.realpath.push(path)
      return realPaths.get(path) ?? path
    },
  }

  return {
    io,
    files,
    calls,
    realPaths,
    set(path, text) {
      files.set(path, text)
      mtimes.set(path, (mtimes.get(path) ?? 1) + 1)
    },
    remove(path) {
      files.delete(path)
    },
    setRealPath(path, target) {
      realPaths.set(path, target)
    },
    fail(key, error) {
      failures.set(key, error)
    },
  }
}

test('inherits every level from the project root down to cwd', async (t) => {
  const root = makeRepo(t)
  write(root, 'AGENTS.md', 'root rules')
  write(root, 'AGENTS.local.md', 'root local rules')
  write(root, 'src/AGENTS.md', 'src rules')
  write(root, 'src/deep/AGENTS.local.md', 'deep local rules')
  write(root, 'src/sibling/AGENTS.md', 'sibling rules')

  const result = await collectProtectedFiles({ cwd: join(root, 'src', 'deep') })

  assert.deepEqual(result.errors, [])
  assert.equal(realpathSync(result.root), realpathSync(root))
  assert.deepEqual(
    result.files.map((file) => `${file.dir}|${file.kind}|${file.scope}`),
    ['.|agents|project', '.|agents-local|project', 'src|agents|project', 'src/deep|agents-local|project'],
  )
  assert.deepEqual(
    result.files.map((file) => file.text),
    ['root rules', 'root local rules', 'src rules', 'deep local rules'],
  )
  // A sibling directory is never part of this session's scope.
  assert.equal(result.files.some((file) => file.text.includes('sibling')), false)
  // Every reported path stays inside the root, so nothing outside was scanned.
  for (const file of result.files) {
    assert.equal(resolve(file.path).startsWith(realpathSync(root)) || resolve(file.path).startsWith(root), true)
  }
})

test('the nearest .git wins and a different cwd inherits a different chain', async (t) => {
  const outer = makeRepo(t)
  write(outer, 'AGENTS.md', 'outer rules')
  mkdirSync(join(outer, 'inner', '.git'), { recursive: true })
  write(outer, 'inner/AGENTS.md', 'inner rules')
  write(outer, 'inner/AGENTS.local.md', 'inner local rules')
  write(outer, 'inner/deep/AGENTS.md', 'deep rules')
  write(outer, 'other/AGENTS.md', 'other rules')

  const nested = await collectProtectedFiles({ cwd: join(outer, 'inner', 'deep') })
  assert.equal(realpathSync(nested.root), realpathSync(join(outer, 'inner')))
  assert.deepEqual(nested.files.map((file) => file.text), ['inner rules', 'inner local rules', 'deep rules'])

  const sibling = await collectProtectedFiles({ cwd: join(outer, 'other') })
  assert.equal(realpathSync(sibling.root), realpathSync(outer))
  assert.deepEqual(sibling.files.map((file) => file.text), ['outer rules', 'other rules'])
})

test('each collection reflects on-disk updates, deletions, and additions', async (t) => {
  const root = makeRepo(t)
  write(root, 'AGENTS.md', 'version one')

  const first = await collectProtectedFiles({ cwd: root })
  assert.equal(first.files.length, 1)
  assert.equal(first.files[0].text, 'version one')
  const originalDigest = first.files[0].digest
  assert.equal(originalDigest, sha256Hex('version one'))

  write(root, 'AGENTS.md', 'version two, longer')
  const second = await collectProtectedFiles({ cwd: root })
  assert.equal(second.files[0].text, 'version two, longer')
  assert.notEqual(second.files[0].digest, originalDigest)
  assert.equal(second.files[0].bytes, Buffer.byteLength('version two, longer', 'utf8'))

  rmSync(join(root, 'AGENTS.md'))
  const third = await collectProtectedFiles({ cwd: root })
  assert.deepEqual(third.files, [])
  assert.deepEqual(third.errors, [])

  write(root, 'src/AGENTS.local.md', 'added later')
  const fourth = await collectProtectedFiles({ cwd: join(root, 'src') })
  assert.deepEqual(fourth.files.map((file) => file.text), ['added later'])
})

test('keeps text byte-exact, hashes sha256, and strips only a leading BOM', async (t) => {
  const root = makeRepo(t)
  const text = '  规则：不要截断 🚀\n- trailing spaces   \n\n'
  write(root, 'AGENTS.md', text)
  write(root, 'src/AGENTS.md', '\uFEFF# BOM rules\n')

  const result = await collectProtectedFiles({ cwd: join(root, 'src') })
  assert.deepEqual(result.errors, [])
  const [rootFile, srcFile] = result.files

  assert.equal(rootFile.text, text)
  assert.equal(rootFile.digest, createHash('sha256').update(text, 'utf8').digest('hex'))
  assert.match(rootFile.digest, /^[0-9a-f]{64}$/)
  assert.equal(rootFile.bytes, Buffer.byteLength(text, 'utf8'))

  assert.equal(srcFile.text, '# BOM rules\n')
  assert.equal(srcFile.digest, sha256Hex('# BOM rules\n'))
})

test('CLAUDE.md is a per-level fallback, never an addition', async (t) => {
  const root = makeRepo(t)
  write(root, 'CLAUDE.md', 'claude root')
  write(root, 'AGENTS.local.md', 'root local')
  write(root, 'CLAUDE.local.md', 'claude local ignored')
  write(root, 'a/AGENTS.md', 'a agents')
  write(root, 'a/CLAUDE.md', 'a claude ignored')
  write(root, 'a/CLAUDE.local.md', 'a claude local')

  const result = await collectProtectedFiles({ cwd: join(root, 'a') })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(
    result.files.map((file) => `${file.dir}|${file.kind}|${file.fallback}`),
    ['.|claude|true', '.|agents-local|false', 'a|agents|false', 'a|claude-local|true'],
  )
  assert.deepEqual(
    result.files.map((file) => file.text),
    ['claude root', 'root local', 'a agents', 'a claude local'],
  )
})

test('explicit extras must exist and must stay inside the project root', async (t) => {
  const root = makeRepo(t)
  write(root, 'AGENTS.md', 'root rules')
  write(root, 'docs/ARCH.md', 'architecture notes')
  const outsideAbsolute = join(tmpdir(), `dsh-escape-${process.pid}-${Date.now()}.md`)

  const result = await collectProtectedFiles({
    cwd: root,
    extraFiles: ['../escape.md', outsideAbsolute, 'docs/MISSING.md', 'docs/ARCH.md', 'AGENTS.md'],
  })

  assert.deepEqual(result.files.map((file) => `${file.scope}|${file.dir}`), ['project|.', 'extra|docs'])
  assert.equal(result.files[1].text, 'architecture notes')
  // AGENTS.md was requested as an extra but is already reported as project scope.
  assert.equal(result.files.length, 2)

  assert.deepEqual(result.errors.map((error) => error.code), ['outside-root', 'outside-root', 'missing'])
  assert.equal(result.errors[2].path, 'docs/MISSING.md')

  // A symlink that resolves outside the root is an error, for extras and for
  // project rule files alike; the escape is simulated through the io adapter so
  // the check itself is exercised on every platform.
  const virtualRoot = join(tmpdir(), `dsh-virtual-link-${process.pid}-${Date.now()}`)
  const virtualFile = join(virtualRoot, 'AGENTS.md')
  const outsideTarget = join(tmpdir(), 'dsh-outside-secret.md')
  const linkIo = fakeIo({ [virtualFile]: 'linked to the outside' })
  linkIo.setRealPath(virtualFile, outsideTarget)

  const escaped = await collectProtectedFiles({ cwd: virtualRoot, projectRoot: virtualRoot, io: linkIo.io })
  assert.deepEqual(escaped.files, [])
  assert.equal(escaped.errors.length, 1)
  assert.equal(escaped.errors[0].code, 'symlink-escape')
  assert.equal(escaped.errors[0].path, virtualFile)
  assert.equal(escaped.errors[0].realPath, outsideTarget)
})

test('over-budget content is reported, never truncated', async (t) => {
  const root = makeRepo(t)
  const rootText = 'r'.repeat(200)
  const srcText = 's'.repeat(200)
  write(root, 'AGENTS.md', rootText)
  write(root, 'src/AGENTS.md', srcText)

  const result = await collectProtectedFiles({ cwd: join(root, 'src'), maxBytes: 300 })
  assert.equal(result.files.length, 2)

  assert.equal(result.files[0].text, rootText)
  assert.equal(result.files[0].text.length, 200)
  assert.equal(result.files[0].bytes, 200)
  assert.equal(result.files[0].overBudget, false)

  assert.equal(result.files[1].text, null)
  assert.equal(result.files[1].overBudget, true)
  assert.equal(result.files[1].bytes, 200)
  assert.equal(result.files[1].digest, sha256Hex(srcText))

  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].code, 'budget-exceeded')
  assert.match(result.errors[0].message, /not truncated/)

  // A file larger than the whole budget is never read, so no digest is claimed.
  const tight = await collectProtectedFiles({ cwd: root, maxBytes: 50 })
  assert.equal(tight.files.length, 1)
  assert.equal(tight.files[0].text, null)
  assert.equal(tight.files[0].digest, null)
  assert.equal(tight.files[0].bytes, 200)
  assert.equal(tight.errors[0].code, 'budget-exceeded')
})

test('concurrent sessions stay isolated and returned records are copies', async (t) => {
  const sessionA = makeRepo(t)
  const sessionB = makeRepo(t)
  write(sessionA, 'AGENTS.md', 'session a rules')
  write(sessionB, 'AGENTS.md', 'session b rules')

  const cache = new Map()
  const [a, b] = await Promise.all([
    collectProtectedFiles({ cwd: sessionA, cache }),
    collectProtectedFiles({ cwd: sessionB, cache }),
  ])

  assert.deepEqual(a.files.map((file) => file.text), ['session a rules'])
  assert.deepEqual(b.files.map((file) => file.text), ['session b rules'])
  assert.notEqual(a.files, b.files)

  a.files[0].text = 'tampered'
  a.files[0].digest = '0'.repeat(64)
  a.files.push({ path: 'injected' })

  const again = await collectProtectedFiles({ cwd: sessionA, cache })
  assert.deepEqual(again.files.map((file) => file.text), ['session a rules'])
  assert.equal(again.files[0].digest, sha256Hex('session a rules'))
  assert.equal(again.files.length, 1)
  assert.notEqual(again.files[0], a.files[0])
  assert.equal(Object.isFrozen(cache.values().next().value), true)
})

test('an unchanged file is stat-ed again but not re-read or re-hashed', async (t) => {
  const root = join(tmpdir(), `dsh-virtual-cache-${process.pid}-${Date.now()}`)
  const target = join(root, 'AGENTS.md')
  const io = fakeIo({ [target]: 'stable rules' })
  const cache = new Map()
  const options = { cwd: root, projectRoot: root, cache, io: io.io }

  const first = await collectProtectedFiles(options)
  assert.deepEqual(first.errors, [])
  assert.equal(first.files[0].text, 'stable rules')
  const readsAfterFirst = io.calls.read.length
  const statsAfterFirst = io.calls.stat.length

  const second = await collectProtectedFiles(options)
  assert.equal(io.calls.read.length, readsAfterFirst)
  assert.ok(io.calls.stat.length > statsAfterFirst)
  assert.equal(io.calls.stat.includes(target), true)
  assert.equal(second.files[0].digest, first.files[0].digest)
  assert.equal(second.files[0].text, 'stable rules')
  assert.equal(cache.size, 1)

  io.set(target, 'changed rules!')
  const third = await collectProtectedFiles(options)
  assert.equal(io.calls.read.length, readsAfterFirst + 1)
  assert.equal(third.files[0].text, 'changed rules!')
  assert.notEqual(third.files[0].digest, first.files[0].digest)

  io.remove(target)
  const fourth = await collectProtectedFiles(options)
  assert.deepEqual(fourth.files, [])
  assert.deepEqual(fourth.errors, [])
})

test('permission and IO failures are preserved instead of silently skipped', async (t) => {
  const root = join(tmpdir(), `dsh-virtual-denied-${process.pid}-${Date.now()}`)
  const target = join(root, 'AGENTS.md')

  const statDenied = fakeIo({ [target]: 'secret' })
  statDenied.fail(`stat:${target}`, Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
  const denied = await collectProtectedFiles({ cwd: root, projectRoot: root, io: statDenied.io })
  assert.deepEqual(denied.files, [])
  assert.equal(denied.errors.length, 1)
  assert.equal(denied.errors[0].code, 'io-error')
  assert.equal(denied.errors[0].errno, 'EACCES')
  assert.match(denied.errors[0].message, /permission denied/)

  const readBroken = fakeIo({ [target]: 'secret' })
  readBroken.fail(`read:${target}`, Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }))
  const broken = await collectProtectedFiles({
    cwd: root,
    projectRoot: root,
    io: readBroken.io,
    cache: new Map(),
  })
  assert.deepEqual(broken.files, [])
  assert.equal(broken.errors.length, 1)
  assert.equal(broken.errors[0].code, 'io-error')
  assert.equal(broken.errors[0].errno, 'EIO')
})

test('the content cache is bounded to 64 paths', async (t) => {
  const root = join(tmpdir(), `dsh-virtual-many-${process.pid}-${Date.now()}`)
  const files = {}
  const extras = []
  for (let index = 0; index < 80; index += 1) {
    const path = join(root, `f${index}.md`)
    files[path] = `file ${index}`
    extras.push(`f${index}.md`)
  }

  const io = fakeIo(files)
  const cache = new Map()
  const result = await collectProtectedFiles({
    cwd: root,
    projectRoot: root,
    extraFiles: extras,
    io: io.io,
    cache,
  })

  assert.equal(result.files.length, 80)
  assert.deepEqual(result.errors, [])
  assert.equal(cache.size, 64)
})

test('the default budget is 256 KiB and unusable options fail loudly', async (t) => {
  assert.equal(DEFAULT_MAX_BYTES, 262144)
  const root = makeRepo(t)
  write(root, 'AGENTS.md', 'x')

  await assert.rejects(() => collectProtectedFiles({}), TypeError)
  await assert.rejects(() => collectProtectedFiles({ cwd: root, maxBytes: 0 }), TypeError)
  await assert.rejects(() => collectProtectedFiles({ cwd: root, maxBytes: 1.5 }), TypeError)
  await assert.rejects(
    () => collectProtectedFiles({ cwd: root, io: { stat: async () => undefined } }),
    /readFile/,
  )

  const unwritable = fakeIo({})
  unwritable.fail(`stat:${root}`, Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }))
  const refused = await collectProtectedFiles({
    cwd: root,
    projectRoot: root,
    io: unwritable.io,
    extraFiles: [],
  })
  assert.equal(refused.files.length, 0)
})

test('findProjectRoot falls back to cwd when no marker exists', async () => {
  const found = await findProjectRoot('/virtual/no-marker/child', { stat: async () => undefined })
  assert.equal(found, resolve('/virtual/no-marker/child'))
})

test('the host adapter reads at most the requested bound, plus one byte', async (t) => {
  const root = makeRepo(t)
  const content = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const file = write(root, 'AGENTS.md', content)
  const adapter = nodeFileSystemAdapter()

  assert.equal(adapter.local, true)
  const bounded = await adapter.readFile(file, { maxBytes: 10 })
  assert.equal(bounded.byteLength, 11)
  assert.equal(bounded.subarray(0, 10).toString('utf8'), 'abcdefghij')
  assert.equal((await adapter.readFile(file, { maxBytes: 1000 })).byteLength, content.length)
  assert.equal((await adapter.readFile(file)).byteLength, content.length)

  // A raised budget is honoured: 300 KB fits a 1 MB collection and is injected
  // byte-exact, while the default 256 KB budget reports it without text.
  const bigText = 'q'.repeat(300000)
  write(root, 'docs/BIG.md', bigText)
  const roomy = await collectProtectedFiles({ cwd: root, extraFiles: ['docs/BIG.md'], maxBytes: 1024 * 1024 })
  const roomyEntry = roomy.files.find((entry) => entry.kind === 'extra')
  assert.deepEqual(roomy.errors, [])
  assert.equal(roomyEntry.text.length, bigText.length)
  assert.equal(roomyEntry.text, bigText)
  assert.equal(roomyEntry.bytes, 300000)
  assert.equal(roomyEntry.digest, sha256Hex(bigText))

  const tight = await collectProtectedFiles({ cwd: root, extraFiles: ['docs/BIG.md'] })
  const tightEntry = tight.files.find((entry) => entry.kind === 'extra')
  assert.equal(tightEntry.text, null)
  assert.equal(tightEntry.bytes, 300000)
  assert.equal(tight.errors[0].code, 'budget-exceeded')

  // Beyond the 4 MB memory bound the configuration itself is rejected.
  await assert.rejects(
    () => collectProtectedFiles({ cwd: root, maxBytes: 10000000 }),
    /memory bound/,
  )
})

test('a lying or stale stat cannot make the collector read past the budget', async (t) => {
  const root = join(tmpdir(), `dsh-virtual-grow-${process.pid}-${Date.now()}`)
  const target = join(root, 'AGENTS.md')
  const payload = 'z'.repeat(5000)
  const hints = []
  const io = {
    async stat(path) {
      return path === target ? { size: 10, mtimeMs: 7, isFile: true } : undefined
    },
    async read(path, options) {
      hints.push(options)
      return payload
    },
    async realpath(path) {
      return path
    },
  }

  const result = await collectProtectedFiles({ cwd: root, projectRoot: root, io, maxBytes: 64 })
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].text, null)
  assert.equal(result.files[0].overBudget, true)
  assert.equal(result.files[0].bytes, 5000)
  assert.equal(result.files[0].digest, null)
  assert.equal(result.errors[0].code, 'budget-exceeded')
  // The read was bounded by the remaining budget, never by the file size.
  assert.equal(hints.length, 1)
  assert.equal(hints[0].maxBytes, 64)
})

test('a cache hit still respects the remaining budget and never re-reads', async (t) => {
  const root = join(tmpdir(), `dsh-virtual-hit-${process.pid}-${Date.now()}`)
  const target = join(root, 'AGENTS.md')
  const io = fakeIo({ [target]: 'bounded rules' })
  const cache = new Map()

  const first = await collectProtectedFiles({ cwd: root, projectRoot: root, io: io.io, cache })
  assert.equal(first.files[0].text, 'bounded rules')
  const reads = io.calls.read.length
  const digest = sha256Hex('bounded rules')

  // Shrinking the budget re-stats and rejects before any read: the cached record
  // is metadata only now, and no content is served from it.
  const second = await collectProtectedFiles({ cwd: root, projectRoot: root, io: io.io, cache, maxBytes: 4 })
  assert.equal(io.calls.read.length, reads)
  assert.equal(second.files[0].text, null)
  assert.equal(second.files[0].overBudget, true)
  assert.equal(second.errors[0].code, 'budget-exceeded')

  // A stale stat that under-reports the size must not let a cache hit bypass the
  // bound either: the cached bytes are still checked against the remaining budget.
  const staleIo = fakeIo({ [target]: 'bounded rules' })
  staleIo.io.stat = async (path) => (path === target ? { size: 5, mtimeMs: 1, isFile: true } : undefined)
  const seeded = new Map([[target, Object.freeze({ signature: '5:1', digest, bytes: 13, text: 'bounded rules' })]])
  const third = await collectProtectedFiles({
    cwd: root,
    projectRoot: root,
    io: staleIo.io,
    cache: seeded,
    maxBytes: 8,
  })
  assert.equal(staleIo.calls.read.length, 0)
  assert.equal(third.files[0].text, null)
  assert.equal(third.files[0].overBudget, true)
  assert.equal(third.files[0].bytes, 13)
  assert.equal(third.files[0].digest, digest)
  assert.equal(third.errors[0].code, 'budget-exceeded')
})

test('an adapter without realpath reports that containment is unverified', async (t) => {
  const root = join(tmpdir(), `dsh-virtual-noreal-${process.pid}-${Date.now()}`)
  const target = join(root, 'AGENTS.md')
  const io = {
    async stat(path) {
      return path === target ? { size: 3, mtimeMs: 1, isFile: true } : undefined
    },
    async read() {
      return 'abc'
    },
  }

  const result = await collectProtectedFiles({ cwd: root, projectRoot: root, io })
  assert.equal(result.files.length, 1)
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].code, 'realpath-unavailable')
})

test('collector closures isolate adapter and cache per provider', async (t) => {
  const root = join(tmpdir(), `dsh-virtual-collector-${process.pid}-${Date.now()}`)
  const target = join(root, 'AGENTS.md')
  const remote = fakeIo({ [target]: 'remote rules' })
  const local = fakeIo({ [target]: 'local rules' })

  const remoteCollector = createProtectedFileCollector({ cwd: root, projectRoot: root, io: remote.io })
  const localCollector = createProtectedFileCollector({ cwd: root, projectRoot: root, io: local.io })

  assert.deepEqual(remoteCollector.adapter, { kind: 'custom', local: null })
  assert.notEqual(remoteCollector.cache, localCollector.cache)

  const [fromRemote, fromLocal] = await Promise.all([remoteCollector.collect(), localCollector.collect()])
  assert.equal(fromRemote.files[0].text, 'remote rules')
  assert.equal(fromLocal.files[0].text, 'local rules')
  assert.equal(remote.calls.read.length, 1)
  assert.equal(local.calls.read.length, 1)

  const reads = remote.calls.read.length
  const again = await remoteCollector.collect({ cwd: root })
  assert.equal(remote.calls.read.length, reads)
  assert.equal(again.files[0].text, 'remote rules')

  await assert.rejects(() => remoteCollector.collect({ io: local.io }), /cannot override io/)
  await assert.rejects(() => remoteCollector.collect({ cache: new Map() }), /cannot override cache/)
})

test('requireAdapter refuses to silently read the local disk', async (t) => {
  const root = makeRepo(t)
  write(root, 'AGENTS.md', 'x')
  await assert.rejects(() => collectProtectedFiles({ cwd: root, requireAdapter: true }), /requireAdapter/)
  const withAdapter = await collectProtectedFiles({ cwd: root, requireAdapter: true, io: nodeFileSystemAdapter() })
  assert.equal(withAdapter.files[0].text, 'x')
})
