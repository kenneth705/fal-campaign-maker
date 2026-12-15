import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { TRANSITION_TYPES, type EditorClip } from '@shared/editor/document'
import {
  clipEnd,
  findClip,
  sortedTrackClips,
  timelineDuration,
  transitionForCut
} from '@shared/editor/query'
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  toast
} from '../../../ui/kit'
import { ConfirmDialog } from '../../../ui/Dialog'
import { ipc } from '../../../lib/ipc'
import type { TransportEngine } from '../playback/transport'
import { AiEditDialog, type AiEditTarget } from '../popup/AiEditDialog'
import { startDisassembly } from '../lib/insertDisassembly'
import { useCharacterTints } from '../lib/useCharacterTints'
import { useEditor, useEditorStore } from '../store/context'
import { ClipView } from './ClipView'
import { TransitionChip } from './TransitionChip'
import { useTimelineGestures } from './useTimelineGestures'
import { useEdgeAutoScroll } from './useEdgeAutoScroll'
import { MarkerLane } from './MarkerLane'
import { NavigatorBar } from './NavigatorBar'
import { TimeRuler } from './TimeRuler'
import { TRACK_HEIGHT_PX, TrackHeaderColumn } from './TrackHeaderColumn'
import { handleTimelineWheel } from './timelineWheel'
import { useZoom } from './useZoom'

/** Auto-follow margin: page when the playhead nears the right edge. */
const FOLLOW_MARGIN_PX = 48
/** Manual scrolling pauses playhead auto-follow for this long. */
const FOLLOW_SUPPRESS_MS = 1500

const RULER_HEIGHT_PX = 24 + 20 // ruler + marker lane

interface MenuState {
  x: number
  y: number
  target:
    | { kind: 'clip'; clipId: string }
    | { kind: 'gap'; gap: { trackId: string; start: number; end: number } }
}

interface DenoiseTarget {
  projectId: string
  editorDocumentId: string
  timelineClipId: string
  revisionId: string
  sourceInSeconds: number
  sourceOutSeconds: number
}

/** Timeline (WP-E2/E3): rendering, selection, drag-scrub, zoom/scroll, and an
 *  imperative playhead slaved to the playback engine. Edit gestures = WP-E4. */
