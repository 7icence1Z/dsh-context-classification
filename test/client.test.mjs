import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'

/**
 * The client half runs in a browser, so this test reproduces the only things it
 * touches: `window.__ModuleLoader__`, the module table, and the document. The
 * point is to catch a broken contract — wrong export name, wrong factory key,
 * wrong slot, a component that renders when it should not — without a browser.
 */
const require_ = createRequire(import.meta.url)

let cached = null

function loadClient() {
  if (cached !== null) return cached
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: value => ({ current: value ?? null }),
    useEffect: () => undefined,
    Fragment: 'fragment',
  }
  const ReactDOM = { createPortal: element => element }
  let loaded = null
  globalThis.window = {
    __ModuleLoader__: {
      load(module) {
        loaded = module
      },
    },
  }
  require_(require_.resolve('../client.js'))
  cached = {
    module: loaded,
    exports: loaded.factory(specifier => {
      if (specifier === 'react') return React
      if (specifier === 'react-dom') return ReactDOM
      throw new Error(`unexpected require: ${specifier}`)
    }),
    React,
  }
  return cached
}

/** Run `apply` against a stub context and hand back what was registered. */
function applyClient() {
  const registrations = []
  let injected = []
  const slots = {
    register(spec, component) {
      registrations.push({ spec, component })
      return spec
    },
    inject(slot, generator) {
      injected.push(slot)
      generator().next()
    },
  }
  const ctx = { slots, get: () => undefined, effect: fn => fn(), locale: { register: () => undefined, bind: () => key => key } }
  loadClient().exports.apply(ctx)
  return { injected, registrations }
}

test('client: the module registers a factory under the package name', () => {
  const { module, exports } = loadClient()
  assert.equal(module.id, 'dsh-context-classification', 'the loader keys factories by package name')
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots', 'remote', 'locale'], 'settings use the dedicated Remote namespace without commands or sessions')
})

test('client: apply registers the composer pill and the settings page', () => {
  const { injected, registrations } = applyClient()

  assert.deepEqual(injected, ['conversation.composer.dock', 'settings.section', 'settings.section.icon'])
  assert.equal(registrations.length, 3)

  const dock = registrations[0].spec
  assert.equal(dock.name, 'conversation.composer.dock')
  assert.equal(dock.id, 'context-classification.cards')
  assert.equal(dock.order, 2, 'after the activity (0) and usage (1) pills')
  // sessionId is a dock standardProp; the entry declares no extra inject face.

  const section = registrations[1].spec
  assert.equal(section.name, 'settings.section')
  assert.equal(section.id, 'dsh-context-classification')
  assert.equal(section.order, 30, 'after the shipped sections and other third-party pages')
  assert.match(section.label(), /Context|上下文管理/)
  assert.equal(typeof registrations[1].component, 'function')
})

test('client: the dock renders nothing without a session, and a pill with one', () => {
  const Dock = applyClient().registrations[0].component

  assert.equal(Dock({}), null, 'a dock rendered without a session id must be invisible')

  const tree = Dock({ sessionId: 'session-1' })
  assert.equal(tree.type, 'div')
  const pill = tree.children[0]
  assert.equal(typeof pill.type, 'function', 'the pill is its own component')

  const button = pill.type(pill.props)
  assert.equal(button.type, 'button')
  assert.match(button.props.title, /Context|上下文/)
  assert.equal(button.props['aria-haspopup'], 'dialog')
  assert.equal(button.children[1].children[0], 'context', 'before the first read it advertises itself, not a number')
  assert.equal(tree.children.length, 1, 'nothing renders until the panel is opened')
})

/* ──────────────────────────────────────────────────────────────────────────
 * Settings page, mounted for real.
 *
 * The loader above stubs `useState` to a no-op, which proves the slot
 * contract but cannot show what a person sees after a keystroke. These tests
 * run client.js in a `vm` context with a small hooks-aware renderer, capture
 * the settings page from `apply(ctx)`, and drive the real PolicyRow / Select
 * components. No production export exists for tests.
 * ────────────────────────────────────────────────────────────────────────── */

function sameDeps(left, right) {
  if (left === right) return true
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  return left.length === right.length && left.every((entry, index) => Object.is(entry, right[index]))
}

function createHookRenderer() {
  const instances = new Map()
  let currentInstance = null
  let rootElement = null
  let tree = null
  let dirty = false
  let queuedEffects = []

  function createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  }

  const React = { Fragment: Symbol('fragment'), createElement }

  function useState(initial) {
    const instance = currentInstance
    const index = instance.index++
    let slot = instance.hooks[index]
    if (!slot) {
      slot = instance.hooks[index] = {
        kind: 'state',
        value: typeof initial === 'function' ? initial() : initial,
      }
    }
    const state = slot
    return [state.value, function setState(next) {
      const value = typeof next === 'function' ? next(state.value) : next
      if (!Object.is(value, state.value)) {
        state.value = value
        dirty = true
      }
    }]
  }

  function useRef(initial) {
    const instance = currentInstance
    const index = instance.index++
    let slot = instance.hooks[index]
    if (!slot) slot = instance.hooks[index] = { kind: 'ref', value: { current: initial ?? null } }
    return slot.value
  }

  function memoValue(deps, compute) {
    const instance = currentInstance
    const index = instance.index++
    const slot = instance.hooks[index]
    if (!slot || deps === undefined || !sameDeps(slot.deps, deps)) {
      instance.hooks[index] = {
        kind: 'memo',
        deps: deps === undefined ? undefined : deps.slice(),
        value: compute(),
      }
    }
    return instance.hooks[index].value
  }

  function useCallback(callback, deps) {
    return memoValue(deps, () => callback)
  }

  function useMemo(compute, deps) {
    return memoValue(deps, compute)
  }

  function useEffect(run, deps) {
    const instance = currentInstance
    const index = instance.index++
    const slot = instance.hooks[index]
    const nextDeps = deps === undefined ? undefined : deps.slice()
    if (!slot) {
      instance.hooks[index] = { kind: 'effect', deps: nextDeps, run, cleanup: null, queued: true }
      queuedEffects.push({ instance, index })
      return
    }
    if (deps === undefined || slot.deps === undefined || !sameDeps(slot.deps, nextDeps)) {
      slot.deps = nextDeps
      slot.run = run
      slot.queued = true
      queuedEffects.push({ instance, index })
    }
  }

  function renderNode(element, key) {
    if (element === null || element === undefined || typeof element === 'boolean') return null
    if (typeof element === 'string' || typeof element === 'number') {
      return { type: '#text', props: {}, children: [], text: String(element) }
    }
    if (Array.isArray(element)) {
      const rendered = []
      element.forEach((child, index) => {
        const output = renderNode(child, key + '[' + index + ']')
        if (Array.isArray(output)) rendered.push(...output.filter(Boolean))
        else if (output) rendered.push(output)
      })
      return rendered
    }
    if (typeof element.type === 'function') {
      const instanceKey = key + '/' + (element.type.name || 'component')
      let instance = instances.get(instanceKey)
      if (!instance) {
        instance = { hooks: [], index: 0 }
        instances.set(instanceKey, instance)
      }
      instance.index = 0
      const previousInstance = currentInstance
      currentInstance = instance
      let output
      try {
        const props = { ...element.props }
        if (element.children.length === 1) props.children = element.children[0]
        else if (element.children.length > 1) props.children = element.children
        output = element.type(props)
      } finally {
        currentInstance = previousInstance
      }
      return renderNode(output, instanceKey)
    }
    if (element.type === React.Fragment) {
      return renderNode(element.children, key + '/fragment')
    }
    const node = { type: element.type, props: element.props, children: [], text: null }
    element.children.forEach((child, index) => {
      const output = renderNode(child, key + ':' + index)
      if (Array.isArray(output)) node.children.push(...output.filter(Boolean))
      else if (output) node.children.push(output)
    })
    return node
  }

  function commitEffects() {
    const queued = queuedEffects
    queuedEffects = []
    for (const entry of queued) {
      const slot = entry.instance.hooks[entry.index]
      if (!slot || slot.kind !== 'effect' || slot.queued !== true) continue
      slot.queued = false
      if (typeof slot.cleanup === 'function') slot.cleanup()
      const cleanup = slot.run()
      slot.cleanup = typeof cleanup === 'function' ? cleanup : null
    }
  }

  function flush() {
    for (let pass = 0; pass < 100; pass += 1) {
      dirty = false
      queuedEffects = []
      tree = renderNode(rootElement, 'root')
      commitEffects()
      if (!dirty) return tree
    }
    throw new Error('hook renderer did not settle')
  }

  function mount(element) {
    rootElement = element
    instances.clear()
    flush()
  }

  React.useState = useState
  React.useRef = useRef
  React.useCallback = useCallback
  React.useMemo = useMemo
  React.useEffect = useEffect

  function render(element) { rootElement = element; dirty = true; return flush() }
  function unmount() {
    for (const instance of instances.values()) {
      for (const slot of instance.hooks) if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') slot.cleanup()
    }
    instances.clear()
    rootElement = null
    tree = null
  }
  return { React, mount, render, unmount, flush, get tree() { return tree } }
}

