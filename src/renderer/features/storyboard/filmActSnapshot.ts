import type { EditorDocument } from '@shared/editor/document'
import { timelineDuration } from '@shared/editor/query'

export interface FilmActSnapshot {
  documentId: string
  revision: number | null
  document: EditorDocument
  start: number
  end: number
}

/** Keep the whole Film intact: absolute timing, overlap, trims and mix survive. */
export function captureFilmAct(
  document: EditorDocument,
  actId: string | null,
  documentId: string,
  revision: number | null
): FilmActSnapshot | null {
  if (!actId) return null
  const markers = document.timeline.markers
    .filter((marker) => marker.kind === 'act')
    .sort((a, b) => a.time - b.time)
  const index = markers.findIndex((marker) => marker.refId === actId)
  if (index < 0) return null
  const start = markers[index]!.time
  const end = Math.min(markers[index + 1]?.time ?? Infinity, timelineDuration(document))
  if (end <= start)
    throw new Error(
      'This act has no playable range in Film. Check its markers and clips in Editor.'
    )
  return { documentId, revision, document: structuredClone(document), start, end }
}
