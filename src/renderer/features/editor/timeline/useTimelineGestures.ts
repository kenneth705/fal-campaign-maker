import { useCallback, useRef, useState } from 'react'
import type { EditorClip } from '@shared/editor/document'
import { applyOp } from '@shared/editor/ops'
import { clipDuration } from '@shared/editor/query'
import { collectSnapCandidates, resolveSnap } from '@shared/editor/snap'
import { linkPartnerIds } from '@shared/editor/links'
import type { TransportEngine } from '../playback/transport'
import { useEditorStore } from '../store/context'
import {
  buildMoveGroup,
  clampGroupAnchorStart,
  plannedTrackToEditorTrack,
  resolveGroupMove,
  resolveGroupTrackMapping,
  snapGroupEdges,
  type MoveGroup
} from './groupMove'
import { resolveRollPlanNearPointer, rollOp, slipTargetIds, type RollPlan } from './proTrims'
import { TRACK_HEIGHT_PX } from './TrackHeaderColumn'
import type { ZoomApi } from './useZoom'

const EDGE_SNAP_PX = 8
const TIMELINE_HEADER_PX = 20 + 24 // marker lane + ruler

interface MoveGesture {
  kind: 'move'
  pointerId: number
  /** Content-space x (clientX + scrollLeft) so edge auto-scroll extends the drag. */
  startContentX: number
  /** Built once at pointerdown (RF-EDIT W5 group-move core). */
  group: MoveGroup
  /** Anchor's timelineStart at gesture start — rawDelta applies to this. */
  anchorOriginStart: number
  /** Last computed (clamped + snapped) anchor start — the release position. */
  lastAnchorStart: number
  /** Live new-track-on-drop intent (drag into the gutter above/below rows). */
  newTrackIntent: { insertIndex: number } | null
}

interface TrimGesture {
  kind: 'trim'
  pointerId: number
  startContentX: number
  edge: 'start' | 'end'
  clipIds: string[]
  /** Timeline time of the trimmed edge at gesture start (snap target). */
  edgeTime: number
}

interface SlipGesture {
  kind: 'slip'
  pointerId: number
  startContentX: number
  /** Grabbed clip + linked media partners — their source windows shift together. */
  clipIds: string[]
}

interface RollGesture {
  kind: 'roll'
  pointerId: number
  startContentX: number
  /** Pre-resolved cut pairs + pre-clamped δ window (proTrims.resolveRollPlan). */
  plan: RollPlan
}

type Gesture = MoveGesture | TrimGesture | SlipGesture | RollGesture

export interface TimelineGestures {
  onClipPointerDown: (event: React.PointerEvent, clip: EditorClip) => void
  onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void
  /** Timeline time of the active snap guide, if one is engaged. */
  snapLine: number | null
  /** Row boundary index of the new-track drop indicator, if engaged. */
  dropLine: number | null
  /** A move/trim gesture is in progress (drives edge auto-scroll). */
  dragging: boolean
}

/**
 * Pointer state machine for edit gestures (WP-E4). Every pointermove emits ONE
 * transient op describing the whole gesture from the gesture base (the store
 * re-derives from base each time, so intermediate overwrite carving never
 * sticks); pointerup finalizes via endGesture → exactly one undo entry.
 */
