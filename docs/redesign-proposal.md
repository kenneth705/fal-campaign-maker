# Redesign Proposal — Refactor Roadmap + UX Redesign

Companion to `docs/audit-2026-08.md` (read that first for the evidence). This document is the
plan: what to change, in what order, and why. Written 2026-08-17.

**Decisions already made by the user (2026-08-17):**
1. Editor v2 **cutover is in scope**; the Seedance AI-edit round-trip verification is a gate step inside it.
2. v1-only editor features (subtitles/SRT, overlays, timeline import, waveforms, gap generation, effects browser, shortcut editor): **kill all, rebuild on demand.**
3. **Gen Space folds into Storyboard** (its composer becomes the advanced inspector mode; the tab dies).
4. Board lifecycle: **always-live board** (Review-sheet accept; the draft/applied data split dies).
5. Timelines: **one Film timeline** with act-scoped sync (custom scratch timelines remain).
6. Entity library: **top-level Library tab** (slide-over is a possible later refinement).

The organizing idea: **the app has exactly one journey** (story → board → clips → timeline →
export). Today it's scattered across three tabs, two visual idioms, five invisible model
layers, and a name-string timeline mapping. The redesign makes the Storyboard board the
permanent home of the film, turns every implicit mechanism (effective model, apply, timeline
sync) into a visible chip with a popover, and pays down the missing primitives (kit, toasts,
activity) that caused the "crap on crap" feeling in the first place.

---

# Part 1 — UX redesign

## 1.1 Information architecture: three pipeline-ordered tabs

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ⛭ fal Movie Maker   [ Storyboard ]  [ Library ]  [ Editor ]                  │
│                          project name · ● saved   [Queue 3 ▾]  ⟵Projects  ⚙ │
└──────────────────────────────────────────────────────────────────────────────┘
```

- **Storyboard** — the journey. Absorbs Gen Space: story input, planning chat, board, clip inspector (basic + advanced composer), generation, sync-to-timeline, narration.
- **Library** — the current Project tab renamed to what it is: **Characters / Locations / Voices / Media** subtabs. The Overview subtab **dies** — its three jobs move into the flow (§1.2).
- **Editor** — the v2 editor, unchanged as a top-level screen.

**Not a wizard.** The user iterates non-linearly (regenerates clips after editing, revises acts
mid-edit); a forced Write→…→Export progression would fight that weekly. The *tab order* is the
pipeline, and the Storyboard toolbar carries a persistent status strip (board state · timeline
sync state) so "where am I" is always answered without modes.

**The hard-unmount invariant is preserved by construction**: Storyboard and Editor remain
separate screens in `App.tsx`'s flat switch, so `assembleToEditorV2.ts` and `insertVoiceover.ts`
keep their run-while-editor-unmounted contract. This rules out "board + timeline side by side".
Long-term escape hatch (out of scope, don't block on it): move editor-document writes behind a
main-process service so the guard becomes a revision check instead of an unmount — the
`expectedRevision`/CONFLICT plumbing already exists.

## 1.2 Where Overview's three jobs go

`OverviewTab.tsx` (624 lines) currently holds (a) project/act/scene prompt layers + references,
(b) inheritable defaults (`DefaultsRow.tsx`), (c) act/scene CRUD. Redistribute:

- **Project level** → a **Film panel**: the left-most Storyboard toolbar chip (`Film ▾`) opens a sheet with the project's creative direction, references, default image/video/audio models, and aspect/resolution/duration defaults. Same writes as today (`cmd.setDefaults`, project layer) — no new state.
- **Act/scene level** → inline on the board. Act and scene headers get an expand affordance revealing direction text, references, and a compact defaults row. The board becomes the *only* hierarchy surface. Rename/add/delete join the headers.
- **New-project empty state** becomes a setup checklist so the journey's hidden prerequisites enter the flow:

```
┌──────────────────────── Storyboard ────────────────────────┐
│  Start your film                                           │
│  ○ Default models      [ image: Nano Banana ▾ ][ video: —▾]│
│  ○ Cast & places       2 characters · 0 locations  [Open →]│
│  ─────────────────────────────────────────────────────────│
│  │ Paste or write your story…                          │  │
│  ─────────────────────────────────────────────────────────│
│  breakdown model [claude… ▾]  [ Plan together ] [ Break down ]│
└────────────────────────────────────────────────────────────┘
```

The planning chat additionally gets a "proposed characters" affordance: when the plan names
characters, one-click creation into the Library.

## 1.3 Board lifecycle: always-live

Today: no-draft / planning / generating / failed / ready-draft / applied, with the toolbar
forking completely on `applied` and `generateVideos()` silently applying a ready draft.

**New model — three legible states, one board:**

| Mode | What's visible | Entry/exit |
|---|---|---|
| **Write** (empty state) | setup checklist + story box + planning chat | new project, or "New storyboard…" |
| **Review** (sheet over the board) | the LLM's proposed acts/scenes/clips; for Revise, a diff (kept / changed / removed) vs the current board | breakdown/revise completes → **Accept / Decline** |
| **Board** (permanent home) | live acts/scenes/clips, inspector, generation, sync | always, once anything is accepted |

- **Accept = materialize into project slots immediately**, reusing the existing one-undo-entry apply transaction. Decline never touches the project.
- The Review sheet is also where breakdown-time model targeting becomes visible: "acts will default to Kling 3 — change" (this replaces the hidden act re-stamping, §1.4).
- **Dies**: the `applied` toolbar fork, the silent apply inside `generateVideos()`, `reopen` and its "re-applying duplicates everything" trap, the `appliedSlotId` indirection, and ~4 of BoardView's 6 confirm dialogs.

**Batch operations return, per spec §8.3** — one **Generate ▾** split-button on the toolbar and
per act header, identical in every state:

```
[ ⚡ Generate ▾ ]
   Images: all missing (12)      ← restores post-apply image batching
   Images: selected (3)
   Videos: all missing (7)       ← spec's generate-EMPTY-only default
   Videos: selected / this act
   Regenerate videos: all (34)   ← the only one that confirms
   Retry failed (2)
   Cancel queued (5)