export function Timeline({
  engine,
  scrollRef
}: {
  engine: TransportEngine
  scrollRef: React.MutableRefObject<HTMLDivElement | null>
}) {
  const doc = useEditor((state) => state.doc)
  const mediaIndex = useEditor((state) => state.mediaIndex)
  const store = useEditorStore()
  const zoom = useZoom(scrollRef)
  const tintFor = useCharacterTints(doc.projectId)
  const playheadRef = useRef<HTMLDivElement | null>(null)
  /** Second playhead segment riding the frozen ruler chrome (same x, same tick). */
  const playheadHeadRef = useRef<HTMLDivElement | null>(null)
  /** True while WE assign scrollLeft — the resulting scroll event is not "manual". */
  const programmaticScrollRef = useRef(false)
  const lastManualScrollAtRef = useRef(0)

  // Apply the zoom's anchor-preserving scroll target AFTER the new content
  // width has rendered (assigning inside zoomBy would clamp against the old
  // narrower content — the historical dead-anchor bug).
  useLayoutEffect(() => {
    const container = scrollRef.current
    if (!container) return
    programmaticScrollRef.current = true
    container.scrollLeft = zoom.scrollTarget
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scrollTarget travels with pxPerSecond
  }, [zoom.pxPerSecond])

  useEffect(
    () =>
      engine.subscribeTime((time, isPlaying) => {
        const x = time * zoom.pxPerSecond
        if (playheadRef.current) {
          playheadRef.current.style.transform = `translateX(${x}px)`
        }
        if (playheadHeadRef.current) {
          playheadHeadRef.current.style.transform = `translateX(${x}px)`
        }
        // Auto-follow: page the viewport when the playing playhead leaves it.
        const container = scrollRef.current
        if (!container || !isPlaying) return
        if (performance.now() - lastManualScrollAtRef.current < FOLLOW_SUPPRESS_MS) return
        const viewLeft = container.scrollLeft
        const viewRight = viewLeft + container.clientWidth
        if (x > viewRight - FOLLOW_MARGIN_PX || x < viewLeft) {
          programmaticScrollRef.current = true
          container.scrollLeft = Math.max(0, x - container.clientWidth * 0.1)
        }
      }),
    [engine, zoom.pxPerSecond, scrollRef]
  )

  const onScroll = useCallback(() => {
    if (programmaticScrollRef.current) {
      programmaticScrollRef.current = false
      return
    }
    lastManualScrollAtRef.current = performance.now()
  }, [])

  // Always render some runway past the last clip so there is room to look at.
  const contentDuration = Math.max(timelineDuration(doc) + 30, 60)
  const contentWidth = contentDuration * zoom.pxPerSecond

  const clipLabel = useCallback(
    (clip: EditorClip): string => {
      if (clip.kind === 'placeholder') return clip.label
      if (clip.kind === 'text') return clip.content.split('\n')[0] ?? ''
      const media = mediaIndex.get(clip.source.revisionId)
      return media ? media.assetName : 'Media offline'
    },
    [mediaIndex]
  )

  const clipsByTrack = useMemo(() => {
    const map = new Map<string, EditorClip[]>()
    for (const clip of doc.timeline.clips) {
      map.set(clip.trackId, [...(map.get(clip.trackId) ?? []), clip])
    }
    return map
  }, [doc.timeline.clips])

  const autoScrollXRef = useRef(0)
  const [scrubbing, setScrubbing] = useState(false)

  const scrubTo = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const container = scrollRef.current
      if (!container) return
      const seekFrom = (clientX: number): void => {
        const rect = container.getBoundingClientRect()
        engine.seek(zoom.xToTime(clientX - rect.left + container.scrollLeft))
      }
      event.stopPropagation() // ruler scrub must not start a marquee / clear the gap
      engine.pause()
      autoScrollXRef.current = event.clientX
      setScrubbing(true)
      seekFrom(event.clientX)
      const target = event.currentTarget
      target.setPointerCapture(event.pointerId)
      const onMove = (move: PointerEvent): void => {
        autoScrollXRef.current = move.clientX
        seekFrom(move.clientX)
      }
      const onUp = (): void => {
        setScrubbing(false)
        target.removeEventListener('pointermove', onMove)
        target.removeEventListener('pointerup', onUp)
      }
      target.addEventListener('pointermove', onMove)
      target.addEventListener('pointerup', onUp)
    },
    [engine, zoom, scrollRef]
  )

  const gestures = useTimelineGestures(engine, zoom, scrollRef)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [aiEdit, setAiEdit] = useState<AiEditTarget | null>(null)
  const [denoise, setDenoise] = useState<DenoiseTarget | null>(null)
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(
    null
  )

  // Edge auto-scroll while a drag / marquee / scrub is held near a viewport edge.
  const getAutoScrollX = useCallback(() => autoScrollXRef.current, [])
  useEdgeAutoScroll({
    isActive: gestures.dragging || marquee !== null || scrubbing,
    getMouseClientX: getAutoScrollX,
    scrollRef
  })
  const selectedGap = useEditor((state) => state.session.selectedGap)
  const tool = useEditor((state) => state.session.tool)

  /** Pointer position → content coords + the track under it (null in the header). */
  const pointInfo = useCallback(
    (clientX: number, clientY: number) => {
      const container = scrollRef.current
      if (!container) return null
      const rect = container.getBoundingClientRect()
      const x = clientX - rect.left + container.scrollLeft
      const y = clientY - rect.top + container.scrollTop
      const trackIndex = Math.floor((y - RULER_HEIGHT_PX) / TRACK_HEIGHT_PX)
      const track = y >= RULER_HEIGHT_PX ? doc.timeline.tracks[trackIndex] : undefined
      return { x, y, time: zoom.xToTime(x), track: track ?? null }
    },
    [scrollRef, zoom, doc.timeline.tracks]
  )

  /** The empty gap between two clips at (track, time), if the point is in one. */
  const gapAt = useCallback(
    (trackId: string, time: number): { trackId: string; start: number; end: number } | null => {
      const clips = (clipsByTrack.get(trackId) ?? [])
        .slice()
        .sort((a, b) => a.timelineStart - b.timelineStart)
      let previousEnd = 0
      for (const clip of clips) {
        if (time < clip.timelineStart) {
          // Only a BOUNDED gap (between clips) is selectable — trailing space is not a gap.
          return time >= previousEnd
            ? { trackId, start: previousEnd, end: clip.timelineStart }
            : null
        }
        if (time < clipEnd(clip)) return null // inside a clip
        previousEnd = clipEnd(clip)
      }
      return null
    },
    [clipsByTrack]
  )

  const onClipContextMenu = useCallback((event: React.MouseEvent, clip: EditorClip) => {
    event.preventDefault()
    event.stopPropagation()
    setMenu({ x: event.clientX, y: event.clientY, target: { kind: 'clip', clipId: clip.id } })
  }, [])

  const onEmptyPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      setMenu(null)
      const state = store.getState()
      if (!event.shiftKey && !event.metaKey) state.select([], 'replace')
      const info = pointInfo(event.clientX, event.clientY)
      if (!info || !info.track) {
        state.setSession({ selectedGap: null })
        return
      }
      // Click in a bounded gap selects it (Delete ripple-closes it).
      const gap = gapAt(info.track.id, info.time)
      state.setSession({ selectedGap: gap })

      // Drag on empty area = marquee select (activates after a small threshold).
      // Shift at marquee start = additive (union with the pre-drag selection).
      const container = scrollRef.current
      if (!container) return
      const anchor = { x: info.x, y: info.y }
      const startClientX = event.clientX
      const startClientY = event.clientY
      const additiveBase = event.shiftKey ? [...state.session.selection] : []
      let active = false
      const onMove = (move: PointerEvent): void => {
        autoScrollXRef.current = move.clientX
        if (!active && Math.hypot(move.clientX - startClientX, move.clientY - startClientY) < 4) {
          return
        }
        const current = pointInfo(move.clientX, move.clientY)
        if (!current) return
        active = true
        state.setSession({ selectedGap: null })
        // The frozen chrome covers content y ∈ [scrollTop, scrollTop + chrome):
        // clamp marquee extension there so it can only select VISIBLE rows, never
        // ones hidden beneath the frozen band.
        const chromeBottomY = container.scrollTop + RULER_HEIGHT_PX
        const currentY = Math.max(current.y, chromeBottomY)
        setMarquee({ x1: anchor.x, y1: anchor.y, x2: current.x, y2: currentY })
        // Live selection: clips on intersected tracks overlapping the time range.
        const tMin = zoom.xToTime(Math.min(anchor.x, current.x))
        const tMax = zoom.xToTime(Math.max(anchor.x, current.x))
        const yMin = Math.min(anchor.y, currentY)
        const yMax = Math.max(anchor.y, currentY)
        const latest = store.getState()
        const hit: string[] = [...additiveBase]
        latest.doc.timeline.tracks.forEach((track, index) => {
          const rowTop = RULER_HEIGHT_PX + index * TRACK_HEIGHT_PX
          const rowBottom = rowTop + TRACK_HEIGHT_PX
          if (rowBottom < yMin || rowTop > yMax) return
          for (const clip of latest.doc.timeline.clips) {
            if (clip.trackId !== track.id) continue
            if (clipEnd(clip) > tMin && clip.timelineStart < tMax) hit.push(clip.id)
          }
        })
        latest.select(hit, 'replace')
      }
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        setMarquee(null)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [store, pointInfo, gapAt, scrollRef, zoom]
  )

  const onEmptyContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      const info = pointInfo(event.clientX, event.clientY)
      if (!info?.track) return
      const gap = gapAt(info.track.id, info.time)
      if (!gap) return
      store.getState().setSession({ selectedGap: gap })
      setMenu({ x: event.clientX, y: event.clientY, target: { kind: 'gap', gap } })
    },
    [pointInfo, gapAt, store]
  )

  const onClipDoubleClick = useCallback(
    (clip: EditorClip) => {
      store.getState().setSession({ trimDialogClipId: clip.id })
    },
    [store]
  )

  // Native non-passive listener: preventDefault is dead inside a React onWheel
  // prop (React delegates wheel as passive), letting native scroll run beside
  // our pan/zoom. See timelineWheel.ts.
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    const onWheel = (event: WheelEvent) => handleTimelineWheel(event, container, zoom)
    container.addEventListener('wheel', onWheel, { passive: false })
    return () => container.removeEventListener('wheel', onWheel)
  }, [zoom, scrollRef])

  return (
    <div className="flex h-full min-h-0 overflow-hidden border-t border-white/[0.08] bg-neutral-950/60">
      <TrackHeaderColumn rulerHeight={RULER_HEIGHT_PX} scrollRef={scrollRef} />
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          data-timeline-scroll
          className={`relative min-h-0 min-w-0 flex-1 overflow-auto ${
            tool === 'razor'
              ? 'cursor-crosshair'
              : tool === 'slip'
                ? 'cursor-ew-resize'
                : tool === 'roll'
                  ? 'cursor-col-resize'
                  : ''
          }`}
          onScroll={onScroll}
          onPointerDown={onEmptyPointerDown}
          onContextMenu={onEmptyContextMenu}
          onPointerMove={(event) => {
            autoScrollXRef.current = event.clientX
            gestures.onPointerMove(event)
          }}
          onPointerUp={gestures.onPointerUp}
          onPointerCancel={gestures.onPointerCancel}
          onLostPointerCapture={gestures.onPointerCancel}
        >
          <div style={{ width: contentWidth }}>
            {/* Frozen chrome (Excel freeze-row): the marker lane + ruler pin to the
              top of the viewport during vertical scroll (sticky keeps their layout
              slot, so all content-space y math below is unchanged) while still
              flowing with horizontal scroll/zoom. Opaque bg — scrolled clips slide
              UNDER it. Pointer events must not fall through to the empty-area
              handlers: with the chrome frozen, container y-math would hit-test the
              hidden track scrolled beneath it. */}
            <div
              data-timeline-chrome
              className="sticky top-0 z-30 bg-neutral-950"
              onPointerDown={(event) => {
                // Never let the empty-area handlers hit-test rows hidden beneath
                // the frozen band — but keep the pre-freeze click semantics for
                // empty chrome: close the menu, clear selection (unless a modifier
                // is held) and the selected gap. Ruler scrub and user-marker drags
                // stopPropagation before reaching here.
                event.stopPropagation()
                setMenu(null)
                const state = store.getState()
                if (!event.shiftKey && !event.metaKey) state.select([], 'replace')
                state.setSession({ selectedGap: null })
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
              }}
            >
              <MarkerLane
                markers={doc.timeline.markers}
                pxPerSecond={zoom.pxPerSecond}
                width={contentWidth}
              />
              <TimeRuler
                durationSeconds={contentDuration}
                pxPerSecond={zoom.pxPerSecond}
                fps={doc.settings.fps}
                onScrub={scrubTo}
              />
              {/* Playhead head — rides the frozen chrome so the scrub handle is
                reachable at any vertical scroll position */}
              <div
                ref={playheadHeadRef}
                className="pointer-events-none absolute inset-y-0 left-0 w-px bg-red-400 will-change-transform"
              >
                <div className="-ml-1 h-0 w-0 border-x-4 border-t-4 border-x-transparent border-t-red-400" />
              </div>
            </div>
            {doc.timeline.tracks.map((track) => (
              <div
                key={track.id}
                className={`relative border-b border-white/[0.05] ${track.muted ? 'opacity-50' : ''} ${
                  track.type === 'audio'
                    ? 'bg-emerald-950/10'
                    : track.type === 'text'
                      ? 'bg-violet-950/10'
                      : 'bg-indigo-950/10'
                }`}
                style={{ height: TRACK_HEIGHT_PX }}
              >
                {selectedGap?.trackId === track.id ? (
                  <div
                    className="absolute top-0.5 bottom-0.5 rounded border border-dashed border-cyan-300/70 bg-cyan-400/10"
                    style={{
                      left: selectedGap.start * zoom.pxPerSecond,
                      width: (selectedGap.end - selectedGap.start) * zoom.pxPerSecond
                    }}
                    title="Selected gap — press Delete to close it"
                  />
                ) : null}
                {(clipsByTrack.get(track.id) ?? []).map((clip) => (
                  <ClipView
                    key={clip.id}
                    clip={clip}
                    pxPerSecond={zoom.pxPerSecond}
                    label={clipLabel(clip)}
                    tint={tintFor(clip)}
                    projectId={doc.projectId}
                    scrollRef={scrollRef}
                    onPointerDown={gestures.onClipPointerDown}
                    onDoubleClick={onClipDoubleClick}
                    onContextMenu={onClipContextMenu}
                  />
                ))}
                {doc.timeline.transitions
                  .filter((transition) => transition.trackId === track.id)
                  .map((transition) => {
                    const left = findClip(doc, transition.leftClipId)
                    if (!left) return null
                    return (
                      <TransitionChip
                        key={transition.id}
                        transition={transition}
                        cutTime={clipEnd(left)}
                        pxPerSecond={zoom.pxPerSecond}
                      />
                    )
                  })}
              </div>
            ))}
            {/* Marquee rectangle */}
            {marquee ? (
              <div
                className="pointer-events-none absolute z-20 border border-cyan-300/70 bg-cyan-400/10"
                style={{
                  left: Math.min(marquee.x1, marquee.x2),
                  top: Math.min(marquee.y1, marquee.y2),
                  width: Math.abs(marquee.x2 - marquee.x1),
                  height: Math.abs(marquee.y2 - marquee.y1)
                }}
              />
            ) : null}
            {/* New-track drop indicator (gutter drag) */}
            {gestures.dropLine !== null ? (
              <div
                className="pointer-events-none absolute z-20 h-0.5 bg-cyan-300 shadow-[0_0_6px_rgba(103,232,249,0.8)]"
                style={{
                  left: 0,
                  width: contentWidth,
                  top: RULER_HEIGHT_PX + gestures.dropLine * TRACK_HEIGHT_PX - 1
                }}
              />
            ) : null}
            {/* Snap guideline — z-40: a time-x indicator legitimately crosses the
              frozen ruler (marquee/drop-line stay z-20 UNDER it: they belong to
              content that is genuinely scrolled beneath the chrome) */}
            {gestures.snapLine !== null ? (
              <div
                className="pointer-events-none absolute top-0 bottom-0 z-40 w-px bg-cyan-300 shadow-[0_0_6px_rgba(103,232,249,0.8)]"
                style={{ left: gestures.snapLine * zoom.pxPerSecond }}
              >
                <div className="-ml-[3.5px] h-0 w-0 border-x-4 border-t-4 border-x-transparent border-t-cyan-300" />
                <div className="absolute bottom-0 -ml-[3.5px] h-0 w-0 border-x-4 border-b-4 border-x-transparent border-b-cyan-300" />
              </div>
            ) : null}
            {/* Playhead line — positioned imperatively by the engine clock; its
              triangle head lives in the frozen chrome above */}
            <div
              ref={playheadRef}
              className="pointer-events-none absolute top-0 bottom-0 left-0 z-10 w-px bg-red-400 will-change-transform"
            />
          </div>
        </div>
        <NavigatorBar
          scrollRef={scrollRef}
          contentWidth={contentWidth}
          contentDuration={contentDuration}
        />
        {/* Lifts the navigator off the app's bottom edge — flush was too tight to grab */}
        <div aria-hidden data-timeline-bottom-spacer className="h-5 shrink-0 bg-black" />
      </div>
      {menu?.target.kind === 'clip' ? (
        <ClipContextMenu
          x={menu.x}
          y={menu.y}
          clipId={menu.target.clipId}
          onClose={() => setMenu(null)}
          onAiEdit={setAiEdit}
          onDenoise={setDenoise}
        />
      ) : null}
      {menu?.target.kind === 'gap' ? (
        <GapContextMenu x={menu.x} y={menu.y} gap={menu.target.gap} onClose={() => setMenu(null)} />
      ) : null}
      {aiEdit ? <AiEditDialog target={aiEdit} onClose={() => setAiEdit(null)} /> : null}
      {denoise ? (
        <ConfirmDialog
          title="Clean up audio?"
          body="This sends the clip's source audio through a denoiser, then lands a cleaned copy on a Denoised track and mutes the original clip."
          confirmLabel="Clean up audio"
          onCancel={() => setDenoise(null)}
          onConfirm={() => {
            const target = denoise
            setDenoise(null)
            void ipc.startAudioDenoise(target).catch((error) => {
              toast({
                title: 'Could not start audio cleanup',
                detail: error instanceof Error ? error.message : String(error),
                tone: 'error'
              })
            })
          }}
        />
      ) : null}
    </div>
  )
}

