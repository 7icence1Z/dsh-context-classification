/**
 * Runtime policy: the knobs that are worth changing without editing a profile
 * patch and restarting anything.
 *
 * Config (`cordis.patch.yml`) is the *installed* shape of the plugin — it is
 * versioned with the profile and edited by whoever deploys DSH. Policy is the
 * *operating* shape — nearest-wins, safe to change mid-session, and persisted
 * next to the originals so it survives a reload. Explicit, validated policy
 * values override installation defaults on the next request.
 *
 * @module dsh-context-classification/policy
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeAtomic } from './store.js'

/** Where the policy document lives inside the store root. */
export const POLICY_FILE = 'policy.json'

/**
 * Every settable key, with the type and range a value must satisfy.
 *
 * The list is deliberately flat and short: a setting nobody would ever change
 * costs the same as one everybody changes, and a settings page with twenty
 * fields is a settings page nobody reads.
 */
export const POLICY_SCHEMA = Object.freeze({
  'protected.enabled': { type: 'bool', default: true },
  'protected.maxBytes': { type: 'int', min: 1024, max: 4194304, default: 262144 },
  'protected.files': { type: 'list', item: 'path', default: [] },
  'cards.adaptive': { type: 'bool', default: true },
  'cards.budgetShare': { type: 'int', min: 0, max: 100, default: 15 },
  'cards.maxPerStep': { type: 'int', min: 0, max: 64, default: 6 },
  'cards.maxPerSession': { type: 'int', min: 0, max: 10000, default: 0 },
  'cards.maxChars': { type: 'int', min: 200, max: 20000, default: 1200 },
  'cards.thresholdChars': { type: 'int', min: 400, max: 1000000, default: 4096 },
  'lanes.budgetShare': { type: 'int', min: 0, max: 100, default: 40 },
  'lanes.keepRecent': { type: 'int', min: 0, max: 64, default: 2 },
  'lanes.protectedTools': { type: 'list', default: [] },
  'l1.anchors': { type: 'bool', default: true },
  'l1.anchorMaxIds': { type: 'int', min: 1, max: 64, default: 12 },
  'subagents.allowCards': { type: 'bool', default: true },
  'subagents.allowRecall': { type: 'bool', default: true },
  'sharing.scope': { type: 'enum', values: ['none', 'family'], default: 'none' },
  'recall.budgetChars': { type: 'int', min: 500, max: 200000, default: 20000 },
  'lanes.cacheAware': { type: 'bool', default: true },
  'lanes.cacheFactor': { type: 'int', min: 1, max: 50, default: 3 },
  'tools.allowPolicyWrites': { type: 'bool', default: false },
  'lanes.maxSurfaceTokens': { type: 'int', min: 0, max: 2000000, default: 128000 },
})

/**
 * Keys the model may never change, even when tool writes are enabled: each one
 * weakens a guarantee (user-intent anchors, cross-session sharing, subagent
 * containment, verbatim project rules) rather than tuning a size. Protected
 * context is listed whole, so the model can neither disable it, widen the file
 * set, nor shrink the budget that keeps it verbatim.
 */
export const MODEL_FORBIDDEN_KEYS = Object.freeze([
  'protected.enabled',
  'protected.maxBytes',
  'protected.files',
  'l1.anchors',
  'l1.anchorMaxIds',
  'sharing.scope',
  'subagents.allowCards',
  'subagents.allowRecall',
])

/** Flatten the schema into `key -> default`. */
export function policyDefaults() {
  const defaults = {}
  for (const [key, spec] of Object.entries(POLICY_SCHEMA)) defaults[key] = spec.default
  return defaults
}

/**
 * Absolute path of the policy document for a store root.
 * @param {string} storeRoot store root directory.
 * @returns {string} path of `policy.json`.
 */
export function policyPath(storeRoot) {
  return join(storeRoot, POLICY_FILE)
}

/**
 * Validate one policy value.
 * @param {string} key schema key.
 * @param {unknown} value proposed value.
 * @returns {unknown} the value, normalised.
 * @throws {Error} when the value does not fit the schema.
 */
