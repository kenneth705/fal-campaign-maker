import type { EditorClip, EditorDocument } from '@shared/editor/document'
import { clipEnd } from '@shared/editor/query'
import { trackTypeForClipKind, type ClipTrackType } from './trackLayout'

/**
 * Track placement resolution (RF-EDIT W5).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/timeline/placement/*,
 * pinned cf5e79e9 — re-architected for our FLAT track model (design D4): no
 * main-track section, no main-track start magnetism (their
 * `enforceMainTrackStart`/`adjustedStartTime` are deliberately dropped), and
 * track types reduced to video/audio/text via the document's kind→trackType
 * map. Their `aboveSource` strategy is dropped (its consumer was their
 * duplicate flow; our W7 clipboard uses `firstAvailable`). See
 * THIRD_PARTY_NOTICES.md.
 *
 * Everything here is PURE — resolution returns a plan; the interaction
 * controller turns plans into insertClips/moveClips/addTrack ops.
 */

export interface PlacementTimeSpan {
  start: number
  duration: number
  /** A clip being dragged must not block its own drop. */
  excludeClipId?: string
}

export type PlacementSubject = { clipKind: EditorClip['kind'] } | { trackType: ClipTrackType }

export type PlacementStrategy =
  | { type: 'explicit'; trackId: string }
  | { type: 'firstAvailable' }
  | {
      type: 'preferIndex'
      trackIndex: number
      hoverDirection: 'above' | 'below'
      verticalDragDirection?: 'up' | 'down' | null
      createNewTrackOnly?: boolean
    }
  | { type: 'alwaysNew'; position: 'highest' | 'default' }

export type PlacementResult =
  | { kind: 'existingTrack'; trackId: string; trackIndex: number; trackType: ClipTrackType }
  | {
      kind: 'newTrack'
      trackType: ClipTrackType
      /** Document index for the addTrack op. */
      insertIndex: number
      insertPosition: 'above' | 'below' | null
    }

/** True when every span fits the track without touching stationary clips. */
export function canPlaceTimeSpansOnTrack({
  document,
  trackId,
  timeSpans
}: {
  document: EditorDocument
  trackId: string
  timeSpans: PlacementTimeSpan[]
}): boolean {
  const clips = document.timeline.clips.filter((clip) => clip.trackId === trackId)
  return timeSpans.every(({ start, duration, excludeClipId }) => {
    const end = start + duration
    return !clips.some((clip) => {
      if (excludeClipId && clip.id === excludeClipId) return false
      return start < clipEnd(clip) && end > clip.timelineStart
    })
  })
}

/** New-track index matching addTrack's own defaults (so results round-trip). */
function defaultInsertIndex(document: EditorDocument, trackType: ClipTrackType): number {
  const tracks = document.timeline.tracks
  if (trackType === 'text') return 0
  if (trackType === 'video') {
    const lastVideo = tracks.map((track) => track.type).lastIndexOf('video')
    return lastVideo === -1 ? 0 : lastVideo + 1
  }
  return tracks.length
}

/** Topmost row of the type's zone (first track of that type, else the default). */
function highestInsertIndex(document: EditorDocument, trackType: ClipTrackType): number {
  const first = document.timeline.tracks.findIndex((track) => track.type === trackType)
  return first === -1 ? defaultInsertIndex(document, trackType) : first
}

function existingTrackResult(
  document: EditorDocument,
  trackIndex: number
): PlacementResult {
  const track = document.timeline.tracks[trackIndex]!
  return { kind: 'existingTrack', trackId: track.id, trackIndex, trackType: track.type }
}

function getInsertDirection({
  hoverDirection,
  verticalDragDirection
}: {
  hoverDirection: 'above' | 'below'
  verticalDragDirection?: 'up' | 'down' | null
}): 'above' | 'below' {
  if (verticalDragDirection === 'up') return 'above'
  if (verticalDragDirection === 'down') return 'below'
  return hoverDirection
}

export function resolveTrackPlacement({
  document,
  timeSpans,
  strategy,
  ...subject
}: {
  document: EditorDocument
  timeSpans: PlacementTimeSpan[]
  strategy: PlacementStrategy
} & PlacementSubject): PlacementResult | null {
  const tracks = document.timeline.tracks
  const trackType =
    'trackType' in subject ? subject.trackType : trackTypeForClipKind(subject.clipKind)

  const eligible = (index: number): boolean => {
    const track = tracks[index]
    return (
      !!track &&
      track.type === trackType &&
      !track.locked &&
      !track.assemblyManaged &&
      canPlaceTimeSpansOnTrack({ document, trackId: track.id, timeSpans })
    )
  }

  if (strategy.type === 'explicit') {
    const trackIndex = tracks.findIndex((track) => track.id === strategy.trackId)
    if (trackIndex < 0) return null
    const track = tracks[trackIndex]!
    if (track.type !== trackType || track.locked || track.assemblyManaged) return null
    return existingTrackResult(document, trackIndex)
  }

  if (strategy.type === 'firstAvailable') {
    const trackIndex = tracks.findIndex((_, index) => eligible(index))
    if (trackIndex >= 0) return existingTrackResult(document, trackIndex)
    return {
      kind: 'newTrack',
      trackType,
      insertIndex: highestInsertIndex(document, trackType),
      insertPosition: null
    }
  }

  if (strategy.type === 'preferIndex') {
    const preferred = tracks[strategy.trackIndex]
    const isCompatible =
      !!preferred && preferred.type === trackType && !preferred.locked && !preferred.assemblyManaged
    if (!strategy.createNewTrackOnly && isCompatible && eligible(strategy.trackIndex)) {
      return existingTrackResult(document, strategy.trackIndex)
    }
    const direction = getInsertDirection({
      hoverDirection: strategy.hoverDirection,
      verticalDragDirection: !isCompatible ? strategy.verticalDragDirection : null
    })
    const safeIndex = Math.min(Math.max(strategy.trackIndex, 0), Math.max(tracks.length - 1, 0))
    const insertIndex = direction === 'above' ? safeIndex : safeIndex + 1
    return {
      kind: 'newTrack',
      trackType,
      insertIndex: Math.min(Math.max(insertIndex, 0), tracks.length),
      insertPosition: direction
    }
  }

  return {
    kind: 'newTrack',
    trackType,
    insertIndex:
      strategy.position === 'highest'
        ? highestInsertIndex(document, trackType)
        : defaultInsertIndex(document, trackType),
    insertPosition: null
  }
}
