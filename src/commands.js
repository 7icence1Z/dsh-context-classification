/**
 * A `/context` command for humans, and the data source for the composer pill.
 *
 * The tool `context_lanes` is for the model, which should not spend a turn on a
 * status question. The same numbers are reachable from the UI: the client half of
 * this plugin calls `remote.commands.execute('/context --json')` on open and
 * renders the result in a small panel. One implementation, two callers, and the
 * human can type the command themselves when they want the report in the chat.
 *
 * @module dsh-context-classification/commands
 */

import { measureSession } from './lanes.js'
import { applyPolicy, readPolicy } from './policy.js'
import { storeKeyFor } from './scope.js'

/** The command name, without its slash. */
export const COMMAND_NAME = 'context'

/**
 * Build the payload the panel and the human both read.
 * @param {object} api plugin services: `{ config, store }`.
 * @param {object} session the session the command runs in.
 * @returns {object} plain data, safe to serialise.
 */
export function contextSnapshot(api, session) {
  const { config, store } = api
  const policy = readPolicy(store.root)
  const live = {
    ...applyPolicy(config, policy.values, policy.explicit),
    storeKey: storeKeyFor(store.root, session, { 'sharing.scope': policy.values['sharing.scope'] }),
  }
  const measurement = measureSession(session)
  const cards = store.ledger(live.storeKey, 60).map(card => ({
    id: card.id,
    tool: card.tool,
    chars: card.chars,
    cardChars: card.cardChars,
  }))
  return {
    storeKey: live.storeKey,
    nodes: measurement.nodes,
    totalChars: measurement.totalChars,
    totalTokens: measurement.totalTokens,
    cardNodes: measurement.cardNodes,
    lanes: measurement.lanes.map(lane => ({ key: lane.key, label: lane.label, nodes: lane.nodes, chars: lane.chars, tokens: lane.tokens })),
    summaryKinds: measurement.summaryKinds,
    stored: store.inventory(live.storeKey),
    cards,
    policy: live,
    explicit: policy.explicit,
    storeRoot: store.root,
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
    description: 'Show how the window is spent: lanes, index cards, and the policy in force (--json for machine-readable).',
    handler: async (invocation) => {
      try {
        const agent = invocation.agent
        const session = agent?.session ?? agent?.ctx?.session ?? agent
        const snapshot = contextSnapshot(api, session)
        if (/\bjson\b/.test(String(invocation.rawInput ?? ''))) {
          return { kind: 'success', text: JSON.stringify(snapshot) }
        }
        return { kind: 'success', text: formatText(snapshot) }
      } catch (error) {
        return { kind: 'error', text: `context: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
  })
}

/** The human-facing text, kept short: the panel shows the detail. */
function formatText(snapshot) {
  const total = snapshot.totalChars === 0 ? 0 : snapshot.totalChars
  const rows = snapshot.lanes
    .filter(lane => lane.chars > 0)
    .map(lane => `  ${lane.label.padEnd(22)} ${((lane.chars / total) * 100).toFixed(1).padStart(5)}%  ${lane.nodes} nodes`)
  const cards = snapshot.cards.length
  return [
    `context: ${snapshot.nodes} nodes, ~${snapshot.totalTokens.toLocaleString('en-US')} tokens, ${cards} index cards`,
    ...rows,
    `originals stored: ${snapshot.stored.count} (${snapshot.stored.chars.toLocaleString('en-US')} chars)`,
  ].join('\n')
}
