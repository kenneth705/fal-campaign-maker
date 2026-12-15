import type { EditorClip, EditorDocument, EditorTrack } from '@shared/editor/document'
import { clipDuration, clipEnd } from '@shared/editor/query'
import {
  collectSnapCandidates,
  resolveSnap,
  type SnapCandidate
} from '@shared/editor/snap'
import { trackTypeForClipKind, type ClipTrackType } from './trackLayout'

/**
 * Group move resolution (RF-EDIT W5) — the pure math behind multi-clip drags.
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/timeline/group-move/*,
 * pinned cf5e79e9 — adapted to our flat track model (no main-track clamp
 * special case) and our link semantics: selection expands through linkIds so
 * an A/V pair always travels together (their groups were selection-only).
 * See THIRD_PARTY_NOTICES.md.
 *
 * All functions are PURE. The interaction controller feeds results into ONE
 * moveClips op (plus addTrack ops for new-track drops) per gesture commit.
 */

export interface GroupMember {
  clipId: string
  trackId: string
  kind: EditorClip['kind']
  trackType: ClipTrackType
  duration: number
  /** timelineStart − anchor.timelineStart (constant during the drag). */
  timeOffset: number
  /** Display row of the source track. */
  rowIndex: number
}

export interface MoveGroup {
  anchor: GroupMember
  members: GroupMember[]
}

export interface PlannedTrackCreation {
  id: string
  type: ClipTrackType
  name: string
  /** Document index for addTrack, valid when creations apply IN ORDER. */
  index: number
}

export interface GroupMoveResult {
  moves: Array<{ clipId: string; trackId: string; timelineStart: number }>
  createTracks: PlannedTrackCreation[]
}

export type GroupMoveTarget =
  | { kind: 'existingTrack'; anchorTargetTrackId: string }
  | { kind: 'newTracks'; anchorInsertIndex: number; newTrackIds: string[] }

/**
 * Build the drag group: anchor + selection, expanded through linkIds, deduped.
 * Locked-track clips are excluded (design: locked exclusion); a locked anchor
 * kills the drag.
 */
export function buildMoveGroup({
  document,
  anchorClipId,
  selectedClipIds
}: {
  document: EditorDocument
  anchorClipId: string
  selectedClipIds: readonly string[]
}): MoveGroup | null {
  const clipById = new Map(document.timeline.clips.map((clip) => [clip.id, clip]))
  const lockedTracks = new Set(
    document.timeline.tracks.filter((track) => track.locked).map((track) => track.id)
  )
  const anchorClip = clipById.get(anchorClipId)
  if (!anchorClip || lockedTracks.has(anchorClip.trackId)) return null

  // Selection expands through link groups so A/V pairs travel together.
  const wantedLinkIds = new Set<string>()
  const memberIds = new Set<string>()
  for (const clipId of [anchorClipId, ...selectedClipIds]) {
    const clip = clipById.get(clipId)
    if (!clip) continue
    memberIds.add(clip.id)
    if (clip.linkId !== null) wantedLinkIds.add(clip.linkId)
  }
  for (const clip of document.timeline.clips) {
    if (clip.linkId !== null && wantedLinkIds.has(clip.linkId)) memberIds.add(clip.id)
  }

  const rowIndexByTrackId = new Map(
    document.timeline.tracks.map((track, index) => [track.id, index])
  )
  const members: GroupMember[] = []
  for (const clip of document.timeline.clips) {
    if (!memberIds.has(clip.id)) continue
    if (lockedTracks.has(clip.trackId)) continue
    members.push({
      clipId: clip.id,
      trackId: clip.trackId,
      kind: clip.kind,
      trackType: trackTypeForClipKind(clip.kind),
      duration: clipDuration(clip),
      timeOffset: clip.timelineStart - anchorClip.timelineStart,
      rowIndex: rowIndexByTrackId.get(clip.trackId) ?? -1
    })
  }
  const anchor = members.find((member) => member.clipId === anchorClipId)
  if (!anchor) return null
  return { anchor, members }
}

/** Anchor time floor: no member may land before 0. */
export function clampGroupAnchorStart(group: MoveGroup, anchorStart: number): number {
  return clampAnchorStart(group, anchorStart)
}

function clampAnchorStart(group: MoveGroup, anchorStart: number): number {
  const minimum = group.members.reduce(
    (min, member) => (member.timeOffset < 0 ? Math.max(min, -member.timeOffset) : min),
    0
  )
  return Math.max(anchorStart, minimum)
}

export function resolveGroupMove({
  document,
  group,
  anchorStart,
  target
}: {
  document: EditorDocument
  group: MoveGroup
  anchorStart: number
  target: GroupMoveTarget
}): GroupMoveResult | null {
  if (target.kind === 'newTracks') {
    return resolveNewTrackMove({ document, group, anchorStart, target })
  }
  return resolveExistingTrackMove({
    document,
    group,
    anchorStart,
    anchorTargetTrackId: target.anchorTargetTrackId
  })
}