export function validatePolicyValue(key, value) {
  const spec = POLICY_SCHEMA[key]
  if (spec === undefined) {
    throw new Error(`unknown policy key \`${key}\`; known keys: ${Object.keys(POLICY_SCHEMA).join(', ')}`)
  }
  if (spec.type === 'bool') {
    if (typeof value !== 'boolean') throw new Error(`policy \`${key}\` must be true or false`)
    return value
  }
  if (spec.type === 'enum') {
    if (!spec.values.includes(/** @type {string} */ (value))) {
      throw new Error(`policy \`${key}\` must be one of: ${spec.values.join(', ')}`)
    }
    return value
  }
  if (spec.type === 'list') {
    const noun = spec.item === 'path' ? 'project-relative paths' : 'tool names'
    if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
      throw new Error(`policy \`${key}\` must be a list of ${noun}`)
    }
    const entries = value.map(entry => entry.trim())
    if (spec.item === 'path') {
      // Paths are kept exactly as the caller wrote them: resolving them here
      // would hide which project root the protection actually covers.
      for (const entry of entries) {
        if (entry === '') throw new Error(`policy \`${key}\` entries must not be empty`)
        if (entry.includes('\u0000')) throw new Error(`policy \`${key}\` entries must not contain NUL`)
      }
      return entries
    }
    return entries.filter(entry => entry !== '')
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`policy \`${key}\` must be an integer`)
  }
  if (value < spec.min || value > spec.max) {
    throw new Error(`policy \`${key}\` must be between ${spec.min} and ${spec.max}`)
  }
  return value
}

/**
 * Read the policy document, ignoring anything unreadable.
 *
 * A corrupt or half-written file must not take the session down: unknown keys and
 * invalid values fall back to their defaults, and the caller can see which keys
 * were rejected.
 *
 * @param {string} storeRoot store root directory.
 * @returns {{ values: Record<string, unknown>, rejected: { key: string, note: string }[], exists: boolean }} document.
 */
export function readPolicy(storeRoot) {
  const values = policyDefaults()
  const rejected = []
  const path = policyPath(storeRoot)
  if (!existsSync(path)) return { values, explicit: [], rejected, exists: false }
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { values, explicit: [], rejected: [{ key: '*', note: `unreadable: ${error.message}` }], exists: true }
  }
  const explicit = []
  for (const [key, value] of Object.entries(raw ?? {})) {
    try {
      values[key] = validatePolicyValue(key, value)
      explicit.push(key)
    } catch (error) {
      rejected.push({ key, note: error.message })
    }
  }
  return { values, explicit, rejected, exists: true }
}

/**
 * Merge a patch into the stored policy and write it back.
 * @param {string} storeRoot store root directory.
 * @param {Record<string, unknown>} patch keys to change; `null` resets a key.
 * @returns {{ values: Record<string, unknown>, changed: string[], rejected: { key: string, note: string }[] }} result.
 */
