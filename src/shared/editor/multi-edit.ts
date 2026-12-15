import {
  CUT_ADJACENCY_EPSILON_SECONDS,
  type AudioClip,
  type EditorDocument,
  type TransitionType
} from './document'
import { applyOp } from './ops'
import { clipEnd, sortedTrackClips } from './query'

/** Pure helpers behind the multi-select properties panel: summarize the shared
 *  audio state of a selection and derive/apply batch transitions. UI-free so
 *  the mixed-state math and cut derivation are unit-testable. */

export interface AudioMixSummary {
  volumeMin: number
  volumeMax: number
  /** 'mixed' drives the checkbox indeterminate state. */
  muted: 'all' | 'none' | 'mixed'
}

export function audioMixSummary(clips: readonly AudioClip[]): AudioMixSummary | null {
  if (clips.length === 0) return null
  let volumeMin = Infinity
  let volumeMax = -Infinity
  let mutedCount = 0
  for (const clip of clips) {
    volumeMin = Math.min(volumeMin, clip.volume)
    volumeMax = Math.max(volumeMax, clip.volume)
    if (clip.muted) mutedCount += 1
  }
  return {
    volumeMin,
    volumeMax,
    muted: mutedCount === 0 ? 'none' : mutedCount === clips.length ? 'all' : 'mixed'
  }
}

export interface SelectedCut {
  trackId: string
  leftClipId: string
  rightClipId: string
}

/** Cuts BETWEEN adjacent selected clips: consecutive same-track video|image
 *  pairs (the transition endpoint rule — placeholders excluded like the
 *  single-clip section) that touch within the cut epsilon and are BOTH in the
 *  selection. Deterministic order: track order, then time. */
export function selectedAdjacentCuts(
  document: EditorDocument,
  selectedIds: ReadonlySet<string>
): SelectedCut[] {
  const cuts: SelectedCut[] = []
  for (const track of document.timeline.tracks) {
    if (track.type !== 'video') continue
    const clips = sortedTrackClips(document, track.id)
    for (let index = 0; index < clips.length - 1; index += 1) {
      const left = clips[index]
      const right = clips[index + 1]
      if (left === undefined || right === undefined) continue
      if (left.kind !== 'video' && left.kind !== 'image') continue
      if (right.kind !== 'video' && right.kind !== 'image') continue
      if (!selectedIds.has(left.id) || !selectedIds.has(right.id)) continue
      if (Math.abs(right.timelineStart - clipEnd(left)) >= CUT_ADJACENCY_EPSILON_SECONDS) continue
      cuts.push({ trackId: track.id, leftClipId: left.id, rightClipId: right.id })
    }
  }
  return cuts
}

/** The prefill for the batch transition controls: the cuts' shared transition,
 *  or null when any cut lacks one or types/durations disagree. Durations count —
 *  per-cut clamping commonly leaves same-type cuts with different durations, and
 *  prefilling one of them would make Apply silently rewrite the others. */
export function uniformTransition(
  transitions: ReadonlyArray<{ type: TransitionType; duration: number } | null>
): { type: TransitionType; duration: number } | null {
  const first = transitions[0] ?? null
  if (first === null) return null
  for (const candidate of transitions) {
    if (
      candidate === null ||
      candidate.type !== first.type ||
      Math.abs(candidate.duration - first.duration) > 1e-6
    ) {
      return null
    }
  }
  return first
}

export interface BatchTransitionResult {
  document: EditorDocument
  applied: number
  /** Cuts the op refused (e.g. transition too short for a clip) — reported, never silent. */
  skipped: number
}

/** Apply (or remove, transition=null) the SAME transition on every cut. Each
 *  cut applies independently — one refusal skips that cut and keeps the rest,
 *  since nothing couples cuts the way linked A/V pairs couple speed. The
 *  caller lands the returned document as ONE undo entry. */
export function applyTransitionToCuts(
  document: EditorDocument,
  cuts: readonly SelectedCut[],
  transition: { type: TransitionType; duration: number } | null
): BatchTransitionResult {
  let current = document
  let applied = 0
  let skipped = 0
  for (const cut of cuts) {
    try {
      current = applyOp(current, {
        type: 'setTransition',
        trackId: cut.trackId,
        leftClipId: cut.leftClipId,
        rightClipId: cut.rightClipId,
        transition
      })
      applied += 1
    } catch {
      skipped += 1
    }
  }
  return { document: current, applied, skipped }
}
