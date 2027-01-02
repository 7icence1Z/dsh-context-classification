## 0.1.3

- Preserve bounded pages from the latest research/read/recall batch, including under the L3 budget pass. Older evidence remains compressible and recallable.
- Integrates with Autoresearch 0.2.8 without disabling normal lane compression.

# Changelog

## [0.1.2] - 2026-12-30

### Changed

- Prioritize relevant results and diagnostics during adaptive retention. Shorter cards keep a single excerpt or a concise summary with a recall ID.
- Verified against DSH 0.4.1-alpha.1 and 0.4.0-rc.2, including session replacement and project rule delivery.

### Fixed

- Recognize both compact and legacy card headers so archive recall, in-place restoration, secondary compaction and tier counts work across upgrades.
- Retain bare `Exception` diagnostics and nearby stack frames. Keep exit status and test totals when a diagnostic excerpt omits them.
- Restore line-based archive searches and tighten session isolation for stored records.

## [0.1.1] - 2026-12-20

### Added

- Store SHA-256 checksums for new archive text and verify them before recall. Older records remain readable with `legacy` status.
- Check archive availability without exposing its body through `/cc verify r42` or `context_recall` in `verify` mode.
- Restore a visible tool card in place with `/cc restore r42`, including after secondary compaction. Check session history and context limits first, then keep the expanded result available for the next assistant response.

### Fixed

- Reject a damaged local archive before family lookup can return another session's result with the same ID.
- Keep tool text visible when an existing archive for its ID conflicts with that output.

## 2026-12-17

### Added

- Rank eligible tool results locally and retain diagnostic lines and task-specific evidence inside the excerpt budget.
- Shorten exact repeats and older standard cards while keeping each original available under its own recall ID.
- Add adaptive card settings, a soft card budget, tier counts and session-local feedback from successful recalls.
- Document the settings in English and Chinese and include a reproducible 60-result replay that checks diagnostic visibility and recovery of every original.
- Exercise card reductions against real DSH sessions and support both current and earlier session constructors in the integration harness.

### Fixed

- A long turn could grow the model-facing surface past the provider window and be refused with `context_length_exceeded`; the compaction that followed then had the same oversized history to summarize and failed too. The pass now measures the surface after every step and, above `lanes.maxSurfaceTokens`, rewrites again with relaxed gates for up to three rounds. Defaults also tightened: card threshold 4096 -> 2048, recent exemptions 2 -> 1, per-step cap 6 -> 16.

## 2026-12-10

### Added

- Required user-level project context for applicable `AGENTS.md` rules and explicitly configured project files, with SHA-256 versions and scope metadata.
- Rule restoration after compaction, exact native-context deduplication, and scoped withdrawal when files are removed or the working directory changes.
- Protected-context settings and read-only delivery status; read failures and capacity violations stop requests rather than truncate rules.
- README screenshots and a consistently Chinese design document.

### Security

- Recall is scoped to one session by default. A foreign session's record is readable only when the policy sets `sharing.scope: family` and the record carries that family key; guessing an id no longer reaches another project's originals.
- `context_policy` writes are refused unless the document sets `tools.allowPolicyWrites`. Guarantee keys and the `protected.enabled`, `protected.maxBytes`, and `protected.files` settings are never model-writable.
- `context_supersede` will not tombstone a user message unless the superseding message is also from the user, so an assistant turn cannot delete a spoken constraint.
- `grep` refuses a pattern longer than 200 characters and scans at most 1,000,000 code points, reporting what was left unscanned.

### Changed

- The document a settings page and `context_policy` edit is the same file; the guarantee keys above are edited only there.
- README and DETAIL record the trust boundaries and the verified coexistence with `dsh-context` 0.92.0.

### Fixed

- Resolve protected rule paths with an explicit filesystem-provider working directory and honor provider-supplied bytes and versions.
- Remove the obsolete raw-read limit reference and apply the configured capacity with bounded reads.
- Include the project root in protected snapshot identity and retain scoped withdrawal receipts for deleted or out-of-scope rules.
- Remove machine-specific diagnostic paths and temporary session material from repository files.
- Preserve native compaction checkpoints without appending full user-source copies.
- Keep card statistics updating during continuous streaming, with one in-flight request per session.
- Read automatic card statistics from the model surface without scanning original archives.
- Reuse bounded archive metadata across reports instead of repeatedly parsing full originals.

## [0.1.0] - 2026-12-09

Initial release.

### Added

- Typed context lanes, verbatim tool-output archives, and index cards for model-facing context.
- `context_recall`, `context_lanes`, `context_policy`, and explicit `context_supersede` operations, including scoped recall for subagents.

- Session-independent settings API for reading, saving, and resetting runtime policy.
- Read-only session statistics API for the composer pill, using the actual model-facing surface.
- Regression coverage for settings persistence, asynchronous loading, session isolation, and low-threshold card generation.

### Changed

- Settings use DSH's menu controls and theme variables, with a compact two-column layout on wider panels.
- Threshold-triggered cards adapt excerpt lengths and minimum savings to shorter tool results.
- Card counts are independent of the bounded index list; the panel distinguishes loading, failed reads, and an empty context.
- English and Chinese documentation describe settings precedence, card timing, and model-facing statistics.

### Fixed

- Numeric settings now display the editable draft, validate before saving, and retain the draft after a failed write.
- Settings reads no longer flash schema defaults or restore incorrect values when reopening the page.
- Explicit policy values override installation defaults; card excerpts can grow, protected-tool lists can be cleared, and resets restore installation values.
- Opening, refreshing, saving, and resetting settings no longer append `/cc` commands to conversations.
- Composer statistics no longer infer card counts from unmodified chat messages or accept stale responses from another session.
- JSON command receipts use multiline output so DSH's default command cards can expand them.
- Card generation respects per-step and current-surface limits without treating archived originals as active cards.
