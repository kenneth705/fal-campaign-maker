# RF-EDIT W8 spec — subtitles port + caption seeding (Codex work order)

Two pure `src/shared/` modules, no UI, no IPC, no main-process work. Program
contract: `docs/redesign-editor.md` W8 row + Part 3 ("captions don't ride
relayout — idempotent re-seed by segmentId is the contract").

`src/shared` is renderer-bundled: **no `node:*` imports anywhere**. Pure tests
colocate next to the modules (`*.test.ts`, vitest, jsdom project). Match the
existing code style (2-space, no semicolons is NOT the style — mirror
neighboring files exactly; they use no-semicolon prettier style — check
`src/shared/editor/ops.ts` and copy what you see).

---

## Part 1 — `src/shared/subtitles/` (SRT/ASS parsers, adapt-port)

Port sources are staged at `.w8-port-sources/{types,parse,srt,ass}.ts` (from
OpenCut-classic, MIT, pinned cf5e79e9). They are REFERENCE ONLY — do not ship
or import them; the directory is temporary and must not be committed.

Create `src/shared/subtitles/{types,srt,ass,parse,index}.ts`.

Every ported file gets a header comment in this house style (see
`src/renderer/features/editor/preview-engine/video-cache.ts` for the pattern):

```
/**
 * Ported from OpenCut-classic (MIT) — apps/web/src/subtitles/<file>.ts,
 * pinned cf5e79e9 — adapted to fal Movie Maker's text-style vocabulary.
 * See THIRD_PARTY_NOTICES.md.
 */
```

Also append a `src/shared/subtitles/` entry to the OpenCut section of
`THIRD_PARTY_NOTICES.md` (follow the existing entries' format).

### types.ts — OUR vocabulary (this is the adaptation)

OpenCut's types lean on their text primitives (TextAlign, TextFontWeight,
TextDecoration, TextBackground). Ours map onto `textStyleSchema` in
`src/shared/editor/document.ts` (fontWeight `'normal'|'bold'`, `italic:
boolean`, `align: 'left'|'center'|'right'`, background `{enabled, color,
cornerRadius, paddingX, paddingY}`; there is no textDecoration — DROP
underline/strikeout, but count them toward the "unsupported styles" warning).

```ts
export interface SubtitlePlacement {
  verticalAlign?: 'top' | 'middle' | 'bottom'
  marginLeftRatio?: number
  marginRightRatio?: number
  marginVerticalRatio?: number
}

export interface SubtitleStyleOverrides {
  /** App units (same space as textStyleSchema.fontSize). */
  fontSize?: number
  /** Fraction of the source script's play height (ASS); takes precedence
   *  over fontSize when both are present — the consumer converts. */
  fontSizeRatioOfPlayHeight?: number
  fontFamily?: string
  color?: string
  background?: { enabled: boolean; color: string }
  align?: 'left' | 'center' | 'right'
  bold?: boolean
  italic?: boolean
  letterSpacing?: number
  lineHeight?: number
  placement?: SubtitlePlacement
}

export interface SubtitleCue {
  text: string
  /** Seconds. */
  startTime: number
  /** Seconds, > 0. */
  duration: number
  style?: SubtitleStyleOverrides
}

export interface ParseSubtitleResult {
  cues: SubtitleCue[]
  skippedCueCount: number
  warnings: string[]
}
```

(OpenCut calls the array `captions`; rename to `cues` everywhere.)

### srt.ts

Near-verbatim port of `.w8-port-sources/srt.ts` (their SRT parser has no style
handling — cues carry text/startTime/duration only). Keep all their behaviors:
CRLF normalization, blocks split on blank lines, optional index line
(timestamp may be line 0 or 1), comma OR dot milliseconds, 1–3 ms digits
padded, skip counting for malformed/empty blocks, non-positive durations
skipped.

### ass.ts

Structural port of `.w8-port-sources/ass.ts` with the style mapping adapted:

- Keep: section scanning (`[Script Info]` / `[V4 Styles]` / `[V4+ Styles]` /
  `[Events]`, case-insensitive), Format:-line driven field order for both
  styles and events, PlayResX/PlayResY defaults 384×288, the alignment→
  (textAlign, verticalAlign) map for 1–9, margin ratios from
  marginl/marginr/marginv over play resolution, `fontSizeRatioOfPlayHeight =
  fontsize / playResY`, ASS `&HAABBGGRR`-style color decoding to `#rrggbb`
  (their helper — port it faithfully, including alpha handling and the
  fallback), bold/italic `-1`/`1` truthiness, inline override tag stripping
  (`{\...}`) with a per-file warning when any were stripped, `\N`/`\n` → real
  newlines, non-Dialogue events skipped+counted, Comment events skipped,
  missing-style cues counted + warned, effects ignored + warned, the
  "heavily unsupported styles" warning when underline/strikeout/scalex/scaley/
  angle/borderstyle deviate from defaults.
- Map into OUR overrides: their textAlign → `align`; their fontWeight →
  `bold: true` only when bold; their fontStyle italic → `italic: true`;
  underline/strikeout have no target — fold into the unsupported warning;
  background: only when borderstyle === '3' (opaque box) emit
  `{enabled: true, color: <backcolour>}`, else omit.
- Timestamps: `H:MM:SS.cc` (centiseconds) per ASS — port their parser.
- Zero/negative-duration cues: skip + count (same as their behavior).

### parse.ts + index.ts

`parseSubtitleFile({ fileName, input }): ParseSubtitleResult` dispatching on
the lowercased extension (`srt` | `ass`), throwing
`new Error('Unsupported subtitle format: <ext>')` otherwise. `index.ts`
re-exports parse + types.

### Tests — `src/shared/subtitles/subtitles.test.ts`

Inline string fixtures (template literals). Cover at minimum:

SRT: basic 2-cue file; index-less blocks; CRLF input; `,` and `.` millisecond
separators; 1-digit ms padding (`00:00:01,5` → 1.5s); multi-line cue text
joined with `\n`; malformed timestamp block skipped+counted; empty text block
skipped+counted; end ≤ start skipped; empty input → empty result.

ASS: minimal script (Script Info + V4+ Styles + Events) → cue times/text;
PlayRes-driven `fontSizeRatioOfPlayHeight`; alignment 2 → center/bottom and
alignment 7 → left/top with margins; color `&H0000FF&`-family decode to hex;
bold/italic flags; `{\i1}...{\i0}` stripped + warning present; `\N` → newline;
Comment + non-Dialogue skipped/counted; unknown style name on a Dialogue →
missing-style warning; borderstyle 3 → background enabled with decoded color;
underline in a style → unsupported-styles warning present.

parse.ts: dispatch by extension, case-insensitive, unsupported throws.

---

## Part 2 — `src/shared/editor/seedCaptions.ts` (pure seeding)

The disassembly pipeline places dialogue AUDIO clips cut per transcript line;
each carries `segmentId` (`audioClipSchema.segmentId`,
`src/shared/editor/document.ts`). Segments live outside the doc
(`AudioDialogueSegment` in `src/shared/domain/audio-disassembly.ts`: `id`,
`text`, `characterId`, …). Captions are TEXT clips (`role: 'caption'`,
`segmentId`, `characterId`) on a `'text'` track.

```ts
import type { EditorDocument } from './document'
import type { TimelineOp } from './ops'
import type { AudioDialogueSegment } from '../domain/audio-disassembly'

export interface CaptionSeedResult {
  ops: TimelineOp[]
  /** Captions newly created this pass. */
  created: number
  /** Existing captions retimed/retexted (matched by segmentId). */
  updated: number
  /** Captions whose segment or dialogue clips vanished — removed. */
  removedStale: number
  /** segmentIds present on audio clips but missing from `segments` (reported,
   *  not silently dropped — spec §12). */
  missingSegmentIds: string[]
}

export function buildCaptionSeedOps(args: {
  document: EditorDocument
  segments: AudioDialogueSegment[]
  /** Injected id mint — the module stays pure/deterministic for tests. */
  mintId: () => string
}): CaptionSeedResult
```

Behavior (each bullet is a test):

1. **Span source = the timeline, not the transcript.** For every audio clip
   with `segmentId != null`, group by segmentId. Caption span per segment =
   `[min(timelineStart), max(timelineStart + (sourceOut - sourceIn) / speed)]`
   across the group (splits share a segmentId — one caption covers the union).
2. **Text/character from the segment**: `content = segment.text`,
   `characterId = segment.characterId`. Audio-clip segmentIds with no matching
   segment in `segments` go to `missingSegmentIds` and seed nothing.
3. **Track**: first track with `type === 'text'` hosts all captions. If none
   exists, `addTrack` op with `{ id: mintId(), type: 'text', name: 'Captions',
   muted: false, locked: false, assemblyManaged: false }` at `index: 0` (text
   tracks sit on top; `assemblyManaged` MUST be false — validateDocument
   enforces it).
4. **Idempotent re-seed by segmentId**: existing text clips with
   `role === 'caption'` and a matching segmentId are UPDATED — emit
   `removeClips` (ripple: false) for them plus `insertClips` of rebuilt clips
   that KEEP the existing clip's `id`, `style`, and `position` (user styling
   survives re-seed) but take fresh timing/content/characterId. Count as
   `updated`. Re-running buildCaptionSeedOps on the document AFTER applying
   its ops must return zero ops (fixed-point test).
