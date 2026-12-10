/** Protected rules use the agent's filesystem provider, never a host-path fallback. */
import { dirname, isAbsolute, resolve } from 'node:path'
import { createProtectedFileCollector } from './protected-files.js'

export function createHostRuleCollector(fileSystem) {
  for (const method of ['resolve', 'processPath', 'stat', 'readBytes']) {
    if (typeof fileSystem?.[method] !== 'function') throw new TypeError(`Protected rules require fs.${method}()`)
  }
  function missing(path) { return Object.assign(new Error(`Rule path does not exist: ${path}`), { code: 'ENOENT' }) }
  async function target(path, signal) {
    signal?.throwIfAborted()
    try { return await fileSystem.resolve(path, { cwd: dirname(path), signal }) }
    catch (error) { if (error?.code === 'FS_NOT_FOUND') throw missing(path); throw error }
  }
  const versions = new Map()
  let revision = 0
  function fileRevision(path, version) {
    if (version === undefined || version === null) return 0
    const key = JSON.stringify(version)
    let record = versions.get(path)
    if (!record || record.key !== key) record = { key, revision: ++revision }
    versions.delete(path)
    versions.set(path, record)
    while (versions.size > 128) versions.delete(versions.keys().next().value)
    return record.revision
  }
  const adapter = {
    kind: 'dsh-fs', local: false,
    async stat(path, { signal } = {}) {
      const ref = await target(path, signal)
      const info = await fileSystem.stat(ref, signal)
      if (!info) return undefined
      return { size: info.size, mtimeMs: fileRevision(path, info.version),
        isFile: () => info.type === 'file', isDirectory: () => info.type === 'directory',
      }
    },
    async realpath(path, { signal } = {}) {
      const ref = await target(path, signal)
      if (!await fileSystem.stat(ref, signal)) return undefined
      const canonical = fileSystem.processPath(ref)
      if (typeof canonical !== 'string' || !isAbsolute(canonical)) {
        throw new Error('Protected rules require execution-world paths compatible with this host path API.')
      }
      return resolve(canonical)
    },
    async readFile(path, { maxBytes, signal } = {}) {
      const ref = await target(path, signal)
      if (!await fileSystem.stat(ref, signal)) throw missing(path)
      return fileSystem.readBytes(ref, signal, maxBytes + 1)
    },
    async access(path) {
      const ref = await target(path)
      if (!await fileSystem.stat(ref)) throw missing(path)
    },
  }
  const collector = createProtectedFileCollector({ io: adapter, requireAdapter: true })
  return options => collector.collect(options)
}
