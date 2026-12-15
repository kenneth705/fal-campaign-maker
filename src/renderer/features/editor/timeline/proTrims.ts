import {
  CUT_ADJACENCY_EPSILON_SECONDS,
  MIN_CLIP_DURATION_SECONDS,
  isMediaClip,
  type EditorClip,
  type EditorDocument
} from '@shared/editor/document'
import { linkPartnerIds } from '@shared/editor/links'
import { MIN_TRANSITION_DURATION_SECONDS, type TimelineOp } from '@shared/editor/ops'
import { clipDuration, clipEnd } from '@shared/editor/query'

/**
 * Pro-trim planning (RF-EDIT W11): pure math for the slip and roll gestures.
 * The gesture layer feeds these into transient/transientMany; everything here
 * is side-effect free so the clamp behavior is unit-testable.
 */

/** Clips a slip on `clipId` drags along: the clip + linked partners, media only.
 *  Empty when the grabbed clip itself has no source window to slip. */
export function slipTargetIds(clips: EditorClip[], clipId: string): string[] {
  const clip = clips.find((candidate) => candidate.id === clipId)
  if (!clip || !isMediaClip(clip)) return []
  const partnerIds = new Set(linkPartnerIds(clips, clipId))
  return [
    clipId,
    ...clips.filter((c) => partnerIds.has(c.id) && isMediaClip(c)).map((c) => c.id)
  ]
}

export interface RollCut {
  leftClipId: string
  rightClipId: string
}

export interface RollPlan {
  /** Timeline time of the grabbed cut at gesture start. */
  cutTime: number
  /** The grabbed cut plus any linked-partner cuts that share it. */
  cuts: RollCut[]
  /** Pre-clamped δ window: every cut's neighbors stay valid inside it. */
  min: number
  max: number
}

function adjacent(left: EditorClip, right: EditorClip): boolean {
  return (
    left.trackId === right.trackId &&
    Math.abs(right.timelineStart - clipEnd(left)) < CUT_ADJACENCY_EPSILON_SECONDS
  )
}

/** The δ range one (left,right) pair allows: left end and right start both move by δ. */
function cutDeltaRange(
  document: EditorDocument,
  left: EditorClip,
  right: EditorClip,
  sourceDurations: ReadonlyMap<string, number>
): [number, number] {
  // A transitioned cut keeps both clips long enough that normalizeTransitions
  // adjusts the chip instead of silently dropping it.
  const hasTransition = document.timeline.transitions.some(
    (transition) =>
      transition.leftClipId === left.id && transition.rightClipId === right.id
  )
  const minDuration = hasTransition
    ? MIN_TRANSITION_DURATION_SECONDS
    : MIN_CLIP_DURATION_SECONDS

  let min = -(clipDuration(left) - minDuration)
  let max = clipDuration(right) - minDuration
  if (isMediaClip(left)) {
    const sourceDuration = sourceDurations.get(left.source.revisionId)
    if (sourceDuration !== undefined) {
      max = Math.min(max, (sourceDuration - left.sourceOut) / left.speed)
    }
  }
  if (isMediaClip(right)) {
    min = Math.max(min, -right.sourceIn / right.speed)
  }
  return [min, max]
}

/**
 * Resolve the roll gesture at a clip edge: the cut with the abutting neighbor
 * on the same track, expanded to linked-partner cuts that sit at the same
 * time, with the δ window pre-clamped across every participating clip.
 * Null when the grabbed edge has no abutting neighbor (nothing to roll).
 */
export function resolveRollPlan(
  document: EditorDocument,
  clip: EditorClip,
  edge: 'start' | 'end',
  sourceDurations: ReadonlyMap<string, number>
): RollPlan | null {
  const clips = document.timeline.clips
  const siblings = clips
    .filter((candidate) => candidate.trackId === clip.trackId)
    .sort((a, b) => a.timelineStart - b.timelineStart)
  const index = siblings.findIndex((candidate) => candidate.id === clip.id)
  if (index < 0) return null
  const left = edge === 'end' ? clip : siblings[index - 1]
  const right = edge === 'end' ? siblings[index + 1] : clip
  if (!left || !right || !adjacent(left, right)) return null

  const cuts: RollCut[] = [{ leftClipId: left.id, rightClipId: right.id }]

  // Linked partners that form the SAME cut on another track roll together
  // (the A/V pair case). The partner cut must sit at the grabbed cut TIME too —
  // a pair desynchronized by an Alt-trim has its own cut somewhere else and
  // must not move with this one.
  const cutTime = clipEnd(left)
  const leftPartners = new Set(linkPartnerIds(clips, left.id))
  const rightPartners = new Set(linkPartnerIds(clips, right.id))
  for (const partnerLeft of clips.filter((c) => leftPartners.has(c.id))) {
    if (Math.abs(clipEnd(partnerLeft) - cutTime) >= CUT_ADJACENCY_EPSILON_SECONDS) continue
    const partnerRight = clips.find(
      (c) => rightPartners.has(c.id) && adjacent(partnerLeft, c)
    )
    if (partnerRight) {
      cuts.push({ leftClipId: partnerLeft.id, rightClipId: partnerRight.id })
    }
  }

  let min = Number.NEGATIVE_INFINITY
  let max = Number.POSITIVE_INFINITY
  const clipById = new Map(clips.map((c) => [c.id, c]))
  for (const cut of cuts) {
    const cutLeft = clipById.get(cut.leftClipId)
    const cutRight = clipById.get(cut.rightClipId)
    if (!cutLeft || !cutRight) continue
    const [cutMin, cutMax] = cutDeltaRange(document, cutLeft, cutRight, sourceDurations)
    min = Math.max(min, cutMin)
    max = Math.min(max, cutMax)
  }
  if (min > max) {
    min = 0
    max = 0
  }
  return { cutTime, cuts, min, max }
}

/**
 * The roll plan nearest the pointer: an explicitly grabbed edge handle is
 * authoritative; otherwise BOTH of the clip's edges are candidates and the
 * closest one that actually has an abutting neighbor wins — so the whole clip
 * body works as the roll hit area even at a timeline's first/last clip.
 */
export function resolveRollPlanNearPointer(
  document: EditorDocument,
  clip: EditorClip,
  pointerTime: number,
  grabbedEdge: 'start' | 'end' | undefined,
  sourceDurations: ReadonlyMap<string, number>
): RollPlan | null {
  if (grabbedEdge) return resolveRollPlan(document, clip, grabbedEdge, sourceDurations)
  const plans = (['start', 'end'] as const)
    .map((edge) => resolveRollPlan(document, clip, edge, sourceDurations))
    .filter((plan): plan is RollPlan => plan !== null)
  if (plans.length === 0) return null
  plans.sort((a, b) => Math.abs(a.cutTime - pointerTime) - Math.abs(b.cutTime - pointerTime))
  return plans[0] ?? null
}

/** Lower a rolled δ into the atomic rollCuts op (ONE finalize — a transition
 *  on the cut never sees a transient gap, so it survives the roll). */
export function rollOp(cuts: RollCut[], delta: number): TimelineOp {
  return { type: 'rollCuts', cuts, delta }
}