function visit(node, callback) {
  if (!node) return
  if (Array.isArray(node)) {
    node.forEach(child => visit(child, callback))
    return
  }
  callback(node)
  ;(node.children || []).forEach(child => visit(child, callback))
}

function classNameOf(node) {
  return node && node.props && typeof node.props.className === 'string' ? node.props.className : ''
}

function hasClass(node, name) {
  return classNameOf(node).split(/\s+/).includes(name)
}

function textContent(node) {
  if (!node) return ''
  if (node.type === '#text') return node.text
  return (node.children || []).map(textContent).join('')
}

function findInput(settings, key) {
  let found = null
  visit(settings.tree, node => {
    if (!found && node.type === 'input' && node.props && node.props.name === key) found = node
  })
  return found
}

function inputValue(settings, key) {
  const input = findInput(settings, key)
  return input ? input.props.value : undefined
}

function settingsRow(settings, key) {
  let row = null
  visit(settings.tree, node => {
    if (row || !hasClass(node, 'cc-row')) return
    let matched = false
    visit(node, inner => {
      if (inner.type === 'input' && inner.props && inner.props.name === key) matched = true
      if (inner.props && inner.props.id === 'cc-note-' + key) matched = true
    })
    if (matched) row = node
  })
  return row
}

function fromClass(node, name) {
  let found = null
  visit(node, entry => {
    if (!found && hasClass(entry, name)) found = entry
  })
  return found
}

function rowError(settings, key) {
  const row = settingsRow(settings, key)
  const error = row ? fromClass(row, 'cc-row-error') : null
  return error ? textContent(error) : ''
}

function rowStatus(settings, key) {
  const row = settingsRow(settings, key)
  const status = row ? fromClass(row, 'cc-draft-status') : null
  return status ? textContent(status) : ''
}

function rowButtons(settings, key) {
  const row = settingsRow(settings, key)
  assert.ok(row, 'settings row ' + key + ' renders')
  const actions = fromClass(row, 'cc-actions')
  return actions ? actions.children.filter(child => child.type === 'button') : []
}

function rowHasCustomizedChip(settings, key) {
  const row = settingsRow(settings, key)
  return Boolean(row) && Boolean(fromClass(row, 'cc-chip'))
}

function rowText(settings, key) {
  const row = settingsRow(settings, key)
  return row ? textContent(row) : ''
}

function typeDraft(settings, key, text) {
  const input = findInput(settings, key)
  assert.ok(input, 'settings input ' + key + ' renders')
  input.props.onChange({ target: { value: text } })
  settings.flush()
}

function pressEnter(settings, key) {
  const input = findInput(settings, key)
  assert.ok(input, 'settings input ' + key + ' renders')
  let prevented = 0
  input.props.onKeyDown({
    key: 'Enter',
    nativeEvent: { isComposing: false },
    preventDefault() { prevented += 1 },
  })
  settings.flush()
  return prevented
}

function clickNode(settings, node) {
  assert.ok(node, 'the node to click exists')
  node.props.onClick({})
  settings.flush()
}

async function settle(settings, predicate, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    settings.flush()
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  settings.flush()
  if (!predicate()) throw new Error('timed out waiting for ' + label)
}

function loadClientInVm(React, primitives = null, extras = {}) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let moduleRecord = null
  const stored = new Map()
  const sandbox = {
    window: { __ModuleLoader__: { load(record) { moduleRecord = record } } },
    React,
    primitives,
    navigator: { language: 'en-US' },
    localStorage: {
      getItem(key) { return stored.has(key) ? stored.get(key) : null },
      setItem(key, value) { stored.set(key, String(value)) },
      removeItem(key) { stored.delete(key) },
    },
    console,
  }
  Object.assign(sandbox, extras.globals || {})
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(moduleRecord, 'client.js called window.__ModuleLoader__.load')
  const exports = moduleRecord.factory(name => {
    if (name === 'react') return React
    if (name === 'react-dom') return null
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    if (name === '@deepseek-ai/dsh-client-ui-conversation' && extras.conversation) return extras.conversation
    throw new Error('unexpected requirement: ' + name)
  })
  assert.equal(typeof exports.apply, 'function')
  return { exports, sandbox }
}

// The real Host answers `/cc --json` with two views of the same policy:
// `values` under the dotted keys this page edits, and `policy` as the live
// config object whose fields use internal names (`maxCardsPerPass`). The
// harness echoes that shape, so a client reading the wrong view is caught.
const INTERNAL_POLICY_NAMES = Object.freeze({
  'protected.enabled': 'protectedContextEnabled',
  'protected.maxBytes': 'protectedMaxBytes',
  'protected.files': 'protectedFiles',
  'cards.adaptive': 'adaptiveCards',
  'cards.budgetShare': 'cardBudgetShare',
  'cards.maxPerStep': 'maxCardsPerPass',
  'cards.maxPerSession': 'maxCardsPerSession',
  'cards.maxChars': 'headChars',
  'cards.thresholdChars': 'thresholdChars',
  'lanes.budgetShare': 'l3BudgetShare',
  'lanes.keepRecent': 'keepRecentResults',
  'lanes.protectedTools': 'protectedTools',
  'lanes.cacheAware': 'cacheAware',
  'lanes.cacheFactor': 'cacheFactor',
  'l1.anchors': 'l1Anchors',
  'l1.anchorMaxIds': 'l1AnchorMaxIds',
  'subagents.allowCards': 'allowSubagentCards',
  'subagents.allowRecall': 'allowSubagentRecall',
  'sharing.scope': 'sharingScope',
  'recall.budgetChars': 'recallBudgetChars',
})

function livePolicyFrom(values) {
  const live = {}
  for (const [dotted, value] of Object.entries(values)) {
    const internal = INTERNAL_POLICY_NAMES[dotted]
    if (internal) live[internal] = value
  }
  return live
}

