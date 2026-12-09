/** A compiler-free Typert contribution shared with the Web client. */
export function settingsRemoteContribution() {
  // Keep this factory self-contained: the plain-JS client embeds the same function.
  function parsePatch(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('Settings patch must be a flat JSON object')
    }
    const patch = {}
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        throw new TypeError('Invalid settings key: ' + key)
      }
      if (!(item === null || typeof item === 'boolean' ||
          (typeof item === 'number' && Number.isFinite(item)) || typeof item === 'string' ||
          (Array.isArray(item) && item.every(entry => typeof entry === 'string')))) {
        throw new TypeError('Settings values must be JSON scalars or string arrays')
      }
      patch[key] = Array.isArray(item) ? [...item] : item
    }
    return patch
  }
  const patchCodec = {
    mode: 'strict',
    typeSymbol: 'ContextClassificationSettingsPatch',
    create: () => ({ parse: parsePatch }),
    jsonSchema: {
      type: 'object', additionalProperties: { anyOf: [
        { type: 'null' }, { type: 'boolean' }, { type: 'number' }, { type: 'string' },
        { type: 'array', items: { type: 'string' } },
      ] },
    },
  }
  const sessionIdCodec = {
    mode: 'strict',
    typeSymbol: 'ContextClassificationSessionId',
    create: () => ({ parse(value) {
      if (typeof value !== 'string' || value.trim().length === 0 || value.length > 1024) {
        throw new TypeError('Session id must be a non-empty string of at most 1024 characters')
      }
      return value
    } }),
    jsonSchema: { type: 'string', minLength: 1, maxLength: 1024, pattern: '\\S' },
  }
  const make = (method, parameters) => ({
    id: 'dsh-context-classification/settings/' + method,
    service: 'contextClassificationSettings',
    namespace: 'contextClassificationSettings',
    method,
    invocation: { kind: 'direct' },
    parameters,
    result: { mode: 'src-json' },
  })
  return {
    package: 'dsh-context-classification-settings',
    descriptors: [
      make('read', []),
      make('update', [{ name: 'patch', wire: 'patch', source: 'json', codec: patchCodec }]),
      make('status', [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec }]),
    ],
  }
}
