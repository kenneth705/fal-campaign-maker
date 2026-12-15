import {
  CUT_ADJACENCY_EPSILON_SECONDS,
  MIN_CLIP_DURATION_SECONDS,
  hasExplicitDuration,
  isMediaClip,
  type AudioClip,
  type CutTransition,
  type EditorClip,
  type EditorDocument,
  type EditorTrack
} from './document'

/** Tolerance for float comparisons on the timeline (well below one frame at 240fps). */
export const TIMELINE_EPSILON_SECONDS = 1e-6

export function clipDuration(clip: EditorClip): number {
  if (hasExplicitDuration(clip)) return clip.duration
  return (clip.sourceOut - clip.sourceIn) / clip.speed
}

export function clipEnd(clip: EditorClip): number {
  return clip.timelineStart + clipDuration(clip)
}

export function findClip(document: EditorDocument, clipId: string): EditorClip | null {
  return document.timeline.clips.find((clip) => clip.id === clipId) ?? null
}

export function requireClip(document: EditorDocument, clipId: string): EditorClip {
  const clip = findClip(document, clipId)
  if (!clip) throw new Error(`Clip not found: ${clipId}`)
  return clip
}

export function findTrack(document: EditorDocument, trackId: string): EditorTrack | null {
  return document.timeline.tracks.find((track) => track.id === trackId) ?? null
}

export function requireTrack(document: EditorDocument, trackId: string): EditorTrack {
  const track = findTrack(document, trackId)
  if (!track) throw new Error(`Track not found: ${trackId}`)
  return track
}

/** Clips on a track ordered by timelineStart (ties broken by id for determinism). */
export function sortedTrackClips(document: EditorDocument, trackId: string): EditorClip[] {
  return document.timeline.clips
    .filter((clip) => clip.trackId === trackId)
    .sort((a, b) => a.timelineStart - b.timelineStart || a.id.localeCompare(b.id))
}

export function clipsAtTime(document: EditorDocument, time: number): EditorClip[] {
  return document.timeline.clips.filter(
    (clip) =>
      clip.timelineStart <= time + TIMELINE_EPSILON_SECONDS &&
      clipEnd(clip) > time + TIMELINE_EPSILON_SECONDS
  )
}

export function timelineDuration(document: EditorDocument): number {
  return document.timeline.clips.reduce((max, clip) => Math.max(max, clipEnd(clip)), 0)
}

export interface EditPoint {
  trackId: string
  leftClipId: string
  rightClipId: string
  /** The cut time (left clip's end). */
  time: number
}

/** Adjacent same-track clip pairs (gap below the cut epsilon) — the transition targets. */
export function editPoints(document: EditorDocument, trackId: string): EditPoint[] {
  const clips = sortedTrackClips(document, trackId)
  const points: EditPoint[] = []
  for (let i = 0; i + 1 < clips.length; i += 1) {
    const left = clips[i]
    const right = clips[i + 1]
    if (!left || !right) continue
    if (Math.abs(right.timelineStart - clipEnd(left)) < CUT_ADJACENCY_EPSILON_SECONDS) {
      points.push({ trackId, leftClipId: left.id, rightClipId: right.id, time: clipEnd(left) })
    }
  }
  return points
}

export function transitionForCut(
  document: EditorDocument,
  leftClipId: string,
  rightClipId: string
): CutTransition | null {
  return (
    document.timeline.transitions.find(
      (transition) => transition.leftClipId === leftClipId && transition.rightClipId === rightClipId
    ) ?? null
  )
}

export function linkGroupClips(document: EditorDocument, clipId: string): EditorClip[] {
  const clip = findClip(document, clipId)
  if (!clip || clip.linkId === null) return clip ? [clip] : []
  const linkId = clip.linkId
  return document.timeline.clips.filter((candidate) => candidate.linkId === linkId)
}

/**
 * Structural invariants beyond what zod can express. Returns human-readable issues;
 * run in tests and dev mode after every op (empty array = valid).
 */
