import { z } from 'zod'

/**
 * Editor document schema v2 (persisted under editor_documents kind 'editor-model-v2').
 *
 * Design contract (docs/plan.md "Editor Rebuild"):
 * - projectId MUST equal the fal-mm project UUID (the render service enforces it).
 * - Media references are raw asset-revision UUIDs. `falmm://` sentinels are minted only
 *   at the assembly projection; playback URLs only at the playback layer.
 * - Trims are sourceIn/sourceOut in SOURCE seconds (pre-speed). Timeline duration is
 *   always derived: (sourceOut - sourceIn) / speed. Probed media metadata is NOT
 *   persisted here — a runtime MediaIndex supplies it, loudly, per spec §12.
 * - Video clips are structurally silent: audio only ever plays from audio clips.
 *   A/V pairs share a non-null linkId.
 * - One volume scale: 0..1. There is no other scale anywhere in this schema.
 * - Transitions are per-cut objects (left + right clip), so a half-declared
 *   transition — the old pipeline's silent no-op — is unrepresentable.
 */

export const EDITOR_DOCUMENT_KIND = 'editor-model-v2'

/** Two clips are considered adjacent (a cut) when their gap is below this. */
export const CUT_ADJACENCY_EPSILON_SECONDS = 0.05

/** Clips may never be trimmed shorter than this. */
export const MIN_CLIP_DURATION_SECONDS = 0.01

const seconds = z.number().finite().nonnegative()
const positiveSeconds = z.number().finite().positive()
const unit = z.number().finite().min(0).max(1)
const id = z.string().min(1)

export const TRANSITION_TYPES = [
  'dissolve',
  'dip-to-black',
  'dip-to-white',
  'wipe-left',
  'wipe-right',
  'wipe-up',
  'wipe-down'
] as const

export const cutTransitionSchema = z
  .object({
    id,
    trackId: id,
    leftClipId: id,
    rightClipId: id,
    type: z.enum(TRANSITION_TYPES),
    duration: positiveSeconds
  })
  .strict()

export const trackSchema = z
  .object({
    id,
    type: z.enum(['video', 'audio', 'text']),
    name: z.string().min(1),
    muted: z.boolean().default(false),
    locked: z.boolean().default(false),
    /** Exactly one video and at most one audio track belong to assembly sync. */
    assemblyManaged: z.boolean().default(false)
  })
  .strict()

const clipCore = {
  id,
  trackId: id,
  timelineStart: seconds,
  /** Clips sharing a non-null linkId form an A/V link group (≥2 members, ≤1 video). */
  linkId: id.nullable().default(null),
  /** Display cache of the bound clip slot; assembly bindings stay authoritative. */
  slotId: z.string().uuid().nullable().default(null)
}

export const colorCorrectionSchema = z
  .object({
    brightness: z.number().finite().default(0),
    contrast: z.number().finite().default(0),
    saturation: z.number().finite().default(0),
    temperature: z.number().finite().default(0),
    tint: z.number().finite().default(0),
    exposure: z.number().finite().default(0),
    highlights: z.number().finite().default(0),
    shadows: z.number().finite().default(0)
  })
  .strict()

const maskCommon = {
  id,
  /** Normalized frame geometry (0..1); feather is a fraction of output height. */
  feather: unit.default(0),
  inverted: z.boolean().default(false)
}

const rectangleMaskSchema = z
  .object({
    ...maskCommon,
    type: z.literal('rectangle'),
    centerX: unit,
    centerY: unit,
    width: unit,
    height: unit,
    rotation: z.number().finite().default(0)
  })
  .strict()

const ellipseMaskSchema = z
  .object({
    ...maskCommon,
    type: z.literal('ellipse'),
    centerX: unit,
    centerY: unit,
    width: unit,
    height: unit,
    rotation: z.number().finite().default(0)
  })
  .strict()

const freeformMaskSchema = z
  .object({
    ...maskCommon,
    type: z.literal('freeform'),
    points: z.array(
      z
        .object({
          id,
          x: z.number().finite(),
          y: z.number().finite(),
          inX: z.number().finite(),
          inY: z.number().finite(),
          outX: z.number().finite(),
          outY: z.number().finite()
        })
        .strict()
    ),
    closed: z.boolean().default(true),
    centerX: unit.default(0.5),
    centerY: unit.default(0.5),
    rotation: z.number().finite().default(0),
    scale: z.number().finite().positive().default(1)
  })
  .strict()

