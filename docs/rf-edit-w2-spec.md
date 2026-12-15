# RF-EDIT W2 spec — Editor schema v2 (dark) + new ops (S1+S2)

Implementation spec for the schema half of the editor redesign (docs/redesign-editor.md).
This change lands **dark**: no UI produces the new fields yet. Derive/fcp7 get *inert*
loud-failure branches here; their real mappings are a later work package (S3).

## Non-negotiable constraints

1. **Existing tests are characterization — NEVER edit or delete an existing test case.**
   Append new `describe`/`it` blocks only. `npm test` must pass with every pre-existing
   case byte-identical.
2. **Existing op semantics must not change.** Internal helpers may be generalized, but
   every current behavior (incl. error codes/messages) stays byte-identical.
3. Strict Zod everywhere (`.strict()`); no silent fallbacks; parse failures throw.
4. `src/shared` is renderer-bundled — no `node:*` imports anywhere in it.
5. Do not touch: db migrations, `src/shared/assembly/engine.ts`, IPC schema files,
   anything under `src/renderer/features/editor/timeline/` (another lane is editing it),
   `src/renderer/spike/`, `opencut-classic/`.
6. Do not commit, push, or change git state. Do not add dependencies.

## S1 — Schema v2 (`src/shared/editor/document.ts`)

### Version + migration

- `schemaVersion: z.literal(1)` → `z.literal(2)`. `EDITOR_DOCUMENT_KIND` stays
  `'editor-model-v2'` (table discriminator, not a schema version).
- New pure function in document.ts:

```ts
function upgradeEditorDocumentJson(raw: unknown): unknown
// version 1 → { ...raw, schemaVersion: 2 }   (all new v2 fields are zod-defaulted,
//                                             so upgrade is pure default-injection)
// version 2 → raw unchanged
// anything else → throw new Error(`Editor document schemaVersion ${v} was created by a
//                                  newer version of fal Movie Maker`)
```

- `parseEditorDocument` calls it between `JSON.parse` and `editorDocumentSchema.parse`.
  (All load sites funnel through `parseEditorDocument`; main-process code never
  Zod-parses stored bodies — do not add main-process migration code.)
- `createEmptyDocument` stamps `schemaVersion: 2`. `serializeEditorDocument` unchanged.

### New sub-schemas

```ts
export const colorCorrectionSchema = z.object({
  brightness, contrast, saturation, temperature, tint, exposure, highlights, shadows
  // each: z.number().finite().default(0) — all-zero = neutral. Field-for-field mirror
  // of renderColorCorrectionSchema in src/shared/render/manifest.ts (verify names there).
}).strict()

// masks — discriminated union on `type`, three members:
const maskCommon = { id: z.string().min(1), feather: unit.default(0), inverted: z.boolean().default(false) }
rectangleMask / ellipseMask: { ...maskCommon, type: 'rectangle'|'ellipse',
  centerX: unit, centerY: unit, width: unit, height: unit, rotation: z.number().finite().default(0) }
freeformMask: { ...maskCommon, type: 'freeform',
  points: z.array(z.object({ id: z.string().min(1),
    x, y, inX, inY, outX, outY: z.number().finite() }).strict()),
  closed: z.boolean().default(true),
  centerX: unit.default(0.5), centerY: unit.default(0.5),
  rotation: z.number().finite().default(0), scale: z.number().finite().positive().default(1) }
