import {
  CUT_ADJACENCY_EPSILON_SECONDS,
  MIN_CLIP_DURATION_SECONDS,
  hasExplicitDuration,
  isMediaClip,
  isVisualClip,
  type ColorCorrection,
  type CutTransition,
  type EditorClip,
  type EditorDocument,
  type EditorMarker,
  type EditorTrack,
  type Mask,
  type MediaClip,
  type TextStyle,
  type TransitionType
} from './document'
import { normalizeLinks } from './links'
import { TIMELINE_EPSILON_SECONDS, clipDuration, clipEnd } from './query'

/** Transitions shorter than this are dropped by the normalize pass. */
export const MIN_TRANSITION_DURATION_SECONDS = 0.05

export type TimelineOp =
  | { type: 'insertClips'; clips: EditorClip[]; overwrite: boolean }
  | { type: 'removeClips'; clipIds: string[]; ripple: boolean }
  | {
      type: 'moveClips'
      moves: Array<{ clipId: string; trackId: string; timelineStart: number }>
      overwrite: boolean
    }
  | { type: 'trimClip'; clipId: string; edge: 'start' | 'end'; delta: number; ripple: boolean }
  | { type: 'trimClips'; clipIds: string[]; edge: 'start' | 'end'; delta: number; ripple: boolean }
  | { type: 'slipClips'; clipIds: string[]; delta: number }
  | { type: 'rollCuts'; cuts: Array<{ leftClipId: string; rightClipId: string }>; delta: number }
  | { type: 'splitClips'; time: number; clipIds: string[] }
  | { type: 'closeGap'; trackId: string; start: number; end: number }
  | { type: 'insertGap'; time: number; duration: number }
  | { type: 'detachClips'; clipIds: string[] }
  | {
      type: 'setClipProps'
      clipId: string
      volume?: number
      muted?: boolean
      fadeIn?: number
      fadeOut?: number
      speed?: number
      videoFadeIn?: number
      videoFadeOut?: number
      pitchPreserve?: boolean
      opacity?: number
      flipH?: boolean
      flipV?: boolean
    }
  | {
      type: 'setTextProps'
      clipId: string
      content?: string
      role?: 'title' | 'caption'
      style?: Partial<TextStyle>
      position?: { x: number; y: number }
    }
  | { type: 'setColorCorrection'; clipId: string; colorCorrection: ColorCorrection | null }
  | { type: 'setClipMasks'; clipId: string; masks: Mask[] }
  | { type: 'setClipSource'; clipId: string; revisionId: string; sourceIn: number; sourceOut: number }
  | {
      type: 'setTransition'
      trackId: string
      leftClipId: string
      rightClipId: string
      transition: { type: TransitionType; duration: number } | null
    }
  | { type: 'addTrack'; track: EditorTrack; index?: number }
  | { type: 'moveTrack'; trackId: string; toIndex: number }
  | { type: 'removeTrack'; trackId: string }
  | { type: 'setTrackProps'; trackId: string; muted?: boolean; locked?: boolean; name?: string }
  | { type: 'setAssemblyMarkers'; markers: EditorMarker[] }
  | { type: 'addMarker'; marker: EditorMarker }
  | { type: 'updateMarker'; markerId: string; time?: number; name?: string }
  | { type: 'removeMarker'; markerId: string }

export interface OpContext {
  /** Probed source durations by revisionId — the trim clamp upper bound when known. */
  sourceDurations?: Map<string, number>
  /** Id mint for clips created by splits/overwrite carving. Defaults to crypto.randomUUID. */
  newId?: () => string
}

export class EditorOpError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'EditorOpError'
    this.code = code
  }
}

function mintId(context: OpContext): string {
  return context.newId ? context.newId() : globalThis.crypto.randomUUID()
}

function requireClipIn(clips: EditorClip[], clipId: string): EditorClip {
  const clip = clips.find((candidate) => candidate.id === clipId)
  if (!clip) throw new EditorOpError('CLIP_NOT_FOUND', `Clip not found: ${clipId}`)
  return clip
}

function trackClipsSorted(clips: EditorClip[], trackId: string): EditorClip[] {
  return clips
    .filter((clip) => clip.trackId === trackId)
    .sort((a, b) => a.timelineStart - b.timelineStart || a.id.localeCompare(b.id))
}

/** Trim a clip so it ends at `end` (timeline seconds). Returns null when degenerate. */
function trimmedToEndAt(clip: EditorClip, end: number): EditorClip | null {
  const duration = end - clip.timelineStart
  if (duration < MIN_CLIP_DURATION_SECONDS) return null
  if (hasExplicitDuration(clip)) return { ...clip, duration }
  return { ...clip, sourceOut: clip.sourceIn + duration * clip.speed }
}

/** Trim a clip so it starts at `start` (timeline seconds). Returns null when degenerate. */
function trimmedToStartAt(clip: EditorClip, start: number): EditorClip | null {
  const cut = start - clip.timelineStart
  const duration = clipDuration(clip) - cut
  if (duration < MIN_CLIP_DURATION_SECONDS) return null
  if (hasExplicitDuration(clip)) return { ...clip, timelineStart: start, duration }
  return { ...clip, timelineStart: start, sourceIn: clip.sourceIn + cut * clip.speed }
}

/**
 * Overwrite semantics: carve every non-authoritative clip on the placed clips' tracks
 * out of the placed intervals. A clip spanning an entire placed interval is split; the
 * right fragment is a new clip (fresh id, link broken — normalize handles the partner).
 */
