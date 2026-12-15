import { type AudioClip, type EditorDocument, type EditorTrack } from '@shared/editor/document'
import { applyOp } from '@shared/editor/ops'
import { speechCollisions } from '@shared/editor/speech-placement'
import { ipc } from '../../lib/ipc'
import { documentCoordinator } from '../editor/store/documentCoordinator'

/**
 * Drop a clip's inner-voice audio onto the Film timeline, anchored to that
 * clip's picture.
 *
 * Separate from the narration 'VO' track: narration is act-scoped free
 * placement, inner voice is pinned to its clip. The AudioClip carries the
 * clip slot's id in slotId — that is the idempotency key: regenerating a
 * clip's monologue REPLACES its old audio instead of stacking a second copy.
 *
 * The track is assemblyManaged: false, so re-assembling the board never
 * touches placed inner voice.
 */

export const MONOLOGUE_TRACK_NAME = 'Monologue'

export type InsertMonologueResult =
  | {
      placed: true
      timelineStart: number
      durationSeconds: number
      replaced: boolean
      /** Trimmed only on collision with a NEIGHBORING monologue clip — never
       *  to the video clip's own length (spilling over the cut is legal). */
      trimmed: boolean
    }
  | { placed: false; reason: 'no-film' | 'no-anchor' }
  | { placed: false; reason: 'dialogue-overlap'; detail: string }

export async function insertMonologueIntoEditor(input: {
  projectId: string
  slotId: string
  revisionId: string
  durationSeconds: number
}): Promise<InsertMonologueResult> {
  const { projectId, slotId, revisionId, durationSeconds } = input
  if (!(durationSeconds > 0)) {
    throw new Error('The generated inner voice has no duration — nothing to place')
  }

  const { documents } = await ipc.listEditorDocuments({ projectId })
  const documentId = documents.find((candidate) => candidate.scopeType === 'film')?.id
  if (!documentId) return { placed: false, reason: 'no-film' }
  const { draft } = await ipc.getStoryboard({ projectId })
  // Reserve declared dialogue intervals, without guessing speech from quoted
  // prompt prose. Unknown dialogue timing requires editorial review.
  const dialogueSlotIds = new Set(
    (draft?.acts ?? []).flatMap((act) =>
      act.scenes.flatMap((scene) =>
        scene.clips.flatMap((clip) =>
          clip.appliedSlotId && clip.dialogue?.trim() ? [clip.appliedSlotId] : []
        )
      )
    )
  )
  return documentCoordinator.mutate<InsertMonologueResult>({ projectId, documentId }, (initial) => {
    let document = initial

    // The anchor is the clip's own picture on the assembly-managed video track.
    // Without it (film never synced, or this act not synced yet) there is no
    // truthful position — report, never guess.
    const managedVideoTrackIds = new Set(
      document.timeline.tracks
        .filter((t) => t.type === 'video' && t.assemblyManaged)
        .map((t) => t.id)
    )
    const anchor = document.timeline.clips.find(
      (c) => c.slotId === slotId && managedVideoTrackIds.has(c.trackId)
    )
    if (!anchor) return { document, result: { placed: false, reason: 'no-anchor' } }

    const collisions = speechCollisions(
      initial,
      anchor.timelineStart,
      durationSeconds,
      dialogueSlotIds,
      false
    )
    if (collisions.length) {
      return {
        document: initial,
        result: {
          placed: false,
          reason: 'dialogue-overlap',
          detail: `Inner voice retained in the library: its proposed interval overlaps ${collisions.length} declared dialogue interval(s). Review the source speech and place the saved recording manually in Film. Existing timeline audio was preserved. Conflicting slots: ${collisions.map((collision) => collision.slotId).join(', ')}.`
        }
      }
    }

    let track = document.timeline.tracks.find(
      (t) => t.type === 'audio' && !t.assemblyManaged && t.name === MONOLOGUE_TRACK_NAME
    )
    if (!track) {
      const newTrack: EditorTrack = {
        id: crypto.randomUUID(),
        type: 'audio',
        name: MONOLOGUE_TRACK_NAME,
        muted: false,
        locked: false,
        assemblyManaged: false
      }
      document = applyOp(document, { type: 'addTrack', track: newTrack })
      track = newTrack
    }
    const trackId = track.id

    // Regenerate = replace: the slot's previous inner voice goes away first.
    const stale = document.timeline.clips.filter(
      (c) => c.trackId === trackId && c.slotId === slotId
    )
    if (stale.length > 0) {
      document = applyOp(document, {
        type: 'removeClips',
        clipIds: stale.map((c) => c.id),
        ripple: false
      })
    }

    // Two audio clips cannot overlap on one track, and the anchor position is
    // non-negotiable — so a long line that would run into the NEXT clip's inner
    // voice gets trimmed at that boundary instead of moved.
    const start = anchor.timelineStart
    const nextStart = document.timeline.clips
      .filter((c) => c.trackId === trackId && c.timelineStart > start)
      .reduce((earliest, c) => Math.min(earliest, c.timelineStart), Number.POSITIVE_INFINITY)
    const overlapsPrevious = document.timeline.clips.some(
      (c) =>
        c.trackId === trackId &&
        c.timelineStart <= start &&
        c.timelineStart + audioDuration(c) > start
    )
    if (overlapsPrevious) {
      // A previous clip's long monologue covers this anchor. Trimming the OTHER
      // clip would silently rewrite the user's earlier audio — refuse this one
      // instead, loudly.
      throw new Error(
        'An earlier clip’s inner voice is still speaking over this clip’s start — trim it in the Editor, then place this one again.'
      )
    }
    const available = nextStart - start
    const trimmed = durationSeconds > available
    const playSeconds = trimmed ? available : durationSeconds

    const clip: AudioClip = {
      id: crypto.randomUUID(),
      trackId,
      timelineStart: start,
      linkId: null,
      slotId,
      kind: 'audio',
      source: { revisionId },
      sourceIn: 0,
      sourceOut: playSeconds,
      speed: 1,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      muted: false,
      segmentId: null
    }
    document = applyOp(document, { type: 'insertClips', clips: [clip], overwrite: false })

    return {
      document,
      result: {
        placed: true,
        timelineStart: start,
        durationSeconds: playSeconds,
        replaced: stale.length > 0,
        trimmed
      }
    }
  })
}