function mountSettingsPage(options = {}) {
  const policy = { ...(options.policy || {}) }
  const defaults = { ...(options.defaults || {}) }
  let explicit = [...(options.explicit || [])]
  const writes = []
  let rejectWrites = options.rejectWrites === true
  let reads = 0
  let lastSnapshot = null
  const readGates = [...(options.readGates || [])]

  const snapshot = () => {
    const payload = {
      defaults: { ...defaults },
      explicit: explicit.slice(),
      storeRoot: '/tmp/context-classification',
      // The live view keeps internal config names; only `values` is dotted.
      policy: { ...(options.internalPolicy || livePolicyFrom(policy)) },
    }
    // An old Host predates `values`; there the dotted keys must be recovered
    // from the internal names in `policy`.
    if (options.legacy !== true) payload.values = { ...policy }
    lastSnapshot = payload
    return payload
  }

  let commandCalls = 0
  const patches = []
  const mounts = []
  const commands = {
    execute() {
      commandCalls += 1
      throw new Error('settings must never execute a session command')
    },
  }
  const read = () => {
    reads += 1
    const answer = () => ({ ok: true, value: snapshot() })
    const gate = readGates.shift()
    return gate ? gate.promise.then(answer) : Promise.resolve(answer())
  }
  const settingsService = {
    read,
    update(patch) {
      const plainPatch = JSON.parse(JSON.stringify(patch))
      patches.push(plainPatch)
      for (const [key, value] of Object.entries(plainPatch)) {
        // Compatibility records for the original assertions; execute is never used.
        writes.push(value === null ? '/cc reset ' + key : '/cc set ' + key + ' ' + JSON.stringify(value))
      }
      if (rejectWrites) return Promise.reject(new Error('the host refused the write'))
      for (const [key, value] of Object.entries(plainPatch)) {
        if (value === null) {
          delete policy[key]
          explicit = explicit.filter(entry => entry !== key)
        } else {
          policy[key] = value
          if (!explicit.includes(key)) explicit.push(key)
        }
      }
      return read()
    },
  }

  const renderer = options.renderer || createHookRenderer()
  const { exports } = loadClientInVm(renderer.React, options.primitives || null)
  const injections = new Map()
  const registrations = []
  const ctx = {
    get(name) {
      if (name === 'remote') return { $mount: async contribution => { mounts.push(contribution) } }
      if (name === 'remote.contextClassificationSettings') return settingsService
      if (name === 'remote.commands') return commands
      if (name === 'sessions') return { list: { getSnapshot: () => ({ activeId: null, byId: {} }) } }
      if (name === 'locale') return null
      return undefined
    },
    effect(run) { run() },
    locale: { register: () => () => {}, bind: () => null },
    slots: {
      inject(name, factory) { injections.set(name, factory) },
      register(spec, component) {
        const registration = { spec, component }
        registrations.push(registration)
        return registration
      },
    },
  }

  exports.apply(ctx)
  for (const factory of injections.values()) {
    const iterator = factory()
    let step = iterator.next()
    while (!step.done) step = iterator.next()
  }
  const page = registrations.find(entry => entry.spec && entry.spec.name === 'settings.section')
  assert.ok(page, 'apply captured the settings.section page')
  assert.equal(typeof page.component, 'function', 'the settings section is a component')

  const render = () => renderer.mount(renderer.React.createElement(page.component))
  render()

  return {
    settings: renderer,
    writes,
    patches,
    mounts,
    assertNeverCommands() { assert.equal(commandCalls, 0, 'settings never call remote.commands.execute') },
    mount: render,
    unmount() { renderer.mount(null) },
    get reads() { return reads },
    get lastSnapshot() { return lastSnapshot },
    get policy() { return { ...policy } },
    get explicit() { return explicit.slice() },
    setRejectWrites(value) { rejectWrites = value },
    queueRead(gate) { readGates.push(gate) },
  }
}

/**
 * Wait for one `/cc --json` answer and let its promise chain land in state.
 * `reads` counts the request, not the render, so one macrotask separates the
 * two before the tree is inspected.
 */
async function settleSnapshot(world, previousReads = world.reads) {
  await settle(world.settings, () => world.reads > previousReads, 'the settings snapshot')
  await new Promise(resolve => setImmediate(resolve))
  world.settings.flush()
}

async function mountLoadedSettings(options = {}) {
  const world = mountSettingsPage(options)
  await settleSnapshot(world, 0)
  return world
}

function installMenu(renderer) {
  const calls = []
  function Chevron() {
    return renderer.React.createElement('span', { className: 'fake-chevron' })
  }
  function Menu(props) {
    calls.push(props)
    const children = [props.anchor]
    if (props.open) {
      children.push(renderer.React.createElement('div', { role: 'menu', className: 'fake-menu' },
        (props.items || []).map(item => renderer.React.createElement('button', {
          key: item.id,
          type: 'button',
          role: 'menuitem',
          'data-id': item.id,
          onClick: () => props.onSelect(item.id),
        }, item.label))))
    }
    return renderer.React.createElement('div', { className: 'fake-menu-root' }, children)
  }
  return {
    primitive: { Menu, IconChevronDownOutlineRegular: Chevron },
    calls,
  }
}

test('settings: typing a number replaces the saved value in the input, never writes', async () => {
  const world = await mountLoadedSettings({
    policy: { 'cards.maxChars': 1000 },
    defaults: { 'cards.maxChars': 1000 },
    explicit: ['cards.maxChars'],
  })
  const settings = world.settings

  assert.equal(inputValue(settings, 'cards.maxChars'), '1000', 'the row starts on the saved value')
  assert.equal(rowError(settings, 'cards.maxChars'), '')

  typeDraft(settings, 'cards.maxChars', '1005')
  assert.equal(inputValue(settings, 'cards.maxChars'), '1005', 'the input shows the draft, not the saved value (the old regression)')
  assert.equal(world.writes.length, 0, 'typing never calls the write channel')
  assert.equal(rowStatus(settings, 'cards.maxChars'), 'Unsaved changes')

  typeDraft(settings, 'cards.maxChars', '')
  assert.equal(inputValue(settings, 'cards.maxChars'), '', 'clearing the field leaves it empty')

  typeDraft(settings, 'cards.maxChars', '1300')
  assert.equal(inputValue(settings, 'cards.maxChars'), '1300', 'the field can be refilled from empty')
  assert.equal(world.writes.length, 0)
})

test('settings: Enter submits the exact number in the draft', async () => {
  const world = await mountLoadedSettings({
    policy: { 'cards.maxChars': 1000 },
    defaults: { 'cards.maxChars': 1000 },
    explicit: ['cards.maxChars'],
  })
  const settings = world.settings

  typeDraft(settings, 'cards.maxChars', '1005')
  assert.equal(pressEnter(settings, 'cards.maxChars'), 1, 'Enter is handled and default submission prevented')

  await settle(
    settings,
    () => world.writes.length === 1 && rowButtons(settings, 'cards.maxChars')[0].props.disabled === true,
    'the write and its refresh',
  )
  assert.deepEqual(world.writes, ['/cc set cards.maxChars 1005'], 'the draft number, not the saved value, is written')
  assert.equal(inputValue(settings, 'cards.maxChars'), '1005')
  assert.equal(rowError(settings, 'cards.maxChars'), '')
  assert.equal(rowStatus(settings, 'cards.maxChars'), '')
  assert.equal(world.policy['cards.maxChars'], 1005)
})

test('settings: empty, negative and fractional numbers are rejected without a write', async () => {
  const world = await mountLoadedSettings({
    policy: { 'cards.maxChars': 1000 },
    defaults: { 'cards.maxChars': 1000 },
    explicit: ['cards.maxChars'],
  })
  const settings = world.settings

  for (const draft of ['', '-5', '1.5', '1e3']) {
    typeDraft(settings, 'cards.maxChars', draft)
    pressEnter(settings, 'cards.maxChars')
    assert.equal(inputValue(settings, 'cards.maxChars'), draft, 'the rejected draft stays in the field')
    assert.equal(rowError(settings, 'cards.maxChars'), 'Enter a valid non-negative whole number.', 'the row explains what is accepted')
    assert.equal(inputValue(settings, 'cards.maxChars'), draft)
  }
  assert.equal(world.writes.length, 0, 'a rejected draft never reaches the write channel')
  assert.equal(world.policy['cards.maxChars'], 1000, 'the saved policy is untouched')
})

