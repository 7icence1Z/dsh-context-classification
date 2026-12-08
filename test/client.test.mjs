import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

/**
 * The client half runs in a browser, so this test reproduces the only two things
 * it touches: `window.__ModuleLoader__` and the module table. Everything else is
 * a stub — the point is to catch a broken contract (wrong export name, wrong
 * registration shape, a component that renders when it should not) without a
 * browser and without a running host.
 */
const require_ = createRequire(import.meta.url)

let cached = null

function loadClient() {
  if (cached !== null) return cached
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useCallback: fn => fn,
  }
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
      throw new Error(`unexpected require: ${specifier}`)
    }),
    React,
  }
  return cached
}

/** Run `apply` against a stub context and hand back what was registered. */
function applyClient() {
  const registrations = []
  let injectedSlot = null
  const slots = {
    register(spec, component) {
      registrations.push({ spec, component })
      return spec
    },
    inject(slot, generator) {
      injectedSlot = slot
      const iterator = generator()
      iterator.next()
    },
  }
  const ctx = { slots, get: () => undefined }
  loadClient().exports.apply(ctx)
  return { injectedSlot, registrations }
}

test('client: the module registers a factory under the package name', () => {
  const { module, exports } = loadClient()
  assert.equal(module.id, 'dsh-context-classification', 'the loader keys factories by package name')
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots'])
})

test('client: apply registers one composer-dock pill that yields a session id', () => {
  const { injectedSlot, registrations } = applyClient()

  assert.equal(injectedSlot, 'conversation.composer.dock')
  assert.equal(registrations.length, 1)
  const { spec, component } = registrations[0]
  assert.equal(spec.name, 'conversation.composer.dock')
  assert.equal(spec.id, 'context-classification.cards')
  assert.equal(spec.order, 2, 'after the activity (0) and usage (1) pills')
  assert.deepEqual(spec.inject('session-1'), { sessionId: 'session-1' })
  assert.equal(typeof component, 'function')
})

test('client: the dock renders nothing without a session, and a button with one', () => {
  const { registrations } = applyClient()
  const Dock = registrations[0].component

  assert.equal(Dock({}), null, 'a dock rendered without a session id must be invisible')

  const tree = Dock({ sessionId: 'session-1' })
  assert.equal(tree.type, 'div')
  const pill = tree.children[0]
  assert.equal(typeof pill.type, 'function', 'the pill is its own component')
  const button = pill.type(pill.props)
  assert.equal(button.type, 'button')
  assert.equal(button.props.title.includes('context-classification'), true)
  assert.equal(button.children[1].children[0], 'context', 'before the first read it advertises itself, not a number')
  assert.equal(tree.children.length, 2, 'the pill, and nothing else while the panel is closed')
  assert.equal(tree.children[1], null)
})
