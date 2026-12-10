/** Session-independent settings API over the official Typert Gateway. */
import { settingsRemoteContribution } from './settings-contract.js'
import { contextSnapshot } from './commands.js'
import { POLICY_SCHEMA, readPolicy, writePolicy, validatePolicyValue, valuesForConfig, policyValuesFor } from './policy.js'

export function registerSettings(ctx, { config, store, getProtectedStatus }) {
  const contribution = settingsRemoteContribution()
  const parsePatch = contribution.descriptors[1].parameters[0].codec.create().parse
  const parseSessionId = contribution.descriptors[2].parameters[0].codec.create().parse
  let statusCache = new WeakMap()
  const service = {
    status(input) {
      const sessionId = parseSessionId(input)
      const session = ctx.sessions.get(sessionId)
      if (!session) throw new Error('Session is not loaded: ' + sessionId)
      const nodes = session.surface?.nodes
      const events = Array.isArray(session.events) ? session.events : Array.isArray(session.log) ? session.log : null
      const revision = [nodes?.length ?? 0, nodes?.[nodes.length - 1] ?? -1, events?.length ?? -1]
      const cached = statusCache.get(session)
      const now = Date.now()
      if (cached && now - cached.at < 1000 && cached.revision.every((value, index) => value === revision[index])) {
        return typeof getProtectedStatus === 'function' ? { ...cached.snapshot, protected: getProtectedStatus(session) } : cached.snapshot
      }
      const snapshot = contextSnapshot({ config, store, getProtectedStatus }, session, { includeArchive: false })
      statusCache.set(session, { at: now, revision, snapshot })
      return snapshot
    },
    read() {
      const policy = readPolicy(store.root)
      return {
        values: policyValuesFor(config, policy),
        defaults: valuesForConfig(config),
        explicit: policy.explicit,
      }
    },
    update(input) {
      const patch = parsePatch(input)
      // Validate every key before persistence: a mixed invalid patch is atomic.
      for (const [key, value] of Object.entries(patch)) {
        if (!Object.hasOwn(POLICY_SCHEMA, key)) throw new TypeError('Unknown setting: ' + key)
        if (value !== null) validatePolicyValue(key, value)
      }
      const storagePatch = Object.fromEntries(Object.entries(patch).map(([key, value]) =>
        value === null ? ['reset.' + key, true] : [key, value]))
      const result = writePolicy(store.root, storagePatch)
      if (result.rejected.length) {
        throw new Error(result.rejected.map(entry => entry.key + ': ' + entry.note).join('; '))
      }
      statusCache = new WeakMap()
      return service.read()
    },
  }
  service.typertRemote = Object.freeze({
    service,
    serviceKey: 'contextClassificationSettings',
    namespace: 'contextClassificationSettings',
  })
  // Cordis provide declares a service and owns its lifecycle; set alone cannot.
  ctx.provide('contextClassificationSettings', service)
  // Explicit descriptors avoid decorator syntax, imports, and compiler metadata.
  ctx.typert.register({
    package: contribution.package,
    face: 'host',
    schemas: [],
    invocations: contribution.descriptors,
  })
  return service
}
