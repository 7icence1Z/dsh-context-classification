/**
 * A self-contained report of what the index holds.
 *
 * This exists because the honest answer to "how full is my window" is a picture,
 * not a paragraph: a table of lanes, a table of cards, and the policy in force.
 * The file has no scripts, no fonts, and no network references, so it opens from
 * disk, from a sidebar, or from a chat attachment without a build step.
 *
 * @module dsh-context-classification/report
 */

/** Escape text for HTML text and attribute positions. */
function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Thousands separators, matching the tool output. */
function num(value) {
  return Number(value ?? 0).toLocaleString('en-US')
}

/** One lane row: label, share bar, numbers. */
function laneRow(lane, total) {
  const share = total === 0 ? 0 : (lane.chars / total) * 100
  return `
      <tr>
        <td class="label">${esc(lane.label)}</td>
        <td class="policy">${esc(lane.policy)}</td>
        <td class="bar-cell"><span class="bar"><span style="width:${share.toFixed(1)}%"></span></span></td>
        <td class="num">${share.toFixed(1)}%</td>
        <td class="num">${num(lane.nodes)}</td>
        <td class="num">${num(lane.chars)}</td>
        <td class="num">${num(lane.tokens)}</td>
      </tr>`
}

/** One card row: what it replaced, what it costs now. */
function cardRow(card) {
  const archived = card.kind === 'user' || card.cardChars === 0
  const saved = card.chars - card.cardChars
  return `
      <tr>
        <td class="mono">${esc(card.id)}</td>
        <td>${esc(card.tool === '' ? card.kind : card.tool)}</td>
        <td class="num">${num(card.chars)}</td>
        <td class="num">${card.cardChars === 0 ? '—' : num(card.cardChars)}</td>
        <td class="num ${archived ? 'muted' : 'good'}">${archived ? 'archived' : `−${num(saved)}`}</td>
      </tr>`
}

/**
 * Build the report page.
 * @param {{ measurement: object, stored: object, cards: object[], policy: Record<string, unknown>, explicit: string[], storeRoot: string, storeKey: string }} model report data.
 * @returns {string} a complete HTML document.
 */
export function renderReportHtml(model) {
  const { measurement, stored, cards, policy, explicit, storeRoot, storeKey } = model
  const total = measurement.totalChars ?? 0
  const set = new Set(explicit ?? [])
  const laneRows = (measurement.lanes ?? []).map(lane => laneRow(lane, total)).join('')
  const cardRows = cards.map(card => cardRow(card)).join('')
  const cardChars = cards.reduce((sum, card) => sum + (card.cardChars || 0), 0)
  const originalChars = cards.reduce((sum, card) => sum + (card.chars || 0), 0)
  const policyRows = Object.entries(model.schema ?? {})
    .map(([key, spec]) => `
      <tr>
        <td class="mono">${esc(key)}</td>
        <td class="mono">${esc(policy[key] ?? spec.default)}</td>
        <td>${set.has(key) ? '<span class="pill">set</span>' : '<span class="muted">default</span>'}</td>
        <td class="muted">${esc(spec.type === 'enum' ? spec.values.join(' | ') : `${spec.min ?? ''}${spec.max ? `–${spec.max}` : ''}`)}</td>
      </tr>`)
    .join('')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>context-classification · ${esc(storeKey)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 32px; background: #0d1117; color: #c9d1d9; font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  h1 { font-size: 18px; font-weight: 600; margin: 0 0 4px; }
  h2 { font-size: 14px; font-weight: 600; margin: 32px 0 8px; color: #8b949e; text-transform: uppercase; letter-spacing: .06em; }
  p.sub { margin: 0 0 24px; color: #8b949e; }
  table { border-collapse: collapse; width: 100%; }
  th { text-align: left; font-weight: 500; color: #8b949e; border-bottom: 1px solid #30363d; padding: 6px 10px; font-size: 12px; }
  td { border-bottom: 1px solid #21262d; padding: 6px 10px; vertical-align: middle; }
  tr:last-child td { border-bottom: 0; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .muted { color: #6e7681; }
  .good { color: #3fb950; }
  .pill { background: #1f6feb33; color: #58a6ff; border-radius: 999px; padding: 1px 8px; font-size: 11px; }
  .bar-cell { width: 34%; }
  .bar { display: block; height: 8px; background: #21262d; border-radius: 999px; overflow: hidden; }
  .bar > span { display: block; height: 100%; background: #1f6feb; }
  .totals { display: flex; gap: 28px; flex-wrap: wrap; margin: 0 0 8px; }
  .totals div { display: flex; flex-direction: column; }
  .totals b { font-size: 20px; font-weight: 600; }
  .totals span { color: #8b949e; font-size: 12px; }
  code { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 1px 5px; font-size: 12px; }
  footer { margin-top: 32px; color: #6e7681; font-size: 12px; }
</style>
</head>
<body>
<h1>context-classification</h1>
<p class="sub">session <code>${esc(storeKey)}</code> · ${num(measurement.nodes)} nodes · ${num(measurement.totalTokens)} tokens</p>

<div class="totals">
  <div><b>${num(measurement.cardNodes)}</b><span>cards on the surface</span></div>
  <div><b>${num(stored?.count ?? 0)}</b><span>originals stored</span></div>
  <div><b>${num(originalChars)}</b><span>chars off the surface</span></div>
  <div><b>${num(cardChars)}</b><span>chars of card text</span></div>
</div>

<h2>Lanes</h2>
<table>
  <thead><tr><th>lane</th><th>policy</th><th>share</th><th class="num">%</th><th class="num">nodes</th><th class="num">chars</th><th class="num">tokens</th></tr></thead>
  <tbody>${laneRows}</tbody>
</table>

<h2>Index cards</h2>
<table>
  <thead><tr><th>id</th><th>source</th><th class="num">original</th><th class="num">card</th><th class="num">saved</th></tr></thead>
  <tbody>${cardRows || '<tr><td colspan="5" class="muted">no cards yet</td></tr>'}</tbody>
</table>

<h2>Policy</h2>
<table>
  <thead><tr><th>key</th><th>value</th><th>source</th><th>range</th></tr></thead>
  <tbody>${policyRows}</tbody>
</table>

<footer>${esc(storeRoot)} · written by context_lanes { html: true }</footer>
</body>
</html>
`
}
