# Changelog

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
