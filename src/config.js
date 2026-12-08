/**
 * Configuration resolution for dsh-context-classification.
 *
 * The plugin declares no schemastery `Config`, so the loader hands the raw row
 * config to `apply()`. Unknown keys are rejected instead of silently ignored:
 * a typo in a patch layer must fail loudly, not quietly disable the lane.
 *
 * @module dsh-context-classification/config
 */

/** Character budgets are Unicode code points, counted with `Array.from`. */
export const DEFAULTS = Object.freeze({
  /** Master switch; false leaves the surface untouched. */
  enabled: true,
  /** Card-ify a text result whose code-point length exceeds this. */
  thresholdChars: 4096,
  /** Leading characters kept verbatim on the card. */
  headChars: 700,
  /** Trailing characters kept verbatim on the card. */
  tailChars: 300,
  /** Newest results left untouched so the model sees the step it just ran. */
  keepRecentResults: 2,
  /** Upper bound on replacements landed during one model step. */
  maxCardsPerPass: 6,
  /** Card-ify above this even when the result is still recent; 0 disables. */
  hardLimitChars: 60000,
  /** Head kept for a hard-limit card. */
  hardLimitHeadChars: 2000,
  /** Tail kept for a hard-limit card. */
  hardLimitTailChars: 1000,
  /** Tool names whose output is never card-ified. */
  protectedTools: [],
  /** Maximum characters one `context_recall` may return. */
  recallBudgetChars: 20000,
  /** Originals directory; '' resolves to $DSH_HOME/storages/context-classification. */
  storeDir: '',
  /** Skip the rewrite when it would save fewer characters than this. */
  minSavingsChars: 800,
})

const NUMBER_FIELDS = [
  'thresholdChars',
  'headChars',
  'tailChars',
  'keepRecentResults',
  'maxCardsPerPass',
  'hardLimitChars',
  'hardLimitHeadChars',
  'hardLimitTailChars',
  'recallBudgetChars',
  'minSavingsChars',
]

/** Conservative card overhead: markers, size line, and the recall hint. */
const CARD_OVERHEAD_CHARS = 420

function requireInteger(key, value, min) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`context-classification: \`${key}\` must be an integer (got ${JSON.stringify(value)})`)
  }
  if (value < min) {
    throw new Error(`context-classification: \`${key}\` must be >= ${min} (got ${value})`)
  }
  return value
}

/**
 * Resolve and validate one row config.
 * @param {Record<string, unknown>} [raw] the row's `config` object.
 * @returns {Readonly<typeof DEFAULTS>} resolved configuration.
 */
export function resolveConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('context-classification: config must be an object')
  }
  const known = new Set(Object.keys(DEFAULTS))
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) {
      throw new Error(`context-classification: unknown config key \`${key}\`; known keys: ${[...known].sort().join(', ')}`)
    }
  }

  const config = { ...DEFAULTS }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') throw new Error('context-classification: `enabled` must be a boolean')
    config.enabled = raw.enabled
  }
  for (const key of NUMBER_FIELDS) {
    if (raw[key] !== undefined) config[key] = requireInteger(key, raw[key], 0)
  }
  if (config.thresholdChars < 256) throw new Error('context-classification: `thresholdChars` must be >= 256')
  if (config.maxCardsPerPass < 1 && config.enabled) {
    throw new Error('context-classification: `maxCardsPerPass` must be >= 1')
  }
  if (config.recallBudgetChars < 500) throw new Error('context-classification: `recallBudgetChars` must be >= 500')
  if (raw.protectedTools !== undefined) {
    if (!Array.isArray(raw.protectedTools) || raw.protectedTools.some(name => typeof name !== 'string')) {
      throw new Error('context-classification: `protectedTools` must be an array of tool names')
    }
    config.protectedTools = [...raw.protectedTools]
  }
  if (raw.storeDir !== undefined) {
    if (typeof raw.storeDir !== 'string') throw new Error('context-classification: `storeDir` must be a string')
    config.storeDir = raw.storeDir.trim()
  }

  // A card must be strictly smaller than the result that triggered it, so the
  // rewrite converges instead of re-triggering on its own output.
  const cardChars = config.headChars + config.tailChars + CARD_OVERHEAD_CHARS
  if (config.enabled && cardChars >= config.thresholdChars) {
    throw new Error(
      `context-classification: headChars + tailChars + ${CARD_OVERHEAD_CHARS} must stay below ` +
      `thresholdChars (${cardChars} >= ${config.thresholdChars}); lower the excerpts or raise the threshold`,
    )
  }
  return Object.freeze(config)
}

export { CARD_OVERHEAD_CHARS }
