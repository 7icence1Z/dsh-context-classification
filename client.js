// dsh-context-classification — the composer pill and its panel.
//
// A button under the input box that says how much of the window the index is
// holding, and opens a small panel with the lane split, one row per card, and the
// policy in force. The data comes from the same `/context --json` snapshot the
// chat command shows, so the panel and the command can never disagree.
//
// It is a lazy factory: nothing here touches the client context until apply runs,
// and the component renders nothing at all when the session does not have the
// pieces it needs. A broken panel must not sit in the composer of every session.
window.__ModuleLoader__.load({
  id: 'dsh-context-classification',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement

    var SLOT = 'conversation.composer.dock'
    var ORDER = 2
    var NS = 'context-classification'

    var C = {
      text: 'var(--dsh-text-primary, #c9d1d9)',
      dim: 'var(--dsh-text-secondary, #8b949e)',
      faint: 'var(--dsh-text-tertiary, #6e7681)',
      line: 'var(--dsh-border, #30363d)',
      bg: 'var(--dsh-bg-elevated, #161b22)',
      accent: 'var(--dsh-accent, #58a6ff)',
      good: '#3fb950',
    }

    function pct(part, total) {
      return total === 0 ? 0 : (part / total) * 100
    }

    function num(value) {
      return Number(value || 0).toLocaleString('en-US')
    }

    /** The pill itself: a count when we have one, a neutral label before that. */
    function Pill(props) {
      var state = props.state
      var open = props.open
      var snap = state.snapshot
      var label = snap
        ? snap.cards.length + ' cards · ' + pct(snap.lanes.reduce(function (sum, lane) {
          return sum + (lane.key === 'cards' ? lane.chars : 0)
        }, 0), snap.totalChars).toFixed(0) + '%'
        : 'context'
      return h('button', {
        type: 'button',
        onClick: props.onToggle,
        title: 'context-classification — lanes, cards, policy',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          height: '24px',
          padding: '0 9px',
          borderRadius: '999px',
          border: '1px solid ' + (open ? C.accent : C.line),
          background: open ? 'rgba(88,166,255,.12)' : 'transparent',
          color: open ? C.accent : C.dim,
          font: '12px/1 ui-sans-serif, system-ui, sans-serif',
          cursor: 'pointer',
        },
      }, h('span', { 'aria-hidden': 'true', style: { fontSize: '13px' } }, '▤'), h('span', null, label))
    }

    function LaneRows(props) {
      var snap = props.snapshot
      return h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
        h('tbody', null, snap.lanes.filter(function (lane) {
          return lane.chars > 0
        }).map(function (lane) {
          var share = pct(lane.chars, snap.totalChars)
          return h('tr', { key: lane.key },
            h('td', { style: { padding: '3px 0', color: C.dim, whiteSpace: 'nowrap' } }, lane.label),
            h('td', { style: { padding: '3px 8px', width: '45%' } },
              h('span', { style: { display: 'block', height: '6px', background: '#21262d', borderRadius: '999px', overflow: 'hidden' } },
                h('span', { style: { display: 'block', height: '100%', width: share.toFixed(1) + '%', background: C.accent } }))),
            h('td', { style: { padding: '3px 0', textAlign: 'right', color: C.text, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
              share.toFixed(1) + '%  ' + num(lane.chars) + 'c'))
        })))
    }

    function CardRows(props) {
      var cards = props.cards
      if (cards.length === 0) {
        return h('div', { style: { color: C.faint, fontSize: '12px', padding: '4px 0' } }, 'no cards yet')
      }
      return h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
        h('tbody', null, cards.map(function (card) {
          var saved = Math.max(0, card.chars - card.cardChars)
          return h('tr', { key: card.id },
            h('td', { style: { padding: '2px 0', color: C.faint, fontFamily: 'ui-monospace, monospace' } }, card.id),
            h('td', { style: { padding: '2px 8px', color: C.dim } }, card.tool || 'user'),
            h('td', { style: { padding: '2px 0', textAlign: 'right', color: C.text, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
              num(card.chars) + 'c → ' + (card.cardChars === 0 ? '—' : num(card.cardChars) + 'c')),
            h('td', { style: { padding: '2px 0 2px 8px', textAlign: 'right', color: saved > 0 ? C.good : C.faint, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
              saved > 0 ? '−' + num(saved) : ''))
        })))
    }

    /** One line per harness-written source kind, so "summary 40%" can be read. */
    function KindRows(props) {
      var kinds = props.kinds || []
      if (kinds.length === 0) return null
      return h('div', { style: { color: C.faint, fontSize: '11px', lineHeight: 1.6 } },
        kinds.map(function (entry) {
          return h('div', { key: entry.kind }, entry.kind + ': ' + entry.nodes + ' nodes, ' + num(entry.chars) + ' chars')
        }))
    }

    function Panel(props) {
      var snap = props.snapshot
      if (!snap) {
        return h('div', { style: { padding: '10px 12px', color: props.error ? '#f85149' : C.dim, fontSize: '12px' } },
          props.error || 'reading the index…')
      }
      var section = function (title, child) {
        return h('div', { style: { marginTop: '10px' } },
          h('div', { style: { color: C.faint, fontSize: '10px', letterSpacing: '.06em', textTransform: 'uppercase', marginBottom: '4px' } }, title),
          child)
      }
      return h('div', { style: { padding: '10px 12px' } },
        h('div', { style: { display: 'flex', gap: '16px', color: C.text, fontSize: '12px' } },
          h('span', null, num(snap.nodes) + ' nodes'),
          h('span', null, '~' + num(snap.totalTokens) + ' tok'),
          h('span', null, num(snap.stored.count) + ' originals'),
          h('span', { style: { color: C.faint } }, snap.storeKey.slice(0, 18))),
        section('lanes', h(LaneRows, { snapshot: snap })),
        section('summary lane by source kind', h(KindRows, { kinds: snap.summaryKinds })),
        section('index cards (' + snap.cards.length + ')', h(CardRows, { cards: snap.cards })),
        section('policy', h('div', { style: { color: C.faint, fontSize: '11px', lineHeight: 1.6 } },
          Object.keys(snap.policy).filter(function (key) {
            return typeof snap.policy[key] !== 'function'
          }).map(function (key) {
            var set = snap.explicit.indexOf(key) >= 0
            return h('div', { key: key }, h('span', { style: { fontFamily: 'ui-monospace, monospace', color: set ? C.accent : C.dim } }, key),
              ' = ' + String(snap.policy[key]) + (set ? '' : '  (default)'))
          }))),
        h('div', { style: { marginTop: '10px', color: C.faint, fontSize: '10px' } },
          snap.storeRoot + ' · change it with context_policy'))
    }

    /**
     * The pill plus its panel. Everything the panel needs comes from one
     * `/context --json` call, taken when it opens and on an explicit refresh —
     * a command execution is a logged session record, so polling is not an option.
     */
    function makeDock(ctx) {
      return function Dock(props) {
        var sessionId = props.sessionId || (props.session && props.session.id)
        var openState = React.useState(false)
        var open = openState[0]
        var setOpen = openState[1]
        var stateRef = React.useState({ snapshot: null, error: '', busy: false })
        var state = stateRef[0]
        var setState = stateRef[1]

        var load = React.useCallback(function () {
          var remote = ctx.get('remote')
          var commands = remote && remote.commands
          if (!commands || typeof commands.execute !== 'function' || !sessionId) {
            setState({ snapshot: null, error: 'this session has no command channel', busy: false })
            return
          }
          setState(function (prev) {
            return { snapshot: prev.snapshot, error: '', busy: true }
          })
          Promise.resolve(commands.execute(sessionId, '/context --json', [])).then(function (result) {
            if (!result || !result.ok) {
              throw new Error((result && result.error && result.error.message) || 'command failed')
            }
            var text = (result.value && result.value.text) || ''
            var body = text.slice(text.indexOf('{'))
            setState({ snapshot: JSON.parse(body), error: '', busy: false })
          }).catch(function (error) {
            setState({ snapshot: null, error: String(error && error.message ? error.message : error), busy: false })
          })
        }, [ctx, sessionId])

        var toggle = function () {
          if (!open) load()
          setOpen(!open)
        }

        if (!sessionId) return null

        return h('div', { style: { position: 'relative', display: 'inline-block' } },
          h(Pill, { state: state, open: open, onToggle: toggle }),
          open ? h('div', {
            style: {
              position: 'absolute',
              bottom: '30px',
              left: 0,
              width: '420px',
              maxHeight: '360px',
              overflowY: 'auto',
              background: C.bg,
              border: '1px solid ' + C.line,
              borderRadius: '10px',
              boxShadow: '0 8px 24px rgba(0,0,0,.45)',
              zIndex: 40,
            },
          },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 12px', borderBottom: '1px solid ' + C.line } },
            h('span', { style: { color: C.dim, fontSize: '11px' } }, 'context-classification'),
            h('button', {
              type: 'button',
              onClick: load,
              style: { background: 'transparent', border: 0, color: C.accent, fontSize: '11px', cursor: 'pointer' },
            }, state.busy ? 'reading…' : 'refresh')),
          h(Panel, { snapshot: state.snapshot, error: state.error })) : null)
      }
    }

    function apply(ctx) {
      var Dock = makeDock(ctx)
      ctx.slots.inject(SLOT, function* () {
        yield ctx.slots.register({
          name: SLOT,
          id: 'context-classification.cards',
          order: ORDER,
          inject: function (sessionId) {
            return { sessionId: sessionId }
          },
        }, Dock)
      })
    }

    return { apply: apply, inject: ['slots'] }
  },
})
