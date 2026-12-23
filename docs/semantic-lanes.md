# Semantic context lanes

The plugin already has surface lanes such as user, tool-output, and cards.
This design adds a second, independent axis: semantic priority.

- protected: system or explicitly trusted context.
- critical: errors and failed tool output.
- relevant: older context matching the current query.
- recent: newest context kept warm for continuity.
- background: eligible for compact representation.
- archive: retained by recall, not injected by default.

Representation remains separate: evidence, standard, compact, and index describe
how an item is rendered, not what the item means. Use classifyContextItem to
route an item, promoteRelevantItems when the query changes, and
allocateLaneBudgets to assign a deterministic per-lane budget.

This first implementation is local and deterministic. It does not call a model,
introduce a vector database, or change existing carding defaults. The next step
is to use lane metadata in the adaptive allocator so promotion changes what
gets retained, rather than merely changing telemetry.