test('settings: a failed write shows the error and keeps the draft', async () => {
  const world = await mountLoadedSettings({
    policy: { 'cards.maxChars': 1000 },
    defaults: { 'cards.maxChars': 1000 },
    explicit: ['cards.maxChars'],
    rejectWrites: true,
  })
  const settings = world.settings

  typeDraft(settings, 'cards.maxChars', '1005')
  pressEnter(settings, 'cards.maxChars')
  await settle(settings, () => rowError(settings, 'cards.maxChars') !== '', 'the failed write')

  assert.deepEqual(world.writes, ['/cc set cards.maxChars 1005'], 'the attempt is sent once')
  assert.equal(rowError(settings, 'cards.maxChars'), 'the host refused the write')
  assert.equal(inputValue(settings, 'cards.maxChars'), '1005', 'the draft survives a failure')
  assert.equal(rowStatus(settings, 'cards.maxChars'), 'Unsaved changes')
  assert.equal(findInput(settings, 'cards.maxChars').props.disabled, false, 'busy cleared after the failure')
  assert.equal(world.policy['cards.maxChars'], 1000, 'the failed write changed nothing')
})

test('settings: card budget rejects percentages above 100, accepts zero and resets independently', async () => {
  const key = 'cards.budgetShare'
  const defaults = { [key]: 15, 'cards.adaptive': true }
  const world = await mountLoadedSettings({ policy: { ...defaults }, defaults, explicit: [] })
  const settings = world.settings
  assert.ok(settingsRow(settings, 'cards.adaptive'))
  typeDraft(settings, key, '101')
  pressEnter(settings, key)
  assert.match(rowError(settings, key), /0 to 100/)
  assert.equal(world.writes.length, 0)
  typeDraft(settings, key, '0')
  pressEnter(settings, key)
  await settle(settings, () => world.writes.length === 1 && !rowButtons(settings, key)[1].props.disabled, 'saved zero')
  assert.equal(world.policy[key], 0)
  clickNode(settings, rowButtons(settings, key)[1])
  await settle(settings, () => world.writes.length === 2 && inputValue(settings, key) === '15', 'reset budget')
  assert.equal(world.policy['cards.adaptive'], true)
})

test('settings: a successful number can be reset to its fallback', async () => {
  const world = await mountLoadedSettings({
    policy: { 'cards.maxChars': 1000 },
    defaults: { 'cards.maxChars': 1000 },
    explicit: ['cards.maxChars'],
  })
  const settings = world.settings

  typeDraft(settings, 'cards.maxChars', '2048')
  pressEnter(settings, 'cards.maxChars')
  await settle(
    settings,
    () => world.writes.length === 1 && inputValue(settings, 'cards.maxChars') === '2048' && rowButtons(settings, 'cards.maxChars')[0].props.disabled === true,
    'the successful write',
  )
  assert.deepEqual(world.writes, ['/cc set cards.maxChars 2048'])
  assert.equal(world.policy['cards.maxChars'], 2048)
  assert.equal(rowError(settings, 'cards.maxChars'), '')
  assert.equal(rowButtons(settings, 'cards.maxChars')[0].props.disabled, true, 'nothing is dirty after the save')
  assert.equal(rowButtons(settings, 'cards.maxChars')[1].props.disabled, false, 'the row is customizable, so reset is available')

  clickNode(settings, rowButtons(settings, 'cards.maxChars')[1])
  await settle(
    settings,
    () => world.writes.length === 2 && rowButtons(settings, 'cards.maxChars')[1].props.disabled === true,
    'the reset',
  )
  assert.deepEqual(world.writes, ['/cc set cards.maxChars 2048', '/cc reset cards.maxChars'])
  assert.equal(inputValue(settings, 'cards.maxChars'), '1000', 'reset shows the fallback again')
  assert.equal(world.policy['cards.maxChars'], undefined, 'the explicit value is gone')
  assert.deepEqual(world.explicit, [], 'the key is no longer customized')
  assert.equal(rowError(settings, 'cards.maxChars'), '')
  assert.equal(rowStatus(settings, 'cards.maxChars'), '')
})

test('settings: an array accepts a JSON string array', async () => {
  const world = await mountLoadedSettings({
    policy: { 'lanes.protectedTools': ['bash'] },
    defaults: { 'lanes.protectedTools': ['bash'] },
    explicit: ['lanes.protectedTools'],
  })
  const settings = world.settings

  typeDraft(settings, 'lanes.protectedTools', '["bash", "read"]')
  pressEnter(settings, 'lanes.protectedTools')
  await settle(
    settings,
    () => world.writes.length === 1 && rowButtons(settings, 'lanes.protectedTools')[0].props.disabled === true,
    'the array write',
  )
  assert.deepEqual(world.writes, ['/cc set lanes.protectedTools ["bash","read"]'])
  assert.deepEqual(world.policy['lanes.protectedTools'], ['bash', 'read'])
  assert.equal(inputValue(settings, 'lanes.protectedTools'), '["bash","read"]', 'the refreshed value is canonical JSON')

  typeDraft(settings, 'lanes.protectedTools', '["ok", 3]')
  pressEnter(settings, 'lanes.protectedTools')
  assert.equal(rowError(settings, 'lanes.protectedTools'), 'Enter a valid JSON array of strings.')
  assert.equal(inputValue(settings, 'lanes.protectedTools'), '["ok", 3]', 'the rejected draft is kept')

  typeDraft(settings, 'lanes.protectedTools', 'not json')
  pressEnter(settings, 'lanes.protectedTools')
  assert.equal(rowError(settings, 'lanes.protectedTools'), 'Enter a valid JSON array of strings.')
  assert.equal(inputValue(settings, 'lanes.protectedTools'), 'not json')
  assert.equal(world.writes.length, 1, 'neither invalid array reached the write channel')
})

test('settings: Select uses the themed primitives Menu contract', async () => {
  const renderer = createHookRenderer()
  const menu = installMenu(renderer)
  const world = mountSettingsPage({
    policy: { 'subagents.allowCards': true },
    defaults: { 'subagents.allowCards': true },
    explicit: ['subagents.allowCards'],
    primitives: menu.primitive,
    renderer,
  })
  const settings = world.settings
  await settleSnapshot(world, 0)

  assert.ok(menu.calls.length > 0, 'the themed Menu was rendered instead of a native select')
  const latest = menu.calls.filter(call => call.items && call.items.length === 2 && call.items[0].id === 'true').pop()
  assert.ok(latest, 'the boolean row rendered through the Menu')
  assert.equal(latest.portal, true, 'the Menu is portaled so it escapes the composer')
  assert.equal(latest.align, 'end')
  assert.equal(latest.selectedId, 'true')
  assert.equal(latest.items.map(item => item.id).join(','), 'true,false')
  assert.equal(latest.items.map(item => item.label).join(','), 'On,Off', 'the Menu items carry translated labels')
  assert.equal(typeof latest.onSelect, 'function')
  assert.equal(typeof latest.onClose, 'function')

  const trigger = fromClass(settingsRow(settings, 'subagents.allowCards'), 'cc-select-trigger')
  assert.equal(trigger.type, 'button', 'the trigger is a themed button, not a native select')
  assert.equal(trigger.props['aria-haspopup'], 'menu')
  clickNode(settings, trigger)

  const option = (() => {
    let found = null
    visit(settingsRow(settings, 'subagents.allowCards'), node => {
      if (!found && node.type === 'button' && node.props['data-id'] === 'false') found = node
    })
    return found
  })()
  assert.ok(option, 'opening the menu lists the choices')
  clickNode(settings, option)

  await settle(settings, () => world.writes.length === 1, 'the select write')
  assert.deepEqual(world.writes, ['/cc set subagents.allowCards false'])
  assert.equal(world.policy['subagents.allowCards'], false)
})

