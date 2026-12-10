// Temporary test loader: executes the VERBATIM official ESM bundles shipped in
// the installed app.asar through vm.SourceTextModule. The only addition is an
// `export { <X> }` line appended in memory so an internal (non-exported) class
// such as RuntimeContextProjection can be exercised by the integration test.
// No installed file is modified; nothing here is production code.
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire, isBuiltin } = require('node:module')

// Locate the package scope that holds the official @deepseek-ai/* bundles.
// Nothing about a particular machine is assumed here: the installation under
// test is named by the environment of the run.
//   DSH_TEST_INSTALL_DIR  install root, app.asar dir, or the dsh package dir
//   DSH_INSTALL_DIR       package dir exported by the running harness
// The value may also be the @deepseek-ai scope dir itself. When neither variable
// is set (plain `node --test`), the integration suite skips instead of guessing.
const SCOPE = '@deepseek-ai'
const ENV_KEYS = ['DSH_TEST_INSTALL_DIR', 'DSH_INSTALL_DIR']

function isPackageScope(dir) {
  try {
    const entries = fs.readdirSync(dir)
    return entries.includes('cordis') && entries.includes('dsh')
  } catch {
    return false
  }
}

function scopeCandidates(seed) {
  const dirs = [seed]
  let cursor = seed
  for (let depth = 0; depth < 8; depth += 1) {
    dirs.push(path.join(cursor, SCOPE))
    dirs.push(path.join(cursor, 'node_modules', SCOPE))
    dirs.push(path.join(cursor, 'resources', 'app.asar', 'dsh', 'node_modules', SCOPE))
    dirs.push(path.join(cursor, 'app.asar', 'dsh', 'node_modules', SCOPE))
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return dirs
}

function resolveAsarRoot() {
  for (const key of ENV_KEYS) {
    const raw = process.env[key]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    for (const dir of scopeCandidates(path.resolve(raw))) {
      if (isPackageScope(dir)) return dir.endsWith(path.sep) ? dir : dir + path.sep
    }
  }
  return null
}

const ASAR = resolveAsarRoot()
const pkgJsonCache = new Map()
const modules = new Map() // identifier -> Module
const edges = new Map() // identifier -> [dependency identifiers]

function packageOf(name) {
  const dir = path.join(ASAR, name)
  if (!pkgJsonCache.has(dir)) pkgJsonCache.set(dir, JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')))
  return pkgJsonCache.get(dir)
}

function fileOf(spec) {
  const rest = spec.slice('@deepseek-ai/'.length)
  const slash = rest.indexOf('/')
  const name = slash === -1 ? rest : rest.slice(0, slash)
  const sub = slash === -1 ? '' : rest.slice(slash + 1)
  const dir = path.join(ASAR, name)
  const pkg = packageOf(name)
  const exports = pkg.exports ?? {}
  const key = sub ? './' + sub : '.'
  const pick = value => (typeof value === 'string' ? value : (value.default ?? value.import ?? value.require))
  if (exports[key]) {
    const target = pick(exports[key])
    if (typeof target === 'string') {
      const file = path.join(dir, target)
      if (fs.existsSync(file)) return file
    }
  }
  for (const [pattern, value] of Object.entries(exports)) {
    if (!pattern.includes('*')) continue
    const [before, after] = pattern.split('*')
    if (!key.startsWith(before) || !key.endsWith(after)) continue
    const middle = key.slice(before.length, key.length - after.length)
    const target = pick(value)
    if (typeof target !== 'string') continue
    const file = path.join(dir, target.replace('*', middle))
    if (fs.existsSync(file)) return file
  }
  for (const candidate of ['lib/index.js', 'lib/index.mjs', 'index.js']) {
    const file = path.join(dir, candidate)
    if (fs.existsSync(file)) return file
  }
  throw new Error(`cannot locate official package ${spec}`)
}

function syntheticCjs(specifier, fromFile) {
  const req = createRequire(fromFile)
  const value = req(specifier)
  const names = new Set(Object.keys(value ?? {}))
  names.add('default')
  const mod = new vm.SyntheticModule([...names], function () {
    for (const name of names) this.setExport(name, name === 'default' ? (value.default ?? value) : value[name])
  }, { identifier: `cjs:${specifier}` })
  modules.set(mod.identifier, mod)
  return mod
}

function sourceModule(spec, exportLine) {
  const identifier = `official:${spec}${exportLine ? '|' + exportLine : ''}`
  const existing = modules.get(identifier)
  if (existing) return existing
  const file = fileOf(spec)
  let source = fs.readFileSync(file, 'utf8')
  if (exportLine) source += `\n${exportLine}\n`
  const url = 'file:///' + file.replaceAll('\\', '/')
  const mod = new vm.SourceTextModule(source, {
    identifier,
    initializeImportMeta(meta) {
      meta.url = url
      meta.filename = file
      meta.dirname = path.dirname(file)
      const req = createRequire(file)
      meta.resolve = specifier => req.resolve(specifier)
    },
  })
  modules.set(identifier, mod)
  edges.set(identifier, [])
  mod.__file = file
  return mod
}

function resolve(specifier, referencing) {
  let dep
  if (isBuiltin(specifier)) dep = syntheticCjs(specifier, __filename)
  else if (specifier.startsWith('@deepseek-ai/')) dep = sourceModule(specifier)
  else dep = syntheticCjs(specifier, referencing.__file ?? __filename)
  const list = edges.get(referencing.identifier)
  if (list && !list.includes(dep.identifier)) list.push(dep.identifier)
  return dep
}

async function linkGraph(root) {
  const pending = [root]
  while (pending.length > 0) {
    const mod = pending.pop()
    if (mod.status !== 'unlinked') continue
    await mod.link((specifier, referencing) => {
      const dep = resolve(specifier, referencing)
      pending.push(dep)
      return dep
    })
  }
}

async function evaluate(spec, exportLine) {
  const root = sourceModule(spec, exportLine)
  await linkGraph(root)
  const visited = new Set()
  const evalOrder = []
  const visit = id => {
    if (visited.has(id)) return
    visited.add(id)
    for (const dep of edges.get(id) ?? []) visit(dep)
    evalOrder.push(id)
  }
  visit(root.identifier)
  for (const id of evalOrder) {
    const mod = modules.get(id)
    if (mod.status === 'linked') await mod.evaluate()
  }
  return root.namespace
}

module.exports = { evaluate, sourceModule, linkGraph, ASAR, fileOf }