export const maskSchema = z.discriminatedUnion('type', [...])
```

All mask geometry is normalized 0..1 frame coordinates; `feather` is a fraction of
output height. State that in a schema comment (the compositor and any future ffmpeg
mapping must share the convention).

### Visual param fields — added to BOTH videoClipSchema and the new imageClipSchema

```ts
opacity: unit.default(1),
flipH: z.boolean().default(false),
flipV: z.boolean().default(false),
colorCorrection: colorCorrectionSchema.nullable().default(null),
masks: z.array(maskSchema).default([])
```

### Clip changes

- `audioClipSchema` += `pitchPreserve: z.boolean().default(true)` (true = today's
  atempo behavior).
- **New `imageClipSchema`**: `...clipCore`, `kind: z.literal('image')`,
  `source: z.object({ revisionId: uuid }).strict()`, `duration: positiveSeconds`,
  `videoFadeIn/videoFadeOut: seconds.default(0)`, + visual param fields.
  Video tracks only. No speed/sourceIn/sourceOut.
- **New `textClipSchema`**: `...clipCore`, `kind: z.literal('text')`,
  `duration: positiveSeconds`,
  `role: z.enum(['title','caption']).default('title')`,
  `content: z.string()` (empty allowed — UI holds empty mid-edit),
  `style` (strict object): `fontFamily: z.string().min(1).default('Inter')`,
    `fontSize: z.number().positive().default(48)` (px in output space),
    `fontWeight: z.enum(['normal','bold']).default('bold')`,
    `italic: z.boolean().default(false)`, `color: z.string().min(1).default('#ffffff')`,
    `align: z.enum(['left','center','right']).default('center')`,
    `letterSpacing: z.number().finite().default(0)`,
    `lineHeight: z.number().positive().default(1.2)`,
    `background: z.object({ enabled: z.boolean().default(false), color: z.string().min(1).default('#000000'), cornerRadius: z.number().nonnegative().default(4), paddingX: z.number().nonnegative().default(12), paddingY: z.number().nonnegative().default(6) }).strict()` (defaulted whole-object),
  `position: z.object({ x: unit.default(0.5), y: unit.default(0.9) }).strict()`
    (normalized center; captions default bottom-center — give the object itself a
    default so it can be omitted),
  provenance: `segmentId: uuid.nullable().default(null)`,
  `characterId: uuid.nullable().default(null)`.
  Note: `slotId` from clipCore must stay null forever for text (validate enforces).
- `clipSchema` union += imageClipSchema, textClipSchema. **This is the compile-forcing
  step** — TypeScript will surface every site that assumes
  `kind !== 'placeholder' ⇒ has .source/.sourceIn/.speed`. Fix each per §"Guard fixes".

### Track changes

- `trackSchema.type: z.enum(['video','audio'])` → `z.enum(['video','audio','text'])`.
  `muted` is meaningless on text tracks (kept, ignored); `assemblyManaged` must be
  false for text tracks (validate).

### Helpers (src/shared/editor/query.ts + document.ts)

- `clipDuration`: placeholder|image|text → `clip.duration`; video/audio unchanged.
- New type guards exported: `hasExplicitDuration(clip)` (placeholder|image|text),
  `isVisualClip(clip)` (video|image), `isTimelineTextClip(clip)` (text).
- **`isMediaClip` keeps its exact current meaning (video|audio)** — dozens of call
  sites depend on it. Do not widen it.

### validateDocument extensions (query.ts) — existing checks untouched

- Kind→trackType map replaces the current binary check: audio→audio, text→text,
  video|image|placeholder→video (`CLIP_TRACK_MISMATCH`-style issue as today).
- assemblyManaged tracks must be type video|audio.
- Link groups may contain ONLY video/audio clips (extend the existing
  "placeholder in link group" check to placeholder/text/image).
- Text clips: `slotId` must be null (new issue).
- Masks: mask ids unique per clip; a `closed: true` freeform mask needs ≥3 points.
- Transitions: broaden the current "audio clips can't have transitions" check to
  "left/right kind must be video|image" — **exclusion-based**, so today's tolerance of
  placeholder-adjacent transitions is preserved bit-for-bit.

## S2 — Ops (`src/shared/editor/ops.ts`)

### Generalizations of existing internals (behavior-preserving for existing kinds)

- `trimmedToEndAt` / `trimmedToStartAt` / `trimmedByDelta` / split logic: generalize the
  `kind === 'placeholder'` branches to `hasExplicitDuration(clip)`. Placeholder behavior
  byte-identical; image/text gain trim/split/carve for free (split duplicates
  `content`/`masks`/`segmentId` onto both halves — that is correct and legal).
- `applyInsertClips` / `applyMoveClips`: track-type check switches to the kind→trackType
  map. Existing error codes/messages unchanged.
- `applyAddTrack`: `'text'` tracks insert at index 0 (topmost). Video/audio placement
  rules unchanged.
- `applyRemoveTrack`: the `LAST_TRACK` guard applies to video/audio only — the last
  *text* track is removable (still must be empty).
- `applySetClipProps` — **additive optional input fields**:
  `pitchPreserve?: boolean` (non-audio → error code `NOT_AUDIO`),
  `opacity?: number` (kind ∉ {video,image} → `NOT_VISUAL`; outside 0..1 → `INVALID_OPACITY`),
  `flipH?: boolean`, `flipV?: boolean` (kind guard `NOT_VISUAL`).
  Existing fields/guards untouched.
- `applySetClipSource` stays `isMediaClip`-only (image re-source is out of scope).
- `carveOverwrite`, ripple, closeGap, detach, markers, setTransition: no changes beyond
  what the helpers give them.

### Three new ops (extend the TimelineOp union; reducer style matches existing cases)

```ts
| { type: 'setTextProps'; clipId: string;
    content?: string; role?: 'title' | 'caption';
    style?: Partial<TextStyle>;           // shallow-merged; background replaced whole
    position?: { x: number; y: number } }
// invariants: clip must be text (`NOT_TEXT`); style.fontSize > 0 when present
// (`INVALID_TEXT_STYLE`); position components 0..1 (`INVALID_POSITION`).

| { type: 'setColorCorrection'; clipId: string;
    colorCorrection: ColorCorrection | null }   // null clears