test('settings: Select falls back to a native select when primitives are unavailable', async () => {
  const world = await mountLoadedSettings({
    policy: { 'subagents.allowCards': true },
    defaults: { 'subagents.allowCards': true },
    explicit: ['subagents.allowCards'],
  })
  const settings = world.settings
  const row = settingsRow(settings, 'subagents.allowCards')
  const select = fromClass(row, 'cc-select-trigger')

  assert.equal(select.type, 'select')
  assert.deepEqual(select.children.map(textContent), ['On', 'Off'])
  select.props.onChange({ target: { value: 'false' } })
  settings.flush()

  await settle(settings, () => world.writes.length === 1, 'the fallback write')
  assert.deepEqual(world.writes, ['/cc set subagents.allowCards false'])
  assert.equal(world.policy['subagents.allowCards'], false)
})

test('settings: a saved value comes from snapshot.values and survives an unmount and remount', async () => {
  const world = await mountLoadedSettings({
    policy: { 'cards.maxPerStep': 2 },
    defaults: { 'cards.maxPerStep': 6 },
    explicit: ['cards.maxPerStep'],
  })
  const settings = world.settings

  // The real Host shape: dotted keys under `values`, internal config names
  // under `policy`. A page that reads `policy` directly shows the default.
  assert.equal(world.lastSnapshot.values['cards.maxPerStep'], 2, 'the snapshot carries dotted values')
  assert.equal(world.lastSnapshot.policy.maxCardsPerPass, 2, 'the live view keeps the internal name')
  assert.equal(inputValue(settings, 'cards.maxPerStep'), '2', 'the saved value is on screen')
  assert.equal(rowHasCustomizedChip(settings, 'cards.maxPerStep'), false, 'the Customized chip is gone')
  assert.doesNotMatch(rowText(settings, 'cards.maxPerStep'), /Customized|已自定义/)

  typeDraft(settings, 'cards.maxPerStep', '3')
  pressEnter(settings, 'cards.maxPerStep')
  await settle(
    settings,
    () => world.writes.length === 1 && world.policy['cards.maxPerStep'] === 3,
    'the save',
  )

  const before = world.reads
  world.unmount()
  assert.equal(settings.tree, null, 'the page is unmounted')
  world.mount()
  await settleSnapshot(world, before)

  assert.equal(world.policy['cards.maxPerStep'], 3, 'the write persisted')
  assert.equal(inputValue(settings, 'cards.maxPerStep'), '3', 'the remount reads the saved value back')
  assert.equal(rowHasCustomizedChip(settings, 'cards.maxPerStep'), false, 'still no Customized chip')
})

test('settings: an old Host snapshot without values maps internal policy names', async () => {
  const world = await mountLoadedSettings({
    legacy: true,
    internalPolicy: {
      maxCardsPerPass: 2,
      maxCardsPerSession: 0,
      headChars: 1000,
      tailChars: 200,
    },
    defaults: { 'cards.maxPerStep': 6 },
    explicit: ['cards.maxPerStep'],
  })

  assert.equal(world.lastSnapshot.values, undefined, 'the old Host predates the dotted values view')
  assert.equal(world.lastSnapshot.policy.maxCardsPerPass, 2, 'only the internal name is available')
  assert.equal(
    inputValue(world.settings, 'cards.maxPerStep'),
    '2',
    'maxCardsPerPass is mapped to cards.maxPerStep, not to the default',
  )
  assert.equal(rowHasCustomizedChip(world.settings, 'cards.maxPerStep'), false)
})

test('settings: an old Host recovers cards.maxChars from headChars plus tailChars', async () => {
  const world = await mountLoadedSettings({
    legacy: true,
    internalPolicy: {
      maxCardsPerPass: 2,
      // `applyPolicy` splits cards.maxChars into headChars + tailChars; there is
      // no `maxCardChars` field in the live config.
      headChars: 700,
      tailChars: 300,
    },
    defaults: { 'cards.maxChars': 1200 },
    explicit: ['cards.maxChars'],
  })

  assert.equal(world.lastSnapshot.values, undefined, 'the old Host sends no dotted values')
  assert.equal(world.lastSnapshot.policy.maxCardChars, undefined, 'no maxCardChars field exists')
  assert.equal(
    inputValue(world.settings, 'cards.maxChars'),
    '1000',
    'the split excerpts are summed, not replaced by the default',
  )
  assert.equal(rowHasCustomizedChip(world.settings, 'cards.maxChars'), false)
})

function rowButton(settings, key, label) {
  const button = rowButtons(settings, key).find(node => textContent(node) === label)
  assert.ok(button, `${key} exposes ${label}`)
  return button
}

function deferredRead() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function flushAsyncSettings(world) {
  // Drain promise callbacks without a time-based sleep; deferred reads stay pending.
  await new Promise(resolve => setImmediate(resolve))
  world.settings.flush()
}

function settingsNodes(settings, predicate) {
  const nodes = []
  visit(settings.tree, node => { if (predicate(node)) nodes.push(node) })
  return nodes
}

function pageReload(settings) {
  const button = settingsNodes(settings, node => node.type === 'button' && textContent(node) === 'Reload')[0]
  assert.ok(button, 'the settings page exposes Reload')
  return button
}

function assertNoPolicyControls(settings) {
  assert.equal(settingsNodes(settings, node => node.type === 'input' || node.type === 'select').length, 0)
  assert.equal(settingsNodes(settings, node => classNameOf(node).split(' ').includes('cc-row')).length, 0)
}

test('settings: initial deferred snapshot shows status without flashing default controls', async () => {
  const firstRead = deferredRead()
  const world = mountSettingsPage({
    policy: { 'cards.maxPerStep': 3 },
    readGates: [firstRead],
  })
  assertNoPolicyControls(world.settings)
  assert.ok(settingsNodes(world.settings, node => node.props?.role === 'status').length > 0,
    'loading has an accessible status')
  await flushAsyncSettings(world)
  assertNoPolicyControls(world.settings)
  assert.equal(world.lastSnapshot, null, 'the deferred request has not answered')

  firstRead.resolve()
  await flushAsyncSettings(world)
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '3', 'first control shows the saved value, never default 6')
})

test('settings: failed initial snapshot leaves no editable defaults and Reload recovers', async () => {
  const firstRead = deferredRead()
  const world = mountSettingsPage({ policy: { 'cards.maxPerStep': 3 }, readGates: [firstRead] })
  firstRead.reject(new Error('snapshot unavailable'))
  await flushAsyncSettings(world)
  assertNoPolicyControls(world.settings)
  assert.match(textContent(world.settings.tree), /snapshot unavailable/)
  assert.equal(world.writes.length, 0)

  pageReload(world.settings).props.onClick()
  await flushAsyncSettings(world)
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '3')
  assert.doesNotMatch(textContent(world.settings.tree), /snapshot unavailable/)
})

