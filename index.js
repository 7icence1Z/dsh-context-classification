/**
 * dsh-context-classification — typed context lanes for DeepSeek Harness.
 *
 * The session surface is one flat sequence of messages, so nothing distinguishes
 * a two-line user instruction from a 200 KB command dump. This plugin adds the
 * missing distinction at the only point where it can act: before each model
 * request. Oversized tool results are written to disk verbatim and replaced by a
 * small index card carrying a recall id; the model pulls the original back with
 * `context_recall` when it actually needs it.
 *
 * What it does not do: it never rewrites user intent, system prompts, assistant
 * prose, or compaction summaries, and it never summarizes. Elision is lossless
 * by construction — the evidence moves out of the window, it does not disappear.
 *
 * @module dsh-context-classification
 */

import { archiveIntent, anchorSummaries } from './src/anchors.js'
import { resolveConfig } from './src/config.js'
import { applyPolicy, readPolicy } from './src/policy.js'
import { sessionScope, storeKeyFor } from './src/scope.js'
import { OriginalStore, defaultStoreRoot } from './src/store.js'
import { applyPass } from './src/surface.js'
import { measureSession } from './src/lanes.js'
import { registerCommands } from './src/commands.js'
import { registerSettings } from './src/settings.js'
import { registerTools } from './src/tools.js'
import { registerProtectedContext } from './src/protected-context.js'
import { createHostRuleCollector } from './src/protected-provider.js'

export { SEMANTIC_LANES, REPRESENTATION_TIERS, classifyContextItem, promoteRelevantItems, allocateLaneBudgets, representationForLane } from './src/context-router.js'

/** Plugin row name used by the bundle patch. */
export const name = 'context-classification'

/** Both tools and the `agent/pre-step` hook depend on these services. */
export const inject = ['tools']

/**
 * Activate the plugin for one profile.
 * @param {object} ctx cordis plugin context.
 * @param {Record<string, unknown>} [rawConfig] the row's `config` object.
 * @returns {void}
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const store = new OriginalStore(config.storeDir === '' ? defaultStoreRoot() : config.storeDir).ensure()
  const counters = { landed: 0, charsSaved: 0, passes: 0, failures: 0 }
  const telemetry = {
    stats: () => ({ ...counters }),
    /** A tombstone is a landed rewrite too: it removes text from the window. */
    recordTombstone: saved => {
      counters.landed++
      counters.charsSaved += Math.max(0, saved)
    },
  }

  const effectiveConfig = () => {
    const policy = readPolicy(store.root)
    return applyPolicy(config, policy.values, policy.explicit)
  }
  let protectedContext = null
  const getProtectedStatus = session => protectedContext
    ? protectedContext.status(session)
    : { enabled: effectiveConfig().protectedContextEnabled, status: 'unavailable', files: [], bytes: 0, budgetBytes: effectiveConfig().protectedMaxBytes,
      error: 'Required context and working-directory services are not available.' }
  ctx.inject?.(['systemPrompt', 'workingDirectory', 'fs'], scoped => {
    protectedContext = registerProtectedContext(scoped, { config: effectiveConfig, store, collector: createHostRuleCollector(scoped.fs) })
  })
  registerTools(ctx, { config, store, telemetry, getProtectedStatus })

  ctx.inject?.(['typert', 'sessions'], (scoped) => {
    registerSettings(scoped, { config, store, getProtectedStatus })
  })

  // Keep the human-facing /cc command separate from the quiet settings API.
  // A host without commands still keeps settings, tools, and the pre-step hook.
  ctx.inject?.(['commands'], (scoped) => {
    registerCommands(scoped, { config, store, getProtectedStatus })
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    if (config.enabled && signal?.aborted !== true) {
      try {
        // Policy is read every step: a settings change takes effect on the next
        // step, without reloading the plugin or restarting the harness.
        const policy = readPolicy(store.root)
        const live = { ...applyPolicy(config, policy.values, policy.explicit), storeKey: storeKeyFor(store.root, agent.session, policy.values) }
        if (live.storeKey !== String(agent.session.id)) {
          ctx.logger?.debug?.(`context-classification: session ${agent.session.id} shares the index of ${live.storeKey}`)
        }
        if (live.l1Anchors) {
          // Archive before anything can shadow the words, then point the summary
          // at them: verbatim recall beats trusting a paraphrase.
          const archived = archiveIntent(agent.session, store, undefined, live.storeKey)
          if (archived.length > 0) {
            ctx.logger?.info?.(`context-classification: archived ${archived.length} user message(s) verbatim [${archived.join(', ')}]`)
          }
          for (const anchor of anchorSummaries(agent.session, store, live, live.storeKey)) {
            ctx.logger?.info?.(`context-classification: checkpoints cite ${anchor.ids.length} archived message(s) [${anchor.ids.join(', ')}]`)
          }
        }
        if (sessionScope(agent.session).isSubagent && live.allowSubagentCards === false) {
          ctx.logger?.debug?.('context-classification: subagent carding disabled by policy')
          return next()
        }
        const result = applyPass(agent.session, live, store)
        if (result.landed.length > 0) {
          counters.landed += result.landed.length
          counters.charsSaved += result.charsSaved
          counters.passes++
          const ids = result.landed.map(card => `${card.id}(${card.tool === '' ? 'tool' : card.tool} ${card.chars}ch)`).join(', ')
          ctx.logger?.info?.(`context-classification: elided ${result.landed.length} tool result(s) [${ids}], ~${result.charsSaved} chars off the surface`)
        }
        // Ceiling. One turn can run hundreds of tool calls, and the per-step
        // cap cannot always keep up: the surface grows past the provider's
        // window, the request fails with context_length_exceeded, and the
        // compaction that follows has the same oversized history to summarize,
        // so it fails too. When the measured surface is over
        // `maxSurfaceTokens`, rewrite again with every gate relaxed — still
        // only tool results, still never a user message.
        if (live.maxSurfaceTokens > 0) {
          for (let round = 0; round < 3; round++) {
            const measured = measureSession(agent.session)
            if (measured.totalTokens <= live.maxSurfaceTokens) break
            // Pass 2 only rewrites while L3 is above its share of the window,
            // so the emergency pass moves the share to whatever the ceiling
            // implies for this surface, and repeats while progress is made.
            const share = Math.max(5, Math.min(90, Math.floor((live.maxSurfaceTokens / Math.max(1, measured.totalTokens)) * 100)))
            const emergency = {
              ...live,
              thresholdChars: Math.min(live.thresholdChars, 1024),
              // Smaller excerpts: a card that keeps 800 characters still costs
              // a window when there are hundreds of them.
              headChars: Math.min(live.headChars, 160),
              tailChars: Math.min(live.tailChars, 80),
              keepRecentResults: 0,
              maxCardsPerPass: Math.max(live.maxCardsPerPass, 64),
              l3BudgetShare: share,
              cacheAware: false,
            }
            const rescue = applyPass(agent.session, emergency, store)
            if (rescue.landed.length === 0) break
            counters.landed += rescue.landed.length
            counters.charsSaved += rescue.charsSaved
            counters.passes++
            ctx.logger?.info?.(`context-classification: surface over ${live.maxSurfaceTokens} tokens, emergency round elided ${rescue.landed.length} more`)
          }
        }
      } catch (error) {
        // A rewrite failure must never cost the turn: keep the full result in
        // the window and report the defect instead.
        counters.failures++
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger?.warn?.(`context-classification: rewrite skipped this step: ${message}`)
      }
    }
    return next()
  })
}
