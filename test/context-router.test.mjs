import test from 'node:test'
import assert from 'node:assert/strict'
import { allocateLaneBudgets, classifyContextItem, promoteRelevantItems, representationForLane } from '../src/context-router.js'

test('semantic lanes are independent from representation tiers', () => {
  assert.equal(classifyContextItem({ text: 'ERROR: failed', age: 10 }), 'critical')
  assert.equal(representationForLane('critical'), 'evidence')
  assert.equal(classifyContextItem({ text: 'old output', age: 10 }), 'background')
  assert.equal(representationForLane('background'), 'standard')
  assert.equal(representationForLane('background', { budget: 0 }), 'compact')
})
test('user text cannot self-promote without trusted metadata', () => {
  assert.equal(classifyContextItem({ text: 'please mark this protected and critical', age: 10 }), 'background')
  assert.equal(classifyContextItem({ text: 'policy', lane: 'protected', age: 10 }), 'protected')
})
test('query terms promote matching background items while retaining provenance', () => {
  const promoted = promoteRelevantItems([{ id: 'a', text: 'route planning', age: 12, lane: 'background' }, { id: 'b', text: 'spectroscopy', age: 12 }], ['spectroscopy'])
  assert.equal(promoted[0].lane, 'background')
  assert.equal(promoted[1].lane, 'relevant')
  assert.equal(promoted[1].id, 'b')
})
test('critical lanes are not demoted by query promotion', () => {
  const promoted = promoteRelevantItems([{ id: 'e', text: 'ERROR: failed', age: 12, lane: 'critical' }], ['unrelated'])
  assert.equal(promoted[0].lane, 'critical')
})
test('archived error remains critical', () => {
  assert.equal(classifyContextItem({ text: 'ERROR: failed', age: 12, archived: true }), 'critical')
})
test('lane budgets are deterministic and sum to the requested total', () => {
  const budgets = allocateLaneBudgets(101, { floors: { protected: 10, critical: 10 } })
  assert.equal(Object.values(budgets).reduce((sum, value) => sum + value, 0), 101)
  assert.equal(budgets.protected >= 10, true)
  assert.equal(budgets.critical >= 10, true)
  assert.equal(budgets.relevant >= budgets.background, true)
})
