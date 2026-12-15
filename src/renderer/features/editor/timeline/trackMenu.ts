import type { EditorDocument } from '@shared/editor/document'

export interface RemoveTrackEligibility {
  allowed: boolean
  /** Menu tooltip when disabled — mirrors the removeTrack op's first refusal. */
  reason?: string
}

/**
 * Mirror of applyRemoveTrack's guards (ops.ts), in the op's own order. The
 * allowed/refused DECISION must match the op exactly (pinned by test against
 * applyOp on every guard case); the reason strings are UI-phrased tooltips,
 * deliberately without the op's embedded track ids. The op stays authoritative
 * and still runs on select.
 */
export function removeTrackEligibility(
  document: EditorDocument,
  trackId: string
): RemoveTrackEligibility {
  const track = document.timeline.tracks.find((candidate) => candidate.id === trackId)
  if (!track) return { allowed: false, reason: 'Track not found' }
  if (track.assemblyManaged) {
    return { allowed: false, reason: 'Assembly-managed tracks cannot be removed' }
  }
  if (document.timeline.clips.some((clip) => clip.trackId === trackId)) {
    return { allowed: false, reason: 'Track has clips' }
  }
  if (
    track.type !== 'text' &&
    document.timeline.tracks.filter((candidate) => candidate.type === track.type).length === 1
  ) {
    return { allowed: false, reason: `Cannot remove the last ${track.type} track` }
  }
  return { allowed: true }
}
