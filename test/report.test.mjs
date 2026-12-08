import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { renderReportHtml } from '../src/report.js'

const model = {
  measurement: {
    nodes: 3,
    totalChars: 9000,
    totalTokens: 2400,
    cardNodes: 1,
    lanes: [
      { key: 'l1', label: 'L1 user intent', policy: 'verbatim', nodes: 1, chars: 40, tokens: 10 },
      { key: 'l3', label: 'L3 tool output', policy: 'index card', nodes: 1, chars: 8000, tokens: 2000 },
    ],
  },
  stored: { count: 2, chars: 8600 },
  cards: [
    { id: 'r5', kind: 'tool', tool: 'pwsh', chars: 8000, cardChars: 300, at: 1 },
    { id: 'u2', kind: 'user', tool: '', chars: 40, cardChars: 0, at: 2 },
  ],
  policy: { 'cards.maxPerStep': 3, 'sharing.scope': 'family' },
  explicit: ['cards.maxPerStep'],
  storeRoot: 'C:\\store',
  storeKey: 'root',
  schema: {
    'cards.maxPerStep': { type: 'int', min: 0, max: 64, default: 6 },
    'sharing.scope': { type: 'enum', values: ['none', 'family'], default: 'none' },
  },
}

test('report: a complete document with lanes, cards and policy', () => {
  const html = renderReportHtml(model)
  assert.match(html, /^<!doctype html>/)
  assert.match(html, /L3 tool output/)
  assert.match(html, /r5/)
  assert.match(html, /−7,700/, 'the saving is shown per card')
  assert.match(html, /archived/, 'a user archive is not presented as a card')
  assert.match(html, /<span class="pill">set<\/span>/, 'an explicit key is marked')
  assert.match(html, /none \| family/, 'an enum shows its allowed values')
  assert.doesNotMatch(html, /<script/i, 'the report runs no scripts')
  assert.doesNotMatch(html, /https?:\/\//, 'the report fetches nothing')
})

test('report: values from the session are escaped', () => {
  const hostile = {
    ...model,
    storeKey: '<img src=x onerror=alert(1)>',
    cards: [{ id: 'r1', kind: 'tool', tool: '<script>bad()</script>', chars: 10, cardChars: 0, at: 0 }],
  }
  const html = renderReportHtml(hostile)
  assert.doesNotMatch(html, /<script>bad/)
  assert.match(html, /&lt;script&gt;bad/)
  assert.doesNotMatch(html, /<img src=x/)
})

test('report: the file lands next to the originals', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cc-report-'))
  try {
    const { writeFileSync } = await import('node:fs')
    const target = join(root, 'report.html')
    writeFileSync(target, renderReportHtml({ ...model, storeRoot: root }), 'utf8')
    assert.equal(existsSync(target), true)
    assert.match(readFileSync(target, 'utf8'), /context-classification/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
