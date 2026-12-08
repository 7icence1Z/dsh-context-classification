/**
 * Minimal stand-in for the harness Session, used by the tests only.
 *
 * It enforces the same surface contract the real session enforces: a
 * `tool/result` replacement covers exactly one current node, keeps every field
 * except `message.content`, and cites the shadowed seq through
 * `sourceEventSeqs`. A plugin change that breaks the contract fails here rather
 * than in a live turn.
 */
export class FakeSession {
  constructor(id = 'sess-1') {
    this.id = id
    this.events = []
    this.nodes = []
  }

  get surface() {
    return { nodes: [...this.nodes] }
  }

  eventAt(seq) {
    return this.events[seq]
  }

  deriveEventMessage(event) {
    return event?.data?.message ?? null
  }

  append(type, data, opts) {
    const seq = this.events.length
    if (opts?.surfaceOp !== undefined) {
      const { op, startSeq, endSeq } = opts.surfaceOp
      if (op !== 'replace') throw new Error(`unsupported surface op ${op}`)
      const original = this.events[startSeq]
      if (original?.type !== type) throw new Error('replacement must target a current node of the same type')
      if (startSeq !== endSeq) throw new Error('tool/result replacement must rewrite exactly one current node')
      const strip = value => ({ ...value.data, message: { ...value.data.message, content: null } })
      if (JSON.stringify(strip(original)) !== JSON.stringify({ ...data, message: { ...data.message, content: null } })) {
        throw new Error('tool/result surface replacement may change only content')
      }
      if (!Array.isArray(opts.sourceEventSeqs) || opts.sourceEventSeqs[0] !== startSeq) {
        throw new Error('replacement must cite the shadowed seq')
      }
      const index = this.nodes.indexOf(startSeq)
      if (index < 0) throw new Error('replacement target is not on the surface')
      this.nodes.splice(index, 1, seq)
    } else {
      this.nodes.push(seq)
    }
    const event = { seq, type, data, ...opts }
    this.events.push(event)
    return event
  }

  pushUser(text) {
    return this.append('user/message', {
      turn: 1,
      step: 0,
      message: { id: `u${this.events.length}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    })
  }

  pushTool(name, callId, text, extra = {}) {
    this.append('tool/call', { turn: 1, step: 1, callId, name, arguments: '{}' })
    const content = [{ type: 'text', text }, ...(extra.rich ?? [])]
    return this.append('tool/result', {
      turn: 1,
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
}
