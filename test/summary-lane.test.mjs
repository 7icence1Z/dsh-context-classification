import assert from 'node:assert/strict'
import { test } from 'node:test'

import { measureSession } from '../src/lanes.js'
import { FakeSession } from './fake-session.mjs'

test('lanes: the summary catch-all is split by the source kind that wrote it', () => {
  const session = new FakeSession('s-summary')
  session.pushUser('find the bug in the parser', { source: { kind: 'user' } })
  session.pushUser('goal round 12: keep going\n' + 'x'.repeat(400), { source: { kind: 'goal-round' } })
  session.pushUser('schedule: daily report is due\n' + 'y'.repeat(200), { source: { kind: 'schedule' } })
  session.pushUser('## Summary\n' + 'z'.repeat(3000), { source: { kind: 'compact-checkpoint' } })

  const measurement = measureSession(session)
  const summary = measurement.lanes.find(lane => lane.key === 'summary')
  assert.equal(summary.nodes, 3, 'the three harness-written messages land in the summary lane')

  const kinds = measurement.summaryKinds
  assert.deepEqual(kinds.map(entry => entry.kind), ['compact-checkpoint', 'goal-round', 'schedule'], 'largest first')
  assert.equal(kinds[0].nodes, 1)
  assert.equal(kinds[0].chars, 3_011, 'the checkpoint carries its own heading plus padding')
  assert.equal(kinds.reduce((sum, entry) => sum + entry.chars, 0), summary.chars, 'the split accounts for the whole lane')
})
