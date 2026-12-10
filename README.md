# dsh-context-classification · typed context lanes

**English** | [中文](README.zh.md)

Typed context management for DeepSeek Harness. Oversized tool results are replaced with index cards; verbatim originals remain available through `context_recall`.

## Behavior

Before a model request, eligible tool results above `thresholdChars` (4096 Unicode code points by default) are replaced by cards. Excerpts retain up to `headChars` (700) leading and `tailChars` (300) trailing characters, with shorter excerpts for small results.

| lane | holds | policy |
|---|---|---|
| L1 user intent | what you typed | never rewritten automatically; only an explicit `context_supersede` leaves a tombstone |
| L2 decisions | compaction summaries, checkpoints | harness-owned; native checkpoints remain unchanged |
| L3 tool output | `tool/result` text | above the threshold it becomes an index card |
| L3b call arguments | tool-call arguments | untouched |
| assistant prose, reasoning | replies, reasoning blocks | untouched |

The newest `keepRecentResults` (2) results stay untouched, and one model step rewrites at most `maxCardsPerPass` (6) results. Every card carries a `facts:` line — exit status, error class, test tally, paths, duration — so the details a later step usually needs stay in the window.

`context_supersede` records that a later message overrides an earlier one. The message retains its position and order; its text becomes a tombstone referencing the replacement and archived original.

Measured on 120 real sessions, 735 turns and 487 compactions:

| lane | share of the window |
|---|---|
| tool results | **43.8%** |
| tool-call arguments | 27.3% |
| user messages | 14.9% |
| system prompt | 8.5% |
| compaction summaries | 3.6% |
| assistant prose | 2.0% |

Linear compaction reduces detail at roughly 6:1: after a compaction the model may still know that tests ran, but not which line failed.

## Install

```
dsh plugin add github:7icence1Z/dsh-context-classification
```

In the Plugin Manager, use the repository URL or the local directory instead: `https://github.com/7icence1Z/dsh-context-classification`.

Manual installation: add the package to the profile's `package.json` and `dsh.profile.bundles`, run `pnpm install` in the profile directory, and restart DSH. Updates require reloading the plugin or restarting DSH, followed by a GUI refresh.

## Settings and statistics

Settings use a session-independent Host API; opening, refreshing, saving, and resetting the page never append commands to a conversation. Controls follow DSH's light and dark themes. Saved values override installation defaults; resetting a key restores its installed value. Changes apply on subsequent requests and tool calls.

The composer pill reports the actual model-facing session surface and displays up to 60 current card details without reading original archives. Streaming changes share one in-flight request and refresh at most once per second. Loading and failed reads are not reported as zero cards. `/cc` remains available for manual archive reports.

The threshold applies to one completed tool result, measured in Unicode code points, rather than streaming chunks or tokens. Recent-result and protected-tool rules still apply. Short results use adaptive excerpts and savings checks; budget-driven rewrites also account for prefix-cache cost. Chat continues to display the original tool output. See the [design notes](docs/DETAIL.md) for the full rules.

## Tools

- `context_recall` — read an original back into the window by id. `mode: "grep"` with a `pattern` returns matching lines; `mode: "slice"` with `offset` and `limit` pages through the text.
- `context_lanes` — composition per lane: nodes, characters, estimated tokens and share, plus stored originals, tombstones, and L1 messages whose wording suggests a change of intent (reported only, never acted on). `{"html": true}` writes the report to disk.
- `context_supersede` — record that a later message overrides an earlier one that has already been answered.
- `context_policy` — read or write the runtime policy; returns the schema too.

## Config

A representative configuration:

```yaml
- id: context-classification
  config:
    enabled: true
    thresholdChars: 4096      # card-ify text results larger than this
    headChars: 700            # characters kept at the start of the card
    tailChars: 300            # characters kept at the end of the card
    keepRecentResults: 2      # newest results left untouched
    maxCardsPerPass: 6        # bound rewrites per model step
    maxCardsPerSession: 0     # max cards on the current surface; 0 means unlimited
    hardLimitChars: 60000     # bypass recent-result protection above this; 0 disables
    protectedTools: []        # tool names whose output is never card-ified
    recallBudgetChars: 20000  # max characters one context_recall returns
    storeDir: ''              # default: $DSH_HOME/storages/context-classification/originals
    minSavingsChars: 800      # savings floor; adapts to lower thresholds
    l3BudgetShare: 40         # share of the window L3 may hold; above it the oldest
                              # small results are carded too; 0 disables the rewrite
    minStubSavings: 200       # a budget rewrite must save at least this much
    l1Anchors: true           # archive user messages for verbatim recall
    l1AnchorMaxIds: 12        # how many ids that line lists
```