/** Surface a refused edit instead of swallowing it (RF-EDIT W1). */
function refusedEditToast(error: unknown): void {
  toast({
    title: 'Edit refused',
    detail: error instanceof Error ? error.message : String(error),
    tone: 'warning'
  })
}

function GapContextMenu({
  x,
  y,
  gap,
  onClose
}: {
  x: number
  y: number
  gap: { trackId: string; start: number; end: number }
  onClose: () => void
}) {
  const store = useEditorStore()
  return (
    <ContextMenu x={x} y={y} onClose={onClose}>
      <ContextMenuItem
        onSelect={() => {
          try {
            store.getState().commit({ type: 'closeGap', ...gap })
          } catch (error) {
            refusedEditToast(error)
          }
          store.getState().setSession({ selectedGap: null })
          onClose()
        }}
      >
        Close gap (ripple)
      </ContextMenuItem>
    </ContextMenu>
  )
}

function ClipContextMenu({
  x,
  y,
  clipId,
  onClose,
  onAiEdit,
  onDenoise
}: {
  x: number
  y: number
  clipId: string
  onClose: () => void
  onAiEdit: (target: AiEditTarget) => void
  onDenoise: (target: DenoiseTarget) => void
}) {
  const store = useEditorStore()
  const doc = useEditor((state) => state.doc)
  const clip = useEditor((state) => state.doc.timeline.clips.find((c) => c.id === clipId))
  const binding = useEditor((state) => state.bindings.get(clipId))
  const documentId = useEditor((state) => state.documentId)
  const media = useEditor((state) =>
    clip && clip.kind !== 'placeholder' && clip.kind !== 'text'
      ? state.mediaIndex.get(clip.source.revisionId)
      : undefined
  )
  if (!clip) return null

  // The cut this clip forms with its adjacent next clip (transition target).
  const siblings = sortedTrackClips(doc, clip.trackId).filter((c) => c.kind !== 'audio')
  const siblingIndex = siblings.findIndex((c) => c.id === clip.id)
  const nextClip = siblingIndex >= 0 ? siblings[siblingIndex + 1] : undefined
  const hasCut =
    nextClip !== undefined &&
    Math.abs(nextClip.timelineStart - clipEnd(clip)) < 0.05 &&
    clip.kind === 'video' &&
    nextClip.kind === 'video'
  const currentTransition = nextClip ? transitionForCut(doc, clip.id, nextClip.id) : null

  const run = (action: () => void): void => {
    try {
      action()
    } catch (error) {
      refusedEditToast(error)
    }
    onClose()
  }

  return (
    <ContextMenu x={x} y={y} onClose={onClose}>
      <ContextMenuItem
        disabled={clip.kind !== 'video' || !binding}
        title={
          clip.kind !== 'video'
            ? 'AI edit works on video clips'
            : !binding
              ? 'AI edit needs a storyboard-bound clip'
              : undefined
        }
        onSelect={() => {
          if (clip.kind === 'video' && binding) {
            onAiEdit({
              clipId: clip.id,
              slotId: binding.slotId,
              sourceRevisionId: clip.source.revisionId
            })
          }
          onClose()
        }}
      >
        AI edit…
      </ContextMenuItem>
      <ContextMenuItem
        disabled={clip.kind !== 'video' || media?.hasAudio !== true}
        title={
          clip.kind !== 'video'
            ? 'Disassemble works on video clips'
            : media?.hasAudio !== true
              ? 'This take has no audio to disassemble'
              : 'Split the audio into dialogue / music / SFX stems'
        }
        onSelect={() => {
          if (clip.kind === 'video' && media?.hasAudio === true) {
            void startDisassembly(store, doc.projectId, clip.source.revisionId, binding?.slotId)
          }
          onClose()
        }}
      >
        Disassemble audio…
      </ContextMenuItem>
      <ContextMenuItem
        disabled={clip.kind !== 'audio' || !clip.source.revisionId}
        title={
          clip.kind !== 'audio'
            ? 'Audio cleanup works on audio clips'
            : !clip.source.revisionId
              ? 'Audio cleanup needs a real media source'
              : 'Remove background noise from this audio clip'
        }
        onSelect={() => {
          if (clip.kind === 'audio' && clip.source.revisionId) {
            onDenoise({
              projectId: doc.projectId,
              editorDocumentId: documentId,
              timelineClipId: clip.id,
              revisionId: clip.source.revisionId,
              sourceInSeconds: clip.sourceIn,
              sourceOutSeconds: clip.sourceOut
            })
          }
          onClose()
        }}
      >
        Clean up audio (remove noise)…
      </ContextMenuItem>
      <ContextMenuItem
        disabled={clip.linkId === null}
        onSelect={() =>
          run(() => store.getState().commit({ type: 'detachClips', clipIds: [clip.id] }))
        }
      >
        Detach audio
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={() =>
          run(() => {
            store.getState().commit({ type: 'removeClips', clipIds: [clip.id], ripple: false })
            store.getState().select([], 'replace')
          })
        }
      >
        Delete
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={() =>
          run(() => {
            store.getState().commit({ type: 'removeClips', clipIds: [clip.id], ripple: true })
            store.getState().select([], 'replace')
          })
        }
      >
        Ripple delete
      </ContextMenuItem>
      {hasCut && nextClip ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuLabel>Transition to next</ContextMenuLabel>
          {TRANSITION_TYPES.map((type) => (
            <ContextMenuItem
              key={type}
              onSelect={() =>
                run(() =>
                  store.getState().commit({
                    type: 'setTransition',
                    trackId: clip.trackId,
                    leftClipId: clip.id,
                    rightClipId: nextClip.id,
                    transition: { type, duration: currentTransition?.duration ?? 0.5 }
                  })
                )
              }
            >
              {currentTransition?.type === type ? '✓ ' : ''}
              {TRANSITION_MENU_LABELS[type]}
            </ContextMenuItem>
          ))}
          {currentTransition ? (
            <ContextMenuItem
              onSelect={() =>
                run(() =>
                  store.getState().commit({
                    type: 'setTransition',
                    trackId: clip.trackId,
                    leftClipId: clip.id,
                    rightClipId: nextClip.id,
                    transition: null
                  })
                )
              }
            >
              Remove transition
            </ContextMenuItem>
          ) : null}
        </>
      ) : null}
    </ContextMenu>
  )
}

const TRANSITION_MENU_LABELS: Record<(typeof TRANSITION_TYPES)[number], string> = {
  dissolve: 'Cross dissolve',
  'dip-to-black': 'Dip to black',
  'dip-to-white': 'Dip to white',
  'wipe-left': 'Wipe left',
  'wipe-right': 'Wipe right',
  'wipe-up': 'Wipe up',
  'wipe-down': 'Wipe down'
}
