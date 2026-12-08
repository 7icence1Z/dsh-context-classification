// dsh-context-classification — the composer pill, its panel, and the settings page.
//
// A button under the input box that says how much of the window the index is
// holding. Clicking it opens a small panel with the lane split, one row per card,
// and the policy in force. The same data answers `/context --json` in the chat,
// so the panel and the command can never disagree.
//
// The panel is a portal on document.body: the composer dock clips its children,
// so a panel positioned inside it is invisible and the button looks dead. It
// closes on Escape and on a click outside, like the usage pill it sits next to.
//
// The settings page edits policy one key at a time through the same command
// bridge (`/context set <key> <value>`), because the policy file is the live
// operating shape and a form that wrote somewhere else would be a second truth.
//
// Lazy factory: nothing here touches the client context until apply runs, and no
// component renders anything it cannot back with data.
window.__ModuleLoader__.load({
  id: 'dsh-context-classification',
  factory: function (require) {
    var React = require('react')
    // `react-dom` is a baseline module for the shipped chat UI, but a third-party
    // bundle is not guaranteed to see it. Without it the panel renders inline,
    // where the composer can clip it — a degraded panel beats no pill at all.
    var ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = null
    }
    var h = React.createElement

    var DOCK = 'conversation.composer.dock'
    var SECTION = 'settings.section'
    var NS = 'dsh-context-classification'
    var SECTION_ID = 'dsh-context-classification'

    var C = {
      text: 'var(--dsh-text-primary, #c9d1d9)',
      dim: 'var(--dsh-text-secondary, #8b949e)',
      faint: 'var(--dsh-text-tertiary, #6e7681)',
      line: 'var(--dsh-border, #30363d)',
      bg: 'var(--dsh-bg-elevated, #161b22)',
      accent: 'var(--dsh-accent, #58a6ff)',
      good: '#3fb950',
      bad: '#f85149',
    }

    var GROUP_ORDER = ['cards', 'lanes', 'l1', 'subagents', 'sharing', 'recall']

    function pct(part, total) {
      return total === 0 ? 0 : (part / total) * 100
    }

    function num(value) {
      return Number(value || 0).toLocaleString('en-US')
    }

    function mono(size) {
      return { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: size || '12px' }
    }

    function keysOf(policy) {
      return Object.keys(policy || {}).filter(function (key) {
        return typeof policy[key] !== 'function' && key.indexOf('storeKey') !== 0
      })
    }

    function groupOf(key) {
      return String(key).split('.')[0]
    }

    /** One `/context ...` call. Rejects with a readable message. */
    function callContext(ctx, sessionId, line) {
      var remote = ctx.get('remote')
      var commands = remote && remote.commands
      if (!commands || typeof commands.execute !== 'function') {
        return Promise.reject(new Error('this session has no command channel'))
      }
      if (!sessionId) return Promise.reject(new Error('no session id'))
      return Promise.resolve(commands.execute(sessionId, line, [])).then(function (result) {
        if (!result || !result.ok) {
          throw new Error((result && result.error && result.error.message) || 'command failed')
        }
        var text = (result.value && result.value.text) || ''
        var start = text.indexOf('{')
        if (start < 0) throw new Error(text || 'empty reply')
        return JSON.parse(text.slice(start))
      })
    }

    /** The session the settings page should talk to: the most recent active one. */
    function activeSessionId(ctx) {
      try {
        var sessions = ctx.get('sessions')
        var list = sessions && sessions.list && sessions.list.getSnapshot()
        if (!Array.isArray(list)) return null
        var active = list.filter(function (entry) {
          return entry && (entry.active === true || entry.isActive === true)
        })[0]
        var pick = active || list[0]
        return pick ? (pick.id || pick.sessionId || null) : null
      } catch {
        return null
      }
    }

    // ── the pill ──────────────────────────────────────────────────────────

    function Pill(props) {
      var snap = props.snapshot
      var label = 'context'
      if (snap) {
        var cardChars = 0
        snap.lanes.forEach(function (lane) {
          if (lane.key === 'cards') cardChars += lane.chars
        })
        label = snap.cards.length + ' cards · ' + pct(cardChars, snap.totalChars).toFixed(0) + '%'
      }
      return h('button', {
        ref: props.buttonRef,
        type: 'button',
        onClick: props.onToggle,
        title: 'context-classification — lanes, cards, policy',
        'aria-haspopup': 'dialog',
        'aria-expanded': props.open ? 'true' : 'false',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          height: '24px',
          padding: '0 9px',
          borderRadius: '999px',
          border: '1px solid ' + (props.open ? C.accent : C.line),
          background: props.open ? 'rgba(88,166,255,.12)' : 'transparent',
          color: props.open ? C.accent : C.dim,
          font: '12px/1 ui-sans-serif, system-ui, sans-serif',
          cursor: 'pointer',
          pointerEvents: 'auto',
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
            h('td', { style: { padding: '3px 8px', width: '42%' } },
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
            h('td', { style: Object.assign({ padding: '2px 0', color: C.faint }, mono()) }, card.id),
            h('td', { style: { padding: '2px 8px', color: C.dim } }, card.tool || 'user'),
            h('td', { style: { padding: '2px 0', textAlign: 'right', color: C.text, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
              num(card.chars) + 'c → ' + (card.cardChars === 0 ? '—' : num(card.cardChars) + 'c')),
            h('td', { style: { padding: '2px 0 2px 8px', textAlign: 'right', color: saved > 0 ? C.good : C.faint, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
              saved > 0 ? '−' + num(saved) : ''))
        })))
    }

    function KindRows(props) {
      var kinds = props.kinds || []
      if (kinds.length === 0) return null
      return h('div', { style: { color: C.faint, fontSize: '11px', lineHeight: 1.6 } },
        kinds.map(function (entry) {
          return h('div', { key: entry.kind }, entry.kind + ': ' + entry.nodes + ' nodes, ' + num(entry.chars) + ' chars')
        }))
    }

    function section(title, child) {
      return h('div', { style: { marginTop: '10px' } },
        h('div', { style: { color: C.faint, fontSize: '10px', letterSpacing: '.06em', textTransform: 'uppercase', marginBottom: '4px' } }, title),
        child)
    }

    function Panel(props) {
      var snap = props.snapshot
      if (!snap) {
        return h('div', { style: { padding: '10px 12px', color: props.error ? C.bad : C.dim, fontSize: '12px' } },
          props.error || 'reading the index…')
      }
      return h('div', { style: { padding: '10px 12px' } },
        h('div', { style: { display: 'flex', gap: '16px', color: C.text, fontSize: '12px' } },
          h('span', null, num(snap.nodes) + ' nodes'),
          h('span', null, '~' + num(snap.totalTokens) + ' tok'),
          h('span', null, num(snap.stored.count) + ' originals'),
          h('span', { style: Object.assign({ color: C.faint }, mono('11px')) }, String(snap.storeKey).slice(0, 18))),
        section('lanes', h(LaneRows, { snapshot: snap })),
        section('summary lane by source kind', h(KindRows, { kinds: snap.summaryKinds })),
        section('index cards (' + snap.cards.length + ')', h(CardRows, { cards: snap.cards })),
        section('policy', h('div', { style: { color: C.faint, fontSize: '11px', lineHeight: 1.7 } },
          keysOf(snap.policy).filter(function (key) {
            return GROUP_ORDER.indexOf(groupOf(key)) >= 0
          }).map(function (key) {
            var isSet = snap.explicit.indexOf(key) >= 0
            return h('div', { key: key },
              h('span', { style: Object.assign({ color: isSet ? C.accent : C.dim }, mono('11px')) }, key),
              ' = ' + JSON.stringify(snap.policy[key] === undefined ? null : snap.policy[key]) + (isSet ? '' : '  (default)'))
          }))),
        h('div', { style: { marginTop: '10px', color: C.faint, fontSize: '10px' } },
          snap.storeRoot + ' · edit in Settings → Context classification'))
    }

    function makeDock(ctx) {
      return function Dock(props) {
        var sessionId = props.sessionId || (props.session && props.session.id)
        var openState = React.useState(false)
        var open = openState[0]
        var setOpen = openState[1]
        var dataState = React.useState({ snapshot: null, error: '', busy: false })
        var state = dataState[0]
        var setState = dataState[1]
        var anchorState = React.useState(null)
        var anchor = anchorState[0]
        var setAnchor = anchorState[1]
        var buttonRef = React.useRef(null)

        var load = React.useCallback(function () {
          setState(function (prev) {
            return { snapshot: prev.snapshot, error: '', busy: true }
          })
          callContext(ctx, sessionId, '/context --json').then(function (snapshot) {
            setState({ snapshot: snapshot, error: '', busy: false })
          }).catch(function (error) {
            setState({ snapshot: null, error: String(error && error.message ? error.message : error), busy: false })
          })
        }, [sessionId])

        var toggle = React.useCallback(function () {
          if (open) {
            setOpen(false)
            return
          }
          var rect = buttonRef.current && buttonRef.current.getBoundingClientRect
            ? buttonRef.current.getBoundingClientRect()
            : null
          if (rect) {
            setAnchor({ left: Math.max(8, Math.round(rect.left)), bottom: Math.max(8, Math.round(window.innerHeight - rect.top + 8)) })
          }
          load()
          setOpen(true)
        }, [open, load])

        React.useEffect(function () {
          if (!open) return undefined
          var onKey = function (event) {
            if (event.key === 'Escape') setOpen(false)
          }
          var onDown = function (event) {
            var node = event.target
            var panel = document.getElementById('cc-panel')
            if (panel && panel.contains(node)) return
            if (buttonRef.current && buttonRef.current.contains(node)) return
            setOpen(false)
          }
          document.addEventListener('keydown', onKey)
          document.addEventListener('mousedown', onDown, true)
          return function () {
            document.removeEventListener('keydown', onKey)
            document.removeEventListener('mousedown', onDown, true)
          }
        }, [open])

        if (!sessionId) return null

        var pill = h(Pill, { snapshot: state.snapshot, open: open, onToggle: toggle, buttonRef: buttonRef })
        if (!open || !anchor) return h('div', { style: { display: 'inline-block' } }, pill)

        var panel = h('div', {
          id: 'cc-panel',
          role: 'dialog',
          'aria-label': 'context classification',
          style: {
            position: 'fixed',
            left: anchor.left + 'px',
            bottom: anchor.bottom + 'px',
            width: '430px',
            maxHeight: '380px',
            overflowY: 'auto',
            background: C.bg,
            border: '1px solid ' + C.line,
            borderRadius: '10px',
            boxShadow: '0 10px 30px rgba(0,0,0,.5)',
            zIndex: 9000,
            color: C.text,
          },
        },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 12px', borderBottom: '1px solid ' + C.line } },
          h('span', { style: { color: C.dim, fontSize: '11px' } }, 'context-classification'),
          h('span', { style: { display: 'flex', gap: '10px' } },
            h('button', {
              type: 'button',
              onClick: load,
              style: { background: 'transparent', border: 0, color: C.accent, fontSize: '11px', cursor: 'pointer' },
            }, state.busy ? 'reading…' : 'refresh'),
            h('button', {
              type: 'button',
              onClick: function () { setOpen(false) },
              style: { background: 'transparent', border: 0, color: C.faint, fontSize: '11px', cursor: 'pointer' },
            }, 'close'))),
        h(Panel, { snapshot: state.snapshot, error: state.error }))

        if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') {
          return h('div', { style: { position: 'relative', display: 'inline-block' } },
            pill,
            h('div', { style: { position: 'absolute', bottom: '30px', left: 0 } }, panel))
        }
        return h('div', { style: { display: 'inline-block' } }, pill, ReactDOM.createPortal(panel, document.body))
      }
    }

    // ── the settings page ─────────────────────────────────────────────────

    function PolicyRow(props) {
      var key = props.name
      var value = JSON.stringify(props.value === undefined ? null : props.value)
      var draftState = React.useState(value)
      var draft = draftState[0]
      var setDraft = draftState[1]
      var busyState = React.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]

      var apply = function () {
        setBusy(true)
        props.onApply('set ' + key + ' ' + draft).then(function () {
          setBusy(false)
        }).catch(function () {
          setBusy(false)
        })
      }
      var reset = function () {
        setBusy(true)
        props.onApply('reset ' + key).then(function () {
          setBusy(false)
        }).catch(function () {
          setBusy(false)
        })
      }

      return h('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: 'minmax(180px, 1.4fr) minmax(90px, 1fr) auto',
          gap: '8px',
          alignItems: 'center',
          padding: '6px 0',
          borderTop: '1px solid ' + C.line,
        },
      },
      h('div', null,
        h('div', { style: Object.assign({ color: props.isSet ? C.accent : C.text }, mono()) }, key),
        h('div', { style: { color: C.faint, fontSize: '10px' } },
          'default ' + JSON.stringify(props.fallback) + (props.isSet ? '' : ' · not set'))),
      h('input', {
        value: draft,
        spellCheck: false,
        disabled: props.disabled || busy,
        onChange: function (event) { setDraft(event.target.value) },
        onKeyDown: function (event) { if (event.key === 'Enter') apply() },
        style: Object.assign({
          width: '100%',
          boxSizing: 'border-box',
          background: '#0d1117',
          color: C.text,
          border: '1px solid ' + C.line,
          borderRadius: '6px',
          padding: '3px 6px',
        }, mono('11px')),
      }),
      h('div', { style: { display: 'flex', gap: '6px' } },
        h('button', {
          type: 'button',
          onClick: apply,
          disabled: props.disabled || busy,
          style: Object.assign({ background: 'rgba(88,166,255,.12)', color: C.accent, border: '1px solid ' + C.line, borderRadius: '6px', padding: '3px 8px', cursor: 'pointer' }, mono('11px')),
        }, busy ? '…' : 'set'),
        h('button', {
          type: 'button',
          onClick: reset,
          disabled: props.disabled || busy || !props.isSet,
          style: Object.assign({ background: 'transparent', color: props.isSet ? C.dim : C.faint, border: '1px solid ' + C.line, borderRadius: '6px', padding: '3px 8px', cursor: props.isSet ? 'pointer' : 'default' }, mono('11px')),
        }, 'reset')))
    }

    /** The settings page needs the client context; this binds it once. */
    function makeSettingsPage(ctx) {
      return function Settings() {
        return h(SettingsPageWithContext, { ctx: ctx })
      }
    }

    function SettingsPageWithContext(props) {
      var dataState = React.useState({ snapshot: null, error: '', busy: false })
      var state = dataState[0]
      var setState = dataState[1]
      var noticeState = React.useState('')
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      var sessionState = React.useState(activeSessionId(props.ctx))
      var sessionId = sessionState[0]

      var load = React.useCallback(function () {
        if (!sessionId) {
          setState({ snapshot: null, error: 'Open a conversation first: policy is written through the session command channel.', busy: false })
          return Promise.resolve()
        }
        setState(function (prev) { return { snapshot: prev.snapshot, error: '', busy: true } })
        return callContext(props.ctx, sessionId, '/context --json').then(function (snapshot) {
          setState({ snapshot: snapshot, error: '', busy: false })
        }).catch(function (error) {
          setState({ snapshot: null, error: String(error && error.message ? error.message : error), busy: false })
        })
      }, [sessionId])

      React.useEffect(function () { load() }, [load])

      var snap = state.snapshot
      var policy = snap ? snap.policy : {}
      var defaults = snap ? snap.defaults || {} : {}
      var explicit = snap ? snap.explicit || [] : []

      var apply = function (line) {
        return callContext(props.ctx, sessionId, '/context ' + line).then(function (result) {
          var rejected = result && result.rejected
          if (Array.isArray(rejected) && rejected.length > 0) {
            throw new Error(rejected.map(function (entry) { return entry.key + ': ' + entry.note }).join('; '))
          }
          setNotice(line)
          return load()
        }).catch(function (error) {
          setNotice(String(error && error.message ? error.message : error))
          throw error
        })
      }

      var rows = []
      keysOf(defaults).concat(keysOf(policy)).forEach(function (key) {
        if (rows.indexOf(key) >= 0) return
        if (GROUP_ORDER.indexOf(groupOf(key)) < 0) return
        rows.push(key)
      })
      rows.sort(function (a, b) {
        var ga = GROUP_ORDER.indexOf(groupOf(a))
        var gb = GROUP_ORDER.indexOf(groupOf(b))
        return ga !== gb ? ga - gb : a.localeCompare(b)
      })

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '12px', color: C.text } },
        h('div', null,
          h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '4px' } }, 'Context classification'),
          h('div', { style: { color: C.dim, lineHeight: 1.6 } },
            'Policy is the operating shape, read on every step; the installed config stays as shipped. ',
            'A key set here wins over it until you reset the key. These are the same numbers `/context` prints and the pill under the composer shows.')),
        state.error ? h('div', { style: { color: C.bad } }, state.error) : null,
        snap ? h('div', { style: { color: C.faint } },
          num(snap.nodes) + ' nodes · ~' + num(snap.totalTokens) + ' tok · ' + snap.cards.length + ' cards · ' + snap.stored.count + ' originals stored') : null,
        h('div', null, rows.map(function (key) {
          return h(PolicyRow, {
            key: key,
            name: key,
            value: policy[key],
            fallback: defaults[key],
            isSet: explicit.indexOf(key) >= 0,
            disabled: !snap,
            onApply: apply,
          })
        })),
        notice ? h('div', { style: Object.assign({ color: C.faint }, mono('11px')) }, notice) : null,
        h('div', { style: { color: C.faint, fontSize: '10px', marginTop: '4px' } },
          snap ? snap.storeRoot : '',
          h('button', {
            type: 'button',
            onClick: function () { load() },
            style: { marginLeft: '10px', background: 'transparent', border: 0, color: C.accent, fontSize: '10px', cursor: 'pointer' },
          }, state.busy ? 'reading…' : 'reload')))
    }

    function apply(ctx) {
      var Dock = makeDock(ctx)
      ctx.slots.inject(DOCK, function* () {
        yield ctx.slots.register({
          name: DOCK,
          id: 'context-classification.cards',
          order: 2,
          inject: function (sessionId) {
            return { sessionId: sessionId }
          },
        }, Dock)
      })

      ctx.slots.inject(SECTION, function* () {
        yield ctx.slots.register({
          name: SECTION,
          id: SECTION_ID,
          order: 30,
          label: function () { return 'Context classification' },
        }, makeSettingsPage(ctx))
      })
    }

    return { apply: apply, inject: ['slots'] }
  },
})