function resolveExistingTrackMove({
  document,
  group,
  anchorStart,
  anchorTargetTrackId
}: {
  document: EditorDocument
  group: MoveGroup
  anchorStart: number
  anchorTargetTrackId: string
}): GroupMoveResult | null {
  const tracks = document.timeline.tracks
  const anchorTargetIndex = tracks.findIndex((track) => track.id === anchorTargetTrackId)
  if (anchorTargetIndex < 0) return null

  const targetTrackIdByClipId = mapMembersToRows({ document, group, anchorTargetIndex })
  if (!targetTrackIdByClipId) return null

  const clampedAnchorStart = clampAnchorStart(group, anchorStart)
  const moves = group.members.map((member) => ({
    clipId: member.clipId,
    trackId: targetTrackIdByClipId.get(member.clipId) ?? member.trackId,
    timelineStart: clampedAnchorStart + member.timeOffset
  }))

  if (!movesFit({ document, group, moves })) return null
  return { moves, createTracks: [] }
}

/**
 * Keep the group's relative row order: the anchor lands on the target row;
 * members above/below walk outward to the nearest compatible, unlocked,
 * unused row. Any member without a home kills the move (caller keeps the
 * ghost at its last valid position).
 *
 * Exported for gestures that keep OUR overwrite-carve drop semantics: they
 * take just the row mapping and let the reducer's carve handle overlaps,
 * instead of resolveGroupMove's OpenCut-style overlap rejection.
 */
export function resolveGroupTrackMapping({
  document,
  group,
  anchorTargetTrackId
}: {
  document: EditorDocument
  group: MoveGroup
  anchorTargetTrackId: string
}): Map<string, string> | null {
  const anchorTargetIndex = document.timeline.tracks.findIndex(
    (track) => track.id === anchorTargetTrackId
  )
  if (anchorTargetIndex < 0) return null
  return mapMembersToRows({ document, group, anchorTargetIndex })
}

function mapMembersToRows({
  document,
  group,
  anchorTargetIndex
}: {
  document: EditorDocument
  group: MoveGroup
  anchorTargetIndex: number
}): Map<string, string> | null {
  const tracks = document.timeline.tracks
  const sorted = [...group.members].sort((a, b) => a.rowIndex - b.rowIndex)
  const anchorPosition = sorted.findIndex((member) => member.clipId === group.anchor.clipId)
  if (anchorPosition < 0) return null

  const anchorTrack = tracks[anchorTargetIndex]
  if (!anchorTrack || anchorTrack.locked || anchorTrack.type !== group.anchor.trackType) {
    return null
  }

  const byClipId = new Map<string, string>()
  const used = new Set<string>([anchorTrack.id])
  byClipId.set(group.anchor.clipId, anchorTrack.id)

  const findRow = (start: number, step: -1 | 1, trackType: ClipTrackType): number => {
    for (let index = start; index >= 0 && index < tracks.length; index += step) {
      const track = tracks[index]!
      if (track.type === trackType && !track.locked && !used.has(track.id)) return index
    }
    return -1
  }

  let upperBoundary = anchorTargetIndex
  for (let position = anchorPosition - 1; position >= 0; position -= 1) {
    const member = sorted[position]!
    const row = findRow(upperBoundary - 1, -1, member.trackType)
    if (row < 0) return null
    byClipId.set(member.clipId, tracks[row]!.id)
    used.add(tracks[row]!.id)
    upperBoundary = row
  }
  let lowerBoundary = anchorTargetIndex
  for (let position = anchorPosition + 1; position < sorted.length; position += 1) {
    const member = sorted[position]!
    const row = findRow(lowerBoundary + 1, 1, member.trackType)
    if (row < 0) return null
    byClipId.set(member.clipId, tracks[row]!.id)
    used.add(tracks[row]!.id)
    lowerBoundary = row
  }
  return byClipId
}