/** Slot ids that already have inner-voice audio on the Monologue track. */
export function monologueSlotIdsIn(document: EditorDocument): Set<string> {
  const trackIds = new Set(
    document.timeline.tracks
      .filter((t) => t.type === 'audio' && !t.assemblyManaged && t.name === MONOLOGUE_TRACK_NAME)
      .map((t) => t.id)
  )
  const ids = new Set<string>()
  for (const clip of document.timeline.clips) {
    if (trackIds.has(clip.trackId) && clip.slotId) ids.add(clip.slotId)
  }
  return ids
}

/**
 * slotId → placed inner-voice audio revision, from the Film document.
 * Empty map when there is no film document yet.
 */
export async function listMonologuePlacements(
  projectId: string
): Promise<Map<string, { revisionId: string }>> {
  const placements = new Map<string, { revisionId: string }>()
  const { documents } = await ipc.listEditorDocuments({ projectId })
  const documentId = documents.find((candidate) => candidate.scopeType === 'film')?.id
  if (!documentId) return placements
  const store = await documentCoordinator.open({ projectId, documentId })
  const document = store.getState().doc
  const trackIds = new Set(
    document.timeline.tracks
      .filter((t) => t.type === 'audio' && !t.assemblyManaged && t.name === MONOLOGUE_TRACK_NAME)
      .map((t) => t.id)
  )
  for (const clip of document.timeline.clips) {
    if (!trackIds.has(clip.trackId) || !clip.slotId || clip.kind !== 'audio') continue
    placements.set(clip.slotId, { revisionId: clip.source.revisionId })
  }
  return placements
}

function audioDuration(clip: { kind: string } & Record<string, unknown>): number {
  const sourceIn = typeof clip['sourceIn'] === 'number' ? clip['sourceIn'] : 0
  const sourceOut = typeof clip['sourceOut'] === 'number' ? clip['sourceOut'] : 0
  const speed = typeof clip['speed'] === 'number' && clip['speed'] > 0 ? clip['speed'] : 1
  if (clip.kind === 'placeholder') {
    return typeof clip['duration'] === 'number' ? clip['duration'] : 0
  }
  return Math.max(0, (sourceOut - sourceIn) / speed)
}
