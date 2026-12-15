/**
 * SRT/ASS caption import (RF-EDIT W10): parsed subtitle cues → caption text
 * clips. Imported captions are HAND-MADE (segmentId null) — the
 * seed-from-dialogue fixed point never retimes or removes them.
 *
 * Style overrides map onto our textStyleSchema vocabulary; families not in
 * the bundled set fall back to the default with a warning (no runtime font
 * downloads — W8 decision). Lane stacking mirrors seedCaptions: topmost free
 * text lane wins, extra lanes minted as `Captions N`.
 */
import type { SubtitleCue } from '../subtitles'
import type { EditorDocument, TextClip, TextStyle } from './document'
import type { TimelineOp } from './ops'

export interface CaptionImportResult {
  ops: TimelineOp[]
  created: number
  warnings: string[]
}

const DEFAULT_IMPORT_STYLE: TextStyle = {
  fontFamily: 'Inter',
  fontSize: 48,
  fontWeight: 'bold',
  italic: false,
  color: '#ffffff',
  align: 'center',
  letterSpacing: 0,
  lineHeight: 1.2,
  background: {
    enabled: false,
    color: '#000000',
    cornerRadius: 4,
    paddingX: 12,
    paddingY: 6
  }
}

interface Span {
  start: number
  end: number
}

export function buildCaptionImportOps({
  document,
  cues,
  playHeight,
  knownFontFamilies,
  mintId
}: {
  document: EditorDocument
  cues: SubtitleCue[]
  /** doc.settings.height — fontSizeRatioOfPlayHeight resolves against it. */
  playHeight: number
  /** Bundled families; anything else falls back to the default with a warning. */
  knownFontFamilies: string[]
  mintId: () => string
}): CaptionImportResult {
  const warnings = new Set<string>()
  const known = new Set(knownFontFamilies)

  // Lane stacking (seedCaptions discipline): existing text lanes in track
  // order, then minted extras; a cue takes the topmost lane free over its span.
  const lanes: Array<{ trackId: string; minted: boolean; occupied: Span[] }> =
    document.timeline.tracks
      .filter((track) => track.type === 'text')
      .map((track) => ({ trackId: track.id, minted: false, occupied: [] }))
  const laneByTrackId = new Map(lanes.map((lane) => [lane.trackId, lane]))
  for (const clip of document.timeline.clips) {
    if (clip.kind !== 'text') continue
    const lane = laneByTrackId.get(clip.trackId)
    if (lane) {
      lane.occupied.push({ start: clip.timelineStart, end: clip.timelineStart + clip.duration })
    }
  }
  const overlaps = (lane: { occupied: Span[] }, span: Span): boolean =>
    lane.occupied.some((other) => span.start < other.end && other.start < span.end)
  const assignLane = (span: Span): string => {
    let lane = lanes.find((candidate) => !overlaps(candidate, span))
    if (!lane) {
      lane = { trackId: mintId(), minted: true, occupied: [] }
      lanes.push(lane)
    }
    lane.occupied.push(span)
    return lane.trackId
  }

  const clips: TextClip[] = []
  const sorted = [...cues].sort((a, b) => a.startTime - b.startTime)
  for (const cue of sorted) {
    if (cue.text.length === 0 || cue.duration <= 0) continue
    const span: Span = { start: cue.startTime, end: cue.startTime + cue.duration }
    clips.push({
      kind: 'text',
      id: mintId(),
      trackId: assignLane(span),
      timelineStart: span.start,
      linkId: null,
      slotId: null,
      duration: cue.duration,
      role: 'caption',
      content: cue.text,
      style: styleFromOverrides(cue, playHeight, known, warnings),
      position: positionFromOverrides(cue),
      segmentId: null,
      characterId: null
    })
  }

  const ops: TimelineOp[] = []
  lanes.forEach((lane, laneIndex) => {
    if (!lane.minted) return
    ops.push({
      type: 'addTrack',
      track: {
        id: lane.trackId,
        type: 'text',
        name: laneIndex === 0 ? 'Captions' : `Captions ${laneIndex + 1}`,
        muted: false,
        locked: false,
        assemblyManaged: false
      },
      index: laneIndex
    })
  })
  if (clips.length > 0) {
    ops.push({ type: 'insertClips', clips, overwrite: false })
  }

  return { ops, created: clips.length, warnings: [...warnings] }
}

function styleFromOverrides(
  cue: SubtitleCue,
  playHeight: number,
  knownFamilies: Set<string>,
  warnings: Set<string>
): TextStyle {
  const overrides = cue.style
  if (!overrides) return DEFAULT_IMPORT_STYLE

  let fontFamily = DEFAULT_IMPORT_STYLE.fontFamily
  if (overrides.fontFamily !== undefined) {
    if (knownFamilies.has(overrides.fontFamily)) {
      fontFamily = overrides.fontFamily
    } else {
      warnings.add(
        `Font "${overrides.fontFamily}" is not bundled — using ${DEFAULT_IMPORT_STYLE.fontFamily}.`
      )
    }
  }

  const fontSize =
    overrides.fontSizeRatioOfPlayHeight !== undefined
      ? Math.max(1, overrides.fontSizeRatioOfPlayHeight * playHeight)
      : (overrides.fontSize ?? DEFAULT_IMPORT_STYLE.fontSize)

  return {
    fontFamily,
    fontSize,
    fontWeight: overrides.bold === undefined ? DEFAULT_IMPORT_STYLE.fontWeight : overrides.bold ? 'bold' : 'normal',
    italic: overrides.italic ?? DEFAULT_IMPORT_STYLE.italic,
    color: overrides.color ?? DEFAULT_IMPORT_STYLE.color,
    align: overrides.align ?? DEFAULT_IMPORT_STYLE.align,
    letterSpacing: overrides.letterSpacing ?? DEFAULT_IMPORT_STYLE.letterSpacing,
    lineHeight: overrides.lineHeight ?? DEFAULT_IMPORT_STYLE.lineHeight,
    background: overrides.background
      ? {
          ...DEFAULT_IMPORT_STYLE.background,
          enabled: overrides.background.enabled,
          color: overrides.background.color
        }
      : DEFAULT_IMPORT_STYLE.background
  }
}

function positionFromOverrides(cue: SubtitleCue): { x: number; y: number } {
  const placement = cue.style?.placement
  if (!placement) return { x: 0.5, y: 0.9 }
  const marginV = placement.marginVerticalRatio ?? 0.1
  const y =
    placement.verticalAlign === 'top'
      ? clamp01(marginV)
      : placement.verticalAlign === 'middle'
        ? 0.5
        : clamp01(1 - marginV)
  const x = clamp01(
    0.5 + ((placement.marginLeftRatio ?? 0) - (placement.marginRightRatio ?? 0)) / 2
  )
  return { x, y }
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}
