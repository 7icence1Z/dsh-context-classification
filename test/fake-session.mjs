/**
 * Minimal stand-in for the harness Session, used by the tests only.
 *
 * It enforces the subset of the surface contract that this plugin relies on, in
 * the shape real logs use (verified against `session.v4.jsonl.zstd`):
 *
 * - `user/message` data *is* the message (`{ id, role, content, source }`);
 *   every other surface event nests it under `data.message`.
 * - a replacement covers exactly one current node of the same type, keeps every
 *   field except `content`, cites the shadowed seq through `sourceEventSeqs`,
 *   and points at an earlier event.
 * - only surface-eligible types may join the surface at all.
 *
 * The real session relaxes the content-only rule for non-`tool/result` types;
 * this fake applies it everywhere, which is stricter than the harness, so a
 * plugin change that would fail live fails here first.
 */

/** Runtime counterpart of the message-producing event union. */
const SURFACE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

export class FakeSession {
  constructor(id = 'sess-1') {
    this.id = id
    this.events = []
    /** seq -> the replacement currently standing in for that node. */
    this.materialized = new Map()
    this.nodes = []
    this.turn = 1
  }

  get surface() {
    return { nodes: [...this.nodes] }
  }

  eventAt(seq) {
    return this.materialized.get(seq) ?? this.events[seq]
  }

  deriveEventMessage(event) {
    if (event === null || event === undefined) return null
    if (event.type === 'user/message') return event.data
    return event.data?.message ?? null
  }

  append(type, data, opts) {
    const seq = this.events.length
    if (opts?.surfaceOp !== undefined) {
      const { op, startSeq, endSeq } = opts.surfaceOp
      if (op !== 'replace') throw new Error(`unsupported surface op ${op}`)
      if (startSeq !== endSeq) throw new Error('surface replacement must cover exactly one current node')
      if (startSeq >= seq) throw new Error('surface replacement must reference an earlier event')
      const original = this.events[startSeq]
      if (original?.type !== type) throw new Error('replacement must target a current node of the same type')
      // The real session only pins the rest of a `tool/result` rewrite
      // (`surface.ts` assertToolResultRewrite). A `user/message` replacement may
      // change its source as well, which is what the anchor copy relies on.
      if (type === 'tool/result') {
        const strip = candidate => ({ ...candidate.data, message: { ...candidate.data.message, content: null } })
        if (JSON.stringify(strip(original)) !== JSON.stringify(strip({ data }))) {
          throw new Error('tool/result surface replacement may change only content')
        }
      }
      if (!Array.isArray(opts.sourceEventSeqs)
        || opts.sourceEventSeqs.length !== 1
        || opts.sourceEventSeqs[0] !== startSeq) {
        throw new Error('replacement must cite exactly the shadowed seq')
      }
      const index = this.nodes.indexOf(startSeq)
      if (index < 0) throw new Error('replacement target is not on the surface')
      this.nodes.splice(index, 1, seq)
    } else if (SURFACE_EVENT_TYPES.has(type)) {
      // Log-only events (tool/call, step/start, …) are recorded but never join
      // the surface, exactly as the real session does.
      this.nodes.push(seq)
    }
    const event = { seq, time: 1_700_000_000_000 + seq, type, data, ...opts }
    this.events.push(event)
    // A replacement becomes the node anyone reads back, exactly as the real
    // log does; without this the surface would measure the shadowed text.
    if (opts?.surfaceOp !== undefined) this.materialized.set(opts.surfaceOp.startSeq, event)
    return event
  }

  /**
   * Append a user message in the shape the real log uses.
   * @param {string} text message text.
   * @param {{ source?: object, rich?: object[] }} [extra] attachments and provenance.
   * @returns {object} the appended event.
   */
  pushUser(text, extra = {}) {
    const seq = this.events.length
    return this.append('user/message', {
      content: [{ type: 'text', text }, ...(extra.rich ?? [])],
      source: extra.source ?? { kind: 'user' },
      role: 'user',
      id: `u${seq}`,
    })
  }

  /**
   * Append an assistant message, which is what proves a user message was
   * actually delivered and answered.
   * @param {string} text assistant text.
   * @returns {object} the appended event.
   */
  pushAssistant(text) {
    const seq = this.events.length
    return this.append('assistant/message', {
      turn: this.turn,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      usage: {},
    })
  }

  pushTool(name, callId, text, extra = {}) {
    this.append('tool/call', { turn: this.turn, step: 1, callId, name, arguments: '{}' })
    const content = [{ type: 'text', text }, ...(extra.rich ?? [])]
    return this.append('tool/result', {
      turn: this.turn,
      step: 1,
      message: {
        id: `t${this.events.length}`,
        role: 'tool',
        toolCallId: callId,
        content,
        isError: extra.isError === true,
        source: { kind: 'tool', callId },
      },
      ...(extra.isError === true ? { error: { name: 'Boom', code: 'E_BOOM' } } : {}),
      ...(extra.meta !== undefined ? { meta: extra.meta } : {}),
    })
  }

  resultSeqs() {
    return this.nodes.filter(seq => this.events[seq]?.type === 'tool/result')
  }

  userSeqs() {
    return this.nodes.filter(seq => this.events[seq]?.type === 'user/message')
  }
}