5. **New captions** (`created`): `kind: 'text'`, `id: mintId()`,
   `trackId` = the text track, `linkId: null`, `slotId: null`,
   `role: 'caption'`, schema-default `style` (parse
   `textClipSchema` defaults — build the object explicitly, don't reach into
   zod at runtime), `position: { x: 0.5, y: 0.9 }`, `segmentId`,
   `characterId`.
6. **Stale captions**: text clips with `role === 'caption'` and
   `segmentId != null` whose segmentId no longer appears on ANY audio clip →
   `removeClips`, counted in `removedStale`. Captions with `segmentId: null`
   (hand-made) are NEVER touched.
7. **Ops shape**: at most one `addTrack`, one `removeClips`, one
   `insertClips` — the caller lands them in ONE `applyExternal` (one undo
   entry). Order: addTrack → removeClips → insertClips. No ops → empty array.
8. Zero-duration guards: a group whose span duration ≤ 0 is skipped and
   counted via `missingSegmentIds`? — NO: report it in `missingSegmentIds`
   only if the segment is missing; a degenerate span (can only happen with
   zero-length clips, which the schema forbids) may be assumed impossible.

Tests in `src/shared/editor/seedCaptions.test.ts`. Build documents with the
existing test helpers if any exist in neighboring test files (check
`src/shared/editor/*.test.ts` for a doc-builder pattern and reuse it);
otherwise construct minimal valid docs via `parseEditorDocument` or literal
objects matching the schema. Use a deterministic mintId
(`let n = 0; () => uuidLike(n++)` — must be VALID uuids, the schema enforces
uuid format; use a helper that stamps the counter into a fixed uuid template).

Cover: fresh seed creates track+captions; existing text track reused; split
clips → one caption spanning the union; idempotent fixed-point (apply ops via
`applyOp` from `./ops`, re-run, expect zero ops); re-seed after moving a
dialogue clip retimes the caption but keeps its id/style/position; stale
caption removed; hand-made caption (segmentId null) untouched; missing
segment reported in missingSegmentIds and not seeded; ops order.

---

## Verification

From the worktree root:

```
npx vitest run --project unit src/shared/subtitles/ src/shared/editor/seedCaptions.test.ts
npm run typecheck
npm run lint
```

All three must be green. Do NOT run the full suite (slow), do NOT commit, do
NOT touch any file outside: `src/shared/subtitles/*`,
`src/shared/editor/seedCaptions.ts(.test.ts)`, `THIRD_PARTY_NOTICES.md`.
State what you changed and paste the vitest summary in your final report.
