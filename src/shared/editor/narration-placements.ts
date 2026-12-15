import type { AudioClip, EditorDocument } from './document'
import { clipEnd } from './query'

/** Conservative recovery evidence, not a claim that manual audio narrates an act.
 * Keep any existing VO overlapping that act, even muted or moved keyed takes. */
export function narrationPlacementEvidence(document: EditorDocument) {
  const clipsByAct = new Map<string, AudioClip[]>()
  const manualActIds = new Set<string>()
  const tracks = new Set(
    document.timeline.tracks
      .filter((track) => track.type === 'audio' && !track.assemblyManaged && track.name === 'VO')
      .map((track) => track.id)
  )
  const markers = document.timeline.markers
    .filter((marker) => marker.kind === 'act' && marker.refId)
    .sort((a, b) => a.time - b.time)
  const record = (actId: string, clip: AudioClip) => {
    const clips = clipsByAct.get(actId) ?? []
    if (!clips.includes(clip)) clips.push(clip)
    clipsByAct.set(actId, clips)
    if (!clip.voKey) manualActIds.add(actId)
  }
  for (const clip of document.timeline.clips) {
    if (clip.kind !== 'audio' || !tracks.has(clip.trackId)) continue
    if (clip.voKey) record(clip.voKey, clip)
    for (const [index, marker] of markers.entries()) {
      const next = markers[index + 1]?.time ?? Infinity
      if (clip.timelineStart < next && clipEnd(clip) > marker.time) record(marker.refId!, clip)
    }
  }
  return { occupiedActIds: new Set(clipsByAct.keys()), manualActIds, clipsByAct }
}
