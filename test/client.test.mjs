import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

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
    useRef: value => ({ current: value ?? null }),
    useEffect: () => undefined,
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
  const ctx = { slots, get: () => undefined }
  loadClient().exports.apply(ctx)
  return { injected, registrations }
}

test('client: the module registers a factory under the package name', () => {
  const { module, exports } = loadClient()
  assert.equal(module.id, 'dsh-context-classification', 'the loader keys factories by package name')
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots'])
})

test('client: apply registers the composer pill and the settings page', () => {
  const { injected, registrations } = applyClient()

  assert.deepEqual(injected, ['conversation.composer.dock', 'settings.section'])
  assert.equal(registrations.length, 2)

  const dock = registrations[0].spec
  assert.equal(dock.name, 'conversation.composer.dock')
  assert.equal(dock.id, 'context-classification.cards')
  assert.equal(dock.order, 2, 'after the activity (0) and usage (1) pills')
  assert.deepEqual(dock.inject('session-1'), { sessionId: 'session-1' })

  const section = registrations[1].spec
  assert.equal(section.name, 'settings.section')
  assert.equal(section.id, 'dsh-context-classification')
  assert.equal(section.order, 30, 'after the shipped sections and other third-party pages')
  assert.equal(section.label(), 'Context classification')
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
  assert.equal(button.props.title.includes('context-classification'), true)
  assert.equal(button.props['aria-haspopup'], 'dialog')
  assert.equal(button.children[1].children[0], 'context', 'before the first read it advertises itself, not a number')
  assert.equal(tree.children.length, 1, 'nothing renders until the panel is opened')
})
