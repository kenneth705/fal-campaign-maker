# RF-EDIT — Editor redesign program (porting OpenCut into fal Movie Maker)

Approved 2026-08-20. This is the program doc for the editor overhaul, structured like
`docs/redesign-proposal.md` was for RF-UI: phases W0–W12, each leaving the app shippable.
Status lives in `docs/progress.md`; session log in `docs/devblog.md`.

## Context

- Port source: **`OpenCut-app/opencut-classic`** — MIT, archived upstream, ~85k LOC TS +
  ~5.5k Rust. Read-only reference clone at repo root `opencut-classic/` (gitignored, like
  LTX-Desktop). **Pinned: `cf5e79e919144200294fb9fed22a222592a0aeea`.** MIT notices must be
  kept on every ported file + a `THIRD_PARTY_NOTICES.md`. (The repo the user originally
  found, `opencut-app/opencut`, is an empty ground-up rewrite — nothing to port.)
- OpenCut-classic has **no transitions** and **no color tools** — we build those on our
  side. Our render manifest already supports colorCorrection/textItems/subtitles/opacity/
  flip (derive.ts hardcodes them off; filter-graph implements them).
- **User decisions:** OpenCut's UI on OUR data model; **adopt their WebGPU compositor**
  (forked Rust crates + mediabunny/WebCodecs) as the editor's preview AND export engine —
  single render truth; scope = full timeline overhaul + transitions + color correction +
  text & captions + retime w/ pitch preserve + masks; **NO keyframes v1** (params static,
  additive `animations` field later).
- Layering (verified by exploration): `src/shared/editor/*` + `src/shared/assembly/*` +
  `src/shared/render/derive.ts` + `src/shared/interchange/*` = **fixed API** pinned by
  ~2,900 test lines (additive only). Renderer editor UI (~2,650 loc) = replaceable.
  `store/createEditorStore.ts` + `autosave.ts` + `lib/{takeSwap,useTakeLanding,
  useDisassemblyLanding,insertDisassembly}.ts` + EditorV2View flush-gating = load-bearing
  glue, preserved.
- The three full design reports (timeline UX / preview-render engine / schema-integration)
  were produced 2026-08-20; their condensed versions are §Appendix. CLAUDE.md "Hard rules"
  invariants all apply — plus: NEVER edit existing test cases (append only).

## Global decisions

1. **Seconds, not ticks.** Their MediaTime (120k ticks/s) serves their wasm/time crate; our
   fixed API is float seconds. Drop their `time` crate; optional `quantizeToFrame` helper.
2. **Undo discipline stays ours**: transient/gestureBase, one undo entry per gesture. Their
   move controller already fits (ghost preview, one commit at mouseup). One additive store
   method `transientMany(ops)`.
3. **Additive ops only** on the pinned reducer: `insertGap`, `moveTrack`, `setTextProps`,
   `setColorCorrection`, `setClipMasks`, plus optional `setClipProps` fields
   (`pitchPreserve`, `opacity`, `flipH/V`). Existing 18 ops: semantics unchanged; internal
   helpers generalized (`hasExplicitDuration` = placeholder|image|text); existing tests
   pass unmodified.
4. **Schema v2** (`schemaVersion: 2`, kind string unchanged): pure
   `upgradeEditorDocumentJson()` inside `parseEditorDocument` (all load sites funnel
   there; main never Zod-parses stored bodies); lazy persist on next save; v1→v2 is pure
   default-injection. New: `imageClipSchema`, `textClipSchema` (`role: 'title'|'caption'`,
   style, normalized position, `segmentId`/`characterId` provenance), `'text'` track type,
   `masks[]` + `colorCorrection` + `opacity`/`flipH/V` on visual clips, `pitchPreserve` on
   audio clips. **Text/image clips: never in link groups, never bound, slotId null**
   (validateDocument enforces) → provably inert to assembly/takes/stems.
5. **Compositor = single render truth.** Fork the MIT Rust crates
   (gpu/compositor/effects/masks/bridge) into `rust/` (needed for `color-correct.wgsl`;
   upstream dead); `wasm-pack build --target web`; **commit the built pkg** to
   `src/renderer/vendor/compositor-wasm/` (`npm run build:wasm` + CI freshness hash — no
   Rust toolchain required for contributors). Engine lives in
   `src/renderer/features/editor/preview-engine/`; pure `timing.ts` is the parity oracle
   vs `derive.test.ts` fixtures.
