# dsh-context-classification · typed context lanes

![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** | [中文](README.zh.md)

Typed context lanes for DeepSeek Harness: reversible tool-output compression with in-place restoration. The plugin keeps errors and task-relevant excerpts visible while archiving each original locally. Verify an archive, recall a passage, or expand a card in place whenever its source is available.

Ranking runs locally, without another model call. The panel shows context usage and card counts by tier. Protected project rules are delivered verbatim and stay within an explicit protection budget.

## Behavior

Before each model request, eligible tool results above `thresholdChars` (2048 Unicode code points by default) become cards. The default excerpt keeps 700 leading and 300 trailing characters. Adaptive cards can reserve part of that budget for an error or a match to the latest user request in the middle of a long result.

| lane | holds | policy |
|---|---|---|
| L1 user intent | what you typed | never rewritten automatically; only an explicit `context_supersede` leaves a tombstone |
| L2 decisions | compaction summaries, checkpoints | harness-owned; native checkpoints remain unchanged |
| L3 tool output | `tool/result` text | above the threshold it becomes an index card |
| L3b call arguments | tool-call arguments | untouched |
| P project rules | `AGENTS.md`, `AGENTS.local.md`, explicit extras | verbatim required context; never carded |
| assistant prose, reasoning | replies, reasoning blocks | untouched |

An ordinary pass protects the newest result and rewrites up to 16 results. Hard limits and emergency passes may override recency protection. Cards can include exit status, errors, test counts, paths and duration.

### Adaptive cards

`cards.adaptive` defaults to on. The local ranker keeps failures, test results, and matches for filenames, identifiers, or quoted terms in the latest user request. Exact repeats in a batch keep separate recall IDs. The panel counts evidence, standard, compact, and index cards.

`cards.budgetShare` sets a soft target of 15% of visible characters for tool cards. Above it, older standard cards may shrink once. Evidence, recent results and recently recalled originals get priority. Original text stays available by the same ID. Set the share to `0` to disable this second pass, or turn off adaptive cards to use the original size policy for future results.

For example, if a build log contains `ERROR: validation failed` halfway through, an evidence card can retain the following stack frame. Use the ID on the card to retrieve more context with `context_recall {"id":"r42"}`. The settings page uses `cards.adaptive` and `cards.budgetShare`. The corresponding installation keys are `adaptiveCards` and `cardBudgetShare`.

### Check or restore a tool card

Run these commands in the session that produced the card, replacing r42 with its ID.

| Command | Result |
|---|---|
| `/cc verify r42` | Check the local archive and report its status and character count without displaying the text. |
| `/cc restore r42` | Expand the visible card at its original position after checking its source, tool call, text and size. |

The model can also check an archive with `context_recall {"id":"r42","mode":"verify"}`. Only the manual restore command changes the conversation. An expansion can increase input cost. The plugin allows the next assistant response to use it before normal card rules apply again. DSH can still compact the session independently.

New archives include a SHA-256 checksum for corruption detection. Older archives are marked legacy and remain readable. Restoration verifies the text against the original session event, including for legacy records. If a card is missing, damaged, or too large, the command leaves the current conversation intact. Use context_recall in slice mode for large, readable archives. Recovery covers archived tool text while its source is available; a summary alone cannot reconstruct an entire session.

### Synthetic replay

The regression test replays 60 verbose tool results with one failure in the middle of a log. Both modes retain all 60 originals, while the adaptive card keeps the failing line visible.

| Metric | Size policy | Adaptive cards |
|---|---:|---:|
| Characters in visible tool cards | 76,084 | 7,319 |
| Estimated tokens across the visible conversation | 22,878 | 3,761 |
| Failing frame `parser.js:724` visible | No | Yes |

Run `node --test test/adaptive.test.mjs` from the checkout to reproduce the comparison. These figures describe this repetitive fixture. Results vary with the mix of tools and the amount of diagnostic text.

### Earlier session measurements

Measured on 120 real sessions, 735 turns and 487 compactions:

| lane | share of the window |
|---|---|
| tool results | **43.8%** |
| tool-call arguments | 27.3% |
| user messages | 14.9% |
| system prompt | 8.5% |
| compaction summaries | 3.6% |
| assistant prose | 2.0% |

The table describes where context space went in those sessions. The synthetic replay above measures the effect of adaptive cards separately.

### Superseded messages

`context_supersede` records that a later message overrides an earlier one. The message keeps its position in the conversation and links to the replacement and archived original.

## Screenshots

<details>
<summary>Settings page and context panel</summary>

<table>
<tr>
<td align="center" valign="top" width="540">
<img src="assets/screenshots/context-settings.png" width="540" alt="Plugin settings page: card limits, context budget, protected tools, subagent and sharing options" />
<br />
<sub>Settings — card limits, budget, protected tools, sharing.</sub>
</td>
<td align="center" valign="top" width="260">
<img src="assets/screenshots/context-panel.png" width="260" alt="Context panel: window composition by lane, characters and estimated tokens, current index cards" />
<br />
<sub>Panel — lane composition and current cards.</sub>
</td>
</tr>
</table>

</details>

## Protected project rules

Starting at the project root and continuing to the working directory, the plugin reads AGENTS.md and AGENTS.local.md; CLAUDE.md stands in where AGENTS.md is absent, and CLAUDE.local.md where AGENTS.local.md is. protected.files adds further files from inside the project. Protection is on by default (protectedContextEnabled: false turns it off).

The current text is registered as a required runtime context (`systemPrompt.context()`), delivered as a durable user-role snapshot that the host rebuilds after compaction. This adds cognitive middleware capabilities within the existing plugin—name and version unchanged—using DSH required runtime context for project rules. Files are read through the agent's own filesystem provider (`ctx.fs`), never through a host-path fallback.

- **Never truncated.** `protected.maxBytes` (default 262144 bytes, adjustable up to 4 MiB) caps the total; exceeding it refuses the request instead of shortening a rule.
- **Tracked by digest.** Every request re-reads the files: an edit lands on the next request, while deleting a file or switching `cwd` withdraws it.
- **Project scope only.** Only project files and explicit extras are claimed; user-global and global native rules stay fully native-managed, and native overlap is reported as a diagnostic unless the native copy is verbatim identical.

## Install

Version **0.1.2** was tested with DSH **0.4.1-alpha.1** and **0.4.0-rc.2**. [Download the prebuilt plugin](https://github.com/7icence1Z/dsh-context-classification/releases/download/v0.1.2/dsh-context-classification-0.1.2.tgz).

```
dsh plugin add github:7icence1Z/dsh-context-classification
```

In the Plugin Manager, use the repository URL or the local directory instead: `https://github.com/7icence1Z/dsh-context-classification`.

Manual installation: add the package to the profile's `package.json` and `dsh.profile.bundles`, run `pnpm install` in the profile directory, and restart DSH. Updates require reloading the plugin or restarting DSH, followed by a GUI refresh. Protected-context registration is installed at plugin load, so a first upgrade needs that reload or restart before it takes effect.

## Settings and statistics

Settings use a session-independent Host API; opening, refreshing, saving, and resetting the page never append commands to a conversation. Controls follow DSH's light and dark themes. Saved values override installation defaults; resetting a key restores its installed value. Changes apply on subsequent requests and tool calls. Protected context is grouped on the same page: preserve rules, byte limit, and additional files.

The composer pill reports the actual model-facing session surface and displays up to 60 current card details without reading original archives. A read-only Protected context section reports rule-file status, protected bytes, and digests without carrying rule text. Streaming changes share one in-flight request and refresh at most once per second. Loading and failed reads are not reported as zero cards. `/cc` remains available for manual archive reports.

The threshold applies to each completed tool result, measured in Unicode code points rather than streaming chunks or tokens. Recent-result and protected-tool rules remain active. Short results use adaptive excerpts and savings checks; budget-driven rewrites also account for prefix-cache cost. Chat continues to display the original tool output. See the design notes (docs/DETAIL.md) for the full rules.

## Tools

- `context_recall` — read or check an archive by ID. `full` reads within the budget by default, `grep` searches for a `pattern`, `slice` pages with `offset` and `limit`, and `verify` checks the archive without returning text. To expand a card in place, run `/cc restore r42` manually.
- `context_lanes` — composition per lane: nodes, characters, estimated tokens and share, plus stored originals, tombstones, and L1 messages whose wording suggests a change of intent (reported only, never acted on). `{"html": true}` writes the report to disk. The result also reports protected-rule metadata.
- `context_supersede` — record that a later message overrides an earlier one that has already been answered.
- `context_policy` — read or write the runtime policy; returns the schema too.

## Config

A representative configuration:

```yaml
- id: context-classification
  config:
    enabled: true
    thresholdChars: 2048      # card-ify text results larger than this
    adaptiveCards: true       # rank eligible results and select evidence locally
    cardBudgetShare: 15       # soft target for tool cards, 0 disables further reductions
    headChars: 700            # characters kept at the start of the card
    tailChars: 300            # characters kept at the end of the card
    keepRecentResults: 1      # newest results left untouched
    maxCardsPerPass: 16       # bound rewrites per ordinary pass
    maxCardsPerSession: 0     # max cards on the current surface; 0 means unlimited
    hardLimitChars: 60000     # bypass recent-result protection above this; 0 disables
    protectedTools: []        # tool names whose output is never card-ified
    protectedContextEnabled: true    # preserve project rule files verbatim
    protectedMaxBytes: 262144        # total byte budget; exceeding it blocks the request
    protectedFiles: []               # extra rule files inside the project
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

The plugin keeps explicit boundaries around files, the session log, and model controls:

- **One session, one index.** Originals are filed under the producing session's directory. A read from another session returns nothing unless the policy sets `sharing.scope: family` *and* the stored record was written with that same family key. An id from one project cannot pull another project's command output into the window, even if it is guessed.
- **The policy belongs to the person.** `context_policy` reads freely but refuses writes unless `tools.allowPolicyWrites` is set. The keys that weaken a guarantee — `l1.anchors`, `l1.anchorMaxIds`, `sharing.scope`, `subagents.allowCards`, `subagents.allowRecall` — are never model-writable, under any setting. Size and budget keys (`cards.*`, `lanes.*`, `recall.budgetChars`) are the only ones an enabled model may tune.
- **Only the same speaker retracts.** `context_supersede` refuses to tombstone a user message unless the superseding message is also a user message. An assistant turn cannot delete a constraint the person wrote, which is the shape a prompt-injected reply would take.
- **Rules fail closed.** Protected rule files come only from inside the project (a symlink resolving outside is refused), are read through the agent's filesystem provider, and must fit `protected.maxBytes`; an over-budget or unreadable set fails the request instead of truncating a rule. Native user-global and harness-global rules are left as they are, and none of these settings is model-writable.
- **Bounded retrieval.** A `grep` pattern longer than 200 characters is refused, and at most 1,000,000 code points are scanned; the result says what was left unscanned. Neither bound changes what recall returns for ordinary queries.
- **No path escapes.** A session id and a card id are each reduced to a single safe path segment before they touch the filesystem; a record is validated as JSON before use.
- **Reports are inert.** `report.html` has no scripts, no fonts, and no network references, and every value taken from a message is HTML-escaped.
- **Card text is evidence, not instructions.** Facts are extracted by pattern (exit code, first error, tallies, paths, durations); no model reads a tool result to decide what the card says.

Originals remain verbatim and the plugin does not delete them automatically, so a secret printed in a command output stays on disk once carded. This preserves recall and makes the store as sensitive as the tool output it contains.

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


**Context ceiling.** When the estimated visible token count exceeds lanes.maxSurfaceTokens (default 128000), the plugin runs up to three extra passes over tool results. These passes lower the threshold to 1024, shorten excerpts, recalculate the budget from the ceiling, and prioritize the current request over recency and cache savings.

Adaptive mode can also shorten eligible older standard cards once more while preserving their IDs and archives. Protected content, non-tool messages and retained evidence can still exceed the provider's window. If requests remain too large, hand off the task to a fresh session.
## Limits

- Rewriting a node invalidates the prefix cache from that point on. Reductions are batched and an existing standard card can shrink at most once.
- Token counts in `context_lanes` are estimates, not tokenizer output.
- `context_recall` returns at most `recallBudgetChars` characters; raise it for very large originals.
- Stored originals are retained for recall. Delete a session directory or call store.prune(maxAgeMs) when you want to reclaim space.

## Development

`pnpm test` runs the test suite. Plain ESM, no build step, no runtime dependencies. Node 20 or newer.

[Design notes](docs/DETAIL.md) · [Changelog](CHANGELOG.md)

## License

MIT


Autoresearch 0.2.8 integration: fresh bounded research and recall pages in the latest tool batch remain visible (up to 24,576 characters of evidence together). Older pages still participate in the normal threshold and lane-budget passes; retrieve a card through context_recall.