function carveOverwrite(
  clips: EditorClip[],
  placed: EditorClip[],
  context: OpContext,
  /** OUT: original clip id → right-fragment id for end-transition retargeting. */
  endRemap: Map<string, string>
): EditorClip[] {
  const placedIds = new Set(placed.map((clip) => clip.id))
  let result = clips
  for (const placedClip of placed) {
    const start = placedClip.timelineStart
    const end = clipEnd(placedClip)
    const next: EditorClip[] = []
    for (const clip of result) {
      if (placedIds.has(clip.id) || clip.trackId !== placedClip.trackId) {
        next.push(clip)
        continue
      }
      const clipStart = clip.timelineStart
      const clipStop = clipEnd(clip)
      const overlaps =
        clipStart < end - TIMELINE_EPSILON_SECONDS && clipStop > start + TIMELINE_EPSILON_SECONDS
      if (!overlaps) {
        next.push(clip)
        continue
      }
      const leftRemainder = clipStart < start - TIMELINE_EPSILON_SECONDS
      const rightRemainder = clipStop > end + TIMELINE_EPSILON_SECONDS
      if (leftRemainder) {
        const left = trimmedToEndAt(clip, start)
        if (left) next.push(left)
      }
      if (rightRemainder) {
        const right = trimmedToStartAt(clip, end)
        if (right) {
          if (leftRemainder) {
            // A split remainder is a new clip; it leaves its link group (v1 rule).
            const fragmentId = mintId(context)
            next.push({ ...right, id: fragmentId, linkId: null })
            // The original's END (and any transition hanging on it) now lives
            // on the fragment.
            endRemap.set(clip.id, fragmentId)
          } else {
            next.push(right)
          }
        }
      }
    }
    result = next
  }
  return result
}

function retargetCarvedTransitions(
  transitions: CutTransition[],
  endRemap: Map<string, string>
): CutTransition[] {
  if (endRemap.size === 0) return transitions
  return transitions.map((transition) => {
    let replacement = transition.leftClipId
    const visited = new Set<string>()
    while (!visited.has(replacement)) {
      visited.add(replacement)
      const next = endRemap.get(replacement)
      if (!next) break
      replacement = next
    }
    return replacement === transition.leftClipId
      ? transition
      : { ...transition, leftClipId: replacement }
  })
}

function assertNoOverlap(clips: EditorClip[], trackIds: Iterable<string>, code: string): void {
  for (const trackId of trackIds) {
    const sorted = trackClipsSorted(clips, trackId)
    for (let i = 0; i + 1 < sorted.length; i += 1) {
      const left = sorted[i]
      const right = sorted[i + 1]
      if (!left || !right) continue
      if (clipEnd(left) > right.timelineStart + TIMELINE_EPSILON_SECONDS) {
        throw new EditorOpError(
          code,
          `Clips ${left.id} and ${right.id} would overlap on track ${trackId}`
        )
      }
    }
  }
}

/** Shift clips starting at/after `fromTime` on unlocked tracks. Throws on resulting overlap. */
function shiftDownstream(
  document: EditorDocument,
  clips: EditorClip[],
  fromTime: number,
  delta: number,
  excludeClipIds: Set<string>
): EditorClip[] {
  if (Math.abs(delta) < TIMELINE_EPSILON_SECONDS) return clips
  const lockedTracks = new Set(
    document.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
  )
  const shifted = clips.map((clip) => {
    if (excludeClipIds.has(clip.id)) return clip
    if (lockedTracks.has(clip.trackId)) return clip
    if (clip.timelineStart < fromTime - TIMELINE_EPSILON_SECONDS) return clip
    const timelineStart = clip.timelineStart + delta
    if (timelineStart < -TIMELINE_EPSILON_SECONDS) {
      throw new EditorOpError('RIPPLE_UNDERFLOW', `Ripple would move clip ${clip.id} before 0`)
    }
    return { ...clip, timelineStart: Math.max(0, timelineStart) }
  })
  if (delta < 0) {
    assertNoOverlap(
      shifted,
      new Set(shifted.map((clip) => clip.trackId)),
      'RIPPLE_OVERLAP'
    )
  }
  return shifted
}

/** Drop transitions whose cut no longer exists; clamp durations to the shorter clip. */
function normalizeTransitions(
  transitions: CutTransition[],
  clips: EditorClip[]
): CutTransition[] {
  const clipById = new Map(clips.map((clip) => [clip.id, clip]))
  const result: CutTransition[] = []
  for (const transition of transitions) {
    const left = clipById.get(transition.leftClipId)
    const right = clipById.get(transition.rightClipId)
    if (!left || !right) continue
    if (left.trackId !== transition.trackId || right.trackId !== transition.trackId) continue
    if (left.kind === 'audio' || left.kind === 'text' || right.kind === 'audio' || right.kind === 'text') continue
    if (Math.abs(right.timelineStart - clipEnd(left)) >= CUT_ADJACENCY_EPSILON_SECONDS) continue
    const maxDuration = Math.min(clipDuration(left), clipDuration(right))
    const duration = Math.min(transition.duration, maxDuration)
    if (duration < MIN_TRANSITION_DURATION_SECONDS) continue
    result.push(duration === transition.duration ? transition : { ...transition, duration })
  }
  return result
}

function withTimeline(
  document: EditorDocument,
  patch: Partial<EditorDocument['timeline']>
): EditorDocument {
  return { ...document, timeline: { ...document.timeline, ...patch } }
}

function finalize(document: EditorDocument, clips: EditorClip[]): EditorDocument {
  const normalizedClips = normalizeLinks(clips)
  return withTimeline(document, {
    clips: normalizedClips,
    transitions: normalizeTransitions(document.timeline.transitions, normalizedClips)
  })
}

function mergedIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1] + TIMELINE_EPSILON_SECONDS) {
      last[1] = Math.max(last[1], end)
    } else {
      merged.push([start, end])
    }
  }
  return merged
}

