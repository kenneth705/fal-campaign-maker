import type { AudioDialogueSegment } from '../domain/audio-disassembly'
import type { EditorDocument, TextClip, TextStyle } from './document'
import type { TimelineOp } from './ops'

export interface CaptionSeedResult {
  ops: TimelineOp[]
  /** Captions newly created this pass. */
  created: number
  /** Existing captions retimed/retexted (matched by segmentId). */
  updated: number
  /** Captions whose segment or dialogue clips vanished — removed. */
  removedStale: number
  /** segmentIds present on audio clips but missing from `segments` (reported,
   *  not silently dropped — spec §12). */
  missingSegmentIds: string[]
}

const DEFAULT_CAPTION_STYLE: TextStyle = {
  fontFamily: 'Inter',
  fontSize: 48,
  fontWeight: 'bold',
  italic: false,
  color: '#ffffff',
  align: 'center',
  letterSpacing: 0,
  lineHeight: 1.2,
  background: {
    enabled: false,
    color: '#000000',
    cornerRadius: 4,
    paddingX: 12,
    paddingY: 6
  }
}

interface SegmentSpan {
  start: number
  end: number
}

export function buildCaptionSeedOps({
  document,
  segments,
  mintId
}: {
  document: EditorDocument
  segments: AudioDialogueSegment[]
  /** Injected id mint — the module stays pure/deterministic for tests. */
  mintId: () => string
}): CaptionSeedResult {
  const spans = new Map<string, SegmentSpan>()
  for (const clip of document.timeline.clips) {
    if (clip.kind !== 'audio' || clip.segmentId === null) continue
    const end = clip.timelineStart + (clip.sourceOut - clip.sourceIn) / clip.speed
    const span = spans.get(clip.segmentId)
    if (span) {
      span.start = Math.min(span.start, clip.timelineStart)
      span.end = Math.max(span.end, end)
    } else {
      spans.set(clip.segmentId, { start: clip.timelineStart, end })
    }
  }

  const segmentById = new Map(segments.map((segment) => [segment.id, segment]))
  const existingBySegmentId = new Map<string, TextClip>()
  const staleClipIds: string[] = []
  for (const clip of document.timeline.clips) {
    if (clip.kind !== 'text' || clip.role !== 'caption' || clip.segmentId === null) continue
    if (!spans.has(clip.segmentId)) {
      staleClipIds.push(clip.id)
    } else if (!existingBySegmentId.has(clip.segmentId)) {
      existingBySegmentId.set(clip.segmentId, clip)
    }
  }

  const missingSegmentIds = [...spans.keys()].filter((segmentId) => !segmentById.has(segmentId))
  const seedableSpans = [...spans]
    .filter(([segmentId]) => segmentById.has(segmentId))
    .sort(([aId, a], [bId, b]) => a.start - b.start || aId.localeCompare(bId))
  const removeClipIds = [...staleClipIds]

  // Lane stacking: captions go to the topmost caption lane that is FREE over
  // their span — overlapping cues (diarization crosstalk, stacked videos) and
  // hand-made text clips must never make insertClips throw INSERT_OVERLAP.
  // Lanes are the existing text tracks in track order, then minted extras.
  // Deterministic: a re-run reassigns identical lanes → fixed point.
  const rebuiltIds = new Set(
    seedableSpans
      .map(([segmentId]) => existingBySegmentId.get(segmentId)?.id)
      .filter((id): id is string => id !== undefined)
  )
  const lanes: Array<{ trackId: string; minted: boolean; occupied: SegmentSpan[] }> =
    document.timeline.tracks
      .filter((track) => track.type === 'text')
      .map((track) => ({ trackId: track.id, minted: false, occupied: [] }))
  const laneByTrackId = new Map(lanes.map((lane) => [lane.trackId, lane]))
  for (const clip of document.timeline.clips) {
    if (clip.kind !== 'text' || rebuiltIds.has(clip.id) || removeClipIds.includes(clip.id)) continue
    const lane = laneByTrackId.get(clip.trackId)
    if (lane) lane.occupied.push({ start: clip.timelineStart, end: clip.timelineStart + clip.duration })
  }
  const overlaps = (lane: { occupied: SegmentSpan[] }, span: SegmentSpan): boolean =>
    lane.occupied.some((other) => span.start < other.end && other.start < span.end)
  const assignLane = (span: SegmentSpan): string => {
    let lane = lanes.find((candidate) => !overlaps(candidate, span))
    if (!lane) {
      lane = { trackId: mintId(), minted: true, occupied: [] }
      lanes.push(lane)
    }
    lane.occupied.push(span)
    return lane.trackId
  }

  const insertClips: TextClip[] = []
  let created = 0
  let updated = 0
  for (const [segmentId, span] of seedableSpans) {
    const segment = segmentById.get(segmentId)!
    const existing = existingBySegmentId.get(segmentId)
    const rebuilt: TextClip = {
      kind: 'text',
      id: existing?.id ?? mintId(),
      trackId: assignLane(span),
      timelineStart: span.start,
      linkId: null,
      slotId: null,
      duration: span.end - span.start,
      role: 'caption',
      content: segment.text,
      style: existing?.style ?? DEFAULT_CAPTION_STYLE,
      position: existing?.position ?? { x: 0.5, y: 0.9 },
      segmentId,
      characterId: segment.characterId
    }
    if (!existing) {
      insertClips.push(rebuilt)
      created += 1
    } else if (!captionMatches(existing, rebuilt)) {
      removeClipIds.push(existing.id)
      insertClips.push(rebuilt)
      updated += 1
    }
  }

  const ops: TimelineOp[] = []
  lanes.forEach((lane, laneIndex) => {
    if (!lane.minted) return
    ops.push({
      type: 'addTrack',
      track: {
        id: lane.trackId,
        type: 'text',
        name: laneIndex === 0 ? 'Captions' : `Captions ${laneIndex + 1}`,
        muted: false,
        locked: false,
        assemblyManaged: false
      },
      // Text lanes group at the top: minted lanes follow the existing text
      // tracks, so their position in `lanes` IS their track index.
      index: laneIndex
    })
  })
  if (removeClipIds.length > 0) {
    ops.push({ type: 'removeClips', clipIds: removeClipIds, ripple: false })
  }
  if (insertClips.length > 0) {
    ops.push({ type: 'insertClips', clips: insertClips, overwrite: false })
  }

  return {
    ops,
    created,
    updated,
    removedStale: staleClipIds.length,
    missingSegmentIds
  }
}

function captionMatches(left: TextClip, right: TextClip): boolean {
  return (
    left.trackId === right.trackId &&
    left.timelineStart === right.timelineStart &&
    left.linkId === right.linkId &&
    left.slotId === right.slotId &&
    left.duration === right.duration &&
    left.content === right.content &&
    left.segmentId === right.segmentId &&
    left.characterId === right.characterId
  )
}