export function validateDocument(document: EditorDocument): string[] {
  const issues: string[] = []
  const trackById = new Map(document.timeline.tracks.map((track) => [track.id, track]))
  const clipById = new Map(document.timeline.clips.map((clip) => [clip.id, clip]))

  const managedVideo = document.timeline.tracks.filter(
    (track) => track.assemblyManaged && track.type === 'video'
  )
  const managedAudio = document.timeline.tracks.filter(
    (track) => track.assemblyManaged && track.type === 'audio'
  )
  if (managedVideo.length > 1) issues.push('More than one assembly-managed video track')
  if (managedAudio.length > 1) issues.push('More than one assembly-managed audio track')

  const seenTrackIds = new Set<string>()
  for (const track of document.timeline.tracks) {
    if (seenTrackIds.has(track.id)) issues.push(`Duplicate track id: ${track.id}`)
    seenTrackIds.add(track.id)
  }

  const seenClipIds = new Set<string>()
  for (const clip of document.timeline.clips) {
    if (seenClipIds.has(clip.id)) issues.push(`Duplicate clip id: ${clip.id}`)
    seenClipIds.add(clip.id)

    const track = trackById.get(clip.trackId)
    if (!track) {
      issues.push(`Clip ${clip.id} references missing track ${clip.trackId}`)
      continue
    }
    const expectedTrackType = clip.kind === 'audio' ? 'audio' : clip.kind === 'text' ? 'text' : 'video'
    if (track.type !== expectedTrackType) {
      issues.push(`Clip ${clip.id} (${clip.kind}) is on a ${track.type} track`)
    }
    if (isMediaClip(clip) && clip.sourceIn >= clip.sourceOut) {
      issues.push(`Clip ${clip.id} has an empty source range`)
    }
    if (clipDuration(clip) < MIN_CLIP_DURATION_SECONDS - TIMELINE_EPSILON_SECONDS) {
      issues.push(`Clip ${clip.id} is shorter than the minimum clip duration`)
    }
  }

  for (const track of document.timeline.tracks) {
    if (track.assemblyManaged && track.type === 'text') {
      issues.push(`Assembly-managed track ${track.id} must be video or audio`)
    }
  }

  for (const track of document.timeline.tracks) {
    const clips = sortedTrackClips(document, track.id)
    for (let i = 0; i + 1 < clips.length; i += 1) {
      const left = clips[i]
      const right = clips[i + 1]
      if (!left || !right) continue
      if (clipEnd(left) > right.timelineStart + TIMELINE_EPSILON_SECONDS) {
        issues.push(`Clips ${left.id} and ${right.id} overlap on track ${track.id}`)
      }
    }
  }

  const linkGroups = new Map<string, EditorClip[]>()
  for (const clip of document.timeline.clips) {
    if (clip.linkId === null) continue
    const group = linkGroups.get(clip.linkId) ?? []
    group.push(clip)
    linkGroups.set(clip.linkId, group)
  }
  for (const [linkId, group] of linkGroups) {
    if (group.length < 2) issues.push(`Link group ${linkId} has fewer than two members`)
    if (group.filter((clip) => clip.kind === 'video').length > 1) {
      issues.push(`Link group ${linkId} has more than one video clip`)
    }
    if (group.some((clip) => clip.kind === 'placeholder')) {
      issues.push(`Link group ${linkId} contains a placeholder`)
    }
    if (group.some((clip) => clip.kind === 'text' || clip.kind === 'image')) {
      issues.push(`Link group ${linkId} contains a non-media clip`)
    }
  }

  for (const clip of document.timeline.clips) {
    if (clip.kind === 'text' && clip.slotId !== null) {
      issues.push(`Text clip ${clip.id} must not have a slotId`)
    }
    if (clip.kind === 'video' || clip.kind === 'image') {
      const maskIds = new Set<string>()
      for (const mask of clip.masks ?? []) {
        if (maskIds.has(mask.id)) issues.push(`Clip ${clip.id} has duplicate mask id: ${mask.id}`)
        maskIds.add(mask.id)
        if (mask.type === 'freeform' && mask.closed && mask.points.length < 3) {
          issues.push(`Clip ${clip.id} has a closed freeform mask with fewer than three points`)
        }
      }
    }
  }

  for (const transition of document.timeline.transitions) {
    const left = clipById.get(transition.leftClipId)
    const right = clipById.get(transition.rightClipId)
    if (!left || !right) {
      issues.push(`Transition ${transition.id} references a missing clip`)
      continue
    }
    if (left.trackId !== transition.trackId || right.trackId !== transition.trackId) {
      issues.push(`Transition ${transition.id} clips are not on its track`)
      continue
    }
    if (
      (left.kind !== 'video' && left.kind !== 'image' && left.kind !== 'placeholder') ||
      (right.kind !== 'video' && right.kind !== 'image' && right.kind !== 'placeholder')
    ) {
      issues.push(`Transition ${transition.id} targets audio clips`)
    }
    if (Math.abs(right.timelineStart - clipEnd(left)) >= CUT_ADJACENCY_EPSILON_SECONDS) {
      issues.push(`Transition ${transition.id} clips are not adjacent`)
    }
    if (transition.duration > Math.min(clipDuration(left), clipDuration(right)) + TIMELINE_EPSILON_SECONDS) {
      issues.push(`Transition ${transition.id} is longer than its shorter clip`)
    }
  }

  for (const marker of document.timeline.markers) {
    if (marker.kind !== 'user' && !marker.refId) {
      issues.push(`Marker ${marker.id} (${marker.kind}) is missing its refId`)
    }
  }

  return issues
}

export function assertValidDocument(document: EditorDocument): void {
  const issues = validateDocument(document)
  if (issues.length > 0) {
    throw new Error(`Invalid editor document:\n- ${issues.join('\n- ')}`)
  }
}

/** The audible take behind a muted per-line clip: an UNMUTED, time-overlapping
 *  audio clip sharing the same segmentId on another (unmuted) track. Redub
 *  places converted lines exactly this way and mutes the original — the panel
 *  uses this to point the user at the clip that actually plays, instead of
 *  silently letting them edit an inaudible one. Pure discovery, never an edit. */
export function findAudibleSegmentSibling(
  document: EditorDocument,
  clip: EditorClip
): { clip: AudioClip; track: EditorTrack } | null {
  if (clip.kind !== 'audio') return null
  const segmentId = clip.segmentId ?? null
  if (segmentId === null) return null
  const start = clip.timelineStart
  const end = clipEnd(clip)
  for (const candidate of document.timeline.clips) {
    if (candidate.kind !== 'audio' || candidate.id === clip.id) continue
    if ((candidate.segmentId ?? null) !== segmentId) continue
    if (candidate.muted || candidate.trackId === clip.trackId) continue
    if (clipEnd(candidate) <= start + TIMELINE_EPSILON_SECONDS) continue
    if (candidate.timelineStart >= end - TIMELINE_EPSILON_SECONDS) continue
    const track = findTrack(document, candidate.trackId)
    if (!track || track.muted) continue
    return { clip: candidate, track }
  }
  return null
}