export const maskSchema = z.discriminatedUnion('type', [
  rectangleMaskSchema,
  ellipseMaskSchema,
  freeformMaskSchema
])

const visualParams = {
  opacity: unit.default(1),
  flipH: z.boolean().default(false),
  flipV: z.boolean().default(false),
  colorCorrection: colorCorrectionSchema.nullable().default(null),
  masks: z.array(maskSchema).default([])
}

export const videoClipSchema = z
  .object({
    ...clipCore,
    kind: z.literal('video'),
    source: z.object({ revisionId: z.string().uuid() }).strict(),
    sourceIn: seconds,
    sourceOut: positiveSeconds,
    speed: z.number().finite().positive().default(1),
    /** Fade from/to black at the clip edges (timeline seconds). Cut transitions live separately. */
    videoFadeIn: seconds.default(0),
    videoFadeOut: seconds.default(0),
    ...visualParams
  })
  .strict()

export const audioClipSchema = z
  .object({
    ...clipCore,
    kind: z.literal('audio'),
    /** May reference a VIDEO revision — that means "this video's audio stream". */
    source: z.object({ revisionId: z.string().uuid() }).strict(),
    sourceIn: seconds,
    sourceOut: positiveSeconds,
    speed: z.number().finite().positive().default(1),
    volume: unit.default(1),
    fadeIn: seconds.default(0),
    fadeOut: seconds.default(0),
    muted: z.boolean().default(false),
    pitchPreserve: z.boolean().default(true),
    /** Disassembled-dialogue provenance: the transcript segment this clip plays.
     *  Split/duplicate copies it — N clips referencing one segment is legal. */
    segmentId: z.string().uuid().nullable().default(null),
    /** Idempotency key for generated narration. Null means a manually layered VO clip. */
    voKey: z.string().nullable().default(null)
  })
  .strict()

export const imageClipSchema = z
  .object({
    ...clipCore,
    kind: z.literal('image'),
    source: z.object({ revisionId: z.string().uuid() }).strict(),
    duration: positiveSeconds,
    videoFadeIn: seconds.default(0),
    videoFadeOut: seconds.default(0),
    ...visualParams
  })
  .strict()

export const textStyleSchema = z
  .object({
    fontFamily: z.string().min(1).default('Inter'),
    fontSize: z.number().positive().default(48),
    fontWeight: z.enum(['normal', 'bold']).default('bold'),
    italic: z.boolean().default(false),
    color: z.string().min(1).default('#ffffff'),
    align: z.enum(['left', 'center', 'right']).default('center'),
    letterSpacing: z.number().finite().default(0),
    lineHeight: z.number().positive().default(1.2),
    background: z
      .object({
        enabled: z.boolean().default(false),
        color: z.string().min(1).default('#000000'),
        cornerRadius: z.number().nonnegative().default(4),
        paddingX: z.number().nonnegative().default(12),
        paddingY: z.number().nonnegative().default(6)
      })
      .strict()
      .default({ enabled: false, color: '#000000', cornerRadius: 4, paddingX: 12, paddingY: 6 })
  })
  .strict()

export const textClipSchema = z
  .object({
    ...clipCore,
    kind: z.literal('text'),
    duration: positiveSeconds,
    role: z.enum(['title', 'caption']).default('title'),
    content: z.string(),
    style: textStyleSchema,
    position: z.object({ x: unit.default(0.5), y: unit.default(0.9) }).strict().default({ x: 0.5, y: 0.9 }),
    segmentId: z.string().uuid().nullable().default(null),
    characterId: z.string().uuid().nullable().default(null)
  })
  .strict()

export const placeholderClipSchema = z
  .object({
    ...clipCore,
    kind: z.literal('placeholder'),
    /** Placeholders are meaningless without their slot. */
    slotId: z.string().uuid(),
    duration: positiveSeconds,
    /** Slot name at creation time, shown on the slate. */
    label: z.string()
  })
  .strict()

export const clipSchema = z.discriminatedUnion('kind', [
  videoClipSchema,
  audioClipSchema,
  placeholderClipSchema,
  imageClipSchema,
  textClipSchema
])

