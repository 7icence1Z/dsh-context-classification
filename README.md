# dsh-context-classification · typed context lanes

**English** | [中文](README.zh.md)

Typed context management for DeepSeek Harness. Oversized tool results are replaced with index cards; verbatim originals remain available through `context_recall`.

## Behavior

Before a model request, eligible tool results above `thresholdChars` (4096 Unicode code points by default) are replaced by cards. Excerpts retain up to `headChars` (700) leading and `tailChars` (300) trailing characters, with shorter excerpts for small results.

| lane | holds | policy |
|---|---|---|
| L1 user intent | what you typed | never rewritten automatically; only an explicit `context_supersede` leaves a tombstone |
| L2 decisions | compaction summaries, checkpoints | harness-owned; this plugin only appends the archive line |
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

The composer pill reports the actual model-facing session surface. Its card count is independent of the index list, which displays up to 60 stored entries. Loading and failed reads are not reported as zero cards. `/cc` remains available for manual reports.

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
    l1Anchors: true           # append a verbatim-archive line to compaction summaries
    l1AnchorMaxIds: 12        # how many ids that line lists
```

Set these in the profile's `cordis.patch.yml`; later layers win, and a row's `config` is replaced as a whole. Unknown keys fail at activation.

The settings page and `context_policy` persist explicit overrides in `<storeDir>/policy.json`. Unset keys retain installation values; reset removes the override.

## Files on disk

`<storeDir>/<sessionId>/<id>.json` holds one original, verbatim. `<storeDir>/policy.json` holds the policy overrides, and `<storeDir>/<sessionId>/report.html` is the lane report written by `context_lanes {"html": true}`.

## Limits

- Rewriting a node invalidates the prefix cache from that point on. Rewrites are batched per step and idempotent, so each node is invalidated at most once.
- Token counts in `context_lanes` are estimates, not tokenizer output.
- `context_recall` returns at most `recallBudgetChars` characters; raise it for very large originals.
- Stored originals are not cleaned up automatically; delete directories or prune by mtime.

## Development

`pnpm test` runs the test suite. Plain ESM, no build step, no runtime dependencies. Node 20 or newer.

[Design notes](docs/DETAIL.md) · [Changelog](CHANGELOG.md)

## License

MIT