function applyInsertClips(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'insertClips' }>,
  context: OpContext
): EditorDocument {
  if (op.clips.length === 0) return document
  const trackById = new Map(document.timeline.tracks.map((track) => [track.id, track]))
  const existingIds = new Set(document.timeline.clips.map((clip) => clip.id))
  for (const clip of op.clips) {
    if (existingIds.has(clip.id)) {
      throw new EditorOpError('DUPLICATE_CLIP_ID', `Clip id already exists: ${clip.id}`)
    }
    const track = trackById.get(clip.trackId)
    if (!track) throw new EditorOpError('TRACK_NOT_FOUND', `Track not found: ${clip.trackId}`)
    if (track.locked) throw new EditorOpError('TRACK_LOCKED', `Track is locked: ${track.id}`)
    const expected = clip.kind === 'audio' ? 'audio' : clip.kind === 'text' ? 'text' : 'video'
    if (track.type !== expected) {
      throw new EditorOpError(
        'CLIP_TRACK_MISMATCH',
        `A ${clip.kind} clip cannot be placed on ${track.type} track ${track.id}`
      )
    }
  }
  let clips = [...document.timeline.clips, ...op.clips]
  const endRemap = new Map<string, string>()
  if (op.overwrite) {
    clips = carveOverwrite(clips, op.clips, context, endRemap)
  }
  assertNoOverlap(clips, new Set(op.clips.map((clip) => clip.trackId)), 'INSERT_OVERLAP')
  return finalize(
    withTimeline(document, {
      transitions: retargetCarvedTransitions(document.timeline.transitions, endRemap)
    }),
    clips
  )
}

function applyRemoveClips(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'removeClips' }>
): EditorDocument {
  const removeIds = new Set(op.clipIds)
  const removed = document.timeline.clips.filter((clip) => removeIds.has(clip.id))
  if (removed.length !== removeIds.size) {
    const found = new Set(removed.map((clip) => clip.id))
    const missing = op.clipIds.find((clipId) => !found.has(clipId))
    throw new EditorOpError('CLIP_NOT_FOUND', `Clip not found: ${missing}`)
  }
  let clips = document.timeline.clips.filter((clip) => !removeIds.has(clip.id))
  if (op.ripple) {
    const gaps = mergedIntervals(removed.map((clip) => [clip.timelineStart, clipEnd(clip)]))
    // Right to left so earlier shifts don't disturb later gap boundaries.
    for (const [start, end] of gaps.reverse()) {
      clips = shiftDownstream(document, clips, end, start - end, new Set())
    }
  }
  return finalize(document, clips)
}

function applyMoveClips(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'moveClips' }>,
  context: OpContext
): EditorDocument {
  if (op.moves.length === 0) return document
  const trackById = new Map(document.timeline.tracks.map((track) => [track.id, track]))
  const moveByClipId = new Map(op.moves.map((move) => [move.clipId, move]))
  if (moveByClipId.size !== op.moves.length) {
    throw new EditorOpError('DUPLICATE_MOVE', 'A clip appears twice in one move op')
  }
  const moved: EditorClip[] = []
  const clips = document.timeline.clips.map((clip) => {
    const move = moveByClipId.get(clip.id)
    if (!move) return clip
    const track = trackById.get(move.trackId)
    if (!track) throw new EditorOpError('TRACK_NOT_FOUND', `Track not found: ${move.trackId}`)
    if (track.locked) throw new EditorOpError('TRACK_LOCKED', `Track is locked: ${track.id}`)
    const expected = clip.kind === 'audio' ? 'audio' : clip.kind === 'text' ? 'text' : 'video'
    if (track.type !== expected) {
      throw new EditorOpError(
        'CLIP_TRACK_MISMATCH',
        `A ${clip.kind} clip cannot move to ${track.type} track ${track.id}`
      )
    }
    if (move.timelineStart < 0) {
      throw new EditorOpError('NEGATIVE_TIME', `Clip ${clip.id} cannot start before 0`)
    }
    const next = { ...clip, trackId: move.trackId, timelineStart: move.timelineStart }
    moved.push(next)
    return next
  })
  for (const move of op.moves) {
    if (!moved.some((clip) => clip.id === move.clipId)) {
      throw new EditorOpError('CLIP_NOT_FOUND', `Clip not found: ${move.clipId}`)
    }
  }
  const affectedTracks = new Set<string>()
  for (const clip of moved) affectedTracks.add(clip.trackId)
  for (const move of op.moves) {
    const before = requireClipIn(document.timeline.clips, move.clipId)
    affectedTracks.add(before.trackId)
  }
  const endRemap = new Map<string, string>()
  const carved = op.overwrite ? carveOverwrite(clips, moved, context, endRemap) : clips
  assertNoOverlap(carved, affectedTracks, 'MOVE_OVERLAP')
  return finalize(
    withTimeline(document, {
      transitions: retargetCarvedTransitions(document.timeline.transitions, endRemap)
    }),
    carved
  )
}

/** The [min, max] delta this one clip allows for the requested trim. */
function trimClampRange(
  document: EditorDocument,
  clip: EditorClip,
  edge: 'start' | 'end',
  ripple: boolean,
  context: OpContext
): [number, number] {
  const duration = clipDuration(clip)
  const siblings = trackClipsSorted(document.timeline.clips, clip.trackId)
  const index = siblings.findIndex((candidate) => candidate.id === clip.id)
  const previous = index > 0 ? siblings[index - 1] : null
  const next = index >= 0 && index + 1 < siblings.length ? siblings[index + 1] : null
  const sourceDuration = isMediaClip(clip)
    ? context.sourceDurations?.get(clip.source.revisionId)
    : undefined
  if (edge === 'start') {
    // Ripple media trims keep timelineStart fixed, so only available source head
    // limits extension. Explicit-duration clips have no source head; retain their
    // conceptual timeline-zero bound instead of allowing unbounded duration growth.
    let min = ripple && isMediaClip(clip) ? -clip.sourceIn / clip.speed : -clip.timelineStart
    if (!ripple && isMediaClip(clip)) min = Math.max(min, -clip.sourceIn / clip.speed)
    if (!ripple && previous) min = Math.max(min, clipEnd(previous) - clip.timelineStart)
    return [min, duration - MIN_CLIP_DURATION_SECONDS]
  }
  const min = -(duration - MIN_CLIP_DURATION_SECONDS)
  let max = Number.POSITIVE_INFINITY
  if (isMediaClip(clip) && sourceDuration !== undefined) {
    max = (sourceDuration - clip.sourceOut) / clip.speed
  }
  if (!ripple && next) max = Math.min(max, next.timelineStart - clipEnd(clip))
  return [min, Math.max(min, max)]
}

