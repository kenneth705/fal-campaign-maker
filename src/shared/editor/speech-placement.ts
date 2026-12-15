import type { EditorDocument } from './document'
import { clipDuration } from './query'

export interface SpeechCollision {
  kind: 'monologue' | 'dialogue'
  clipId: string
  slotId: string | null
  start: number
  end: number
  overlapSeconds: number
}

/** Conservative production check: dialogue lacks word-level timestamps, so its
 * entire picture interval remains reserved for the source performance. */
export function speechCollisions(
  document: EditorDocument,
  start: number,
  duration: number,
  dialogueSlotIds: ReadonlySet<string>,
  includeMonologues = true
): SpeechCollision[] {
  const tracks = new Map(document.timeline.tracks.map((track) => [track.id, track]))
  const result: SpeechCollision[] = []
  for (const clip of document.timeline.clips) {
    const track = tracks.get(clip.trackId)
    const monologue =
      includeMonologues &&
      clip.kind === 'audio' &&
      !clip.muted &&
      clip.volume > 0 &&
      track?.type === 'audio' &&
      !track.muted &&
      !track.assemblyManaged &&
      track.name === 'Monologue'
    const dialogue =
      track?.type === 'video' &&
      track.assemblyManaged &&
      !!clip.slotId &&
      dialogueSlotIds.has(clip.slotId)
    if (!monologue && !dialogue) continue
    const overlapStart = Math.max(start, clip.timelineStart)
    const overlapEnd = Math.min(start + duration, clip.timelineStart + clipDuration(clip))
    if (overlapEnd - overlapStart <= 1e-6) continue
    result.push({
      kind: monologue ? 'monologue' : 'dialogue',
      clipId: clip.id,
      slotId: clip.slotId,
      start: overlapStart,
      end: overlapEnd,
      overlapSeconds: overlapEnd - overlapStart
    })
  }
  return result
}

export function innerVoiceDialogueCollisions(
  document: EditorDocument,
  dialogueSlotIds: ReadonlySet<string>
) {
  const tracks = new Map(document.timeline.tracks.map((track) => [track.id, track]))
  return document.timeline.clips.flatMap((clip) => {
    const track = tracks.get(clip.trackId)
    if (
      clip.kind !== 'audio' ||
      clip.muted ||
      clip.volume <= 0 ||
      track?.muted ||
      track?.type !== 'audio' ||
      track.assemblyManaged ||
      track.name !== 'Monologue'
    )
      return []
    const collisions = speechCollisions(
      document,
      clip.timelineStart,
      clipDuration(clip),
      dialogueSlotIds,
      false
    )
    return collisions.length ? [{ monologueClipId: clip.id, slotId: clip.slotId, collisions }] : []
  })
}