```

Retry/cancel ride `queueStore`; batch summaries go to the Activity panel (§1.6). The existing
`videoRequests.ts` request path survives — only entry points and reporting change.

## 1.4 Model selection: one visible chain

Reduce five layers to **one inheritance chain + explicit per-operation picks**, rendered
everywhere it's consumed:

```
catalog favorites  →  ordering of dropdowns only, never a resolution layer
project default    →  Film panel
act / scene        →  board headers (inline defaults row)
clip override      →  clip inspector
─────────────────────────────────────────────
per-operation pick →  Transition / AI-edit / Narration: explicit, defaulted
                      from the chain, displayed, never persisted invisibly
```

**New `EffectiveModelChip`** on every clip card footer, in the inspector, and (aggregated) on
act headers — text is `resolveEffectiveDefaults` output + source level:

```
┌ clip card ─────────────┐      click chip →  ┌──────────────────────────────┐
│ [ thumbnail        ]   │                    │ Effective: Kling 3 (o3 pro)  │
│ Hero meets stranger  │                    │  clip      — inherit ✓       │
│ ▶ 6s   [Kling 3 · Act] │                    │  scene     — inherit ✓       │
└────────────────────────┘                    │  act 2     ● Kling 3     [×] │
                                              │  project   ○ Seedance 2.0    │
                                              │  Set for this clip… [model ▾]│
                                              └──────────────────────────────┘