function trimmedByDelta(
  clip: EditorClip,
  edge: 'start' | 'end',
  applied: number,
  ripple: boolean
): EditorClip {
  const duration = clipDuration(clip)
  if (edge === 'start') {
    if (hasExplicitDuration(clip)) {
      return ripple
        ? { ...clip, duration: duration - applied }
        : { ...clip, timelineStart: clip.timelineStart + applied, duration: duration - applied }
    }
    return ripple
      ? { ...clip, sourceIn: clip.sourceIn + applied * clip.speed }
      : {
          ...clip,
          timelineStart: clip.timelineStart + applied,
          sourceIn: clip.sourceIn + applied * clip.speed
        }
  }
  return hasExplicitDuration(clip)
    ? { ...clip, duration: duration + applied }
    : { ...clip, sourceOut: clip.sourceOut + applied * clip.speed }
}

/** Group trim: one edge, one delta, clamped so EVERY member stays valid (this
 *  is what keeps a linked A/V pair's edges aligned while trimming). */
function applyTrimClips(
  document: EditorDocument,
  op: { clipIds: string[]; edge: 'start' | 'end'; delta: number; ripple: boolean },
  context: OpContext
): EditorDocument {
  const targets = op.clipIds.map((clipId) => requireClipIn(document.timeline.clips, clipId))
  if (targets.length === 0) return document
  const lockedTracks = new Set(
    document.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
  )
  for (const clip of targets) {
    if (lockedTracks.has(clip.trackId)) {
      throw new EditorOpError('TRACK_LOCKED', `Track is locked: ${clip.trackId}`)
    }
  }
  let min = Number.NEGATIVE_INFINITY
  let max = Number.POSITIVE_INFINITY
  for (const clip of targets) {
    const [clipMin, clipMax] = trimClampRange(document, clip, op.edge, op.ripple, context)
    min = Math.max(min, clipMin)
    max = Math.min(max, clipMax)
  }
  if (min > max) return document
  const applied = Math.min(Math.max(op.delta, min), max)
  if (Math.abs(applied) < TIMELINE_EPSILON_SECONDS) return document

  const targetIds = new Set(op.clipIds)
  const referenceEnd = Math.max(...targets.map((clip) => clipEnd(clip)))
  let clips = document.timeline.clips.map((candidate) =>
    targetIds.has(candidate.id) ? trimmedByDelta(candidate, op.edge, applied, op.ripple) : candidate
  )
  if (op.ripple) {
    // Ripple keeps the cut glued: downstream shifts by the clips' length change.
    const lengthDelta = op.edge === 'start' ? -applied : applied
    clips = shiftDownstream(document, clips, referenceEnd, lengthDelta, targetIds)
  }
  assertNoOverlap(clips, new Set(targets.map((clip) => clip.trackId)), 'TRIM_OVERLAP')
  return finalize(document, clips)
}

/**
 * Slip: shift the source window (sourceIn/sourceOut) of media clips without
 * moving their timeline placement. delta is TIMELINE seconds (converted per
 * clip through speed) and is clamped jointly so EVERY member stays inside its
 * media — that keeps a linked A/V pair's source windows moving in lockstep.
 */
function applySlipClips(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'slipClips' }>,
  context: OpContext
): EditorDocument {
  const targets = op.clipIds.map((clipId) => requireClipIn(document.timeline.clips, clipId))
  if (targets.length === 0) return document
  const lockedTracks = new Set(
    document.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
  )
  for (const clip of targets) {
    if (lockedTracks.has(clip.trackId)) {
      throw new EditorOpError('TRACK_LOCKED', `Track is locked: ${clip.trackId}`)
    }
    if (!isMediaClip(clip)) {
      throw new EditorOpError('NOT_SLIPPABLE', `Clip has no source window to slip: ${clip.id}`)
    }
  }
  let min = Number.NEGATIVE_INFINITY
  let max = Number.POSITIVE_INFINITY
  for (const clip of targets as MediaClip[]) {
    min = Math.max(min, -clip.sourceIn / clip.speed)
    const sourceDuration = context.sourceDurations?.get(clip.source.revisionId)
    if (sourceDuration !== undefined) {
      max = Math.min(max, (sourceDuration - clip.sourceOut) / clip.speed)
    }
  }
  if (min > max) return document
  const applied = Math.min(Math.max(op.delta, min), max)
  if (Math.abs(applied) < TIMELINE_EPSILON_SECONDS) return document
  const targetIds = new Set(op.clipIds)
  const clips = document.timeline.clips.map((clip) =>
    targetIds.has(clip.id) && isMediaClip(clip)
      ? {
          ...clip,
          sourceIn: clip.sourceIn + applied * clip.speed,
          sourceOut: clip.sourceOut + applied * clip.speed
        }
      : clip
  )
  return finalize(document, clips)
}

/**
 * Roll: move one or more cut points by delta — every cut's left clip extends/
 * shrinks at its end and its right clip mirrors at its start, applied together
 * with a SINGLE finalize so a transition on the cut never sees the transient
 * gap two sequenced trims would open (it would be pruned by adjacency).
 * delta is clamped jointly so every participating clip stays valid.
 */
