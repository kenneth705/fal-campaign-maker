import { REDUB_DRIFT_TOLERANCE_SECONDS } from '../domain/audio-redub'
import type { AudioClip, EditorDocument, EditorTrack } from './document'
import { applyOp } from './ops'

/**
 * Pure builder for character-redub placement (renderer glue in
 * features/editor/lib/insertRedub.ts): one unmanaged "Redub" audio track, one
 * clip mirroring every dialogue clip of a redubbed segment — same trim window
 * translated into the per-segment redub asset's source space (redub time =
 * stem time − segment start), same linkId/slotId/speed so the family moves as
 * one and assembly bindings never see it. Originals are muted, not removed;
 * a re-run replaces previous REDUB clips only.
 */

export const REDUB_TRACK_NAME = 'Redub'
const MIN_CLIP_SECONDS = 0.05
/**
 * An original counts as covered when the redub spans its whole window within
 * this slack. It must be at least the LARGEST engine drift tolerance plus a
 * hair — a take the conversion step accepted must always be placeable, or a
 * succeeded row could sit unplaceable forever. Clips reaching further outside
 * the segment — user-extended trims — are SKIPPED and reported instead of
 * mirrored: muting them would silence real audio outside the redubbed span,
 * and placing without muting would double-play.
 */
const COVERAGE_EPSILON_SECONDS =
  Math.max(...Object.values(REDUB_DRIFT_TOLERANCE_SECONDS)) + 0.05

export interface RedubPlacementInput {
  redubId: string
  segmentId: string
  /** Segment window in dialogue-stem source seconds. */
  segmentStartSeconds: number
  segmentEndSeconds: number
  /** Active revision of the redubbed audio asset. */
  resultRevisionId: string
  outputDurationSeconds: number
}

export interface RedubPlacementResult {
  doc: EditorDocument
  /** Redub rows that produced at least one clip (to be marked placed). */
  placedRedubIds: string[]
  /** Segments with no dialogue clip on this timeline — stay unplaced. */
  segmentsWithoutClips: string[]
  /** Segments whose clips reach outside the redub span — left untouched. */
  partiallyCovered: string[]
}

export function buildRedubPlacement(
  doc: EditorDocument,
  inputs: RedubPlacementInput[],
  /**
   * Result revisions of ALL known redub assets (any sample, any state). Only
   * clips playing one of these may be replaced on a re-run — a user clip that
   * merely carries the segmentId is never touched (non-destructive invariant).
   */
  redubRevisionIds: ReadonlySet<string>,
  mintId: () => string
): RedubPlacementResult {
  let next = doc

  const existing = next.timeline.tracks.find(
    (track) =>
      track.type === 'audio' && !track.assemblyManaged && track.name === REDUB_TRACK_NAME
  )
  let trackId: string
  if (existing) {
    trackId = existing.id
  } else {
    const track: EditorTrack = {
      id: mintId(),
      type: 'audio',
      name: REDUB_TRACK_NAME,
      muted: false,
      locked: false,
      assemblyManaged: false
    }
    next = applyOp(next, { type: 'addTrack', track })
    trackId = track.id
  }

  // Re-run replacement: clear previous REDUB clips for these segments only —
  // identified by playing a known redub asset, never by segmentId alone.
  const segmentIds = new Set(inputs.map((input) => input.segmentId))
  const staleIds = next.timeline.clips
    .filter(
      (clip) =>
        clip.kind === 'audio' &&
        clip.trackId === trackId &&
        (clip.segmentId ?? null) !== null &&
        segmentIds.has(clip.segmentId as string) &&
        redubRevisionIds.has(clip.source.revisionId)
    )
    .map((clip) => clip.id)
  if (staleIds.length > 0) {
    next = applyOp(next, { type: 'removeClips', clipIds: staleIds, ripple: false })
  }

  const placedRedubIds: string[] = []
  const segmentsWithoutClips: string[] = []
  const partiallyCovered: string[] = []
  const clips: AudioClip[] = []
  const toMute: string[] = []

  for (const input of inputs) {
    const originals = next.timeline.clips.filter(
      (clip): clip is AudioClip =>
        clip.kind === 'audio' &&
        clip.trackId !== trackId &&
        (clip.segmentId ?? null) === input.segmentId
    )
    if (originals.length === 0) {
      segmentsWithoutClips.push(input.segmentId)
      continue
    }
    let placedAny = false
    let skippedPartial = false
    for (const original of originals) {
      // Only mirror originals the redub actually covers (within slack): the
      // pair below both places the converted line AND mutes the original, and
      // doing that to a clip reaching outside the redubbed span would silence
      // real audio. Out-of-window trims are reported, not touched.
      const covered =
        original.sourceIn >= input.segmentStartSeconds - COVERAGE_EPSILON_SECONDS &&
        original.sourceOut <=
          input.segmentStartSeconds + input.outputDurationSeconds + COVERAGE_EPSILON_SECONDS
      if (!covered) {
        skippedPartial = true
        continue
      }
      // Translate the clip's stem-space trim into the redub file's space.
      const stemIn = Math.max(original.sourceIn, input.segmentStartSeconds)
      const stemOut = Math.min(
        original.sourceOut,
        input.segmentStartSeconds + input.outputDurationSeconds
      )
      const sourceIn = stemIn - input.segmentStartSeconds
      const sourceOut = stemOut - input.segmentStartSeconds
      if (sourceOut - sourceIn < MIN_CLIP_SECONDS) continue
      clips.push({
        kind: 'audio',
        id: mintId(),
        trackId,
        timelineStart:
          original.timelineStart + (stemIn - original.sourceIn) / original.speed,
        linkId: original.linkId,
        slotId: original.slotId,
        source: { revisionId: input.resultRevisionId },
        sourceIn,
        sourceOut,
        speed: original.speed,
        volume: original.volume,
        fadeIn: original.fadeIn,
        fadeOut: original.fadeOut,
        muted: false,
        segmentId: input.segmentId
      })
      placedAny = true
      if (!original.muted) toMute.push(original.id)
    }
    if (placedAny) placedRedubIds.push(input.redubId)
    else if (skippedPartial) partiallyCovered.push(input.segmentId)
    else segmentsWithoutClips.push(input.segmentId)
  }

  if (clips.length > 0) {
    next = applyOp(next, { type: 'insertClips', clips, overwrite: false })
  }
  for (const clipId of toMute) {
    next = applyOp(next, { type: 'setClipProps', clipId, muted: true })
  }

  return { doc: next, placedRedubIds, segmentsWithoutClips, partiallyCovered }
}