test('settings: pending refresh keeps saved values disabled and failure retains the last snapshot', async () => {
  const world = await mountLoadedSettings({ policy: { 'cards.maxPerStep': 3 } })
  const refreshRead = deferredRead()
  world.queueRead(refreshRead)
  pageReload(world.settings).props.onClick()
  await flushAsyncSettings(world)
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '3')
  assert.equal(findInput(world.settings, 'cards.maxPerStep').props.disabled, true)
  assert.equal(rowButton(world.settings, 'cards.maxPerStep', 'Save').props.disabled, true)
  assert.equal(rowButton(world.settings, 'cards.maxPerStep', 'Reset').props.disabled, true)
  const selects = settingsNodes(world.settings, node => node.type === 'select')
  assert.ok(selects.length > 0)
  assert.ok(selects.every(node => node.props.disabled === true), 'all choices are disabled during refresh')

  refreshRead.reject(new Error('refresh unavailable'))
  await flushAsyncSettings(world)
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '3', 'refresh failure retains the last successful snapshot')
  assert.match(textContent(world.settings.tree), /refresh unavailable/)
  assert.equal(findInput(world.settings, 'cards.maxPerStep').props.disabled, false)
  pageReload(world.settings).props.onClick()
  await flushAsyncSettings(world)
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '3')
  assert.doesNotMatch(textContent(world.settings.tree), /refresh unavailable/)
})

test('settings: mounted Remote endpoint metadata matches the Host contribution', async () => {
  const { settingsRemoteContribution } = await import('../src/settings-contract.js')
  const world = await mountLoadedSettings({ policy: { 'cards.maxPerStep': 2 } })
  const metadata = contribution => JSON.parse(JSON.stringify(contribution))
  assert.deepEqual(metadata(world.mounts[0]), metadata(settingsRemoteContribution()),
    'namespace, endpoint, parameter and codec metadata agree across Host and client')
  world.assertNeverCommands()
})

test('settings: opening, refreshing, saving and resetting without sessions never executes commands', async () => {
  const world = await mountLoadedSettings({
    policy: { 'cards.maxPerStep': 2 },
    defaults: { 'cards.maxPerStep': 6 },
    explicit: ['cards.maxPerStep'],
  })
  world.assertNeverCommands()
  assert.ok(world.mounts.length > 0, 'the dedicated namespace is mounted')
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '2')
  const beforeReload = world.reads
  pageReload(world.settings).props.onClick()
  await settleSnapshot(world, beforeReload)
  world.assertNeverCommands()

  typeDraft(world.settings, 'cards.maxPerStep', '4')
  rowButton(world.settings, 'cards.maxPerStep', 'Save').props.onClick()
  await settle(world.settings, () => inputValue(world.settings, 'cards.maxPerStep') === '4' &&
    rowButtons(world.settings, 'cards.maxPerStep')[0].props.disabled &&
    !findInput(world.settings, 'cards.maxPerStep').props.disabled, 'saved Remote snapshot')
  assert.deepEqual(world.patches[0], { 'cards.maxPerStep': 4 })
  world.assertNeverCommands()

  rowButton(world.settings, 'cards.maxPerStep', 'Reset').props.onClick()
  await settle(world.settings, () => inputValue(world.settings, 'cards.maxPerStep') === '6', 'reset Remote snapshot')
  assert.deepEqual(world.patches[1], { 'cards.maxPerStep': null })
  world.assertNeverCommands()
})

test('settings: Save remains busy until the saved snapshot has been read back', async () => {
  const world = await mountLoadedSettings({ policy: { 'cards.maxPerStep': 2 } })
  const refreshRead = deferredRead()
  world.queueRead(refreshRead)
  typeDraft(world.settings, 'cards.maxPerStep', '3')
  clickNode(world.settings, rowButton(world.settings, 'cards.maxPerStep', 'Save'))
  await flushAsyncSettings(world)
  assert.equal(world.writes.length, 1)
  assert.equal(world.policy['cards.maxPerStep'], 3, 'the write has completed on the Host')
  assert.equal(world.lastSnapshot.values['cards.maxPerStep'], 2, 'read-back is still pending')
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '3', 'the draft stays visible while saving')
  assert.equal(findInput(world.settings, 'cards.maxPerStep').props.disabled, true)
  const busyButton = rowButton(world.settings, 'cards.maxPerStep', 'Saving…')
  assert.equal(busyButton.props.disabled, true, 'write acknowledgement alone does not complete Save')
  assert.equal(rowButton(world.settings, 'cards.maxPerStep', 'Reset').props.disabled, true)

  refreshRead.resolve()
  await flushAsyncSettings(world)
  assert.equal(world.lastSnapshot.values['cards.maxPerStep'], 3)
  assert.equal(inputValue(world.settings, 'cards.maxPerStep'), '3')
  assert.equal(findInput(world.settings, 'cards.maxPerStep').props.disabled, false)
  assert.equal(rowButton(world.settings, 'cards.maxPerStep', 'Save').props.disabled, true, 'saved input is clean')
})

function mountDockWorld(options = {}) {
  const renderer = createHookRenderer()
  const calls = []
  const timers = new Map()
  let timerId = 0
  let commands = 0
  let nowMs = 1000000
  let nodes = [{ kind: 'tool', content: 'GUI raw output with no card markers' }]
  const unstableChat = options.unstableChat === true
  const clock = { now() { return nowMs } }
  const api = { status(id) {
    const gate = deferredRead()
    calls.push({ id, gate })
    return gate.promise
  } }
  const remote = { async $mount() {} }
  const { exports } = loadClientInVm(renderer.React, null, { globals: {
    document: { getElementById() { return {} }, addEventListener() {}, removeEventListener() {} },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms, due: nowMs + (ms || 0) }); return id },
    clearTimeout(id) { timers.delete(id) },
    Date: clock,
  } })
  let Dock
  exports.apply({
    get(name) {
      if (name === 'remote') return remote
      if (name === 'remote.contextClassificationSettings') return api
      if (name === 'remote.commands') return { execute() { commands++; throw Error('Dock must not execute commands') } }
      return undefined
    },
    effect: fn => fn(),
    locale: { register() {}, bind: () => key => key },
    slots: {
      inject(_name, generator) { generator().next() },
      register(spec, component) { if (spec.name === 'conversation.composer.dock') Dock = component; return spec },
    },
  })
  function render(sessionId = 'one') {
    const chat = unstableChat ? nodes.slice() : nodes
    renderer.render(renderer.React.createElement(Dock, { sessionId, useChat: select => select({ legacy: { nodes: chat } }) }))
  }
  function runDueTimers() {
    for (let round = 0; round < 100; round++) {
      const due = [...timers.entries()].filter(([, timer]) => timer.due <= nowMs)
      if (due.length === 0) return
      due.sort((left, right) => left[1].due - right[1].due)
      due.forEach(([id, timer]) => { timers.delete(id); timer.fn() })
      renderer.flush()
    }
  }
  assert.equal(typeof Dock, 'function', 'composer Dock was registered')
  render()
  return { renderer, calls, render, get commands() { return commands },
    updateNodes(value) { nodes = value; render() },
    advance(ms) { nowMs += ms; runDueTimers() },
    fireTimers() { const pending = [...timers.values()]; timers.clear(); pending.forEach(timer => timer.fn()); renderer.flush() },
    get timers() { return [...timers.values()] },
    get now() { return nowMs },
  }
}

function dockSnapshot(count = 233) {
  return {
    nodes: 250, totalChars: 50000, totalTokens: 15000, cardNodes: count,
    lanes: [{ key: 'cards', label: 'Index cards', nodes: count, chars: 20000, tokens: 6000 }],
    summaryKinds: [],
    cards: Array.from({ length: 60 }, (_, i) => ({ id: 'r' + i, tool: 'read', chars: 2000, cardChars: 200, note: 'saved' })),
    stored: { count, chars: 1000000 },
  }
}