function applyRollCuts(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'rollCuts' }>,
  context: OpContext
): EditorDocument {
  if (op.cuts.length === 0) return document
  const lockedTracks = new Set(
    document.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
  )
  const pairs = op.cuts.map((cut) => {
    const left = requireClipIn(document.timeline.clips, cut.leftClipId)
    const right = requireClipIn(document.timeline.clips, cut.rightClipId)
    if (left.trackId !== right.trackId) {
      throw new EditorOpError('ROLL_TRACK_MISMATCH', 'Roll cut clips must share a track')
    }
    if (lockedTracks.has(left.trackId)) {
      throw new EditorOpError('TRACK_LOCKED', `Track is locked: ${left.trackId}`)
    }
    if (right.timelineStart - clipEnd(left) >= CUT_ADJACENCY_EPSILON_SECONDS) {
      throw new EditorOpError('NOT_A_CUT', 'Roll clips are not adjacent')
    }
    return { left, right }
  })
  let min = Number.NEGATIVE_INFINITY
  let max = Number.POSITIVE_INFINITY
  for (const { left, right } of pairs) {
    min = Math.max(min, -(clipDuration(left) - MIN_CLIP_DURATION_SECONDS))
    max = Math.min(max, clipDuration(right) - MIN_CLIP_DURATION_SECONDS)
    if (isMediaClip(left)) {
      const sourceDuration = context.sourceDurations?.get(left.source.revisionId)
      if (sourceDuration !== undefined) {
        max = Math.min(max, (sourceDuration - left.sourceOut) / left.speed)
      }
    }
    if (isMediaClip(right)) {
      min = Math.max(min, -right.sourceIn / right.speed)
    }
  }
  if (min > max) return document
  const applied = Math.min(Math.max(op.delta, min), max)
  if (Math.abs(applied) < TIMELINE_EPSILON_SECONDS) return document
  const leftIds = new Set(op.cuts.map((cut) => cut.leftClipId))
  const rightIds = new Set(op.cuts.map((cut) => cut.rightClipId))
  for (const cut of op.cuts) {
    if (leftIds.has(cut.rightClipId) || rightIds.has(cut.leftClipId)) {
      throw new EditorOpError('ROLL_SHARED_CLIP', 'A clip cannot be on both sides of rolled cuts')
    }
  }
  const clips = document.timeline.clips.map((clip) => {
    if (leftIds.has(clip.id)) return trimmedByDelta(clip, 'end', applied, false)
    if (rightIds.has(clip.id)) return trimmedByDelta(clip, 'start', applied, false)
    return clip
  })
  assertNoOverlap(clips, new Set(pairs.map(({ left }) => left.trackId)), 'ROLL_OVERLAP')
  return finalize(document, clips)
}

function applySplitClips(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'splitClips' }>,
  context: OpContext
): EditorDocument {
  const targets = op.clipIds.map((clipId) => requireClipIn(document.timeline.clips, clipId))
  const lockedTracks = new Set(
    document.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
  )
  const splittable = targets.filter(
    (clip) =>
      !lockedTracks.has(clip.trackId) &&
      op.time >= clip.timelineStart + MIN_CLIP_DURATION_SECONDS &&
      op.time <= clipEnd(clip) - MIN_CLIP_DURATION_SECONDS
  )
  if (splittable.length === 0) return document

  // Right halves of a linked set share ONE fresh linkId per original group.
  const freshLinkIds = new Map<string, string>()
  const rightHalves: EditorClip[] = []
  const clips = document.timeline.clips.map((clip) => {
    if (!splittable.some((candidate) => candidate.id === clip.id)) return clip
    const cut = op.time - clip.timelineStart
    let rightLinkId: string | null = null
    if (clip.linkId !== null) {
      rightLinkId = freshLinkIds.get(clip.linkId) ?? mintId(context)
      freshLinkIds.set(clip.linkId, rightLinkId)
    }
    if (hasExplicitDuration(clip)) {
      rightHalves.push({
        ...clip,
        id: mintId(context),
        linkId: rightLinkId,
        timelineStart: op.time,
        duration: clip.duration - cut
      })
      return { ...clip, duration: cut }
    }
    const sourceCut = clip.sourceIn + cut * clip.speed
    if (clip.kind === 'video') {
      rightHalves.push({
        ...clip,
        id: mintId(context),
        linkId: rightLinkId,
        timelineStart: op.time,
        sourceIn: sourceCut,
        videoFadeIn: 0
      })
      return { ...clip, sourceOut: sourceCut, videoFadeOut: 0 }
    }
    rightHalves.push({
      ...clip,
      id: mintId(context),
      linkId: rightLinkId,
      timelineStart: op.time,
      sourceIn: sourceCut,
      fadeIn: 0
    })
    return { ...clip, sourceOut: sourceCut, fadeOut: 0 }
  })

  // A transition hanging on a split clip's END now belongs to its right half.
  const rightIdByOriginal = new Map<string, string>()
  splittable.forEach((clip) => {
    const half = rightHalves.find(
      (candidate) => candidate.trackId === clip.trackId && candidate.timelineStart === op.time
    )
    if (half) rightIdByOriginal.set(clip.id, half.id)
  })
  const transitions = document.timeline.transitions.map((transition) => {
    const replacement = rightIdByOriginal.get(transition.leftClipId)
    return replacement ? { ...transition, leftClipId: replacement } : transition
  })

  return finalize(withTimeline(document, { transitions }), [...clips, ...rightHalves])
}

/** Ripple-close an empty gap: everything at/after the gap's end (all unlocked
 *  tracks — story order stays in sync) shifts left by the gap length. */
function applyCloseGap(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'closeGap' }>
): EditorDocument {
  if (op.end <= op.start + TIMELINE_EPSILON_SECONDS) return document
  const blocking = document.timeline.clips.find(
    (clip) =>
      clip.trackId === op.trackId &&
      clip.timelineStart < op.end - TIMELINE_EPSILON_SECONDS &&
      clipEnd(clip) > op.start + TIMELINE_EPSILON_SECONDS
  )
  if (blocking) {
    throw new EditorOpError('GAP_NOT_EMPTY', `The gap now contains clip ${blocking.id}`)
  }
  const clips = shiftDownstream(
    document,
    document.timeline.clips,
    op.end,
    -(op.end - op.start),
    new Set()
  )
  return finalize(document, clips)
}