export const markerSchema = z
  .object({
    id,
    kind: z.enum(['act', 'scene', 'user']),
    /** Act/scene id for assembly-owned markers; absent on user markers. */
    refId: z.string().optional(),
    name: z.string(),
    time: seconds
  })
  .strict()

export const editorDocumentSchema = z
  .object({
    schemaVersion: z.literal(2),
    projectId: z.string().uuid(),
    timeline: z
      .object({
        id,
        tracks: z.array(trackSchema).min(2),
        clips: z.array(clipSchema),
        transitions: z.array(cutTransitionSchema),
        markers: z.array(markerSchema)
      })
      .strict(),
    settings: z
      .object({
        fps: z.number().finite().positive().default(24),
        width: z.number().int().positive().default(1920),
        height: z.number().int().positive().default(1080)
      })
      .strict()
  })
  .strict()

export type CutTransition = z.infer<typeof cutTransitionSchema>
export type TransitionType = CutTransition['type']
export type EditorTrack = z.infer<typeof trackSchema>
export type VideoClip = z.infer<typeof videoClipSchema>
type ParsedAudioClip = z.infer<typeof audioClipSchema>
/** Defaulted fields stay optional at construction sites; parsing always injects their defaults. */
export type AudioClip = Omit<ParsedAudioClip, 'pitchPreserve' | 'voKey'> & {
  pitchPreserve?: boolean
  voKey?: string | null
}
export type PlaceholderClip = z.infer<typeof placeholderClipSchema>
export type ImageClip = z.infer<typeof imageClipSchema>
export type TextClip = z.infer<typeof textClipSchema>
export type TextStyle = z.infer<typeof textStyleSchema>
export type ColorCorrection = z.infer<typeof colorCorrectionSchema>
export type Mask = z.infer<typeof maskSchema>
export type EditorClip = VideoClip | AudioClip | PlaceholderClip | ImageClip | TextClip
export type MediaClip = VideoClip | AudioClip
export type EditorMarker = z.infer<typeof markerSchema>
type ParsedEditorDocument = z.infer<typeof editorDocumentSchema>
export type EditorDocument = Omit<ParsedEditorDocument, 'timeline'> & {
  timeline: Omit<ParsedEditorDocument['timeline'], 'clips'> & { clips: EditorClip[] }
}

export function isMediaClip(clip: EditorClip): clip is MediaClip {
  return clip.kind === 'video' || clip.kind === 'audio'
}

export function hasExplicitDuration(
  clip: EditorClip
): clip is PlaceholderClip | ImageClip | TextClip {
  return clip.kind === 'placeholder' || clip.kind === 'image' || clip.kind === 'text'
}

export function isVisualClip(clip: EditorClip): clip is VideoClip | ImageClip {
  return clip.kind === 'video' || clip.kind === 'image'
}

export function isTimelineTextClip(clip: EditorClip): clip is TextClip {
  return clip.kind === 'text'
}

export function createEmptyDocument(projectId: string): EditorDocument {
  return editorDocumentSchema.parse({
    schemaVersion: 2,
    projectId,
    timeline: {
      id: 'timeline-1',
      tracks: [
        { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
        { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: true }
      ],
      clips: [],
      transitions: [],
      markers: []
    },
    settings: {}
  })
}

/**
 * Parse a persisted document body. Loud by design: corrupt or foreign JSON throws,
 * it never degrades to a default document (spec §12 — no silent fallbacks).
 */
export function parseEditorDocument(body: string): EditorDocument {
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch (error) {
    throw new Error(
      `Editor document body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  return editorDocumentSchema.parse(upgradeEditorDocumentJson(raw))
}

export function upgradeEditorDocumentJson(raw: unknown): unknown {
  const version =
    typeof raw === 'object' && raw !== null && 'schemaVersion' in raw
      ? (raw as { schemaVersion?: unknown }).schemaVersion
      : undefined
  if (version === 1 && typeof raw === 'object' && raw !== null) return { ...raw, schemaVersion: 2 }
  if (version === 2) return raw
  throw new Error(
    `Editor document schemaVersion ${String(version)} was created by a newer version of fal Movie Maker`
  )
}

export function serializeEditorDocument(document: EditorDocument): string {
  return JSON.stringify(editorDocumentSchema.parse(document))
}
