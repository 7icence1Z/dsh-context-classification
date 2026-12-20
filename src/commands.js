/**
 * A `/cc` command for human-facing reports and optional policy edits.
 *
 * The composer and settings use the independent API in settings.js;
 * neither interface executes conversation commands.
 * Users may still type `set <key> <value>` or `reset <key>` through /cc.
 *
 * @module dsh-context-classification/commands
 */

import { adaptiveStatus, measureSession } from './lanes.js'
import { applyPolicy, valuesForConfig, readPolicy, writePolicy } from './policy.js'
import { storeKeyFor } from './scope.js'
import { archiveCommand } from './restore.js'

/** The command name, without its slash. */
export const COMMAND_NAME = 'cc'

/**
 * Build the payload the panel and the human both read.
 * @param {object} api plugin services: `{ config, store }`.
 * @param {object} session the session the command runs in.
 * @returns {object} plain data, safe to serialise.
 */
export function contextSnapshot(api, session, { includeArchive = true } = {}) {
  const { config, store } = api
  const policy = readPolicy(store.root)
  const live = {
    ...applyPolicy(config, policy.values, policy.explicit),
    storeKey: storeKeyFor(store.root, session, { 'sharing.scope': policy.values['sharing.scope'] }),
  }
  const visibleSizes = includeArchive && live.storeKey === String(session.id) ? new Map() : undefined
  const measurement = measureSession(session, visibleSizes)
  const cards = includeArchive ? store.ledger(live.storeKey, 60).map(card => ({
    id: card.id,
    tool: card.tool,
    chars: card.chars,
    cardChars: visibleSizes?.get(card.id) ?? card.cardChars,
  })) : measurement.surfaceCards
  return {
    storeKey: live.storeKey,
    nodes: measurement.nodes,
    adaptive: adaptiveStatus(measurement, live),
    totalChars: measurement.totalChars,
    totalTokens: measurement.totalTokens,
    cardNodes: measurement.cardNodes,
    lanes: measurement.lanes.map(lane => ({ key: lane.key, label: lane.label, nodes: lane.nodes, chars: lane.chars, tokens: lane.tokens })),
    summaryKinds: measurement.summaryKinds,
    ...(includeArchive ? { stored: store.inventory(live.storeKey) } : {}),
    cards,
    values: valuesForConfig(live),
    policy: live,
    defaults: valuesForConfig(config),
    explicit: policy.explicit,
    rejected: policy.rejected,
    storeRoot: store.root,
    ...(typeof api.getProtectedStatus === 'function' ? { protected: api.getProtectedStatus(session) } : {}),
  }
}

/**
 * Register the command on a context that has the `commands` service.
 * @param {object} ctx a Cordis context inside a `commands` injection.
 * @param {{ config: object, store: object }} api plugin services.
 * @returns {void}
 */
export function registerCommands(ctx, api) {
  ctx.commands.register({
    definitionId: 'context-classification.context',
    name: COMMAND_NAME,
    description: 'Show context usage. `verify r42` checks a local archive, `restore r42` expands a visible tool card. `set <key> <value>` / `reset <key>` change policy. Add `--json` for JSON.',
    handler: async (invocation) => {
      try {
        const raw = String(invocation.rawInput ?? '')
        const json = /\bjson\b/.test(raw)
        const input = raw.replace(/--json\b/g, '').trim()

        const setMatch = /^set\s+(\S+)\s+(.+)$/i.exec(input)
        if (setMatch) {
          const result = writePolicy(api.store.root, { [setMatch[1]]: parseValue(setMatch[2]) })
          return { kind: result.rejected.length > 0 ? 'error' : 'success', text: JSON.stringify({ changed: result.changed, rejected: result.rejected, policy: result.values }, null, 2) }
        }

        const resetMatch = /^reset\s+(\S+)$/i.exec(input)
        if (resetMatch) {
          const result = writePolicy(api.store.root, { [`reset.${resetMatch[1]}`]: true })
          return { kind: result.rejected.length > 0 ? 'error' : 'success', text: JSON.stringify({ changed: result.changed, rejected: result.rejected, policy: result.values }, null, 2) }
        }

        const agent = invocation.agent
        const session = agent?.session ?? agent?.ctx?.session ?? agent
        if (/^(verify|restore)\b/i.test(input)) {
          const [action, id, extra] = input.split(/\s+/)
          if (extra || !id) return { kind: 'error', text: `Usage: /cc ${action} r42` }
          const policy = readPolicy(api.store.root)
          const result = archiveCommand(session, api.store, applyPolicy(api.config, policy.values, policy.explicit), action.toLowerCase(), id)
          const status = result.integrity === 'legacy' ? 'legacy · no checksum' : 'SHA-256 verified'
          const summary = `${id} · ${result.chars} chars · ${status}`
          return { kind: 'success', text: json ? JSON.stringify(result, null, 2) : result.restored ? `${summary}\nMatched session history and restored in place.` : summary }
        }
        const snapshot = contextSnapshot(api, session)
        // DSH's command card only offers expansion for text containing a newline.
        // Keep JSON parseable by the settings bridge while exposing a disclosure body.
        if (json) return { kind: 'success', text: JSON.stringify(snapshot, null, 2) }
        return { kind: 'success', text: formatText(snapshot) }
      } catch (error) {
        return { kind: 'error', text: `context: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  })
}

/**
 * Read a command-line value. Numbers, booleans and JSON arrays keep their type;
 * everything else is a string, which is the only type the policy validator will
 * accept for an enum.
 * @param {string} text raw value.
 * @returns {unknown} parsed value.
 */
export function parseValue(text) {
  const raw = text.trim()
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+$/.test(raw)) return Number(raw)
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  return raw
}

/** The human-facing text, kept short: the panel shows the detail. */
function formatText(snapshot) {
  const total = snapshot.totalChars === 0 ? 0 : snapshot.totalChars
  const rows = snapshot.lanes
    .filter(lane => lane.chars > 0)
    .map(lane => `  ${lane.label.padEnd(22)} ${((lane.chars / total) * 100).toFixed(1).padStart(5)}%  ${lane.nodes} nodes`)
  return [
    `context: ${snapshot.nodes} nodes, ~${snapshot.totalTokens.toLocaleString('en-US')} tokens, ${snapshot.cards.length} index cards`,
    ...rows,
    `originals stored: ${snapshot.stored.count} (${snapshot.stored.chars.toLocaleString('en-US')} chars)`,
  ].join('\n')
}