function applyInsertGap(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'insertGap' }>
): EditorDocument {
  if (!Number.isFinite(op.duration) || op.duration <= 0) {
    throw new EditorOpError('INVALID_GAP', 'Gap duration must be > 0')
  }
  if (!Number.isFinite(op.time) || op.time < 0) {
    throw new EditorOpError('NEGATIVE_TIME', 'Gap time cannot be before 0')
  }
  const clips = shiftDownstream(
    document,
    document.timeline.clips,
    op.time,
    op.duration,
    new Set()
  )
  return finalize(document, clips)
}

function applyDetachClips(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'detachClips' }>
): EditorDocument {
  const linkIds = new Set<string>()
  for (const clipId of op.clipIds) {
    const clip = requireClipIn(document.timeline.clips, clipId)
    if (clip.linkId !== null) linkIds.add(clip.linkId)
  }
  if (linkIds.size === 0) return document
  const clips = document.timeline.clips.map((clip) =>
    clip.linkId !== null && linkIds.has(clip.linkId) ? { ...clip, linkId: null } : clip
  )
  return finalize(document, clips)
}

function applySetClipProps(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setClipProps' }>
): EditorDocument {
  const clip = requireClipIn(document.timeline.clips, op.clipId)
  let updated: EditorClip = clip
  if (op.speed !== undefined) {
    if (!isMediaClip(clip)) {
      throw new EditorOpError('NOT_MEDIA', `Cannot set speed on a ${clip.kind} clip`)
    }
    if (!(op.speed > 0)) throw new EditorOpError('INVALID_SPEED', 'Speed must be > 0')
    updated = { ...updated, speed: op.speed } as EditorClip
  }
  if (op.volume !== undefined || op.muted !== undefined || op.fadeIn !== undefined || op.fadeOut !== undefined) {
    if (updated.kind !== 'audio') {
      throw new EditorOpError('NOT_AUDIO', `Audio properties only exist on audio clips (${clip.id})`)
    }
    if (op.volume !== undefined && (op.volume < 0 || op.volume > 1)) {
      throw new EditorOpError('INVALID_VOLUME', 'Volume is unit scale 0..1')
    }
    updated = {
      ...updated,
      volume: op.volume ?? updated.volume,
      muted: op.muted ?? updated.muted,
      fadeIn: op.fadeIn ?? updated.fadeIn,
      fadeOut: op.fadeOut ?? updated.fadeOut
    }
  }
  if (op.pitchPreserve !== undefined) {
    if (updated.kind !== 'audio') {
      throw new EditorOpError('NOT_AUDIO', `Audio properties only exist on audio clips (${clip.id})`)
    }
    updated = { ...updated, pitchPreserve: op.pitchPreserve }
  }
  if (op.opacity !== undefined || op.flipH !== undefined || op.flipV !== undefined) {
    if (!isVisualClip(updated)) {
      throw new EditorOpError('NOT_VISUAL', `Visual properties only exist on visual clips (${clip.id})`)
    }
    if (op.opacity !== undefined && (!Number.isFinite(op.opacity) || op.opacity < 0 || op.opacity > 1)) {
      throw new EditorOpError('INVALID_OPACITY', 'Opacity is unit scale 0..1')
    }
    updated = {
      ...updated,
      opacity: op.opacity ?? updated.opacity,
      flipH: op.flipH ?? updated.flipH,
      flipV: op.flipV ?? updated.flipV
    }
  }
  if (op.videoFadeIn !== undefined || op.videoFadeOut !== undefined) {
    if (updated.kind !== 'video') {
      throw new EditorOpError('NOT_VIDEO', `Video fades only exist on video clips (${clip.id})`)
    }
    updated = {
      ...updated,
      videoFadeIn: op.videoFadeIn ?? updated.videoFadeIn,
      videoFadeOut: op.videoFadeOut ?? updated.videoFadeOut
    }
  }
  const clips = document.timeline.clips.map((candidate) =>
    candidate.id === clip.id ? updated : candidate
  )
  assertNoOverlap(clips, new Set([clip.trackId]), 'SPEED_OVERLAP')
  return finalize(document, clips)
}

function applySetTextProps(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setTextProps' }>
): EditorDocument {
  const clip = requireClipIn(document.timeline.clips, op.clipId)
  if (clip.kind !== 'text') {
    throw new EditorOpError('NOT_TEXT', `Text properties only exist on text clips (${clip.id})`)
  }
  if (op.style?.fontSize !== undefined && !(op.style.fontSize > 0)) {
    throw new EditorOpError('INVALID_TEXT_STYLE', 'Text fontSize must be > 0')
  }
  if (
    op.position !== undefined &&
    (!Number.isFinite(op.position.x) ||
      !Number.isFinite(op.position.y) ||
      op.position.x < 0 ||
      op.position.x > 1 ||
      op.position.y < 0 ||
      op.position.y > 1)
  ) {
    throw new EditorOpError('INVALID_POSITION', 'Text position is unit scale 0..1')
  }
  const updated = {
    ...clip,
    content: op.content ?? clip.content,
    role: op.role ?? clip.role,
    style: op.style ? { ...clip.style, ...op.style } : clip.style,
    position: op.position ?? clip.position
  }
  return withTimeline(document, {
    clips: document.timeline.clips.map((candidate) => candidate.id === clip.id ? updated : candidate)
  })
}

function applySetColorCorrection(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setColorCorrection' }>
): EditorDocument {
  const clip = requireClipIn(document.timeline.clips, op.clipId)
  if (!isVisualClip(clip)) {
    throw new EditorOpError('NOT_VISUAL', `Color correction only exists on visual clips (${clip.id})`)
  }
  if (op.colorCorrection !== null && Object.values(op.colorCorrection).some((value) => !Number.isFinite(value))) {
    throw new EditorOpError('INVALID_COLOR_CORRECTION', 'Color correction values must be finite')
  }
  return withTimeline(document, {
    clips: document.timeline.clips.map((candidate) =>
      candidate.id === clip.id ? { ...clip, colorCorrection: op.colorCorrection } : candidate
    )
  })
}