async function drainDock(world) {
  for (let i = 0; i < 4; i++) {
    await new Promise(resolve => setImmediate(resolve))
    world.renderer.flush()
  }
}
function findFirst(tree, predicate) {
  let found = null
  visit(tree, node => { if (!found && predicate(node)) found = node })
  return found
}
function dockButton(world) { return findFirst(world.renderer.tree, node => node.type === 'button' && node.props.className === 'cc-pill') }

test('dock: Host total 233 wins over raw GUI output and the 60-entry ledger', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  assert.equal(world.calls.length, 1, textContent(world.renderer.tree))
  assert.equal(world.calls[0].id, 'one')
  assert.doesNotMatch(textContent(world.renderer.tree), /0 cards/)
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)
  assert.match(textContent(dockButton(world)), /233/)
  dockButton(world).props.onClick()
  world.renderer.flush()
  await drainDock(world)
  assert.equal(world.calls.length, 2, 'opening the panel reads Host status immediately')
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)
  const panel = findFirst(world.renderer.tree, node => node.props.role === 'dialog')
  assert.ok(panel)
  assert.match(textContent(panel), /233/, 'panel header uses total cards, not the capped ledger length')
  assert.equal(world.commands, 0)
  world.updateNodes([{ kind: 'tool', content: 'more raw GUI output' }])
  await drainDock(world)
  assert.equal(world.calls.length, 2, 'GUI updates are throttled')
  assert.ok(world.timers.some(timer => timer.ms === 1000))
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 3)
  world.renderer.unmount()
})

test('dock: a late response from the old session cannot replace the current Host count', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  world.render('two')
  await drainDock(world)
  assert.deepEqual(world.calls.map(call => call.id), ['one', 'two'])
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot(17) })
  await drainDock(world)
  assert.match(textContent(dockButton(world)), /17/)
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot(233) })
  await drainDock(world)
  assert.match(textContent(dockButton(world)), /17/)
  assert.doesNotMatch(textContent(dockButton(world)), /233/)
  assert.equal(world.commands, 0)
  world.renderer.unmount()
})

test('dock: status failures show an error rather than an empty-card claim', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  world.calls[0].gate.reject(new Error('Host unavailable'))
  await drainDock(world)
  dockButton(world).props.onClick()
  world.renderer.flush()
  await drainDock(world)
  world.calls[1].gate.reject(new Error('Host unavailable'))
  await drainDock(world)
  const text = textContent(world.renderer.tree)
  assert.match(text, /Host unavailable/)
  assert.doesNotMatch(text, /No index cards|尚未写入卡片|0 cards/)
  assert.equal(world.commands, 0)
  world.renderer.unmount()
})

test('dock: continuous chat activity never starves the fixed status read', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)

  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'a', running: true }])
  const due = world.timers.find(timer => timer.ms === 1000)
  assert.ok(due, 'activity schedules a 1000ms read')
  world.advance(400)
  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'ab', running: true }])
  world.advance(400)
  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'abc', running: true }])
  assert.equal(world.calls.length, 1, 'no read inside the throttle window')
  assert.equal(world.timers.length, 1, 'chunks never add a second pending timer')
  assert.equal(world.timers[0].due, due.due, 'chunks never push the pending deadline back')

  world.advance(200)
  await drainDock(world)
  assert.equal(world.calls.length, 2, 'the fixed deadline fires while the stream keeps running')
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot(17) })
  await drainDock(world)
  assert.match(textContent(dockButton(world)), /17/)
})

test('dock: at most one status read is in flight and a dirty read follows once', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  assert.equal(world.calls.length, 1)

  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'a', running: true }])
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 1, 'a timer cannot open a parallel read')
  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'ab', running: true }])
  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'abc', running: true }])
  world.advance(3000)
  await drainDock(world)
  assert.equal(world.calls.length, 1, 'queued activity stays behind the in-flight read')

  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)
  assert.equal(world.calls.length, 2, 'the merged dirty flag starts exactly one follow-up')
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)
  assert.equal(world.calls.length, 2, 'a clean follow-up schedules nothing more')
})

test('dock: growing tail block text and outcome flips are O(1) activity', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)

  const block = { type: 'text', text: 'a' }
  const node = { kind: 'assistant', id: 'a1', content: [block], outcome: 'running' }
  world.updateNodes([node])
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 2)
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot(17) })
  await drainDock(world)

  block.text = 'abc' // same content-array length, bigger tail block text
  world.updateNodes([node])
  assert.equal(world.timers.length, 1, 'tail block text growth schedules a throttled read')
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 3, 'the grown tail text reaches the Host read')
  world.calls[2].gate.resolve({ ok: true, value: dockSnapshot(18) })
  await drainDock(world)

  node.content = [{ text: { text: 'nested' } }] // nb: block.text.text length
  node.outcome = 'done'
  world.updateNodes([node])
  assert.equal(world.timers.length, 1, 'nested text and an outcome flip are activity')
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 4)
  world.calls[3].gate.resolve({ ok: true, value: dockSnapshot(19) })
  await drainDock(world)

  node.content = [{ argsRaw: '{"x":1}' }] // tail argsRaw length
  world.updateNodes([node])
  assert.equal(world.timers.length, 1, 'tail argsRaw growth is activity')
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 5)
  world.calls[4].gate.resolve({ ok: true, value: dockSnapshot(20) })
  await drainDock(world)
})

test('dock: fixed-length blocks arrays and object outcomes are real activity', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)

  const block = { type: 'text', text: 'a' }
  const node = { kind: 'assistant', id: 'a2', blocks: [block], outcome: { kind: 'running' } }
  world.updateNodes([node])
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 2)
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot(17) })
  await drainDock(world)

  block.text = 'abcd' // the blocks array keeps its length; only its tail text grows
  world.updateNodes([node])
  assert.equal(world.timers.length, 1, 'the tail blocks entry grows in place')
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 3, 'tail blocks text reaches the Host read')
  world.calls[2].gate.resolve({ ok: true, value: dockSnapshot(18) })
  await drainDock(world)

  node.outcome = { kind: 'success' } // real Chat command outcome object
  world.updateNodes([node])
  assert.equal(world.timers.length, 1, 'outcome.kind change is activity')
  world.advance(1000)
  await drainDock(world)
  assert.equal(world.calls.length, 4)
  world.calls[3].gate.resolve({ ok: true, value: dockSnapshot(19) })
  await drainDock(world)
})

test('dock: its own status rerenders never trigger another read', async () => {
  const world = mountDockWorld({ unstableChat: true })
  await drainDock(world)
  assert.equal(world.calls.length, 1)
  assert.equal(world.timers.length, 0, 'mount does not leave a poll timer')

  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)
  assert.equal(world.calls.length, 1, 'a fresh chat array identity is not activity')
  assert.equal(world.timers.length, 0, 'no dirty state means no polling')
  assert.match(textContent(dockButton(world)), /233/)
})

test('dock: the final update of a stopped stream is read on the pending deadline', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)

  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'partial', running: true }])
  world.advance(500)
  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'partial final', running: false }])
  world.advance(500)
  await drainDock(world)
  assert.equal(world.calls.length, 2, 'the fixed deadline still reads after the stream stops')
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot(17) })
  await drainDock(world)
  assert.match(textContent(dockButton(world)), /17/)
})

test('dock: opening during an in-flight read gets one follow-up, not a parallel read', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  assert.equal(world.calls.length, 1)

  dockButton(world).props.onClick()
  world.renderer.flush()
  assert.equal(world.calls.length, 1, 'opening never opens a second parallel read')
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)
  assert.equal(world.calls.length, 2, 'opening follows up once after the in-flight read')
  world.calls[1].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)
})

