import { type AudioClip, type EditorTrack } from '@shared/editor/document'
import { applyOp } from '@shared/editor/ops'
import { narrationPlacementEvidence } from '@shared/editor/narration-placements'
import { speechCollisions } from '@shared/editor/speech-placement'
import { ipc } from '../../lib/ipc'
import { documentCoordinator } from '../editor/store/documentCoordinator'

/**
 * Drop a generated voiceover into the v2 editor as its own audio track.
 *
 * The track is created with assemblyManaged: false — assembly sync only owns
 * the one video and one audio track it created, so re-assembling the board
 * later replaces clips underneath the picture without ever touching narration
 * the user has trimmed into place.
 *
 * The document coordinator serializes this write with active editor gestures,
 * autosave, assembly sync, and window/project exits.
 */

const VO_TRACK_NAME = 'VO'

export interface InsertVoiceoverResult {
  trackName: string
  timelineStart: number
  durationSeconds: number
  replaced: boolean
  preserved?: boolean
  placed?: boolean
  reason?: string
}

export async function insertVoiceoverIntoEditor(input: {
  projectId: string
  actId: string
  revisionId: string
  durationSeconds: number
  label: string
  voKey?: string | null
  preserveExisting?: boolean
  avoidSpeechOverlap?: boolean
}): Promise<InsertVoiceoverResult> {
  const { projectId, actId, revisionId, durationSeconds } = input
  const voKey = input.voKey ?? null
  if (!(durationSeconds > 0)) {
    throw new Error('The generated voiceover has no duration — nothing to place')
  }

  const { documents } = await ipc.listEditorDocuments({ projectId })
  const documentId = documents.find((candidate) => candidate.scopeType === 'film')?.id
  if (!documentId) {
    throw new Error(
      'This act is not on the Film timeline yet — sync it from the Storyboard first, then add narration.'
    )
  }
  const dialogueSlotIds = new Set<string>()
  if (input.avoidSpeechOverlap) {
    const { draft } = await ipc.getStoryboard({ projectId })
    for (const act of draft?.acts ?? []) {
      for (const scene of act.scenes) {
        for (const clip of scene.clips) {
          if (clip.appliedSlotId && clip.dialogue?.trim()) dialogueSlotIds.add(clip.appliedSlotId)
        }
      }
    }
  }
  return documentCoordinator.mutate<InsertVoiceoverResult>({ projectId, documentId }, (initial) => {
    let document = initial

    // Where the act begins. Assembly writes an act marker per materialized act;
    // without one there is nothing on the timeline for this act yet.
    const marker = document.timeline.markers.find((m) => m.kind === 'act' && m.refId === actId)
    if (!marker) {
      throw new Error(
        'This act is not on the Film timeline yet — sync it from the Storyboard first, then add narration.'
      )
    }

    // Recovery may race a manual edit after its initial occupancy check. Recheck
    // inside the serialized mutation, including unkeyed VO on any unmanaged VO track.
    const preserved = input.preserveExisting
      ? narrationPlacementEvidence(initial).clipsByAct.get(actId)?.[0]
      : undefined
    if (preserved) {
      return {
        document: initial,
        result: {
          trackName: VO_TRACK_NAME,
          timelineStart: preserved.timelineStart,
          durationSeconds: clipDuration(preserved),
          replaced: false,
          preserved: true
        }
      }
    }

    let track = document.timeline.tracks.find(
      (t) => t.type === 'audio' && !t.assemblyManaged && t.name === VO_TRACK_NAME
    )
    if (!track) {
      const newTrack: EditorTrack = {
        id: crypto.randomUUID(),
        type: 'audio',
        name: VO_TRACK_NAME,
        muted: false,
        locked: false,
        assemblyManaged: false
      }
      document = applyOp(document, { type: 'addTrack', track: newTrack })
      track = newTrack
    }

    // A keyed generation is a new take of the same narration, not another
    // manual layer. Remove the previous take without rippling anything else.
    const stale =
      voKey !== null
        ? document.timeline.clips.filter(
            (c) => c.trackId === track.id && c.kind === 'audio' && c.voKey === voKey
          )
        : []
    if (input.preserveExisting && stale.length > 0) {
      const existing = stale[0]!
      return {
        document: initial,
        result: {
          trackName: VO_TRACK_NAME,
          timelineStart: existing.timelineStart,
          durationSeconds: clipDuration(existing),
          replaced: false,
          preserved: true
        }
      }
    }
    if (stale.length > 0) {
      document = applyOp(document, {
        type: 'removeClips',
        clipIds: stale.map((c) => c.id),
        ripple: false
      })
    }

    // This act's span on the timeline: from its marker up to the next act's.
    // The VO track is shared by every act, so narration already placed for a
    // LATER act must not push this one past its own marker.
    const nextActTime = document.timeline.markers
      .filter((m) => m.kind === 'act' && m.time > marker.time)
      .reduce((earliest, m) => Math.min(earliest, m.time), Number.POSITIVE_INFINITY)

    // Stack after any narration already sitting inside THIS act's span, so a
    // second voiceover queues up instead of overwriting the first.
    const trackId = track.id
    const trackClips = document.timeline.clips.filter((c) => c.trackId === trackId)
    let start = trackClips.reduce((latest, c) => {
      const end = c.timelineStart + clipDuration(c)
      const inSpan = end > marker.time && c.timelineStart < nextActTime
      return inSpan && end > latest ? end : latest
    }, marker.time)

    // insertClips runs with overwrite:false and refuses any overlap, so the
    // landing spot must clear every clip on the shared track — including a later
    // act's narration a long voiceover would otherwise run into. Each pass moves
    // strictly right (a blocker's end is > start by definition), so this ends.
    for (;;) {
      const blocker = trackClips.find(
        (c) =>
          c.timelineStart < start + durationSeconds && c.timelineStart + clipDuration(c) > start
      )
      if (!blocker) break
      start = blocker.timelineStart + clipDuration(blocker)
    }

    if (input.avoidSpeechOverlap) {
      const collisions = speechCollisions(initial, start, durationSeconds, dialogueSlotIds)
      if (collisions.length) {
        return {
          document: initial,
          result: {
            trackName: VO_TRACK_NAME,
            timelineStart: start,
            durationSeconds,
            replaced: false,
            placed: false,
            reason: `Narration left pending: placement overlaps ${collisions.length} inner-voice/dialogue interval(s). Review timing in Film and place or trim the saved audio manually from the library. Conflicting clips: ${collisions.map((collision) => collision.clipId).join(', ')}.`
          }
        }
      }
    }

    const clip: AudioClip = {
      id: crypto.randomUUID(),
      trackId,
      timelineStart: start,
      linkId: null,
      slotId: null,
      kind: 'audio',
      source: { revisionId },
      sourceIn: 0,
      sourceOut: durationSeconds,
      speed: 1,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      muted: false,
      segmentId: null,
      voKey
    }
    document = applyOp(document, { type: 'insertClips', clips: [clip], overwrite: false })

    return {
      document,
      result: {
        trackName: VO_TRACK_NAME,
        timelineStart: start,
        durationSeconds,
        placed: true,
        replaced: stale.length > 0
      }
    }
  })
}

function clipDuration(clip: { kind: string } & Record<string, unknown>): number {
  const sourceIn = typeof clip['sourceIn'] === 'number' ? clip['sourceIn'] : 0
  const sourceOut = typeof clip['sourceOut'] === 'number' ? clip['sourceOut'] : 0
  const speed = typeof clip['speed'] === 'number' && clip['speed'] > 0 ? clip['speed'] : 1
  if (clip.kind === 'placeholder') {
    return typeof clip['duration'] === 'number' ? clip['duration'] : 0
  }
  return Math.max(0, (sourceOut - sourceIn) / speed)
}

/** Inspect the shared live document so recovery never replaces edited narration. */
export async function listNarrationPlacements(projectId: string): Promise<Set<string>> {
  const { documents } = await ipc.listEditorDocuments({ projectId })
  const film = documents.find((document) => document.scopeType === 'film')
  if (!film) return new Set()
  const store = await documentCoordinator.open({ projectId, documentId: film.id })
  return narrationPlacementEvidence(store.getState().doc).occupiedActIds
}