function applySetClipMasks(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setClipMasks' }>
): EditorDocument {
  const clip = requireClipIn(document.timeline.clips, op.clipId)
  if (!isVisualClip(clip)) {
    throw new EditorOpError('NOT_MASKABLE', `Masks only exist on visual clips (${clip.id})`)
  }
  const ids = new Set<string>()
  for (const mask of op.masks) {
    if (ids.has(mask.id)) throw new EditorOpError('DUPLICATE_MASK_ID', `Duplicate mask id: ${mask.id}`)
    ids.add(mask.id)
    if (mask.type === 'freeform' && mask.closed && mask.points.length < 3) {
      throw new EditorOpError('INVALID_MASK_PATH', `Closed freeform mask ${mask.id} needs at least three points`)
    }
  }
  return withTimeline(document, {
    clips: document.timeline.clips.map((candidate) =>
      candidate.id === clip.id ? { ...clip, masks: op.masks } : candidate
    )
  })
}

function applySetClipSource(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setClipSource' }>
): EditorDocument {
  const clip = requireClipIn(document.timeline.clips, op.clipId)
  if (!isMediaClip(clip)) {
    throw new EditorOpError('NOT_MEDIA', `Cannot set source on a ${clip.kind} clip`)
  }
  if (op.sourceIn < 0 || op.sourceOut <= op.sourceIn) {
    throw new EditorOpError('INVALID_SOURCE_RANGE', 'sourceIn must be >= 0 and < sourceOut')
  }
  const updated = {
    ...clip,
    source: { revisionId: op.revisionId },
    sourceIn: op.sourceIn,
    sourceOut: op.sourceOut
  }
  const clips = document.timeline.clips.map((candidate) =>
    candidate.id === clip.id ? updated : candidate
  )
  assertNoOverlap(clips, new Set([clip.trackId]), 'SOURCE_OVERLAP')
  return finalize(document, clips)
}

function applySetTransition(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setTransition' }>,
  context: OpContext
): EditorDocument {
  const remaining = document.timeline.transitions.filter(
    (transition) =>
      !(transition.leftClipId === op.leftClipId && transition.rightClipId === op.rightClipId)
  )
  if (op.transition === null) {
    return withTimeline(document, { transitions: remaining })
  }
  const left = requireClipIn(document.timeline.clips, op.leftClipId)
  const right = requireClipIn(document.timeline.clips, op.rightClipId)
  if (left.trackId !== op.trackId || right.trackId !== op.trackId) {
    throw new EditorOpError('TRANSITION_TRACK_MISMATCH', 'Transition clips are not on its track')
  }
  if (left.kind === 'audio' || left.kind === 'text' || right.kind === 'audio' || right.kind === 'text') {
    throw new EditorOpError('TRANSITION_ON_AUDIO', 'Cut transitions apply to video clips (use audio fades)')
  }
  if (Math.abs(right.timelineStart - clipEnd(left)) >= CUT_ADJACENCY_EPSILON_SECONDS) {
    throw new EditorOpError('NOT_ADJACENT', 'Transition clips are not adjacent')
  }
  const maxDuration = Math.min(clipDuration(left), clipDuration(right))
  const duration = Math.min(op.transition.duration, maxDuration)
  if (duration < MIN_TRANSITION_DURATION_SECONDS) {
    throw new EditorOpError('TRANSITION_TOO_SHORT', 'Transition duration is too short')
  }
  const existing = document.timeline.transitions.find(
    (transition) =>
      transition.leftClipId === op.leftClipId && transition.rightClipId === op.rightClipId
  )
  const transition: CutTransition = {
    id: existing?.id ?? mintId(context),
    trackId: op.trackId,
    leftClipId: op.leftClipId,
    rightClipId: op.rightClipId,
    type: op.transition.type,
    duration
  }
  return withTimeline(document, { transitions: [...remaining, transition] })
}

function applyAddTrack(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'addTrack' }>
): EditorDocument {
  if (document.timeline.tracks.some((track) => track.id === op.track.id)) {
    throw new EditorOpError('DUPLICATE_TRACK_ID', `Track id already exists: ${op.track.id}`)
  }
  if (op.track.assemblyManaged) {
    throw new EditorOpError('MANAGED_TRACK', 'Assembly-managed tracks are created by assembly only')
  }
  const tracks = [...document.timeline.tracks]
  let index = op.index
  if (index === undefined) {
    // Video tracks stack above earlier ones; audio tracks append at the end.
    if (op.track.type === 'text') {
      index = 0
    } else if (op.track.type === 'video') {
      const lastVideo = tracks.map((track) => track.type).lastIndexOf('video')
      index = lastVideo === -1 ? 0 : lastVideo + 1
    } else {
      index = tracks.length
    }
  }
  tracks.splice(Math.min(Math.max(index, 0), tracks.length), 0, op.track)
  return withTimeline(document, { tracks })
}

function applyMoveTrack(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'moveTrack' }>
): EditorDocument {
  const track = document.timeline.tracks.find((candidate) => candidate.id === op.trackId)
  if (!track) throw new EditorOpError('TRACK_NOT_FOUND', `Track not found: ${op.trackId}`)
  if (!Number.isFinite(op.toIndex)) {
    throw new EditorOpError('INVALID_TRACK_INDEX', 'Track index must be finite')
  }
  const tracks = [...document.timeline.tracks]
  const currentIndex = tracks.findIndex((candidate) => candidate.id === op.trackId)
  tracks.splice(currentIndex, 1)
  const toIndex = Math.min(Math.max(op.toIndex, 0), tracks.length)
  tracks.splice(toIndex, 0, track)
  return withTimeline(document, { tracks })
}