```

The popover edits any level via the existing `cmd.setDefaults` — the same writes `DefaultsRow`
does today, reachable from the point of use. Resolution semantics don't change; visibility does.

**Dies**: the Storyboard toolbar image/video selects and their localStorage keys
(`storyboardStore.ts:100-122`), and `planActVideoFamilyRestamp` + its call in `generateVideos()`
— the hidden re-stamping engine. Acts get stamped once, visibly, in the Review sheet. The shared
`ModelSelect` renders the null option as **"Inherit — Kling 3 (from Act 2)"** so the consequence
of not picking is always spelled out; dialog-local "last used" memory either goes away or is
shown as a labeled default.

## 1.5 Assemble & timelines: scoped documents, one verb

**Replace name-string mapping with data.** A project migration adds
`scopeType: 'film' | 'act' | 'custom'` + `scopeId` (act UUID) to `editor_documents`, with a
one-time backfill matching existing docs by the current name heuristic. All lookups become
scope lookups; **names become pure labels** — renaming an act can no longer orphan anything.

**One Film timeline.**
- One canonical timeline (`scopeType:'film'`), auto-created on first sync.
- Per-act "Assemble & edit" becomes **"Sync this act"** into the Film timeline — `assembleToEditorV2` already supports this via `onlySlotIds`; the rest of the timeline is untouched.
- Custom timelines (`scopeType:'custom'`) remain for scratch editing via the existing `TimelineSwitcher`, labeled "not synced from the storyboard".
- **One verb everywhere: Sync.** Entry points go from 4-with-3-outcomes to 2-with-1-outcome: the Storyboard sync chip (whole film or one act) and the Editor empty state ("Sync from storyboard" / "New empty timeline").

**Staleness made visible** — a persistent Storyboard toolbar chip powered by a dry-run of the
pure `planDomainToEditor` (`src/shared/assembly/engine.ts`) against the Film document,
recomputed on board mutations and job completions:

```
[ ⟳ Timeline: 3 clips behind ▾ ]     or     [ ✓ Timeline in sync ]
     Sync all · Sync Act 2 · Open editor
