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
  thresholdChars: 2048,
  /** Prioritize task evidence and failures within the existing size limits. */
  adaptiveCards: true,
  /** Soft share of visible characters taken by tool cards, 0 disables reductions. */
  cardBudgetShare: 15,
  /** Leading characters kept verbatim on the card. */
  headChars: 700,
  /** Trailing characters kept verbatim on the card. */
  tailChars: 300,
  /** Newest results left untouched so the model sees the step it just ran. */
  keepRecentResults: 1,
  /** Upper bound on replacements landed during one model step. */
  maxCardsPerPass: 16,
  maxCardsPerSession: 0,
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
  /**
   * Ceiling for the model-facing surface, in estimated tokens. The pass
   * escalates to an emergency rewrite when the window exceeds it, so a long
   * turn cannot grow past what the provider accepts. 0 disables the ceiling.
   */
  maxSurfaceTokens: 128000,
  /** Originals directory; '' resolves to $DSH_HOME/storages/context-classification. */
  storeDir: '',
  /** Skip the rewrite when it would save fewer characters than this. */
  minSavingsChars: 800,
  /**
   * Ceiling for L3 inside the window, as a percentage of all surface
   * characters. Above it, the oldest small results are carded too; a per-item
   * threshold alone never fires on a long tail of medium outputs. 0 disables.
   */
  l3BudgetShare: 40,
  /** A budget pass may not card a result unless it removes at least this much. */
  minStubSavings: 200,
  /**
   * Preserve the configured project rule files verbatim. Applicable project rule
   * files are resolved by cwd and revalidated before requests; raw text is never
   * truncated (an over-budget request is refused instead).
   */
  protectedContextEnabled: true,
  /** Total capacity for protected content in UTF-8 bytes; above it a request is refused. */
  protectedMaxBytes: 262144,
  /**
   * Project-relative rule file paths as the caller wrote them. Deliberately not
   * resolved here: the caller owns the project root and the scope it implies.
   */
  protectedFiles: Object.freeze([]),
  /** Archive user messages for verbatim recall; compaction checkpoints remain untouched. */
  l1Anchors: true,
  /** Legacy anchor-list limit, retained for configuration compatibility. */
  l1AnchorMaxIds: 12,
  /** Skip a historical rewrite when it would re-prefill more than it saves. */
  cacheAware: true,
  /** Break-even in turns: rewrite only when saved x factor >= the suffix it invalidates. */
  cacheFactor: 3,
})

const NUMBER_FIELDS = [
  'thresholdChars',
  'cardBudgetShare',
  'headChars',
  'tailChars',
  'keepRecentResults',
  'maxCardsPerSession',
  'maxCardsPerPass',
  'maxSurfaceTokens',
  'hardLimitChars',
  'hardLimitHeadChars',
  'hardLimitTailChars',
  'recallBudgetChars',
  'minSavingsChars',
  'l3BudgetShare',
  'minStubSavings',
  'l1AnchorMaxIds',
  'cacheFactor',
  'protectedMaxBytes',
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
 * Validate the protected rule-file list without touching the filesystem.
 *
 * Entries stay project-relative strings: resolving them belongs to the caller,
 * which knows the project root and the scope a path may reach.
 */
function requireProtectedFiles(value) {
  if (!Array.isArray(value)) {
    throw new Error('context-classification: `protectedFiles` must be an array of project-relative paths')
  }
  const files = value.map((entry) => {
    if (typeof entry !== 'string') {
      throw new Error('context-classification: `protectedFiles` entries must be strings')
    }
    const trimmed = entry.trim()
    if (trimmed === '') {
      throw new Error('context-classification: `protectedFiles` entries must not be empty')
    }
    if (trimmed.includes('\u0000')) {
      throw new Error('context-classification: `protectedFiles` entries must not contain NUL')
    }
    return trimmed
  })
  return Object.freeze(files)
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
  for (const key of ['enabled', 'l1Anchors', 'cacheAware', 'protectedContextEnabled', 'adaptiveCards']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'boolean') throw new Error(`context-classification: \`${key}\` must be a boolean`)
    config[key] = raw[key]
  }
  for (const key of NUMBER_FIELDS) {
    if (raw[key] !== undefined) config[key] = requireInteger(key, raw[key], 0)
  }
  if (config.cardBudgetShare > 100) throw new Error('context-classification: `cardBudgetShare` must be between 0 and 100')
  if (config.protectedMaxBytes < 1024 || config.protectedMaxBytes > 4194304) {
    throw new Error(
      `context-classification: \`protectedMaxBytes\` must be between 1024 and 4194304 bytes (got ${config.protectedMaxBytes})`,
    )
  }
  if (raw.protectedFiles !== undefined) config.protectedFiles = requireProtectedFiles(raw.protectedFiles)
  if (config.thresholdChars < 256) throw new Error('context-classification: `thresholdChars` must be >= 256')
  if (config.maxCardsPerPass < 1 && config.enabled) {
    throw new Error('context-classification: `maxCardsPerPass` must be >= 1')
  }
  if (config.recallBudgetChars < 500) throw new Error('context-classification: `recallBudgetChars` must be >= 500')
  if (config.l3BudgetShare > 100) throw new Error('context-classification: `l3BudgetShare` must be a percentage (0-100)')
  if (config.cacheFactor < 1) throw new Error('context-classification: `cacheFactor` must be >= 1')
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