6. **All 7 transitions in pure TS** descriptor vocabulary (frozen outgoing frame + opacity
   for dissolve, mask textures for wipes, color overlays for dips) — byte-matching
   derive.ts lowering; zero Rust work.
7. **`CompositorPlaybackEngine` implements the exact `PlaybackEngine` public surface** →
   feature-flag swap, zero call-site changes. Their WebAudio lookahead scheduler ported
   for audio. Their gpu crate has a WebGL2 fallback (not WebGPU-or-die).
8. **Export**: mp4/webm in-renderer via mediabunny + `StreamTarget` → chunked IPC file
   writer; **ProRes via compositor RGBA readback → main-process ffmpeg rawvideo stdin
   pipe** (new `renderPipe*` IPC, progress on existing renderEvent). Interim: ProRes stays
   legacy ffmpeg with a loud "new features not included" warning — the only (feature-gated)
   dual-truth window. Masks make ffmpeg-path derive THROW loudly. FCP7 XML untouched;
   gains warned-drops (text/masks/color) + image-still support.
9. **Captions = text clips with `role:'caption'`** on a `'text'` track — all ops work on
   them free. **"Generate captions from dialogue"** seeds from disassembly segments
   (segmentId/timings/characterId → timeline times); idempotent re-seed by segmentId.
10. **Fonts**: bundled curated set in `resources/fonts` + `falmm-media://font/` route; no
    runtime Google Fonts. ffmpeg drawtext resolves the same dir; preflight unknown families.
11. **Licensing**: soundtouchjs is **LGPL-2.1 — check before adopting**; MIT alt
    `signalsmith-stretch`. mediabunny MPL-2.0 OK as unmodified dep. OpenCut MIT notices.
12. **Ripple**: do NOT port their per-track diff engine; our all-unlocked-tracks
    `shiftDownstream` is the product semantic. Ripple-move/paste-insert = `insertGap` +
    composites in one `applyExternal`.

## Phases (W0–W12)