function resolveNewTrackMove({
  document,
  group,
  anchorStart,
  target
}: {
  document: EditorDocument
  group: MoveGroup
  anchorStart: number
  target: Extract<GroupMoveTarget, { kind: 'newTracks' }>
}): GroupMoveResult | null {
  const sorted = [...group.members].sort((a, b) => a.rowIndex - b.rowIndex)
  const anchorPosition = sorted.findIndex((member) => member.clipId === group.anchor.clipId)
  if (anchorPosition < 0 || target.newTrackIds.length < sorted.length) return null

  // A new-track drop creates a same-type block; a mixed group (an A/V pair)
  // has no coherent block shape — the caller falls back to existing tracks.
  const trackType = sorted[0]!.trackType
  if (sorted.some((member) => member.trackType !== trackType)) return null

  const tracks = document.timeline.tracks
  const blockStart = Math.min(
    Math.max(target.anchorInsertIndex - anchorPosition, 0),
    tracks.length
  )
  const clampedAnchorStart = clampAnchorStart(group, anchorStart)

  const typeLabel = trackType === 'video' ? 'V' : trackType === 'audio' ? 'A' : 'T'
  const createTracks: PlannedTrackCreation[] = sorted.map((member, index) => ({
    id: target.newTrackIds[index]!,
    type: member.trackType,
    name: `${typeLabel}+`,
    index: blockStart + index
  }))
  const moves = sorted.map((member, index) => ({
    clipId: member.clipId,
    trackId: target.newTrackIds[index]!,
    timelineStart: clampedAnchorStart + member.timeOffset
  }))
  // Fresh tracks are empty; only intra-move overlap can invalidate.
  if (hasIntraMoveOverlap(group, moves)) return null
  return { moves, createTracks }
}

function movesFit({
  document,
  group,
  moves
}: {
  document: EditorDocument
  group: MoveGroup
  moves: GroupMoveResult['moves']
}): boolean {
  if (hasIntraMoveOverlap(group, moves)) return false
  const movingIds = new Set(group.members.map((member) => member.clipId))
  const durationByClipId = new Map(group.members.map((member) => [member.clipId, member.duration]))
  const stationaryByTrack = new Map<string, EditorClip[]>()
  for (const clip of document.timeline.clips) {
    if (movingIds.has(clip.id)) continue
    const list = stationaryByTrack.get(clip.trackId) ?? []
    list.push(clip)
    stationaryByTrack.set(clip.trackId, list)
  }
  return moves.every((move) => {
    const duration = durationByClipId.get(move.clipId) ?? 0
    const end = move.timelineStart + duration
    const stationary = stationaryByTrack.get(move.trackId) ?? []
    return !stationary.some(
      (clip) => move.timelineStart < clipEnd(clip) && end > clip.timelineStart
    )
  })
}

function hasIntraMoveOverlap(group: MoveGroup, moves: GroupMoveResult['moves']): boolean {
  const durationByClipId = new Map(group.members.map((member) => [member.clipId, member.duration]))
  const byTrack = new Map<string, Array<{ start: number; end: number }>>()
  for (const move of moves) {
    const list = byTrack.get(move.trackId) ?? []
    list.push({
      start: move.timelineStart,
      end: move.timelineStart + (durationByClipId.get(move.clipId) ?? 0)
    })
    byTrack.set(move.trackId, list)
  }
  for (const spans of byTrack.values()) {
    const sorted = spans.sort((a, b) => a.start - b.start)
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i - 1]!.end > sorted[i]!.start) return true
    }
  }
  return false
}

/**
 * Snap the whole group by its best edge: every member's start AND end edge
 * competes against the document's snap candidates; the closest hit adjusts
 * the anchor so that edge lands exactly.
 */
export function snapGroupEdges({
  document,
  group,
  anchorStart,
  thresholdSeconds,
  playhead
}: {
  document: EditorDocument
  group: MoveGroup
  anchorStart: number
  thresholdSeconds: number
  playhead?: number
}): { snappedAnchorStart: number; snapped: SnapCandidate | null } {
  const candidates = collectSnapCandidates(document, {
    excludeClipIds: new Set(group.members.map((member) => member.clipId)),
    playhead
  })
  let best: SnapCandidate | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  let snappedAnchorStart = anchorStart

  for (const member of group.members) {
    const memberStart = anchorStart + member.timeOffset
    const startSnap = resolveSnap(memberStart, candidates, thresholdSeconds)
    if (startSnap.snapped && Math.abs(startSnap.time - memberStart) < bestDistance) {
      bestDistance = Math.abs(startSnap.time - memberStart)
      snappedAnchorStart = startSnap.time - member.timeOffset
      best = startSnap.snapped
    }
    const memberEnd = memberStart + member.duration
    const endSnap = resolveSnap(memberEnd, candidates, thresholdSeconds)
    if (endSnap.snapped && Math.abs(endSnap.time - memberEnd) < bestDistance) {
      bestDistance = Math.abs(endSnap.time - memberEnd)
      snappedAnchorStart = endSnap.time - member.duration - member.timeOffset
      best = endSnap.snapped
    }
  }
  return { snappedAnchorStart, snapped: best }
}

/** Track shape for the addTrack ops a new-track drop needs. */
export function plannedTrackToEditorTrack(planned: PlannedTrackCreation): EditorTrack {
  return {
    id: planned.id,
    type: planned.type,
    name: planned.name,
    muted: false,
    locked: false,
    assemblyManaged: false
  }
}
