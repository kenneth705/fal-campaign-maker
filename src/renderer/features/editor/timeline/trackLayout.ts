import type { EditorClip, EditorDocument, EditorTrack } from '@shared/editor/document'

/**
 * Track layout view module (RF-EDIT W5, design decision D4): the flat
 * document track array IS the display order (Timeline renders tracks[0] as
 * the top row), so this module only gives the row math a name — placement,
 * group-move, and drop targets all reason in the same row space.
 */

export interface TrackRow {
  track: EditorTrack
  /** Document index == display row index (top row = 0). */
  index: number
}

export function displayRows(document: EditorDocument): TrackRow[] {
  return document.timeline.tracks.map((track, index) => ({ track, index }))
}

export function rowIndexOf(document: EditorDocument, trackId: string): number {
  return document.timeline.tracks.findIndex((track) => track.id === trackId)
}

export type ClipTrackType = EditorTrack['type']

/** The one kind→trackType map (mirrors validateDocument / insertClips). */
export function trackTypeForClipKind(kind: EditorClip['kind']): ClipTrackType {
  if (kind === 'audio') return 'audio'
  if (kind === 'text') return 'text'
  return 'video'
}