export function writePolicy(storeRoot, patch) {
  const current = readPolicy(storeRoot)
  // The document holds only what was actually chosen. Writing every default would
  // pin today's defaults forever and make "explicit" indistinguishable from
  // "default" — the two things a settings page has to tell apart.
  const explicit = new Map()
  const { reset } = splitReset(patch)
  const changed = []
  const rejected = []
  for (const [key, value] of Object.entries(current.values)) {
    if (current.explicit.includes(key)) explicit.set(key, value)
  }
  for (const key of reset) {
    try {
      validatePolicyValue(key, POLICY_SCHEMA[key]?.default)
      if (explicit.delete(key)) changed.push(key)
    } catch (error) {
      rejected.push({ key, note: error.message })
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    if (key.startsWith('reset.')) continue
    try {
      const next = validatePolicyValue(key, value)
      if (JSON.stringify(explicit.get(key)) !== JSON.stringify(next)) {
        explicit.set(key, next)
        changed.push(key)
      }
    } catch (error) {
      rejected.push({ key, note: error.message })
    }
  }
  writeAtomic(policyPath(storeRoot), sortKeys(Object.fromEntries(explicit)))
  return { values: readPolicy(storeRoot).values, changed, rejected }
}

/** Split `reset.<key>: true` entries out of a patch. */
function splitReset(patch) {
  const reset = []
  for (const [key, value] of Object.entries(patch)) {
    if (!key.startsWith('reset.')) continue
    if (value === true || value === 'true') reset.push(key.slice('reset.'.length))
  }
  return { reset }
}

/** Stable key order, so the file diffs cleanly. */
function sortKeys(values) {
  const sorted = {}
  for (const key of Object.keys(values).sort()) sorted[key] = values[key]
  return sorted
}

/**
 * Overlay a policy document onto a resolved config.
 *
 * Only explicitly saved keys override installation defaults. Schema validation
 * happens when reading/writing policy; installation defaults are not hard caps.
 *
 * @param {object} config resolved config from `resolveConfig`.
 * @param {Record<string, unknown>} values policy values.
 * @returns {object} a config-shaped object with the policy applied.
 */
export function applyPolicy(config, values, explicit) {
  if (values === undefined || values === null) return config
  // Only keys the document actually sets may win: an absent policy file must
  // leave the installed config exactly as the profile wrote it.
  const set = explicit === undefined ? Object.keys(values) : explicit
  const pick = key => (set.includes(key) ? values[key] : undefined)
  const maxChars = pick('cards.maxChars')
  const head = maxChars === undefined ? config.headChars : Math.max(1, Math.round(maxChars * 0.7))
  const tail = maxChars === undefined ? config.tailChars : Math.max(0, maxChars - head)
  return {
    ...config,
    protectedContextEnabled: pick('protected.enabled') ?? config.protectedContextEnabled ?? true,
    protectedMaxBytes: pick('protected.maxBytes') ?? config.protectedMaxBytes ?? 262144,
    protectedFiles: pick('protected.files') ?? config.protectedFiles ?? [],
    adaptiveCards: pick('cards.adaptive') ?? config.adaptiveCards,
    cardBudgetShare: pick('cards.budgetShare') ?? config.cardBudgetShare,
    maxCardsPerPass: pick('cards.maxPerStep') ?? config.maxCardsPerPass,
    maxCardsPerSession: pick('cards.maxPerSession') ?? config.maxCardsPerSession,
    headChars: head,
    tailChars: tail,
    thresholdChars: pick('cards.thresholdChars') ?? config.thresholdChars,
    l3BudgetShare: pick('lanes.budgetShare') ?? config.l3BudgetShare,
    keepRecentResults: pick('lanes.keepRecent') ?? config.keepRecentResults,
    protectedTools: pick('lanes.protectedTools') ?? config.protectedTools,
    l1Anchors: pick('l1.anchors') ?? config.l1Anchors,
    l1AnchorMaxIds: pick('l1.anchorMaxIds') ?? config.l1AnchorMaxIds,
    allowSubagentCards: pick('subagents.allowCards') ?? config.allowSubagentCards ?? true,
    allowSubagentRecall: pick('subagents.allowRecall') ?? config.allowSubagentRecall ?? true,
    sharingScope: pick('sharing.scope') ?? config.sharingScope ?? 'none',
    recallBudgetChars: pick('recall.budgetChars') ?? config.recallBudgetChars,
    cacheAware: pick('lanes.cacheAware') ?? config.cacheAware,
    cacheFactor: pick('lanes.cacheFactor') ?? config.cacheFactor,
    allowPolicyWrites: pick('tools.allowPolicyWrites') ?? config.allowPolicyWrites ?? false,
    maxSurfaceTokens: pick('lanes.maxSurfaceTokens') ?? config.maxSurfaceTokens,
  }
}

/** Convert an installed or effective config to the dotted keys used by settings. */
export function valuesForConfig(config) {
  return {
    'protected.enabled': config.protectedContextEnabled ?? true,
    'protected.maxBytes': config.protectedMaxBytes ?? 262144,
    'protected.files': [...(config.protectedFiles ?? [])],
    'cards.adaptive': config.adaptiveCards,
    'cards.budgetShare': config.cardBudgetShare,
    'cards.maxPerStep': config.maxCardsPerPass,
    'cards.maxPerSession': config.maxCardsPerSession,
    'cards.maxChars': config.headChars + config.tailChars,
    'cards.thresholdChars': config.thresholdChars,
    'lanes.budgetShare': config.l3BudgetShare,
    'lanes.keepRecent': config.keepRecentResults,
    'lanes.protectedTools': [...config.protectedTools],
    'l1.anchors': config.l1Anchors,
    'l1.anchorMaxIds': config.l1AnchorMaxIds,
    'subagents.allowCards': config.allowSubagentCards ?? true,
    'subagents.allowRecall': config.allowSubagentRecall ?? true,
    'sharing.scope': config.sharingScope ?? 'none',
    'recall.budgetChars': config.recallBudgetChars,
    'lanes.cacheAware': config.cacheAware,
    'lanes.cacheFactor': config.cacheFactor,
    'tools.allowPolicyWrites': config.allowPolicyWrites ?? false,
    'lanes.maxSurfaceTokens': config.maxSurfaceTokens,
  }
}

/** Effective settings: saved keys override installation defaults, never schema defaults. */
export function policyValuesFor(config, policy) {
  return valuesForConfig(applyPolicy(config, policy.values, policy.explicit))
}
