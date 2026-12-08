# dsh-context-classification · typed context lanes

**English** | [中文](README.zh.md)

Adds something DeepSeek Harness does not have: **typed context lanes**. An oversized tool result no longer fills the window, and it is no longer burned by a summary either — it is replaced by a small index card, its verbatim text is written to disk, and the model pulls the original back when it actually needs it.

```
[cc-card r4213] pwsh output elided — 18,432 chars / 214 lines (turn 12, step 3)
Original stored verbatim outside the window. Read it: context_recall {"id": "r4213"} — or search it: {"id": "r4213", "mode": "grep", "pattern": "..."}
--- first 700 chars ---
…
--- last 300 chars ---
…
[cc-card r4213 end]
```

## Why

Measured on 120 real sessions, 735 turns, 487 compactions:

| lane | share of the window |
|---|---|
| tool results | **43.8%** |
| tool-call arguments | 27.3% |
| user messages | 14.9% |
| system prompt | 8.5% |
| compaction summaries | 3.6% |
| assistant prose | 2.0% |

Nearly half the window is raw command output, while linear compaction burns detail at roughly **6:1** — after a compaction the model remembers that tests ran, not which assertion failed. This plugin separates the two concerns: **out of the window is not the same as lost**.

## Lane policy

| lane | holds | policy |
|---|---|---|
| L1 user intent | what you typed | never rewritten automatically; only an explicit `context_supersede` call leaves a tombstone |
| L2 decisions | compaction summaries, checkpoints | not touched by this plugin (harness-owned) |
| L3 tool output | `tool/result` text | above threshold → index card |
| L3b call arguments | tool-call arguments | untouched |
| assistant prose | replies | untouched |
| reasoning | reasoning blocks | untouched |

A tombstone keeps the position and the order; only the text changes:

```
[cc-card u12 · superseded] user message superseded by u31
now in force: "改为不要动 src/，只改测试"
original 412 chars stored verbatim: context_recall {"id": "u12"}
```

## Install

Requires DSH ≥ 0.1.7 (Cordis plugin runtime).

**Plugin Manager** (recommended) — install with the repository URL or the local directory:

```
https://github.com/7icence1Z/dsh-context-classification
```

**Manual** — add the dependency and the bundle row to the profile's `package.json`, then `pnpm install` in the profile directory and restart DSH:

```json
{
  "dependencies": { "dsh-context-classification": "link:D:/dsh-context-classification" },
  "dsh": { "profile": { "bundles": [ "…", "dsh-context-classification" ] } }
}
```

Plain ESM: no build step, no runtime dependency on any `@deepseek-ai/*` package.

## Configuration

Override in the profile's `cordis.patch.yml` (later layers win, and a row's `config` is replaced as a whole):

```yaml
- id: context-classification
  config:
    thresholdChars: 4096      # card-ify text results larger than this
    headChars: 700            # characters kept at the start of the card
    tailChars: 300            # characters kept at the end of the card
    keepRecentResults: 2      # newest results left untouched
    maxCardsPerPass: 6        # bound rewrites per model step
    hardLimitChars: 60000     # always card-ify above this, even if recent; 0 disables
    protectedTools: []        # tool names whose output is never card-ified
    recallBudgetChars: 20000  # max characters one context_recall returns
    storeDir: ''              # default: $DSH_HOME/storages/context-classification
    minSavingsChars: 800      # skip a rewrite that saves less than this
    l3BudgetShare: 40         # L3 may hold this share (%) of the window; above it the
                              # oldest small results are carded too; 0 disables
    minStubSavings: 200       # a budget rewrite must save at least this much
    l1Anchors: true           # append a verbatim-archive line to compaction summaries
    l1AnchorMaxIds: 12        # how many ids that line lists
    enabled: true
```

Unknown config keys **fail at activation** instead of being silently ignored.

## Tools

- `context_recall` — bring the original back. `{"id": "r4213"}` returns the text (or its head and tail when above the budget, with a paging hint); `{"id": "r4213", "mode": "grep", "pattern": "Error|FAIL"}` returns only matching lines; `mode: "slice"` with `offset`/`limit` pages through it.
- `context_lanes` — report how the current window is really composed: nodes, characters, estimated tokens, and share per lane, plus stored originals, tombstones, and a list of **L1 messages whose wording suggests a change of mind** (listed, never acted on).
- `context_supersede` — record that a later message overrides an earlier one. `{"id": "u12", "by": "u31"}` replaces u12 with a one-line tombstone; `{"id": "u12", "by": "u31", "scope": "changing src/"}` records **narrowing** instead, because the rest of the statement still applies.

## Safety

- Rewrites obey the hard `dsh-session` contract: for `tool/result`, **only `message.content` may change**, exactly one current node must be covered, and every other field (message id, `toolCallId`, `isError`, tool-private `meta`, the error object) must stay deep-equal. The test suite replicates that contract, so a violation fails in CI, not in a live turn.
- Only `tool/result` is rewritten automatically. User, system, assistant, and summary events are never touched, and tool call/result pairing is preserved; an L1 tombstone happens only when the model explicitly calls `context_supersede`, and still changes nothing but `content`.
- A tombstone never hides an instruction that has not been answered yet: the target must be followed by an assistant message or a tool result, otherwise the call is refused with the reason.
- `user/message` events whose `source.kind` is not `user` (runtime context, time context, skill catalog, compaction checkpoints, …) are refused: the harness owns those.
- The log stays append-only: the original event remains, and the card's `sourceEventSeqs` points back at its seq.
- Originals land in `$DSH_HOME/storages/context-classification/originals/<sessionId>/r<seq>.json` (tool output) or `u<seq>.json` (L1 tombstone), written atomically (temp file + rename); an existing id is never overwritten, and a tombstone never overwrites the original text.
- A failed rewrite never costs the turn: it is caught, logged as `warn`, and the waterfall continues.

## Costs and tradeoffs

- **Prefix cache**: rewriting the oldest card node invalidates the KV prefix after it. Rewrites are therefore batched per step (`maxCardsPerPass`) and limited to old, oversized nodes.
- The card itself costs about `headChars + tailChars + 420` characters; at the default 4096 threshold that is a 6–10:1 reduction.
- `keepRecentResults: 2` means the result of the step the model just ran is never taken away.
- **A tombstone can cost more than it saves**: a two-character statement replaced by a 150-character tombstone is a net loss (`saved` is negative, `grew: true`, and the tool says so). That cost buys correctness — the model stops following an instruction that no longer holds — not budget. In sessions where short instructions flip often, record the link without the tombstone instead.
- Originals are not pruned automatically. Delete the directory (or prune by mtime) to reclaim space.

## Development

```bash
node --test test/*.test.mjs
```

33 tests cover config validation, code-point-safe slicing, card format, atomic storage and cross-session lookup, the rewrite contract (idempotence, rich blocks/errors/meta preserved, caps, allowlist), all three recall modes and their budgets, plugin registration plus waterfall behavior, and L1 tombstones (position preserved, original recallable, `superseded` vs `narrowed` decided by scope, unanswered instructions refused, idempotent calls, link upgrade by a later message, rich blocks preserved).

Design notes: [docs/DETAIL.md](docs/DETAIL.md) — section 12 discusses **intra-lane change** (the same lane contradicts itself over time: "you can" today, "never do that" three turns later), why "latest wins" is model behavior rather than a window structure, and the tombstone (`superseded` / `narrowed`) plus scope rules that follow from it.

## License

MIT
