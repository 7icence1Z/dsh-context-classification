# L2 (summary) lane — what the harness does, and what this plugin can do about it

Read-only investigation of the installed **DSH 0.2.2-rc.5**, profile `desktop`, 2026-12-08.
All harness paths below are inside the packaged app; the readable copy used for greps is the
extracted archive at `%TEMP%\dsh-asar-full-20261202110203`, whose package root is
`dsh/node_modules/@deepseek-ai/` (abbreviated **`@ds/`**). Doc tree is
`@ds/dsh-agent-preset/skills/dsh-doc/references/`. Plugin paths are relative to
`D:\dsh-context-classification\`.

---

## 1. Short answer

**Yes, the plugin can act on L2 — the mechanism exists, is officially sanctioned, and the plugin
already uses it for checkpoints. But L2 as reported is almost certainly *not* compaction text, so
the first action should be measurement, not elision.**

Two independent facts:

1. **The mechanism exists.** A plugin can replace a committed surface node in the session log —
   the same primitive compaction itself uses — and this plugin already does exactly that to
   *checkpoint* nodes today (`src/anchors.js:126-133`; API at `@ds/dsh-session/src/types.ts:462-471`).
   So "replace a summary's text" and "shrink a summary to a stub" are both legitimate.
2. **The label is wrong.** `src/lanes.js:91` classifies **every** user-role text block whose
   `source.kind` is set and ≠ `'user'` as `summary`. That bucket contains compaction checkpoints
   *and* goal rounds, scheduled deliveries, approval/question echoes, action-card notices,
   plan-mode and ptc-mode notices, session references, skill injections, subagent notices — see the
   producer sites at `@ds/dsh-action-cards/src/index.ts:254`, `@ds/dsh-user-approval/src/index.ts:220`,
   `@ds/dsh-user-questions/src/index.ts:192`, `@ds/dsh-schedule/src/runtime.ts:353` and
   `src/index.ts:723`, `@ds/dsh-goal-round-driver/src/index.ts:194`,
   `@ds/dsh-plan-mode/src/index.ts:478`, `@ds/dsh-spill-policy/src/index.ts:145`,
   `@ds/dsh-tool-skill/src/index.ts:259`. Only one of those kinds is a summary.

The live-session numbers point the same way: L2 was reported as **36,409 chars ≈ 10,232 tokens =
40.0% of the window**, so the whole surface was ≈ 25.6k tokens. Compaction on this profile cannot
fire below ≈ 131k tokens (§4), and a surface can hold **at most one** checkpoint (§3, `README.md:188`).
19 "summary" nodes at ~1.9k chars each in a 25.6k-token session is therefore 0 or 1 checkpoints plus
~18 harness notices — not 19 summaries.

---

## 2. What L2 is measured on

- `src/lanes.js:91` — lane assignment: `role === 'user'` + `source.kind` defined + `!== 'user'` ⇒ `summary`.
- `src/lanes.js:127` — the measurement reads `session.surface.nodes` (the **current surface**,
  not the whole event log), so the numbers are a real cost, just a mis-attributed one.
- `src/anchors.js:115` — the anchor path already *knows* checkpoints: it filters
  `sourceKind === 'compact-checkpoint'`. The report path never got the same split.
- `@ds/dsh-llm/src/message.ts:105-108` — `MessageSource` is a merge-extensible sum type ("each
  producer declares its own `kind` … there is no shared catch-all"), so the set of producer
  kinds is open-ended; a hard-coded list in the plugin would rot. Use `source.kind` as a value, not an enum.

---

## 3. Trigger mechanics (what makes a summary appear)

**Owner:** `@ds/dsh-compaction` (service contract) + `@ds/dsh-compaction-basic` (the only installed
engine; `dsh-compaction-image-offload` / `dsh-compaction-tool-result-pruner` are helpers, not engines).

**Shape of a summary.** Not a `summary` event type. `compaction/*` events are log-only and never hit
the surface; the summary is delivered as a **replacement `user/message`** whose source kind is
`compact-checkpoint`:

- `@ds/dsh-compaction/src/types.ts:3-4` — "Those declaration-merged events … are not surface events;
  a separate replacement `user/message` carries the summary."
- `@ds/dsh-compaction/src/checkpoint.ts:19,33,49-51` — `CHECKPOINT_SOURCE_KIND = 'compact-checkpoint'`,
  the factory, and the exported predicate `isCompactCheckpointSource(...)` (pure, no cordis import —
  safe for a plugin to import).

**Triggers** (`@ds/dsh-compaction-basic/src/index.ts`):

| trigger | fires when | code |
|---|---|---|
| `pressure` (step boundary) | serial `agent/pre-step` listener, token pressure ≥ threshold | `:157-170` (listener), `:342` (compare) |
| `pressure` (request) | `agent/request` listener registered `{ prepend: true }`, priced before the new header is logged — covers model switches | `:183-203`, README `:121` |
| `context-overflow` | provider reported overflow; bypasses the threshold and the retained-tail policy | `:227-229`, README `:119-120` |
| `manual` | `/compact` | `@ds/dsh-command-compact/src/index.ts`, README `:46` |

Automatic compaction is **on by default** (`@ds/dsh-compaction-basic/src/config.ts:108` `auto: config.auto ?? true`;
`types.ts:49-50`), and the `dsh-base` bundle mounts `compaction-basic` **with no config**, so profile
defaults apply.

**Replace, not append.** The region always starts at the first surface node, so the previous
checkpoint is inside the new region and gets folded into the new summary:

- `@ds/dsh-compaction-basic/src/region.ts:131` — `firstIdx = 0` unless the head node is a `system/message`.
- `region.ts:133-140` — the tail is retained by accumulating `heuristicTokens` until `retainTokens`.
- `@ds/dsh-compaction-basic/README.md:188` — **"A summary remains until a later compaction replaces it"**.
- `summarizer.ts` prompt — carries a rule to merge a `<compacted-summary>` already present in the input.

⇒ A surface can hold **at most one** checkpoint at a time. Summaries do not accumulate one per
compaction; they are regenerated and can only grow in detail. **19 accumulating summary nodes is
structurally impossible.**

**Key numbers** (computed in `config.ts:188-197`; type `ResolvedCompactSpec` at `types.ts:81-85`):

```
thresholdTokens = min( floor(contextWindow × thresholdRatio), contextWindow − reservedCompletionTokens − headroomTokens )
retainTokens    = floor( (contextWindow − reservedCompletionTokens) × retainRatio )
summaryMaxTokens = maxTokens  (config.ts:66 fallback; index.ts:66)
defaults: thresholdRatio 0.8, retainRatio 0.16, headroomTokens 65_536, maxTokens ← headroomTokens
```

Worked out for window sizes declared in `C:\Users\Lenovo\.dsh\profiles\desktop\cordis.patch.yml`
(17 `contextWindow` entries, 200,000 … 1,050,000; default route `deepseek-v4.1-flash`, `patch:8`):

| W (declared) | O (route maxTokens) | thresholdTokens | retainTokens | summary cap |
|---|---|---|---|---|
| 200,000 (×4 routes) | 8,192 | **126,272** | 30,689 | 65,536 |
| 262,144 (`deepseek-flash`) | 65,536 | **131,072** (= 50% of W; headroom binds, not the 0.8 ratio) | 31,457 | 65,536 |
| 1,048,576 (`glm-5.3`) | 131,072 | 838,860 | 146,800 | 131,072 |

The floor is the interesting one: with `headroomTokens = 65_536` a 200k window compacts at ≈63% of
the window, and a 262k window at 50% — the 0.8 `thresholdRatio` only ever binds on much larger windows.

---

## 4. What is configurable, and what `session-checkpoint-policy` actually is

- Config keys (all load-time, validated in `@ds/dsh-compaction-basic/src/config.ts`, documented at
  `README.md:68-74`): `auto`, `thresholdRatio`, `retainRatio` **or** `retainTokens`, `headroomTokens`,
  `maxTokens`, and per-model overrides via `modelPolicies` (`config.ts:158+ resolveTargetPolicy`).
  Resolved once at load and re-resolved per target from the bound config — `index.ts:276-278`;
  the `CompactionEngine` service exposes no setter (`@ds/dsh-compaction/src/index.ts:60-186`).
  Nothing in this surface is reachable from a plugin: there is no hook to change it at runtime.
- **`@deepseek-ai/dsh-session-checkpoint-policy` is not about summaries at all.** Its "checkpoint"
  means *durable log flushing*: it calls `session.flush()`/waits for durable seqs
  (`@ds/dsh-session-checkpoint-policy/src/index.ts:60-83`). It has no settings for summary
  frequency, retention, or text. Reading it as a summary knob is a dead end.
- The profile's `cordis.patch.yml` contains no `compaction` entry (the only match is a comment at
  `:482`), confirming defaults come from the bundle.

---

## 5. Can a plugin influence L2? (exact rules)

| capability | verdict | evidence |
|---|---|---|
| (a) elide / prune a summary node | **Partly.** No delete: `SurfaceOp` is only `'append' \| { op:'replace', startSeq, endSeq }` — there is no drop op (`@ds/dsh-session/src/types.ts:469-471`), and `startSeq === endSeq` replaces exactly one node (`:464-465`). You *can* replace the node with a minimal stub message, which removes its detail from the model's view while keeping the log consistent. Note an empty `user/message` is **not** skipped by projection (`@ds/dsh-session/src/surface.ts:132-134`) — unlike `system`/`developer`/`assistant` (`:138-142`) — so the stub needs ≥1 short text block. | `dsh-session/src/types.ts:462-471`; `surface.ts:132-142` |
| (b) replace its text | **Yes.** `session.append('user/message', { message, sourceEventSeqs }, { surfaceOp: { op:'replace', startSeq, endSeq } })`, and the type doc says the range is *"Used by compaction; **any surface-replacing producer may use it**"* (`types.ts:466-467`), with `sourceEventSeqs` required to include every shadowed node (`:465-466`). Already done by this plugin for checkpoint nodes at `src/anchors.js:126-133`. | `types.ts:462-471`, `anchors.js:126-133` |
| (c) veto / delay compaction | **No veto. Delay only indirectly.** No public hook surrounds the decision: the triggers are private listeners of `compaction-basic` (`index.ts:139,157,183`), pressure is read from `ctx.tokenMeter` over the committed surface plus the last provider usage sample (`index.ts:304,342`; `@ds/dsh-token-meter/src/usage-projection.ts`), and the config is bound at load with no setter. Since the plugin rewrites *committed* nodes, eliding real content does lower future measured pressure — a side effect, not a control. `compaction/summary-error` (`@ds/dsh-compaction/src/index.ts:106`) is a waterfall that only fires after a summarizer failure — a listener may claim recovery there, but it cannot pre-empt a success. | `index.ts:139,157,183,342`; `@ds/dsh-compaction/src/index.ts:106` |
| (d) reduce retained detail | **Only post hoc, not at generation.** The summary prompt is built and run inside the engine (`summarizer.ts`); the length cap is `maxTokens`, a profile config value (§4). A plugin's only lever is (b) applied to the committed node. | `summarizer.ts`, `config.ts:86-99`, `index.ts:66` |

Hook rules worth quoting for any future rewrite work
(`@ds/dsh-agent-preset/skills/dsh-doc/references/practices.md`):

- `:16` — a serial `agent/pre-step` listener may rewrite the request; when it does, spread the
  decision (`{ ...decision, messages }`).
- `:18` — **"`agent/request` listeners cannot change request messages."** So a pre-step-only rewrite
  is possible but *not replayable*; a log-level `replace` is the correct primitive.
- `:7` — "The session log is the only source of truth. Anything the model sees must be
  reconstructable from committed session events." This is the rule that makes the log-level
  `surfaceOp: replace` (with the original archived) the right answer and an in-memory message
  rewrite the wrong one.

---

## 6. Ranked options for the plugin

### 1. Split L2 by `source.kind` (monitoring only) — **effort S (~1 h, one file, no behaviour change)**
In `src/lanes.js:91`, keep the lane but carry the kind: report
`L2a checkpoint (n, chars)` vs `L2b injected notices` broken down by `source.kind`; classify
checkpoints with `isCompactCheckpointSource()` from `@ds/dsh-compaction/checkpoint:49` rather than
the string literal at `anchors.js:115`.
**Visible change:** the report stops claiming "harness summaries"; the user sees whether L2 is
compaction (≤1 node, bounded) or append-only injections (the actual growth).
**What to measure** so growth is visible without guessing:
per kind → node count, total chars, chars/node, and the *newest* node's age; plus
`surfaceTotalTokens` vs the resolved `thresholdTokens` (§3) so the distance to the next compaction
is on screen. A single number is enough to falsify the current diagnosis: **count of
`compact-checkpoint` nodes — it must be 0 or 1.**

### 2. Elide oversized **non-checkpoint** L2 nodes — **effort M (~1 day)**
Reuse the checkpoint path verbatim: `surfaceOp: { op:'replace', startSeq, endSeq }` +
`sourceEventSeqs` (`anchors.js:126-133`), archive the original under
`storages/context-classification/originals/` like tool output, replace with a one-line pointer.
**Visible change:** L2 falls by the same mechanism that took L3 from 67.3% → 16.6%, and the elided
tokens also lower measured pressure, so the next compaction is pushed back.
**Risk:** these nodes are *instructions to the model* (goal rounds, scheduled tasks, approvals).
Elide only stale generations — keep the newest node per `source.kind` verbatim — or behaviour changes.

### 3. Compress real checkpoint text — **effort M–L (~1–2 days), gated on option 1**
Only worth it if option 1 shows a checkpoint actually dominates. Note that today `l1Anchors` only
*appends* a ~100-char recall line to the checkpoint (`anchors.js:121-132`) — it never shrinks one.
Regenerated, never merged-append (§3), so the lever is a log-level replace that keeps the
action-bearing sections (`## Errors and Fixes`, `## Pending Jobs`) and drops file-by-file narrative,
under a char budget, full text archived.
**Visible change:** caps the single checkpoint node; does **not** change how often compaction runs.

Out of plugin scope, for the user's own profile edit: `retainRatio` (0.16) and `maxTokens` are the
real knobs for checkpoint size and frequency (`README.md:68-74`), but lowering `retainRatio` also
moves the trigger (`retainTokens` feeds the tail budget in `region.ts:139`).

---

## 7. Not verified

- **The live surface could not be read.** `session-6e433835-…` has no on-disk JSON session; the
  plugin store only holds elided *tool-result* originals (153 files), so the per-`source.kind`
  breakdown of those 19 nodes is **inferred**, not observed. Option 1 exists precisely to replace
  this inference with data. The "0 or 1 checkpoints" conclusion rests on two proofs
  (`README.md:188` + `region.ts:131`) and the arithmetic in §1.
- **`deepseek-v4.1-flash` has no entry in the profile's model table** (it is only named as the route's
  `model:` at `patch:8,463`), so its `contextWindow` and `maxTokens` are provider-side defaults and the
  routed threshold cannot be computed exactly. Every declared window in the patch puts the threshold
  between ≈118k and ≈840k tokens, which does not change the conclusion. Which of the two routes was
  actually serving the measured session is also unverified (the routes are picked at random, `patch:449-465`).
- Whether a *stub* replacement (one short text block) is accepted by every provider adapter was not
  tested; only that projection keeps an empty `user/message` (`surface.ts:132-134`), i.e. do not rely on emptiness.
- No live `/compact` run was observed, so "regenerate rather than append" is proven from code
  (`region.ts:131`, `README.md:188`) and the prompt's merge instruction, not from a captured transcript.
