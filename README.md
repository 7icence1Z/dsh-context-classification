# dsh-context-classification · typed context lanes

**English** | [中文](README.zh.md)

An oversized tool result becomes a small index card. The verbatim text is written to disk and comes back when the model asks for it.

```
[cc-card r4213] pwsh output elided — 18,432 chars / 214 lines (turn 12, step 3)
Original stored verbatim outside the window. Read it: context_recall {"id": "r4213"} — or search it: {"id": "r4213", "mode": "grep", "pattern": "..."}
--- first 700 chars ---
…
--- last 300 chars ---
…
[cc-card r4213 end]
```

## What it does

A text result larger than `thresholdChars` (4096 code points) is replaced by a card that keeps the first `headChars` (700) and the last `tailChars` (300). The full text is stored verbatim, and `context_recall` returns it on request.

| lane | holds | policy |
|---|---|---|
| L1 user intent | what you typed | never rewritten automatically; only an explicit `context_supersede` leaves a tombstone |
| L2 decisions | compaction summaries, checkpoints | harness-owned; this plugin only appends the archive line |
| L3 tool output | `tool/result` text | above threshold → index card |
| L3b call arguments | tool-call arguments | untouched |
| assistant prose, reasoning | replies, reasoning blocks | untouched |

The newest `keepRecentResults` (2) results stay untouched and a model step rewrites at most `maxCardsPerPass` (6) nodes. When L3 reaches `l3BudgetShare` (40%) of the window, the oldest small results are carded too. A carded node is never rewritten again. Compaction summaries get one line listing the ids archived that turn (`l1Anchors`, up to `l1AnchorMaxIds` ids), so a summary still points at verbatim text.

`context_supersede` records that a later message overrides an earlier one. The message keeps its position and order; only its text changes:

```
[cc-card u12 · superseded] user message superseded by u31
now in force: "改为不要动 src/，只改测试"
original 412 chars stored verbatim: context_recall {"id": "u12"}
```

Measured on 120 real sessions, 735 turns and 487 compactions:

| lane | share of the window |
|---|---|
| tool results | **43.8%** |
| tool-call arguments | 27.3% |
| user messages | 14.9% |
| system prompt | 8.5% |
| compaction summaries | 3.6% |
| assistant prose | 2.0% |

Linear compaction burns detail at roughly 6:1: after a compaction the model remembers that tests ran, not which line failed.

## Install

```
dsh plugin add github:7icence1Z/dsh-context-classification
```

Plugin Manager takes the repository URL or the local directory instead: `https://github.com/7icence1Z/dsh-context-classification`.

By hand: add the package to the profile's `package.json` and to `dsh.profile.bundles`, run `pnpm install` in the profile directory, restart DSH.

## Tools

- `context_recall` — `{"id": "r4213"}` returns the stored text; above `recallBudgetChars` you get head and tail with a paging hint. `mode: "grep"` with a `pattern` returns matching lines, `mode: "slice"` with `offset` and `limit` pages through it.
- `context_lanes` — window composition per lane: nodes, characters, estimated tokens and share, plus stored originals, tombstones, and L1 messages whose wording suggests a change of mind (listed, never acted on). `{"html": true}` writes a report.
- `context_supersede` — record that a later message overrides an earlier one, optionally narrowed to a scope such as `src/` (empty scope: `superseded`, non-empty: `narrowed`). The target must be a user or assistant message that has already been answered.
- `context_policy` — read the runtime policy, or write keys into it; also returns the schema.

## Config

```yaml
- id: context-classification
  config:
    enabled: true
    thresholdChars: 4096      # card-ify text results larger than this
    headChars: 700            # characters kept at the start of the card
    tailChars: 300            # characters kept at the end of the card
    keepRecentResults: 2      # newest results left untouched
    maxCardsPerPass: 6        # bound rewrites per model step
    maxCardsPerSession: 0     # bound rewrites per session; 0 means no bound
    hardLimitChars: 60000     # always card-ify above this, even if recent; 0 disables
    protectedTools: []        # tool names whose output is never card-ified
    recallBudgetChars: 20000  # max characters one context_recall returns
    storeDir: ''              # default: $DSH_HOME/storages/context-classification/originals
    minSavingsChars: 800      # skip a rewrite that saves less than this
    l3BudgetShare: 40         # share of the window L3 may hold; above it the oldest
                              # small results are carded too; 0 disables the rewrite
    minStubSavings: 200       # a budget rewrite must save at least this much
    l1Anchors: true           # append a verbatim-archive line to compaction summaries
    l1AnchorMaxIds: 12        # how many ids that line lists
```

Set these in the profile's `cordis.patch.yml`; later layers win, and a row's `config` is replaced as a whole. Unknown keys fail at activation.

A `policy.json` in the store root overrides these without editing the profile. `context_policy` reads and writes it, and only the keys you set take effect — everything else keeps the values above.

## Files on disk

`<storeDir>/<sessionId>/<id>.json` holds one original, verbatim. `<storeDir>/policy.json` holds the policy overrides, and `<storeDir>/<sessionId>/report.html` is the lane report written by `context_lanes {"html": true}`.

## Limits

- Rewriting a node invalidates the prefix cache from that point onward. Rewrites are batched per step and idempotent, so each node costs at most one invalidation.
- Token counts in `context_lanes` are estimates, not tokenizer output.
- `context_recall` returns at most `recallBudgetChars` characters; raise it for very large originals.
- Stored originals are not pruned automatically. Delete the directory or prune by mtime.

## Development

`pnpm test` runs 58 tests. Plain ESM: no build step, no runtime dependencies. Node 20 or later.

Design notes: [docs/DETAIL.md](docs/DETAIL.md). Section 12 covers change within one lane: how an instruction gets widened or withdrawn, why "latest wins" is model behaviour rather than a property of the window, and the `superseded` / `narrowed` tombstone with its scope rules.

## License

MIT