test('dock: unmount clears the pending status read and starts no further work', async () => {
  const world = mountDockWorld()
  await drainDock(world)
  assert.equal(world.calls.length, 1)
  world.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(world)

  world.updateNodes([{ kind: 'assistant', id: 'a1', content: 'a', running: true }])
  assert.equal(world.timers.length, 1, 'chat activity leaves one pending read')
  world.renderer.unmount()
  assert.equal(world.timers.length, 0, 'unmount clears the pending read')
  world.advance(3000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(world.calls.length, 1, 'an unmounted Dock never reads again')
  assert.equal(world.commands, 0)
})

test('settings: protected context leads the page and saves, resets, and rejects drafts', async () => {
  const world = await mountLoadedSettings({
    policy: { 'protected.enabled': true, 'protected.maxBytes': 262144, 'protected.files': [] },
    defaults: { 'protected.enabled': true, 'protected.maxBytes': 262144, 'protected.files': [] },
    explicit: [],
  })
  const settings = world.settings

  const groups = []
  visit(settings.tree, node => { if (hasClass(node, 'cc-group')) groups.push(textContent(node)) })
  assert.equal(groups[0], 'Protected context', 'the guarantee group renders before the tuning groups')
  assert.equal(inputValue(settings, 'protected.maxBytes'), '262144')
  assert.equal(inputValue(settings, 'protected.files'), '[]')

  typeDraft(settings, 'protected.maxBytes', '65536')
  pressEnter(settings, 'protected.maxBytes')
  await settle(
    settings,
    () => world.writes.length === 1 && rowButtons(settings, 'protected.maxBytes')[0].props.disabled === true,
    'the budget write',
  )
  assert.deepEqual(world.writes, ['/cc set protected.maxBytes 65536'])
  assert.equal(world.policy['protected.maxBytes'], 65536)

  rowButtons(settings, 'protected.maxBytes')[1].props.onClick()
  await settle(settings, () => world.writes.length === 2, 'the budget reset')
  assert.equal(world.writes[1], '/cc reset protected.maxBytes')
  assert.equal(inputValue(settings, 'protected.maxBytes'), '262144', 'reset shows the installation fallback')

  typeDraft(settings, 'protected.files', '["AGENTS.md"]')
  pressEnter(settings, 'protected.files')
  await settle(settings, () => world.writes.length === 3, 'the file list write')
  assert.equal(world.writes[2], '/cc set protected.files ["AGENTS.md"]')
  assert.deepEqual(world.policy['protected.files'], ['AGENTS.md'])

  typeDraft(settings, 'protected.files', '["ok", 3]')
  pressEnter(settings, 'protected.files')
  assert.equal(rowError(settings, 'protected.files'), 'Enter a valid JSON array of strings.')
  assert.equal(world.writes.length, 3, 'an invalid list never reaches the Host')
})

test('dock: the protected section is read-only, truncates paths, and never invents a status', async () => {
  const longPath = 'packages/shared-context-rules/vendor/some-very-deep-directory/AGENTS.md'
  const protectedSnapshot = {
    enabled: true,
    status: 'failed',
    cwd: '/tmp/context-classification/project',
    bytes: 4096,
    budgetBytes: 262144,
    files: [{ path: longPath, scope: 'project', digest: 'abc123def4567890', bytes: 4096 }],
    errors: ['AGENTS.md changed while the request was being prepared'],
  }
  const world = mountDockWorld()
  await drainDock(world)
  world.calls[0].gate.resolve({ ok: true, value: { ...dockSnapshot(), protected: protectedSnapshot } })
  await drainDock(world)
  dockButton(world).props.onClick()
  world.renderer.flush()
  await drainDock(world)
  world.calls[1].gate.resolve({ ok: true, value: { ...dockSnapshot(), protected: protectedSnapshot } })
  await drainDock(world)

  const text = textContent(world.renderer.tree)
  assert.match(text, /Protected context/)
  assert.match(text, /Request blocked/)
  assert.match(text, /4,096 \/ 262,144 B/)
  const pathNode = findFirst(world.renderer.tree, node => node.props && node.props.title === longPath)
  assert.ok(pathNode, 'the full path is kept in the title attribute')
  assert.match(textContent(pathNode), /^…/, 'a long path is truncated from the head, not the tail')
  assert.match(textContent(pathNode), /AGENTS\.md$/)
  const alert = findFirst(world.renderer.tree, node => node.props && node.props.role === 'alert' && /changed while/.test(textContent(node)))
  assert.ok(alert, 'the failure is announced as an alert')

  // `ready` says preparation succeeded; only the Host's `delivered` flag may
  // let the panel claim the rules reached a request.
  const ready = {
    ...protectedSnapshot,
    status: 'ready',
    delivered: false,
    errors: [],
  }
  const prepared = mountDockWorld()
  await drainDock(prepared)
  prepared.calls[0].gate.resolve({ ok: true, value: { ...dockSnapshot(), protected: ready } })
  await drainDock(prepared)
  dockButton(prepared).props.onClick()
  prepared.renderer.flush()
  await drainDock(prepared)
  prepared.calls[1].gate.resolve({ ok: true, value: { ...dockSnapshot(), protected: ready } })
  await drainDock(prepared)
  assert.match(textContent(prepared.renderer.tree), /Rules ready/)
  assert.doesNotMatch(textContent(prepared.renderer.tree), /Delivered/, 'a prepared snapshot never claims delivery')

  const reload = findFirst(prepared.renderer.tree, node => node.type === 'button' && textContent(node) === 'Reload')
  reload.props.onClick()
  prepared.renderer.flush()
  await drainDock(prepared)
  prepared.calls[2].gate.resolve({ ok: true, value: { ...dockSnapshot(), protected: { ...ready, delivered: true } } })
  await drainDock(prepared)
  assert.match(textContent(prepared.renderer.tree), /Delivered/, 'the delivered flag is reported once the Host sets it')

  // An old Host sends no `protected` field at all: the panel stays exactly as before.
  const legacy = mountDockWorld()
  await drainDock(legacy)
  legacy.calls[0].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(legacy)
  dockButton(legacy).props.onClick()
  legacy.renderer.flush()
  await drainDock(legacy)
  legacy.calls[1].gate.resolve({ ok: true, value: dockSnapshot() })
  await drainDock(legacy)
  assert.doesNotMatch(textContent(legacy.renderer.tree), /Protected context/)
  assert.doesNotMatch(textContent(legacy.renderer.tree), /Tool card share/)
})

test('adaptive panel shows counts, share and disabled states without rendering arbitrary fields', async () => {
  for (const [enabled, budgetShare, expected] of [[true, 15, /Target 15%/], [true, 0, /Further reductions off/], [false, 15, /Adaptive mode off/]]) {
    const world = mountDockWorld()
    const adaptive = { enabled, budgetShare, cardChars: 250, totalChars: 1000, evidence: 2, standard: 4, compact: 3, index: 1, text: 'hidden fixture' }
    const result = { ok: true, value: { ...dockSnapshot(), adaptive } }
    await drainDock(world)
    world.calls[0].gate.resolve(result)
    await drainDock(world)
    dockButton(world).props.onClick()
    world.renderer.flush()
    await drainDock(world)
    world.calls[1].gate.resolve(result)
    await drainDock(world)
    const visible = textContent(world.renderer.tree)
    assert.match(visible, /Tool card share · 25%/)
    assert.match(visible, /Evidence 2/)
    assert.match(visible, /Index 1/)
    assert.match(visible, expected)
    assert.doesNotMatch(visible, /hidden fixture/)
  }
})
