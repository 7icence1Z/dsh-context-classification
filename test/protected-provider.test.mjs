import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { createHostRuleCollector } from '../src/protected-provider.js'

function provider() {
  const cwd = resolve('virtual-protected-project')
  const rules = join(cwd, 'AGENTS.md')
  const files = new Map([[join(cwd, '.git'), ''], [rules, 'Literal {{rule}}.\n']])
  let revision = 1
  const calls = { read: 0, limits: [] }
  const fs = {
    async resolve(path, options) {
      assert.equal(typeof options.cwd, 'string', 'provider resolve needs an explicit directory')
      return { targetKey: path, displayPath: path }
    },
    processPath(target) { return target.displayPath },
    async stat(target) {
      const p = target.displayPath
      if (p === cwd) return { type: 'directory', version: 'directory' }
      if (!files.has(p)) return undefined
      return { type: 'file', size: Buffer.byteLength(files.get(p)), version: String(revision) }
    },
    async readBytes(target, signal, maxBytes) {
      signal?.throwIfAborted()
      calls.read++; calls.limits.push(maxBytes)
      return Buffer.from(files.get(target.displayPath)).subarray(0, maxBytes)
    },
  }
  return { cwd, rules, fs, files, calls, changed() { revision++ } }
}

test('protected provider: reads through DSH fs and reuses unchanged versions', async () => {
  const world = provider(), collect = createHostRuleCollector(world.fs)
  const first = await collect({ cwd: world.cwd })
  assert.deepEqual(first.errors, [])
  assert.equal(first.files[0].text, 'Literal {{rule}}.\n')
  await collect({ cwd: world.cwd })
  assert.equal(world.calls.read, 1)
  world.files.set(world.rules, 'Changed rule.\n'); world.changed()
  const next = await collect({ cwd: world.cwd })
  assert.equal(next.files[0].text, 'Changed rule.\n')
  assert.equal(world.calls.read, 2)
  assert.equal(world.calls.limits[0], 262145)
})

test('protected provider: rejects oversize and provider permission errors without a host fallback', async () => {
  const world = provider(), collect = createHostRuleCollector(world.fs)
  world.files.set(world.rules, 'x'.repeat(2000))
  const oversized = await collect({ cwd: world.cwd, maxBytes: 1024 })
  assert.equal(oversized.files[0].text, null)
  assert.equal(oversized.errors[0].code, 'budget-exceeded')
  assert.equal(world.calls.read, 0)
  world.fs.stat = async () => { throw Object.assign(new Error('Denied by provider'), { code: 'EACCES' }) }
  const denied = await collect({ cwd: world.cwd })
  assert.ok(denied.errors.some(error => /Denied/.test(error.message)))
})

test('protected provider: canonical paths prevent a provider symlink escape', async () => {
  const world = provider()
  world.fs.processPath = target => target.displayPath === world.rules ? resolve('outside-protected', 'AGENTS.md') : target.displayPath
  const result = await createHostRuleCollector(world.fs)({ cwd: world.cwd })
  assert.ok(result.errors.some(error => error.code === 'symlink-escape'))
  assert.equal(world.calls.read, 0)
})
