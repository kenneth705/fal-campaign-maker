import type { EditorDocument } from './document'
import { clipEnd } from './query'

export interface SnapCandidate {
  time: number
  kind: 'timeline-start' | 'clip-edge' | 'marker' | 'playhead'
  /** Clip or marker id the candidate came from (absent for start/playhead). */
  refId?: string
}

export interface SnapOptions {
  /** Clips being dragged — their own edges must not attract themselves. */
  excludeClipIds?: ReadonlySet<string>
  playhead?: number
}

export function collectSnapCandidates(
  document: EditorDocument,
  options: SnapOptions = {}
): SnapCandidate[] {
  const exclude = options.excludeClipIds
  const candidates: SnapCandidate[] = [{ time: 0, kind: 'timeline-start' }]
  for (const clip of document.timeline.clips) {
    if (exclude?.has(clip.id)) continue
    candidates.push({ time: clip.timelineStart, kind: 'clip-edge', refId: clip.id })
    candidates.push({ time: clipEnd(clip), kind: 'clip-edge', refId: clip.id })
  }
  for (const marker of document.timeline.markers) {
    candidates.push({ time: marker.time, kind: 'marker', refId: marker.id })
  }
  if (options.playhead !== undefined) {
    candidates.push({ time: options.playhead, kind: 'playhead' })
  }
  return candidates.sort((a, b) => a.time - b.time)
}

export interface SnapResult {
  time: number
  snapped: SnapCandidate | null
}

/**
 * Snap a target time to the nearest candidate within the threshold (seconds —
 * gesture code derives it from zoom as pixels / pxPerSecond). Ties prefer the
 * earlier candidate for determinism.
 */
export function resolveSnap(
  target: number,
  candidates: readonly SnapCandidate[],
  thresholdSeconds: number
): SnapResult {
  let best: SnapCandidate | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const distance = Math.abs(candidate.time - target)
    if (distance <= thresholdSeconds && distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return best ? { time: best.time, snapped: best } : { time: target, snapped: null }
}
