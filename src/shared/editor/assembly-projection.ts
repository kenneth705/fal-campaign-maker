import type { EditorTimelineView } from '@shared/assembly/types'
import type { EditorDocument, EditorTrack } from './document'
import { clipDuration } from './query'

/**
 * Projection of the editor document into the assembly engine's narrowed view.
 * The engine compares `falmm://` sentinel strings and expects the managed
 * assembly lane at trackIndex 0 — both are minted here and nowhere else.
 */

const SENTINEL_PREFIX = 'falmm://'

export function revisionSentinel(revisionId: string): string {
  return `${SENTINEL_PREFIX}${revisionId}`
}

/** Strict: assembly ops must never carry anything but a sentinel. */
export function revisionIdFromSentinel(assetPath: string): string {
  if (!assetPath.startsWith(SENTINEL_PREFIX)) {
    throw new Error(`Expected a falmm:// sentinel, got: ${assetPath}`)
  }
  const revisionId = assetPath.slice(SENTINEL_PREFIX.length)
  if (!revisionId) throw new Error('Empty revision id in sentinel')
  return revisionId
}

export function findManagedTrack(
  document: EditorDocument,
  type: EditorTrack['type']
): EditorTrack | null {
  return (
    document.timeline.tracks.find((track) => track.assemblyManaged && track.type === type) ?? null
  )
}

export function buildAssemblyView(document: EditorDocument): EditorTimelineView {
  const managedVideo = findManagedTrack(document, 'video')
  const trackOrder = new Map(document.timeline.tracks.map((track, index) => [track.id, index]))
  return {
    timelineId: document.timeline.id,
    clips: document.timeline.clips.filter((clip) => clip.kind !== 'text').map((clip) => ({
      id: clip.id,
      assetPath: clip.kind === 'placeholder' ? '' : revisionSentinel(clip.source.revisionId),
      // Managed lane pins to the engine's MANAGED_ASSEMBLY_TRACK_INDEX (0); every
      // other track maps to a stable non-zero index.
      trackIndex:
        managedVideo && clip.trackId === managedVideo.id
          ? 0
          : 1 + (trackOrder.get(clip.trackId) ?? document.timeline.tracks.length),
      startTime: clip.timelineStart,
      duration: clipDuration(clip),
      trimStart: clip.kind === 'placeholder' || clip.kind === 'image' ? 0 : clip.sourceIn,
      ...(clip.kind === 'placeholder' ? { isPlaceholder: true } : {})
    })),
    markers: document.timeline.markers
      .filter(
        (marker): marker is typeof marker & { refId: string } =>
          (marker.kind === 'act' || marker.kind === 'scene') && marker.refId !== undefined
      )
      .map((marker) => ({
        id: marker.id,
        kind: marker.kind as 'act' | 'scene',
        refId: marker.refId,
        name: marker.name,
        time: marker.time
      }))
  }
}