```

This replaces the scattered "Re-assemble to update" notice fragments and the
`hasEditorDocument` probe.

**Voiceover becomes a first-class Narration panel** (same right-sheet surface as the clip
inspector, opened from an act header): AI chat + editable narration + voice picker +
`ModelSelect`, with the transcript and draft **persisted per act** (small table following the
`0009-storyboard-planning.ts` session pattern) — closing is safe. Placement targets the Film
timeline's act marker (`insertVoiceover` already finds markers by `actId`; only the document
lookup changes), and the button disables itself with an inline reason ("Sync this act first")
instead of failing after the fact.

## 1.6 Feedback: kill the notice string

1. **Toasts** — transient, stacking, one optional action. The move-undo currently embedded inside the notice string becomes `toast({ title: 'Moved "Hero runs" to 3 of 7', action: { label: 'Undo', run } })`. Errors are sticky-until-dismissed. The `notice: string|null` state in BoardView and EditorV2View dies.
2. **Activity panel** — the TopBar queue chip becomes a button opening a right drawer, backed by an `activityStore` layered on `queueStore`. Batch submissions get a batch record grouping their jobs — delivering spec §8.3's summary (succeeded / failed / cancelled / skipped + Retry failed / Cancel queued). Sync summaries render as structured rows instead of '·'-joined fragments.

```
┌─ Activity ──────────────────────────────┐
│ ▶ Batch: 12 videos on Kling 3    7:41pm │
│    ● 9 succeeded ● 1 failed ● 2 queued  │
│    [Retry failed] [Cancel queued]       │
│ ▶ Sync: Film timeline            7:32pm │
│    4 added · 2 takes updated · 1 gap    │
└─────────────────────────────────────────┘
```

## 1.7 Component kit (`src/renderer/ui/kit/`)

Named only — specs come with implementation:

- **Button / IconButton** (primary/outline/ghost/danger; busy state) — replaces the 6 ad-hoc button components.
- **Select** + **ModelSelect** (favorites-ordered; "Inherit — X (from Y)" null rendering) — replaces the 9 hand-rolled selects.
- **Dialog** (focus trap; ONE Escape/scrim policy) with Confirm/Prompt rebuilt on it — replaces 20 modal surfaces / 4 dismiss behaviors; BoardView's inline `ReviseDialog` moves onto it.
- **Sheet** (right panel: clip inspector, Narration, Film panel, Activity).
- **Popover** (effective-model chain, sync chip, split-button menus).
- **Toast/Toaster** + **activityStore**.
- **MediaPicker** (one asset/reference picker, kind + role filters) — replaces all 5 picker implementations.
- **Chip/Badge, EmptyState, Field**.
- **`useProjectUndoKeys()`** — replaces the 3 copy-pasted ⌘Z handlers (the editor keeps its separate history by design).

The v1 editor's shadcn-style `editor/components/ui/*` dies with the v1 editor.

## 1.8 Orphan sweep (cheap fixes)

- Archive → Projects-screen header + an in-project menu under the project name in the TopBar.
- Voice cloning: always render the section with an empty state ("Record or import a sample to clone") instead of hiding the button.
- The dead disabled "Generate" button in `EntitiesTab.tsx` ("arrives with Phase 3"): wire it to real view-image generation or remove it.
- `DialogueSection` moves out of Project ▸ Voices to clip-inspector context; Voices keeps voice management only.
- The 4 placeholder Settings sections: removed from `SECTIONS` until they exist. A settings page that says "…arrives with its feature" is worse than absence.

---

# Part 2 — Refactor roadmap (engineering)

Ordering principle: **dead code out first** (Phase 1 deletes 57% of the renderer, so everything
after touches half the surface), **then consolidation** (2–4), **then structural splits** (5–6),
then the renderer platform the redesign consumes. Verified during planning: the only live-code
importers of `src/renderer/editor/` are `orchestrator.ts`, its test, and `EditorView.tsx` — the
cutover's import closure is already clean; the duplicate `revisionSentinel` lives inside the v1
tree and dies with it.

Each phase below reappears in the merged master sequence (Part 3) with the UX steps interleaved.

### Phase A0 — Manual verification lock-in `[claude]` (S)
Clear the three pending session-7 verifications **before** refactoring the code they exercise:
transition insert (check `generation_jobs.uploads_json` carries both frame revisions),
act-assemble, Premiere XML → import into real Premiere. Bugs found get fixed on the stable
pre-refactor codebase — the cheapest time. The Seedance AI-edit round-trip is *not* here; it is
specifically the cutover gate and opens Phase A1.

### Phase A1 — v1 editor cutover + dead-code purge (~29k lines) `[mixed]` (L)
- **Step 1 (gate):** Seedance AI-edit round-trip (AiEditDialog → v2v → new take) verified end-to-end. Blocks everything below.
- **Step 2 (delete) `[codex bulk, claude review]`:** `src/renderer/editor/` (71 files / 27,139 lines); `features/editor/EditorView.tsx`; `features/assembly/orchestrator.ts` + test + `assembleToEditor.ts`; `app/editorV2Flag.ts` + its 6 read sites (App.tsx:16/:31, BoardView.tsx:95/:460, both flip buttons); v1 IPC channels `getEditorDocument`/`saveEditorDocument` kind `'editor-model'` (schema.ts:207-222, handlers.ts:300-307, project-session.ts:245-307); `src/shared/render/manifest.ts` ~115-401 (**keep 1-114 — `renderManifestSchema` is live**) + manifest.test.ts; `engine.ts:planEditorToDomain`; project-session.ts `legacyAssemblyRow` (:1885) + `editorDocumentId:null` binding path + v2-id exclusion filter; `tests/integration/editor-host-channels.test.ts`. **Not touched:** `src/shared/editor/*`, `src/shared/interchange/fcp7.ts`.
- **Step 3 (migration 0015) `[claude]`:** retire the dead `document_json` column. SQLite can't drop NOT NULL → table-recreate of `editor_documents` (new table without the column, copy rows, swap). Update write sites project-session.ts:285/:302/:348/:443/:1892 + the projects.ts:360-366 restamp path. Never edit 0001–0014. Test against a **copy** of a real project from `~/Documents/fal Movie Maker/projects`.
- **Gate:** lint / typecheck / test / test:integration / build / package:mac; smoke on a real project (editor loads, voiceover insert, take landing).

### Phase A2 — Duplicate/hygiene sweep `[codex]` (S)
One `mediaUrl` module at `src/renderer/lib/mediaUrl.ts` (keep the editor-lib implementation,
delete the copy exported from `MediaTab.tsx:13`, repoint its 8 importers). Rename the private
`ReferencePicker` in OverviewTab.tsx:500. `voices.ts` drops its private `setNestedValue` for
`src/main/util/nested-value.ts`. Typed `src/renderer/lib/prefs.ts` for all `falmm.*`
localStorage keys, collapsing the 4 "last model used" variants, with read-through of old keys
so prefs survive. **Gate:** lint/typecheck/test.

### Phase A3 — Unify fal request construction behind one shared core `[mixed: claude designs, codex migrates]` (M/L)
**Design revised at implementation time (2026-08-17):** the five builders turned out to be five
*call sites of a missing shared core*, not five copies of one function — what's duplicated is
control lookup + nested-path setting + type coercion + enum snapping + extras-first seeding +
upload `path[]` semantics, each enforced in only SOME sites. And the canonical
`buildGenerationRequest` is already pure. So instead of a main-only module + a new
request-intent IPC channel now, the core is **`src/shared/generation/provider-input.ts`**
(pure, importable by both sides) and `buildGenerationRequest` moves to
**`src/shared/generation/request-builder.ts`**; all five sites (renderer builder,
storyboard.ts images, voices.ts clone/design, voiceover.ts speech, dialogue.ts) build through
the core. Extras now seed every payload; dotted control paths always nest (flat-dotted was a
latent bug the voice sites each hand-patched). The "renderer submits intent over IPC" move is
deferred to Phase 8 (Gen Space fold-in), when the composer is rebuilt anyway — no point minting
an IPC channel for callers that are about to be restructured. Characterization/snapshot tests
pin payloads BEFORE migration; every payload diff must be intentional and listed. **Gate:**
full suite + one real generation per media type (image/video/voice/dialogue/voiceover).

### Phase A4 — IPC schema hygiene `[codex from a claude-written spec]` (M)
Split `schema.ts` (1,016 lines / 131 channels) into per-domain modules composed into one record
(the mapped types keep working unchanged). Type the opaque JSON-string channels; extract
`exportPremiereXml`'s 102 inline lines from handlers.ts into `premiere-export.ts` (safe now —
Phase A0 verified the round-trip). **Gate:** full suite.
**Scope as implemented (2026-08-17):** `manifestJson` (startRender) and `documentJson`
(exportPremiereXml) are now validated at the boundary via a `jsonString().pipe(schema)` helper
(`src/shared/ipc/schema/common.ts`); the bridge/client types switched from `z.infer` to
`z.input` so transforms keep the wire type honest. **Deliberately left as strings:** the editor
body channels (the renderer already schema-parses on load — double-parsing large bodies in main
buys no new safety) and catalog `schemaJson`/`manualOverridesJson` (foreign provider JSON,
no schema of ours to validate against).

### Phase A5 — project-session split + queue de-domaining `[mixed]` (L)
Extract the 44-case `applyCommand` (project-session.ts:631-970) into a per-entity command
registry (`src/main/services/project-commands/`); move the 17 inline row interfaces + SQL into
`src/main/repositories/`, completing the abandoned pattern; colocate undo/restore per entity.
`queue.ts`: remove the `'dialogue'`/`'voice'` owner_type branches; replace
`onVoiceResult`/`onDialogueResult` with a completion-handler registration API — domains
register at bootstrap, dissolving the bootstrap.ts:169 DI cycle. **Risk:** undo/restore is the
highest-consequence data code → characterization tests first, logic-preserving moves one entity
per commit, manual undo/redo pass on a project copy.

### Phase A6 — storyboard.ts decomposition `[claude]` (L)
2,522 lines → llm-client / planning-session / breakdown parse+persist / draft↔project sync
engine / generation orchestration / prompt assembly; the 382-line `storyboardCommand` becomes a
dispatcher. **The sync engine (~350 lines, zero tests today) gets characterization tests
BEFORE extraction — as pure functions over explicit inputs.** Riskiest split; deliberately last
of the main-process work, and smaller by then (the board-lifecycle collapse in Part 1 deletes
the apply/reopen machinery before this phase decomposes what remains).

### Phase A7 — Renderer platform `[claude]` (M/L)
The component kit (§1.7) + data layer `src/renderer/data/`
(`useEntities`/`useAssets`/`useModelFamilies` over the 16/15/11 call sites, simple cache +
IPC-event invalidation — **no external state library**). Explicitly NOT restructuring
BoardView/GenSpace here — that's the redesign's territory; this phase supplies its parts bin.
In the master sequence this is pulled early (Phase 5) because every UX step consumes it.

### Do NOT touch (over-refactoring flags)
- `src/shared/editor/ops.ts`, `catalog/mapping.ts`, `interchange/fcp7.ts` — healthy.
- Migrations 0001–0014 — never edit; new numbered ones only.
- The 266 inline z.objects — extract only duplicates.
- No ORM, no renderer state library, no speculative rebuild of killed v1 features.
- No Zod validation of 50 MB payloads on the save hot path without measurement.

---

# Part 3 — Merged master sequence

The actual to-do list: engineering phases and UX steps interleaved so each ships independently
and the app stays usable for real film work throughout. Migration numbering:
**0015 = document_json retirement** (with the cutover), **0016 = scoped timelines**.

| # | Phase | Size | Routing | Contents / dies |
|---|---|---|---|---|
| 0 | **Manual verifications** | S | claude | Transition insert · act assemble · Premiere XML → real Premiere. Fix bugs on the stable codebase. |
| 1 | **v1 editor cutover + purge** | L | mixed | Seedance AI-edit gate → delete ~29k lines → migration 0015. Full gates + package:mac + smoke. |
| 2 | **Hygiene sweep** | S | codex | mediaUrl · ReferencePicker rename · nested-value · typed prefs module. |
| 3 | **Request builder unification in main** | M/L | mixed | Must precede the Gen Space fold-in. Snapshot-test old-vs-new request bodies. |
| 4 | **IPC schema split + typing** | M | codex | Parallel-safe any time after phase 1. |
| 5 | **Kit + feedback rails** | M | claude | `ui/kit/` primitives, Toaster, Activity drawer, data layer. Additive, zero behavior change. |
| 6 | **Effective-model visibility** | S/M | claude | EffectiveModelChip + ModelSelect. Dies: toolbar selects, localStorage picks, `planActVideoFamilyRestamp`. |
| 7 | **Scoped timelines + Sync verb** | M | mixed | Migration 0016 · scope lookups in assembleToEditorV2/insertVoiceover · staleness chip · Narration panel. Dies: name-matching, per-act documents, 4 divergent assemble entry points. |
| 8 | **Gen Space fold-in** | L | claude | ClipInspector with Shot/Advanced tabs; TopBar 4→3 tabs; queueStore + request-intent relocate to `features/generation/`. Dies: `GenSpaceView.tsx` (1,682), the genspace screen. **Scouting corrections (2026-08-17):** (a) the inspector must stay an INLINE COLUMN, not a kit Sheet — Sheet is modal, and card-to-card browsing with the inspector open is a load-bearing flow; (b) the composer has ~13 capabilities ClipEditorPanel lacks (v2v clapperboard, all 8 reference roles, per-run inheritance overrides, per-clip resolution/aspect from the live endpoint schema, audio attachment, effective-prompt preview + provenance/seed, revision history "Use", live endpoint identity) — the fold-in scope depends on which of these the user actually uses; ask before building. Per-job retry/cancel is already covered by the phase-5b Activity drawer. |
| 9 | **Board lifecycle collapse** | L | claude | Review sheet · always-live board · Generate ▾ split-button (§8.3 ops) · notice → toasts/Activity. Dies: applied fork, silent apply, reopen trap, `appliedSlotId` indirection. Done BEFORE phase 12 so the machinery dies instead of being decomposed. |
| 10 | **IA finish + orphan sweep** | M | mixed | Library tab · Film panel · board-header direction/defaults · setup checklist · §1.8 orphan fixes. Dies: `OverviewTab.tsx` (redistributed), `VoiceoverDialog.tsx` (rebuilt as panel), placeholder Settings sections. |
| 11 | **project-session split + queue de-domaining** | L | mixed | Command registry · repositories · queue completion-handler API. Characterization tests first. |
| 12 | **storyboard.ts decomposition** | L | claude | Sync-engine characterization tests first; then the six-module split. |

**Rules for every phase:**
- Ends with the full gate suite (`lint / typecheck / test / test:integration / build`, `package:mac` where the packaged app changes) — tests deleted only alongside the code they cover.
- Migrations are tested against a *copy* of a real project before shipping; the migration framework's backup/restore is the safety net, not the plan.
- Codex phases get a written spec + Claude review of the diff (the standing model-routing rubric).
- Spec drift resolution rides along: §10.1 is amended to the Film-timeline + explicit-sync model (phase 7); §8.3 is implemented (phase 9); §4.1 is amended to the 3-tab shell (phase 10).

**Sequencing rationale, condensed:** dead code first (1) so nothing later is built for a doomed
surface; consolidation (2–4) while the tree is small; the kit (5) before any UX step needs it;
visibility fixes (6–7) before structural UI moves (8–9) because they're small and de-risk the
big ones; the main-process splits (11–12) last because phase 9 deletes a chunk of what they
would otherwise have to decompose.