| W | Track | Content | Depends on |
|---|---|---|---|
| **W0** | Engine | **Feasibility spike** (dev-only panel; verify in PACKAGED app too). Gate A: WebGPU adapter+composite (macOS/Metal). Gate B: wasm under prod CSP + electron-vite + file:// (inline-bytes `initSync`). Gate C: WebCodecs h264/aac decode+encode. Gate D: mediabunny `UrlSource` ↔ falmm-media:// (maybe HEAD branch in protocol.ts; fallback BlobSource). Gate E: OffscreenCanvas + 3-sink 1080p perf. Output: gate report, go/no-go, CSP diffs. Encode failure ⇒ all encodes via ffmpeg pipe. | — |
| **W1** | Timeline | **Feel** (~700 loc): zoom-anchor fix (DOM-authoritative scrollLeft rewrite of useZoom), playhead auto-follow, edge auto-scroll port, snap-indicator, resizable panel layout, `ContextMenu` on ui/kit overlay machinery (silent catch→toasts), TimelineToolbar. Zero data-model contact. | — |
| **W2** | Schema | **Schema v2 dark**: document.ts v2 + upgrade + validate extensions + helper generalizations (compile-forced guard fixes across ~15 files as inert branches); new ops + tests; derive/manifest/filter-graph extensions (color/opacity/flip/image/text/captions/pitchPreserve, mask-throw, drawtext normalized position, asetrate path) + analyze warnings + goldens. No UI produces the fields yet. | — |
| **W3** | Timeline | **Visuals** (~1,600 loc): waveform summary port + decodeAudioData provider (OfflineAudioContext mono/8kHz, revisionId cache, provider interface; ffmpeg-IPC fallback) + AudioWaveform; filmstrip sprite IPC + ClipView v2; transition chip w/ drag-duration; marker lane interactivity. | W1 |
| **W4** | Engine | **Compositor behind flag** (2–3wk): vendor fork + wasm build + CSP changes + deps; port compositor types/frame-descriptor/wasm-compositor/video-cache/audio-manager; `timing.ts` + scene builder + CompositorPlaybackEngine + all 7 transitions. Old engine stays default. | W0 go |
| **W5** | Timeline | **Interaction core** (~2,000 loc): snapping/ + placement/ (+ their resolve tests re-fixtured) + trackLayout + groupMove + ElementInteractionController adaptation (ghost preview, drop targets, new-track-on-drop) + MediaBrowser drop unification + `insertGap`/`moveTrack` + ripple-move composite. | W1 (W2 for ops) |
| **W6** | Engine | **Parity + cutover** (1–2wk): parity checklist (frame-exact cuts, transition windows vs derive fixtures, A/V sync ≤1 frame, warm seek <100ms, scrub storms, J/K/L incl. reverse, slates, fades, doc-switch leak check, 20+ clip memory w/ LRU sink eviction, degraded-GPU banner) → flag default ON; old engine escape hatch one release. | W4 |
| **W7** | Timeline | **Actions & management** (~1,500 loc): action registry + remappable keybindings (defaults seed today's bindings; keyboard-parity characterization test first) + shortcuts dialog; clipboard (copy/paste/paste-insert/duplicate — linkId re-mint one fresh id per group, slotId nulled, segmentId kept); split-left/right (Q/W); track rename/reorder/height; delete useEditorKeyboard. | W5 |
| **W8** | Schema | **Main-process + content plumbing**: fonts packaging + `falmm-media://font/` route + drawtext family resolution; `openTextFileDialog` IPC; MediaBrowser image unblock (first visible schema feature); `src/shared/subtitles/` port (SRT/ASS parsers + tests) + `seedCaptions.ts` (pure `buildCaptionSeedOps`). | W2 |
| **W9** | Engine | **Export mp4/webm via compositor** (1–1.5wk): SceneExporter port + audio mixdown + StreamTarget IPC writer + ExportDialog dual-backend (`ExportJob`; ProRes stays legacy w/ loud warning). | W6 |
| **W10** | All | **New features UI** (3–5wk, parallelizable): color-correct wgsl in fork + PropertiesPanel color section; text clips + on-canvas editing + preview transform handles/viewport port; captions (seed-from-dialogue command + SRT/ASS import UI); masks (registry + JFA feather + on-canvas handles); retime w/ pitch preserve. | W2, W6, W8; panels w/ W7 |
| **W11** | Timeline | **Pro trims** (~700 loc): `transientMany`, slip, roll (pre-clamped δ), box-select refinements; slide only if roll/slip prove the pattern. | W5 |
| **W12** | Engine | **ProRes pipe + legacy retirement** (1.5–2wk): RenderPipeService (rawvideo stdin + WAV audio + invoke-ack backpressure); retire filter-graph video compositing; freeze→delete legacy goldens; delete old PlaybackEngine/scheduler (math survives in timing.ts tests); new regression = FrameDescriptor JSON snapshot goldens + Playwright pixel-compare. | W9, W10 |

**Model routing** (house rules): Fable plans/architects/reviews + all UI/interaction work;
Codex (gpt-5.6-sol, codex-implementation) executes written specs for mechanical lanes — W2
schema/ops/derive, filmstrip/waveform IPC, subtitles port, StreamTarget writer,
RenderPipeService. Rust fork + wgsl: Fable writes, Codex assists mechanical porting.

## Key file map

- Fixed API (additive only): `src/shared/editor/{document,ops,query,links}.ts`,
  `src/shared/render/derive.ts` + manifest, `src/shared/interchange/fcp7.ts`,
  `src/main/render/filter-graph.ts`.
- Replaced/evolved UI (in place, no timeline2 tree): `src/renderer/features/editor/
  timeline/*`, `panels/PropertiesPanel.tsx`, `keyboard/useEditorKeyboard.ts` (deleted W7),
  `media/MediaBrowser.tsx`, `export/ExportDialog.tsx`, `EditorV2View.tsx` (layout + action
  bindings only).
- New: `src/renderer/features/editor/preview-engine/*`, `.../actions/*`,
  `.../timeline/{snapping,placement,waveform,filmstrip,controllers}/*`,
  `src/renderer/ui/kit/ContextMenu.tsx`, `src/renderer/vendor/compositor-wasm/`,
  `rust/` (forked crates), `src/shared/subtitles/*`, `resources/fonts/*`.
- Untouched glue: `store/createEditorStore.ts` (+`transientMany`), `store/autosave.ts`,
  `lib/{takeSwap,useTakeLanding,useDisassemblyLanding,insertDisassembly}.ts`, assembly
  engine/executor (guard generalizations only), all IPC the editor uses today.
- CSP (`src/main/index.ts`): `script-src` += `'wasm-unsafe-eval'`; `connect-src` +=
  `falmm-media:`.

## Verification

- Every phase: `npm run lint / typecheck / test / test:integration` (456u + 221i baseline;
  append tests, never edit; rerun flaky integration in isolation).
- Characterization gates before refactors: keyboard-parity (W7), gesture op-emission (W5),
  executor/takeSwap inertness for new clip kinds (W2), FCP7 golden byte-stability, derive
  goldens.
- W0 gates verified in the PACKAGED app (fix-ship loop; never kill the user's live app).
- W6 cutover only after the written parity checklist passes; live field verification on a
  duplicate of a real project for W3 visuals, W6 playback, W9/W12 exports (compare
  compositor mp4 vs legacy ffmpeg output on the same doc).

## Risks (top)

1. ElementInteractionController adaptation seam (W5) — pure modules tested first; ghost
   preview can't corrupt the doc.
2. WebCodecs encode gaps / wasm-in-packaged-app (W0 gates; ffmpeg-pipe + inline-bytes
   fallbacks defined).
3. Parity vs golden ffmpeg output (timing.ts oracle + descriptor snapshots + pixel e2e).
4. Sink/decoder memory pressure on long films (LRU eviction, caps, clearAll on doc switch).
5. soundtouchjs LGPL (check early; MIT alt identified).
6. Schema strict-parse: old builds reject v2 docs loudly (accepted for single-user app).
7. Caption↔segment drift after re-assemble (re-seed is the contract, reported not silent).

---

## Execution notes after W0–W3 (2026-08-20) — read before starting W4/W5

**Status: W0 (GO), W1, W2, W3 all shipped and merged on `RF-UI`** — see docs/progress.md
for per-phase detail. 476 unit + 221 integration green; packaged app runs the merged
build. Next up: **W4** (compositor behind flag) and **W5** (interaction core) — they are
independent lanes and can run in parallel (W5 = Claude UI lane; W4 engine port is also
Claude-lane, with Codex for mechanical file ports).

### Lane mechanics that worked (repeat them)
- **Codex lane**: spec in `docs/rf-edit-w2-spec.md` pattern (constraints block up top,
  exact schemas, append-only tests, verification command). Run in a git worktree at
  `~/Documents/Projects/_Tools/.fal-movie-maker-worktrees/<branch>` (npm install +
  `npm approve-scripts --allow-scripts-pending` + `npx electron-builder install-app-deps`
  first), `codex exec -s workspace-write` in background, review the DIFF not the report,
  run `test:integration` yourself (Codex only runs unit — that's how the W2 crash bug
  was caught), merge branch, remove worktree.
- **Live verification**: packaged app relaunches with `--remote-debugging-port=9222`;
  CDP eval helper pattern: `Page.bringToFront` + `Emulation.setFocusEmulationEnabled`
  FIRST (rAF is throttled to zero while hidden — gate loops and verify scripts hang
  without it). Enter projects through the UI (click the grid card, then the
  "Video Editor" tab button) — `openProject` IPC alone doesn't move the renderer.
  Timeline scroll container: `[data-timeline-scroll]`.

### W4 kickoff notes (compositor behind flag)
- The **spike code is the seed**: `src/renderer/spike/compositor-gates.ts` has working
  wasm instantiation (manual `WebAssembly.instantiate(bytes, {'./opencut_wasm_bg.js':
  bindings})` from the base64 sidecar — Vite intercepts `.wasm` imports, `?inline`
  does NOT work, `?raw` on a `.b64` sidecar does), compositor init/render calls, and
  mediabunny UrlSource↔falmm-media usage. Gate results in progress.md W0.
- **Fork step**: copy `opencut-classic/rust/crates/{gpu,compositor,effects,masks,bridge}`
  + `rust/wasm` into `rust/`; build `wasm-pack build --target web`; commit built pkg to
  `src/renderer/vendor/compositor-wasm/`; `npm run build:wasm` script + CI hash check.
  Until the fork exists, `opencut-wasm@0.2.10` npm (already a dep) is fine for W4 phase 1.
- **Hard-won API facts**: `uploadTexture` REQUIRES OffscreenCanvas sources (blit sink
  canvases through persistent staging canvases — their `ensureOffscreenCanvas`);
  sequential `sink.canvases(t0)` iterators = 60fps, per-frame `getCanvas(t)` = 10fps
  (port the video-cache iterate-vs-reseek heuristic faithfully); frame-descriptor shape
  is in `opencut-classic/apps/web/src/services/renderer/compositor/types.ts`.
- `CompositorPlaybackEngine` must match `PlaybackEngine`'s exact public surface
  (attach/detach/subscribeTime(time,isPlaying)/currentTime/isPlaying/play/pause/
  togglePlay/setShuttle/seek/stepFrames) — swap behind a dev flag in `useTransport`.
- Waveform provider (`timeline/waveform/provider.ts`) and filmstrip meta cache were
  built with swap-ready interfaces — mediabunny can replace decodeAudioData later.

### W5 kickoff notes (interaction core)
- Decisions D1–D4 in the appendix below are settled — seconds not ticks, ghost-preview
  moves + one commit, `insertGap`/`moveTrack` additive ops, `trackLayout.ts` view module.
- Port order that de-risks: `placement/` + its tests re-fixtured FIRST (pure), then
  `snapping/`, then `groupMove` (pure, linkId expansion), THEN the
  element-interaction-controller adaptation (its DI adapters are the seam that emits our
  ops; keep its state machine verbatim).
- Gestures already measure **content-space deltas** (`contentX()` in
  useTimelineGestures) — keep that; it's what makes edge auto-scroll extend drags.
- `insertGap`/`moveTrack` ops go through the same append-only ops.test.ts discipline as
  W2 (existing 476 tests must pass unmodified).

### Schema v2 read discipline (from the W2 review catch)
In-memory docs constructed without a zod round-trip LACK defaulted v2 fields. Always
read `clip.masks ?? []`, `clip.colorCorrection ?? null`, `clip.opacity ?? 1`,
`clip.flipH === true`, `clip.pitchPreserve ?? true`. `AudioClip.pitchPreserve` is
deliberately optional in the TS type for this reason.

## Appendix — condensed design reports (2026-08-20)

### Part 1 — timeline UX
- D1 seconds not ticks. D2 keep transient/gestureBase + their ghost-preview moves +
  `transientMany`. D3 `insertGap` op instead of their ripple engine. D4 flat tracks +
  `trackLayout.ts` view module + `moveTrack` op; no main-track magnetism;
  new-track-on-drop = addTrack+moveClips in one applyExternal.
- Port-and-adapt: element-interaction-controller (its DI adapters = the seam emitting OUR
  ops), snapping/, placement/ (+tests — highest-value test import), drop-target,
  waveform-summary + AudioWaveform, actions/ registry, snap-indicator, drag-line,
  edge-auto-scroll, useCommittedRef. Reimplement-pattern: trim gesture (ours better —
  reducer group-clamp), zoom fix, external drop unification, groupMove (~300 pure, linkId
  expansion, locked exclusion), ClipView v2, toolbar, resizable layout, markers v2,
  transition chip, ContextMenu kit. Skip: their ripple/, group-resize, seek/keyframe
  controllers, main-track/track-factory.
- Waveforms: fetch falmm-media → decodeAudioData in OfflineAudioContext (mono/8k) →
  RMS/peak buckets, module-level revisionId cache (immutable), provider interface;
  ffmpeg IPC fallback (waveforms/ dir convention pre-exists). Filmstrips: main ffmpeg
  sprite (≤60 tiles h48) cached by revisionId; CSS positioning by sourceIn/speed.
- Clipboard: renderer-memory; re-mint clip ids + one fresh linkId per original group;
  slotId null; segmentId kept; transitions carried. Roll/slip via transientMany with
  pre-clamped δ; slide deferred.
- Frictions: translate TW4 token classes to our 3.4 tokens; forwardRef wrappers for
  ref-as-prop; drop "use client".

### Part 2 — preview/render engine
- Transitions = pure TS descriptors (frozen outgoing frame; wipes = per-frame rect mask
  textures matching outgoingWipeClipPath; dips = ColorOverlay ramps split d/2) — matches
  derive lowering exactly.
- Fork rust crates (gpu/compositor/effects/masks/bridge; drop time) for `color-correct.wgsl`
  (widen effect uniform to 8 scalars, register beside gaussian-blur, mirror
  renderColorCorrectionSchema fields). No dual-math problem: ffmpeg never implements color;
  ProRes gets compositor pixels via the pipe.
- Engine in `preview-engine/`; `timing.ts` pure parity oracle. CompositorPlaybackEngine
  matches PlaybackEngine surface exactly; rAF visual clock + ported WebAudio lookahead
  scheduler (2s window, gain automation = our fades, latency resync); paused seeks
  frame-exact; real reverse J/K/L. ffprobe stays metadata authority; mediabunny decode-only.
- Export: mediabunny + StreamTarget→IPC writer (mp4/webm; aac→opus fallback); ProRes =
  RGBA readback → `renderPipe*` IPC → ffmpeg rawvideo stdin (audio as WAV temp); progress
  on existing renderEvent; interim legacy ProRes w/ loud feature warning; retire
  filter-graph compositing at W12; FCP7 untouched throughout.
- Text = their canvas-2D rasterization path (identical pixels preview/export); bundled
  fonts; captions seeded from disassembly segments. Masks = their TS registry + JFA
  feather already in the wasm build. Retime = stretcher pre-rendered clip buffers.
- Spike gates A–E with pass/fail + fallbacks (WebGL2 in their gpu crate; inline wasm bytes
  for file://; BlobSource fallback; ffmpeg-pipe encode fallback).

### Part 3 — schema & integration
- schemaVersion 2; upgrade in parseEditorDocument (pure, lazy-persist); kind string
  unchanged; old builds reject v2 loudly (accepted for single-user app).
- New: image clips (video tracks, explicit duration, no speed/source range), text clips
  (`role: title|caption`, style subset, normalized position 0..1, segmentId/characterId),
  `'text'` track type (addTrack default index 0; last text track removable; muted ignored;
  assemblyManaged must be false), masks (rect/ellipse/freeform bezier, unit coords,
  feather = fraction of output height, inverted), colorCorrection (nullable strict object
  mirroring renderColorCorrectionSchema, all-zero = neutral), opacity/flipH/flipV,
  pitchPreserve (default true = today's atempo behavior; false → asetrate).
- validateDocument: kind→trackType map (audio→audio, text→text, video|image|placeholder→
  video); managed tracks video|audio only; link groups media-only; text slotId null; mask
  id/path rules; transition endpoints video|image (exclusion-based — preserves placeholder
  tolerance bit-for-bit).
- Ops: 3 new (setTextProps, setColorCorrection, setClipMasks whole-array replace),
  setClipProps additive fields, helpers generalized via hasExplicitDuration; no addTextClip
  op (insertClips covers via union). isMediaClip meaning unchanged (video|audio exactly).
- Integration: buildAssemblyView EXCLUDES text clips (image visible w/ sentinel);
  executor/takeSwap/stems inertness proven by characterization tests; captions don't ride
  relayout — idempotent re-seed by segmentId is the contract; project duplication safe
  (segment/character ids copy 1:1, restamp unchanged); derive maps color/opacity/flip/
  image/title→textItems (with new normalizedPosition)/caption→subtitles/pitchPreserve→
  asetrate, masks THROW with clipIds; FCP7 exports image stills (extend mediaClips set),
  warn-drops text/masks/color via analyzeFcp7ExportSupport.
- IPC/main: `falmm-media://font/` route (no session, like cover), openTextFileDialog; NO
  new tables/migrations (doc JSON carries everything; segments table already has
  transcript+timing+characterId).
- Sequencing S1 (schema dark, atomic — compile-forced audit of ~15 files) → S2 ops →
  S3 derive/goldens → S4 main-process → S5 subtitles+seeding.