// invariants: kind ∈ {video,image} (`NOT_VISUAL`); all values finite.

| { type: 'setClipMasks'; clipId: string; masks: Mask[] }   // whole-array replace
// invariants: kind ∈ {video,image} (`NOT_MASKABLE`); unique mask ids
// (`DUPLICATE_MASK_ID`); closed freeform ≥3 points (`INVALID_MASK_PATH`).
```

No `addTextClip`/`addImageClip` op — `insertClips` already accepts `EditorClip[]` and
the union extension covers them.

## Guard fixes across consumers (inert branches; compile-forced)

Fix every site the union extension breaks. Known list (there may be more — the compiler
is the audit):

- `src/renderer/features/editor/lib/takeSwap.ts` (~lines 35/44): the
  `kind !== 'placeholder' → .source` narrowings become `isMediaClip` guards. Behavior
  for video/audio identical; text/image clips are ignored by swap and by the partner
  filter (same carve-out shape already used for stems).
- `src/shared/editor/assembly-projection.ts` (`buildAssemblyView`): **exclude text clips
  from the assembly view entirely** (the engine must never see them). Image clips flow
  through the existing media path (they carry `source.revisionId`).
- `src/shared/editor/assembly-executor.ts`: only compile-level guard fixes; the executor
  never creates or binds text/image clips. Its relayout must leave them untouched (they
  cannot be linked — validate — and unbound-unlinked clips are already never moved).
- `src/renderer/features/editor/playback/scheduler.ts`: text/image clips get explicit
  "not rendered yet" branches (skipped in planFrame/planAudio) — NO silent narrowing;
  add a comment pointing at the compositor work package.
- `src/shared/render/derive.ts`: if the document contains any text/image clip (or any
  video clip with non-empty `masks`, non-null `colorCorrection`, `opacity !== 1`, or a
  flip), `deriveRenderManifest` must **throw** an Error listing the offending clipIds and
  saying the video-file export path does not support them yet. Also extend
  `analyzeExportSupport` (same file) with a blocking issue for the same conditions.
  Do NOT implement mappings — that is S3.
- `src/shared/interchange/fcp7.ts` + `analyzeFcp7ExportSupport`: same inert policy —
  a blocking issue listing text/image clips (and masked/color-corrected clips are a
  WARNING: exported without those attributes). Text/image clips must be excluded from
  `mediaClips`/copy-plan so existing golden XML output stays byte-identical for
  documents without new kinds.
- Any other site TypeScript flags: apply the narrowest inert guard, never a type-cast.

## Tests (append-only)

- `src/shared/editor/document.test.ts`: v1 fixture body → `parseEditorDocument` → v2
  with all defaults injected; v2 round-trip byte-stable
  (`serialize(parse(x)) === serialize(parse(serialize(parse(x))))`); schemaVersion 3
  rejected with the "newer version" message; strict unknown-key rejection still holds;
  bounds of each new field (opacity >1 rejected, mask coords, empty text content
  ACCEPTED, position outside 0..1 rejected, etc.). Also: text clip on video track /
  image clip on text track rejected by validateDocument; text clip with non-null slotId
  rejected; link group containing a text clip rejected; assemblyManaged text track
  rejected; duplicate mask ids rejected; closed freeform <3 points rejected.
- `src/shared/editor/ops.test.ts` (append new describe blocks): insert/move/trim/split/
  carve/ripple for image and text clips (incl. kind→track rejections); every new op's
  happy path + every error code; setClipProps additive fields incl. `pitchPreserve` on a
  video clip → NOT_AUDIO and `opacity` on an audio clip → NOT_VISUAL; removeTrack: last
  text track removable, last video/audio still LAST_TRACK; splitting a caption text clip
  keeps `segmentId` on both halves; addTrack('text') lands at index 0; run
  `validateDocument` after each new-op test (existing pattern).
- `src/shared/editor/assembly-executor.test.ts` (append): a document containing a text
  clip, an image clip, and a masked video clip goes through a representative plan —
  their ids/positions/fields are unchanged in the output and no binding commands
  reference them.
- `src/renderer/features/editor/lib/useTakeLanding.test.ts` (append): a take swap in a
  document containing text/image clips leaves them untouched.
- `src/shared/render/derive.test.ts` (append): mask/text/image documents make
  deriveRenderManifest throw with clipIds in the message; analyzeExportSupport reports
  the blocking issue; documents WITHOUT new kinds produce byte-identical manifests to
  the existing goldens.
- `src/shared/interchange/fcp7.test.ts` (append): existing goldens byte-stable; a
  timeline with a text clip yields the blocking analyze issue.

## Verification

Run and report: `npm run typecheck && npm run lint && npm test`. All existing tests must
pass unmodified. Do not run `test:integration` (Electron ABI; the reviewer runs it).