function applyRemoveTrack(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'removeTrack' }>
): EditorDocument {
  const track = document.timeline.tracks.find((candidate) => candidate.id === op.trackId)
  if (!track) throw new EditorOpError('TRACK_NOT_FOUND', `Track not found: ${op.trackId}`)
  if (track.assemblyManaged) {
    throw new EditorOpError('MANAGED_TRACK', 'Assembly-managed tracks cannot be removed')
  }
  if (document.timeline.clips.some((clip) => clip.trackId === op.trackId)) {
    throw new EditorOpError('TRACK_NOT_EMPTY', `Track ${op.trackId} still has clips`)
  }
  if (
    track.type !== 'text' &&
    document.timeline.tracks.filter((candidate) => candidate.type === track.type).length === 1
  ) {
    throw new EditorOpError('LAST_TRACK', `Cannot remove the last ${track.type} track`)
  }
  return withTimeline(document, {
    tracks: document.timeline.tracks.filter((candidate) => candidate.id !== op.trackId)
  })
}

function applySetTrackProps(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setTrackProps' }>
): EditorDocument {
  const track = document.timeline.tracks.find((candidate) => candidate.id === op.trackId)
  if (!track) throw new EditorOpError('TRACK_NOT_FOUND', `Track not found: ${op.trackId}`)
  const tracks = document.timeline.tracks.map((candidate) =>
    candidate.id === op.trackId
      ? {
          ...candidate,
          muted: op.muted ?? candidate.muted,
          locked: op.locked ?? candidate.locked,
          name: op.name ?? candidate.name
        }
      : candidate
  )
  return withTimeline(document, { tracks })
}

function applySetAssemblyMarkers(
  document: EditorDocument,
  op: Extract<TimelineOp, { type: 'setAssemblyMarkers' }>
): EditorDocument {
  if (op.markers.some((marker) => marker.kind === 'user')) {
    throw new EditorOpError('NOT_ASSEMBLY_MARKER', 'setAssemblyMarkers only writes act/scene markers')
  }
  const userMarkers = document.timeline.markers.filter((marker) => marker.kind === 'user')
  return withTimeline(document, { markers: [...op.markers, ...userMarkers] })
}

function applyMarkerOp(document: EditorDocument, op: TimelineOp): EditorDocument {
  if (op.type === 'addMarker') {
    if (op.marker.kind !== 'user') {
      throw new EditorOpError('NOT_USER_MARKER', 'Only user markers are added directly')
    }
    if (document.timeline.markers.some((marker) => marker.id === op.marker.id)) {
      throw new EditorOpError('DUPLICATE_MARKER_ID', `Marker id already exists: ${op.marker.id}`)
    }
    return withTimeline(document, { markers: [...document.timeline.markers, op.marker] })
  }
  if (op.type === 'updateMarker') {
    const marker = document.timeline.markers.find((candidate) => candidate.id === op.markerId)
    if (!marker) throw new EditorOpError('MARKER_NOT_FOUND', `Marker not found: ${op.markerId}`)
    if (marker.kind !== 'user') {
      throw new EditorOpError('NOT_USER_MARKER', 'Act/scene markers are assembly-owned')
    }
    return withTimeline(document, {
      markers: document.timeline.markers.map((candidate) =>
        candidate.id === op.markerId
          ? { ...candidate, time: op.time ?? candidate.time, name: op.name ?? candidate.name }
          : candidate
      )
    })
  }
  if (op.type === 'removeMarker') {
    const marker = document.timeline.markers.find((candidate) => candidate.id === op.markerId)
    if (!marker) throw new EditorOpError('MARKER_NOT_FOUND', `Marker not found: ${op.markerId}`)
    if (marker.kind !== 'user') {
      throw new EditorOpError('NOT_USER_MARKER', 'Act/scene markers are assembly-owned')
    }
    return withTimeline(document, {
      markers: document.timeline.markers.filter((candidate) => candidate.id !== op.markerId)
    })
  }
  throw new EditorOpError('UNKNOWN_OP', `Unknown marker op`)
}

/**
 * Apply one timeline op, returning a new document (structural sharing for untouched
 * objects). Throws EditorOpError on invalid input; never mutates the input document.
 */
export function applyOp(
  document: EditorDocument,
  op: TimelineOp,
  context: OpContext = {}
): EditorDocument {
  switch (op.type) {
    case 'insertClips':
      return applyInsertClips(document, op, context)
    case 'removeClips':
      return applyRemoveClips(document, op)
    case 'moveClips':
      return applyMoveClips(document, op, context)
    case 'trimClip':
      return applyTrimClips(document, { ...op, clipIds: [op.clipId] }, context)
    case 'trimClips':
      return applyTrimClips(document, op, context)
    case 'slipClips':
      return applySlipClips(document, op, context)
    case 'rollCuts':
      return applyRollCuts(document, op, context)
    case 'splitClips':
      return applySplitClips(document, op, context)
    case 'closeGap':
      return applyCloseGap(document, op)
    case 'insertGap':
      return applyInsertGap(document, op)
    case 'detachClips':
      return applyDetachClips(document, op)
    case 'setClipProps':
      return applySetClipProps(document, op)
    case 'setTextProps':
      return applySetTextProps(document, op)
    case 'setColorCorrection':
      return applySetColorCorrection(document, op)
    case 'setClipMasks':
      return applySetClipMasks(document, op)
    case 'setClipSource':
      return applySetClipSource(document, op)
    case 'setTransition':
      return applySetTransition(document, op, context)
    case 'addTrack':
      return applyAddTrack(document, op)
    case 'moveTrack':
      return applyMoveTrack(document, op)
    case 'removeTrack':
      return applyRemoveTrack(document, op)
    case 'setTrackProps':
      return applySetTrackProps(document, op)
    case 'setAssemblyMarkers':
      return applySetAssemblyMarkers(document, op)
    case 'addMarker':
    case 'updateMarker':
    case 'removeMarker':
      return applyMarkerOp(document, op)
  }
}