export function useTimelineGestures(
  engine: TransportEngine,
  zoom: ZoomApi,
  scrollRef: React.RefObject<HTMLDivElement | null>
): TimelineGestures {
  const store = useEditorStore()
  const gestureRef = useRef<Gesture | null>(null)
  const [snapLine, setSnapLine] = useState<number | null>(null)
  const [dropLine, setDropLine] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)

  /** clientX → content-space x (immune to auto-scroll moving the viewport). */
  const contentX = useCallback(
    (clientX: number): number => {
      const container = scrollRef.current
      if (!container) return clientX
      return clientX - container.getBoundingClientRect().left + container.scrollLeft
    },
    [scrollRef]
  )

  const selectionRoots = useCallback(
    (clipId: string): string[] => {
      const selection = store.getState().session.selection
      return selection.has(clipId) && selection.size > 1 ? [...selection] : [clipId]
    },
    [store]
  )

  const onClipPointerDown = useCallback(
    (event: React.PointerEvent, clip: EditorClip) => {
      if (event.button !== 0) return
      event.stopPropagation()
      const state = store.getState()

      // Razor tool (C): click a clip to cut it — linked partners split too
      // unless Option is held. Snap the cut like any other edit point.
      if (state.session.tool === 'razor') {
        const container = scrollRef.current
        if (!container) return
        const rect = container.getBoundingClientRect()
        const rawTime = Math.max(
          0,
          (event.clientX - rect.left + container.scrollLeft) / zoom.pxPerSecond
        )
        const clipIds = event.altKey
          ? [clip.id]
          : [clip.id, ...linkPartnerIds(state.doc.timeline.clips, clip.id)]
        const time =
          state.session.snapEnabled && !event.metaKey
            ? resolveSnap(
                rawTime,
                collectSnapCandidates(state.doc, {
                  excludeClipIds: new Set(clipIds),
                  playhead: engine.currentTime
                }),
                EDGE_SNAP_PX / zoom.pxPerSecond
              ).time
            : rawTime
        try {
          state.commit({ type: 'splitClips', time, clipIds })
        } catch {
          // nothing splittable at that point — ignore
        }
        return
      }

      const edge = (event.target as HTMLElement).dataset?.edge as 'start' | 'end' | undefined

      // Selection first (replace unless modifier or already part of a multi-selection).
      if (event.metaKey || event.shiftKey) {
        state.select([clip.id], 'toggle')
      } else if (!state.session.selection.has(clip.id)) {
        state.select([clip.id], 'replace')
      }
      if (state.session.selectedGap) state.setSession({ selectedGap: null })

      const container = scrollRef.current
      if (!container) return
      container.setPointerCapture?.(event.pointerId)

      // Slip tool (Y): drag anywhere on a media clip shifts its source window.
      if (state.session.tool === 'slip') {
        const clipIds = slipTargetIds(state.doc.timeline.clips, clip.id)
        if (clipIds.length === 0) return // nothing slippable under the cursor
        gestureRef.current = {
          kind: 'slip',
          pointerId: event.pointerId,
          startContentX: contentX(event.clientX),
          clipIds
        }
        setDragging(true)
        return
      }

      // Roll tool (T): grab the cut nearest the pointer (the whole clip is the
      // hit area — the 6px edge handle alone is too fiddly for a cut grab).
      if (state.session.tool === 'roll') {
        const pointerTime = contentX(event.clientX) / zoom.pxPerSecond
        const durations = new Map<string, number>()
        for (const media of state.mediaIndex.values()) {
          if (media.durationSeconds !== undefined) durations.set(media.revisionId, media.durationSeconds)
        }
        const plan = resolveRollPlanNearPointer(state.doc, clip, pointerTime, edge, durations)
        if (!plan) return // no abutting neighbor at that edge — nothing to roll
        gestureRef.current = {
          kind: 'roll',
          pointerId: event.pointerId,
          startContentX: contentX(event.clientX),
          plan
        }
        setDragging(true)
        return
      }

      if (edge) {
        // Option/Alt = trim this clip only (the J/L-cut gesture on linked clips).
        const clipIds = event.altKey ? [clip.id] : [clip.id, ...linkPartnerIds(state.doc.timeline.clips, clip.id)]
        gestureRef.current = {
          kind: 'trim',
          pointerId: event.pointerId,
          startContentX: contentX(event.clientX),
          edge,
          clipIds,
          edgeTime: edge === 'start' ? clip.timelineStart : clip.timelineStart + clipDuration(clip)
        }
        setDragging(true)
        return
      }

      // Group-move core (RF-EDIT W5): selection + linkId expansion, locked
      // exclusion, per-member row/time offsets — all captured at pointerdown.
      const group = buildMoveGroup({
        document: state.doc,
        anchorClipId: clip.id,
        selectedClipIds: selectionRoots(clip.id)
      })
      if (!group) return
      gestureRef.current = {
        kind: 'move',
        pointerId: event.pointerId,
        startContentX: contentX(event.clientX),
        group,
        anchorOriginStart: clip.timelineStart,
        lastAnchorStart: clip.timelineStart,
        newTrackIntent: null
      }
      setDragging(true)
    },
    [store, scrollRef, selectionRoots, engine, zoom.pxPerSecond, contentX]
  )

  /** Row hit-test: an existing row, or the gutter above/below all rows
   *  (the new-track-on-drop zones). */
  const rowZoneAtClientY = useCallback(
    (
      clientY: number
    ): { kind: 'row'; trackId: string } | { kind: 'gutter'; insertIndex: number } | null => {
      const container = scrollRef.current
      if (!container) return null
      const rect = container.getBoundingClientRect()
      // The header chrome is FROZEN (sticky): a pointer in that viewport band is
      // over the ruler, not the track scrolled beneath it — same gutter meaning
      // those pixels had before the freeze.
      const viewportY = clientY - rect.top
      if (viewportY < TIMELINE_HEADER_PX) return { kind: 'gutter', insertIndex: 0 }
      const y = viewportY + container.scrollTop - TIMELINE_HEADER_PX
      const tracks = store.getState().doc.timeline.tracks
      if (y < 0) return { kind: 'gutter', insertIndex: 0 }
      const index = Math.floor(y / TRACK_HEIGHT_PX)
      const track = tracks[index]
      if (track) return { kind: 'row', trackId: track.id }
      return { kind: 'gutter', insertIndex: tracks.length }
    },
    [scrollRef, store]
  )

  const snappedDelta = useCallback(
    (
      rawDelta: number,
      anchorTimes: number[],
      excludeClipIds: Set<string>,
      disable: boolean
    ): { delta: number; guide: number | null } => {
      const state = store.getState()
      if (disable || !state.session.snapEnabled) return { delta: rawDelta, guide: null }
      const candidates = collectSnapCandidates(state.gestureBase ?? state.doc, {
        excludeClipIds,
        playhead: engine.currentTime
      })
      const threshold = EDGE_SNAP_PX / zoom.pxPerSecond
      let best: { delta: number; guide: number; distance: number } | null = null
      for (const anchor of anchorTimes) {
        const result = resolveSnap(anchor + rawDelta, candidates, threshold)
        if (result.snapped) {
          const distance = Math.abs(result.time - (anchor + rawDelta))
          if (!best || distance < best.distance) {
            best = { delta: result.time - anchor, guide: result.time, distance }
          }
        }
      }
      return best ? { delta: best.delta, guide: best.guide } : { delta: rawDelta, guide: null }
    },
    [store, engine, zoom.pxPerSecond]
  )

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current
      if (!gesture || event.pointerId !== gesture.pointerId) return
      const state = store.getState()
      const rawDelta = (contentX(event.clientX) - gesture.startContentX) / zoom.pxPerSecond

      if (gesture.kind === 'move') {
        const base = state.gestureBase ?? state.doc
        const { group } = gesture
        // Clamp the WHOLE group at timeline start so relative spacing survives
        // a drag past zero (per-clip clamping would compress the group).
        let anchorStart = clampGroupAnchorStart(group, gesture.anchorOriginStart + rawDelta)

        // Every member edge competes for the snap (OpenCut group-snap port).
        let guide: number | null = null
        if (state.session.snapEnabled && !event.metaKey) {
          const snap = snapGroupEdges({
            document: base,
            group,
            anchorStart,
            thresholdSeconds: EDGE_SNAP_PX / zoom.pxPerSecond,
            playhead: engine.currentTime
          })
          if (snap.snapped) {
            anchorStart = clampGroupAnchorStart(group, snap.snappedAnchorStart)
            guide = snap.snapped.time
          }
        }
        setSnapLine(guide)
        gesture.lastAnchorStart = anchorStart

        // New-track-on-drop: dragging a SAME-TYPE group into the gutter above
        // or below all rows arms an insert intent — the clips snap back to
        // their lanes (empty transient) and a drop indicator shows instead.
        const zone = rowZoneAtClientY(event.clientY)
        const sameType = group.members.every(
          (member) => member.trackType === group.anchor.trackType
        )
        if (zone?.kind === 'gutter' && sameType) {
          gesture.newTrackIntent = { insertIndex: zone.insertIndex }
          setDropLine(zone.insertIndex)
          state.transient({ type: 'moveClips', moves: [], overwrite: false })
          return
        }
        gesture.newTrackIntent = null
        setDropLine(null)

        // Vertical: the whole group re-homes, preserving relative row order.
        // An unmappable hover row (incompatible/locked/not enough rows) keeps
        // every member in its source lane — the ghost holds, never corrupts.
        const hoverTrack = zone?.kind === 'row' ? zone.trackId : null
        const mapping =
          hoverTrack && hoverTrack !== group.anchor.trackId
            ? resolveGroupTrackMapping({ document: base, group, anchorTargetTrackId: hoverTrack })
            : null

        const moves = group.members.map((member) => ({
          clipId: member.clipId,
          trackId: mapping?.get(member.clipId) ?? member.trackId,
          timelineStart: anchorStart + member.timeOffset
        }))
        try {
          // overwrite: true — the reducer's carve keeps our Premiere-style
          // drop semantics (resolveGroupMove's overlap rejection is for
          // flows that must not carve, e.g. the external-drop path).
          state.transient({ type: 'moveClips', moves, overwrite: true })
        } catch {
          // Invalid intermediate position (locked track, residual overlap) — hold last valid frame.
        }
        return
      }

      if (gesture.kind === 'slip') {
        // Drag right shows EARLIER source — the film slides under the frame.
        try {
          state.transient({ type: 'slipClips', clipIds: gesture.clipIds, delta: -rawDelta })
        } catch {
          // locked track — hold last valid frame
        }
        return
      }

      if (gesture.kind === 'roll') {
        const { plan } = gesture
        const exclude = new Set(plan.cuts.flatMap((cut) => [cut.leftClipId, cut.rightClipId]))
        const snapped = snappedDelta(rawDelta, [plan.cutTime], exclude, event.metaKey)
        const rollDelta = Math.min(Math.max(snapped.delta, plan.min), plan.max)
        setSnapLine(rollDelta === snapped.delta ? snapped.guide : null)
        try {
          state.transient(rollOp(plan.cuts, rollDelta))
        } catch {
          // locked track — hold last valid frame
        }
        return
      }

      const { delta, guide } = snappedDelta(
        rawDelta,
        [gesture.edgeTime],
        new Set(gesture.clipIds),
        event.metaKey
      )
      setSnapLine(guide)
      try {
        state.transient({
          type: 'trimClips',
          clipIds: gesture.clipIds,
          edge: gesture.edge,
          delta,
          ripple: state.session.tool === 'ripple'
        })
      } catch {
        // Clamp/overlap refusal — hold last valid frame.
      }
    },
    [store, engine, zoom.pxPerSecond, snappedDelta, rowZoneAtClientY, contentX]
  )

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current
      if (!gesture || event.pointerId !== gesture.pointerId) return
      gestureRef.current = null
      setSnapLine(null)
      setDropLine(null)
      setDragging(false)
      const state = store.getState()
      state.endGesture()

      // Armed new-track drop: the transient was already reverted (empty move),
      // so endGesture recorded nothing — the whole drop is ONE applyExternal.
      if (gesture.kind === 'move' && gesture.newTrackIntent) {
        const { group } = gesture
        const sortedRows = [...group.members].sort((a, b) => a.rowIndex - b.rowIndex)
        const anchorPosition = sortedRows.findIndex(
          (member) => member.clipId === group.anchor.clipId
        )
        const result = resolveGroupMove({
          document: state.doc,
          group,
          anchorStart: gesture.lastAnchorStart,
          target: {
            kind: 'newTracks',
            // resolveNewTrackMove subtracts the anchor's position to find the
            // block start; a gutter drop wants the block AT the boundary.
            anchorInsertIndex: gesture.newTrackIntent.insertIndex + Math.max(anchorPosition, 0),
            newTrackIds: group.members.map(() => globalThis.crypto.randomUUID())
          }
        })
        if (!result) return
        state.applyExternal((doc) => {
          let next = doc
          for (const planned of result.createTracks) {
            next = applyOp(next, {
              type: 'addTrack',
              track: plannedTrackToEditorTrack(planned),
              index: planned.index
            })
          }
          return applyOp(next, { type: 'moveClips', moves: result.moves, overwrite: false })
        })
      }
    },
    [store]
  )

  // Lost capture / cancelled pointer (window blur, system gesture): finalize
  // whatever the last valid transient produced — never leave a gesture open.
  const onPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current
      if (!gesture || event.pointerId !== gesture.pointerId) return
      gestureRef.current = null
      setSnapLine(null)
      setDropLine(null)
      setDragging(false)
      store.getState().endGesture()
    },
    [store]
  )

  return {
    onClipPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    snapLine,
    dropLine,
    dragging
  }
}