Set these in the profile's `cordis.patch.yml`; later layers win, and a row's `config` is replaced as a whole. Unknown keys fail at activation.

The settings page and `context_policy` persist explicit overrides in `<storeDir>/policy.json`. Unset keys retain installation values; reset removes the override.

## Files on disk

`<storeDir>/<sessionId>/<id>.json` holds one original, verbatim. `<storeDir>/policy.json` holds the policy overrides, and `<storeDir>/<sessionId>/report.html` is the lane report written by `context_lanes {"html": true}`.

## Security and trust boundaries

This plugin writes into files, the session log, and the model's own controls, so each of those is bounded:

- **One session, one index.** Originals are filed under the producing session's directory. A read from another session returns nothing unless the policy sets `sharing.scope: family` *and* the stored record was written with that same family key. An id from one project cannot pull another project's command output into the window, even if it is guessed.
- **The policy belongs to the person.** `context_policy` reads freely but refuses writes unless `tools.allowPolicyWrites` is set. The keys that weaken a guarantee — `l1.anchors`, `l1.anchorMaxIds`, `sharing.scope`, `subagents.allowCards`, `subagents.allowRecall` — are never model-writable, under any setting. Size and budget keys (`cards.*`, `lanes.*`, `recall.budgetChars`) are the only ones an enabled model may tune.
- **Only the same speaker retracts.** `context_supersede` refuses to tombstone a user message unless the superseding message is also a user message. An assistant turn cannot delete a constraint the person wrote, which is the shape a prompt-injected reply would take.
- **Bounded retrieval.** A `grep` pattern longer than 200 characters is refused, and at most 1,000,000 code points are scanned; the result says what was left unscanned. Neither bound changes what recall returns for ordinary queries.
- **No path escapes.** A session id and a card id are each reduced to a single safe path segment before they touch the filesystem; a record is validated as JSON before use.
- **Reports are inert.** `report.html` has no scripts, no fonts, and no network references, and every value taken from a message is HTML-escaped.
- **Card text is evidence, not instructions.** Facts are extracted by pattern (exit code, first error, tallies, paths, durations); no model reads a tool result to decide what the card says.

Note that originals are kept verbatim and are never deleted by the plugin, so a `grep`-style secret in a command output stays on disk once carded. That is deliberate — deletion would defeat recall — but it means the store inherits the sensitivity of everything the tools printed.

## Compatibility with `dsh-context`

Both plugins install into one profile without stepping on each other, verified against `dsh-context` 0.92.0:

| Surface | `dsh-context` | This plugin |
| --- | --- | --- |
| Tools | none | `context_lanes`, `context_recall`, `context_supersede`, `context_policy` |
| Slash command | client-side `/context` input trigger | `/cc` command |
| Slots | `conversation.view`, `conversation.input.overlay`, `conversation.session.panel.section`, `plugins.bundle.config`, `sidebar.right.pane.tab` | `conversation.composer.dock`, `settings.section`, `settings.section.icon` |
| Projections | `contextTimeline`, `contextHeaders`, `contextActivity` | none |
| Session log | read-only | rewrites `tool/result` nodes only |
| Storage | `$DSH_HOME/storages/dsh-context/` | `$DSH_HOME/storages/context-classification/` |
| Config namespace | `dsh-context` | `dsh-context-classification` |

Its `/context` is an input trigger that answers `decline` for anything other than that exact word, so `/cc` is never swallowed. Its dashboard will list this plugin's four tools as unattributed because its tool-to-package table is static; that is cosmetic.

## Limits

- Rewriting a node invalidates the prefix cache from that point on. Rewrites are batched per step and idempotent, so each node is invalidated at most once.
- Token counts in `context_lanes` are estimates, not tokenizer output.
- `context_recall` returns at most `recallBudgetChars` characters; raise it for very large originals.
- Stored originals are not cleaned up automatically. The store grows with what tools print; delete a session directory or use store.prune(maxAgeMs) yourself.

## Development

`pnpm test` runs the test suite. Plain ESM, no build step, no runtime dependencies. Node 20 or newer.

[Design notes](docs/DETAIL.md) · [Changelog](CHANGELOG.md)

## License

MIT
