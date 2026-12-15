/**
 * On-canvas editing (RF-EDIT W10d).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/preview/components/
 * {preview-interaction-overlay,transform-handles,text-edit-overlay}.tsx +
 * controllers, pinned cf5e79e9 — their controller state machines collapsed
 * into this one component (the W5 precedent): our schema has no clip
 * transform, so the surviving gestures are text move (normalized position),
 * text corner-scale (→ style.fontSize, the only text "scale" we have) and the
 * transparent-contentEditable text editor; video/image/placeholder clips get
 * a selection outline only. Rotation/edge handles and their animation
 * resolution have no counterpart and were dropped. See THIRD_PARTY_NOTICES.md.
 *
 * Disciplines: hit-testing reads planScene (the render truth — muted tracks
 * and transition windows come free); drags run transient/endGesture (one undo
 * entry per gesture, absolute values from the gesture base); the editor
 * overlay renders NO React children inside the contentEditable so store
 * re-renders never reset the caret; everything hides during playback (no
 * per-frame React work).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { isVisualClip, type Mask, type TextClip } from '@shared/editor/document'
import type { TransportEngine } from '../playback/transport'
import { ensureEditorFont } from '../preview-engine/font-loader'
import { measureText, textFontString, type MeasuredText } from '../preview-engine/text-render'
import { planScene, type SceneTextLayer } from '../preview-engine/timing'
import { useEditor, useEditorStore } from '../store/context'
import {
  boxMaskGeometry,
  cornerResizedBox,
  edgeResizedBox,
  freeformAnchors,
  freeformSvgPath,
  insertedFreeformPoint,
  movedFreeformPoint,
  smoothFreeformPoint,
  type FreeformPart,
  maskHandlePoints,
  movedMaskCenter,
  pointInBoxMask,
  rotatedMask,
  MASK_CORNERS,
  MASK_EDGES,
  type BoxMask,
  type MaskCorner,
  type MaskEdge
} from './mask-overlay-geometry'
import {
  docToOverlay,
  draggedPosition,
  fitContain,
  hitTestRects,
  overlayToDoc,
  scaledFontSize,
  textLayerRect,
  type DocRect,
  type OverlayViewport
} from './preview-overlay-geometry'

const DRAG_THRESHOLD_PX = 3

type HitItem =
  | { kind: 'visual'; clipId: string; rect: DocRect }
  | { kind: 'text'; clipId: string; rect: DocRect; layer: SceneTextLayer; measured: MeasuredText }

type MaskDragCommon = {
  clipId: string
  /** Gesture-base masks array — transients write absolute arrays off it so
   *  sibling masks (schema allows several) survive untouched. */
  masks: Mask[]
  startMask: Mask
  startDoc: { x: number; y: number }
  viewport: OverlayViewport
  moved: boolean
}

type DragState =
  | {
      kind: 'move'
      clipId: string
      startDoc: { x: number; y: number }
      startPosition: { x: number; y: number }
      viewport: OverlayViewport
      moved: boolean
    }
  | {
      kind: 'scale'
      clipId: string
      center: { x: number; y: number }
      startDoc: { x: number; y: number }
      startFontSize: number
      viewport: OverlayViewport
      moved: boolean
    }
  | (MaskDragCommon & { kind: 'mask-point'; index: number; part: FreeformPart })
  | (MaskDragCommon & { kind: 'mask-move' })
  | (MaskDragCommon & { kind: 'mask-corner'; center: { x: number; y: number } })
  | (MaskDragCommon & { kind: 'mask-edge'; edge: MaskEdge })
  | (MaskDragCommon & { kind: 'mask-rotate'; center: { x: number; y: number } })

const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const
type Corner = (typeof CORNERS)[number]

function cornerPoint(rect: DocRect, corner: Corner): { x: number; y: number } {
  const x = corner.endsWith('left') ? rect.cx - rect.width / 2 : rect.cx + rect.width / 2
  const y = corner.startsWith('top') ? rect.cy - rect.height / 2 : rect.cy + rect.height / 2
  return { x, y }
}

export function PreviewInteractionOverlay({ engine }: { engine: TransportEngine }) {
  const doc = useEditor((state) => state.doc)
  const selection = useEditor((state) => state.session.selection)
  const store = useEditorStore()

  const rootRef = useRef<HTMLDivElement | null>(null)
  const editRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const [box, setBox] = useState<{ width: number; height: number } | null>(null)
  const [time, setTime] = useState(() => engine.currentTime)
  const [playing, setPlaying] = useState(() => engine.isPlaying)
  const [fontsTick, setFontsTick] = useState(0)
  const [selectedMaskPoint, setSelectedMaskPoint] = useState<string | null>(null)
  const [editingClipId, setEditingClipId] = useState<string | null>(null)
  const editingRef = useRef<string | null>(null)
  editingRef.current = editingClipId

  useEffect(
    () =>
      engine.subscribeTime((nextTime, isPlaying) => {
        setPlaying(isPlaying)
        // While playing the overlay is hidden — skip per-frame React churn.
        if (!isPlaying) setTime(nextTime)
      }),
    [engine]
  )

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const observer = new ResizeObserver(() => {
      const rect = root.getBoundingClientRect()
      setBox({ width: rect.width, height: rect.height })
    })
    observer.observe(root)
    return () => observer.disconnect()
  }, [])

  const docWidth = doc.settings.width
  const docHeight = doc.settings.height
  const plan = useMemo(() => planScene(doc, time), [doc, time])

  // Text bounds must be measured with the REAL faces — kick loads and
  // re-measure once they resolve (a fallback-face measure is only a stale
  // bounds box, never a cached raster: frame-builder gates its own draws).
  useEffect(() => {
    let cancelled = false
    const loads = plan.textLayers.map((layer) =>
      ensureEditorFont(layer.style.fontFamily, {
        bold: layer.style.fontWeight === 'bold',
        italic: layer.style.italic
      })
    )
    if (loads.length === 0) return
    void Promise.all(loads).then(() => {
      if (!cancelled) setFontsTick((tick) => tick + 1)
    })
    return () => {
      cancelled = true
    }
  }, [plan.textLayers])

  const hitItems = useMemo<HitItem[]>(() => {
    // fontsTick re-measures after faces load.
    void fontsTick
    const frame: DocRect = {
      cx: docWidth / 2,
      cy: docHeight / 2,
      width: docWidth,
      height: docHeight
    }
    const visuals: HitItem[] = plan.layers.map((layer) => ({
      kind: 'visual',
      clipId: layer.clipId,
      rect: frame
    }))
    const texts: HitItem[] = plan.textLayers.map((layer) => {
      const measured = measureText({ content: layer.content, style: layer.style, fontScale: 1 })
      return {
        kind: 'text',
        clipId: layer.clipId,
        layer,
        measured,
        rect: textLayerRect(
          layer.position,
          measured.visualWidth,
          measured.visualHeight,
          docWidth,
          docHeight
        )
      }
    })
    // Draw order bottom→top: text always sits above video (frame-builder).
    return [...visuals, ...texts]
  }, [plan, docWidth, docHeight, fontsTick])

  const viewport = box ? fitContain(docWidth, docHeight, box.width, box.height) : null

  // W10e mask editing target: exactly one selected visual clip that is visible
  // at the playhead (plan = render truth) and carries a mask. masks[0] is the
  // one active mask (frame-builder parity); read v2 fields defensively.
  const maskTarget = useMemo(() => {
    if (selection.size !== 1) return null
    const clipId = [...selection][0]!
    if (!plan.layers.some((layer) => layer.clipId === clipId && !layer.frozen)) return null
    const clip = doc.timeline.clips.find((candidate) => candidate.id === clipId)
    if (!clip || !isVisualClip(clip)) return null
    const masks = clip.masks ?? []
    if (masks.length === 0) return null
    return { clipId, mask: masks[0]!, masks }
  }, [selection, plan, doc])

  const editingClip =
    editingClipId !== null
      ? (doc.timeline.clips.find(
          (c): c is TextClip => c.id === editingClipId && c.kind === 'text'
        ) ?? null)
      : null

  // Bail out of editing when the edited CLIP leaves the playhead (seek, undo
  // removed it, playback started). Deliberately NOT keyed on plan.textLayers:
  // planScene omits empty-content layers, and select-all-delete mid-edit must
  // keep the editor mounted. Forced exits must close the open gesture — the
  // DOM node vanishes without a reliable React onBlur.
  useEffect(() => {
    if (!editingClipId) return
    const inTime =
      editingClip !== null &&
      time >= editingClip.timelineStart &&
      time < editingClip.timelineStart + editingClip.duration
    if (!inTime || playing) {
      store.getState().endGesture()
      setEditingClipId(null)
    }
  }, [editingClipId, editingClip, time, playing, store])

  // Playback start / unmount can outlive an in-flight drag (Space mid-drag,
  // panel teardown): finalize so the open gestureBase can't leak into later
  // transients as a stale base.
  useEffect(() => {
    if (!playing) return
    const drag = dragRef.current
    dragRef.current = null
    if (drag?.moved) store.getState().endGesture()
  }, [playing, store])
  useEffect(
    () => () => {
      // Close only gestures THIS overlay owns — a panel slider mid-drag must
      // not get committed by our teardown.
      const owned = (dragRef.current?.moved ?? false) || editingRef.current !== null
      dragRef.current = null
      if (owned) store.getState().endGesture()
    },
    [store]
  )

  // Mount the editor content imperatively: the contentEditable has no React
  // children, so transient re-renders can't reset the caret.
  useEffect(() => {
    if (!editingClipId) return
    const el = editRef.current
    if (!el) return
    const clip = store.getState().doc.timeline.clips.find((c) => c.id === editingClipId)
    if (!clip || clip.kind !== 'text') return
    el.textContent = clip.content
    el.focus()
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingClipId])

  if (playing) {
    return <div ref={rootRef} className="pointer-events-none absolute inset-0 z-10" />
  }

  const toDocPoint = (
    event: React.PointerEvent | React.MouseEvent
  ): { x: number; y: number } | null => {
    const root = rootRef.current
    if (!root || !viewport) return null
    const rect = root.getBoundingClientRect()
    return overlayToDoc(viewport, event.clientX - rect.left, event.clientY - rect.top)
  }

  const applyTransient = (op: Parameters<ReturnType<typeof store.getState>['transient']>[0]) => {
    try {
      store.getState().transient(op)
    } catch {
      // op refused — hold the last accepted state
    }
  }

  const finishDrag = () => {
    const drag = dragRef.current
    dragRef.current = null
    if (drag?.moved) store.getState().endGesture()
  }

  const writeMaskTransient = (drag: Extract<DragState, { masks: Mask[] }>, next: Mask) => {
    applyTransient({
      type: 'setClipMasks',
      clipId: drag.clipId,
      masks: drag.masks.map((candidate) => (candidate.id === next.id ? next : candidate))
    })
  }

  const pointInMask = (mask: Mask, x: number, y: number): boolean => {
    if (mask.type === 'freeform') {
      const anchors = freeformAnchors(mask, docWidth, docHeight)
      if (anchors.length === 0) return false
      const xs = anchors.map((a) => a.anchor.x)
      const ys = anchors.map((a) => a.anchor.y)
      return (
        x >= Math.min(...xs) && x <= Math.max(...xs) && y >= Math.min(...ys) && y <= Math.max(...ys)
      )
    }
    return pointInBoxMask(boxMaskGeometry(mask, docWidth, docHeight), mask.type === 'ellipse', x, y)
  }

  const onRootPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0 || editingClipId) return
    const point = toDocPoint(event)
    if (!point || !viewport) return
    // Mask body drag beats clip re-select: the selected visual's mask is the
    // active editing chrome, and its clip already owns the selection.
    if (maskTarget && pointInMask(maskTarget.mask, point.x, point.y)) {
      dragRef.current = {
        kind: 'mask-move',
        clipId: maskTarget.clipId,
        masks: maskTarget.masks,
        startMask: maskTarget.mask,
        startDoc: point,
        viewport,
        moved: false
      }
      rootRef.current?.setPointerCapture(event.pointerId)
      return
    }
    const hit = hitTestRects(hitItems, point.x, point.y)
    if (!hit) {
      store.getState().select([])
      return
    }
    store.getState().select([hit.clipId])
    if (hit.kind === 'text') {
      dragRef.current = {
        kind: 'move',
        clipId: hit.clipId,
        startDoc: point,
        startPosition: hit.layer.position,
        viewport,
        moved: false
      }
      rootRef.current?.setPointerCapture(event.pointerId)
    }
  }

  const onRootPointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag || (drag.kind !== 'move' && drag.kind !== 'mask-move')) return
    const point = toDocPoint(event)
    if (!point) return
    const dx = point.x - drag.startDoc.x
    const dy = point.y - drag.startDoc.y
    if (!drag.moved && Math.hypot(dx, dy) * drag.viewport.scale < DRAG_THRESHOLD_PX) return
    drag.moved = true
    if (drag.kind === 'mask-move') {
      writeMaskTransient(drag, {
        ...drag.startMask,
        ...movedMaskCenter(drag.startMask, dx, dy, docWidth, docHeight)
      })
      return
    }
    applyTransient({
      type: 'setTextProps',
      clipId: drag.clipId,
      position: draggedPosition(drag.startPosition, dx, dy, docWidth, docHeight)
    })
  }

  const commitMask = (next: Mask): void => {
    if (!maskTarget) return
    store.getState().commit({
      type: 'setClipMasks',
      clipId: maskTarget.clipId,
      masks: maskTarget.masks.map((candidate) => (candidate.id === next.id ? next : candidate))
    })
  }
  const onPointDown = (event: React.PointerEvent, index: number, part: FreeformPart): void => {
    if (event.button !== 0 || !maskTarget || maskTarget.mask.type !== 'freeform' || !viewport)
      return
    event.stopPropagation()
    const point = toDocPoint(event)
    if (!point) return
    setSelectedMaskPoint(maskTarget.mask.points[index]!.id)
    dragRef.current = {
      kind: 'mask-point',
      index,
      part,
      clipId: maskTarget.clipId,
      masks: maskTarget.masks,
      startMask: maskTarget.mask,
      startDoc: point,
      viewport,
      moved: false
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onPointMove = (event: React.PointerEvent): void => {
    const drag = dragRef.current
    if (drag?.kind !== 'mask-point' || drag.startMask.type !== 'freeform') return
    event.stopPropagation()
    const point = toDocPoint(event)
    if (!point) return
    drag.moved = true
    writeMaskTransient(
      drag,
      movedFreeformPoint(
        drag.startMask,
        drag.index,
        drag.part,
        point,
        docWidth,
        docHeight,
        event.shiftKey
      )
    )
  }

  const onMaskHandlePointerDown = (
    event: React.PointerEvent,
    kind: 'mask-corner' | 'mask-edge' | 'mask-rotate',
    edge?: MaskEdge
  ) => {
    if (event.button !== 0 || !maskTarget || !viewport) return
    event.stopPropagation()
    const point = toDocPoint(event)
    if (!point || maskTarget.mask.type === 'freeform') return
    const geometry = boxMaskGeometry(maskTarget.mask, docWidth, docHeight)
    const common = {
      clipId: maskTarget.clipId,
      masks: maskTarget.masks,
      startMask: maskTarget.mask,
      startDoc: point,
      viewport,
      moved: false
    }
    dragRef.current =
      kind === 'mask-edge'
        ? { ...common, kind, edge: edge! }
        : { ...common, kind, center: { x: geometry.cx, y: geometry.cy } }
    ;(event.target as Element).setPointerCapture(event.pointerId)
  }

  const onMaskHandlePointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current
    if (
      !drag ||
      (drag.kind !== 'mask-corner' && drag.kind !== 'mask-edge' && drag.kind !== 'mask-rotate')
    )
      return
    const point = toDocPoint(event)
    if (!point || drag.startMask.type === 'freeform') return
    drag.moved = true
    const start: BoxMask = drag.startMask
    if (drag.kind === 'mask-corner') {
      writeMaskTransient(drag, {
        ...start,
        ...cornerResizedBox(start, drag.center, drag.startDoc, point)
      })
    } else if (drag.kind === 'mask-edge') {
      writeMaskTransient(drag, {
        ...start,
        ...edgeResizedBox(
          start,
          drag.edge,
          point.x - drag.startDoc.x,
          point.y - drag.startDoc.y,
          docWidth,
          docHeight
        )
      })
    } else {
      writeMaskTransient(drag, {
        ...start,
        ...rotatedMask(start.rotation ?? 0, drag.center, drag.startDoc, point)
      })
    }
  }

  const onCornerPointerDown = (
    event: React.PointerEvent,
    item: Extract<HitItem, { kind: 'text' }>
  ) => {
    if (event.button !== 0) return
    event.stopPropagation()
    const point = toDocPoint(event)
    if (!point || !viewport) return
    dragRef.current = {
      kind: 'scale',
      clipId: item.clipId,
      center: { x: item.rect.cx, y: item.rect.cy },
      startDoc: point,
      startFontSize: item.layer.style.fontSize,
      viewport,
      moved: false
    }
    ;(event.target as Element).setPointerCapture(event.pointerId)
  }

  const onCornerPointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag || drag.kind !== 'scale') return
    const point = toDocPoint(event)
    if (!point) return
    drag.moved = true
    applyTransient({
      type: 'setTextProps',
      clipId: drag.clipId,
      style: { fontSize: scaledFontSize(drag.startFontSize, drag.center, drag.startDoc, point) }
    })
  }

  const onRootDoubleClick = (event: React.MouseEvent) => {
    const point = toDocPoint(event)
    if (!point) return
    if (maskTarget?.mask.type === 'freeform') {
      const id = crypto.randomUUID()
      commitMask(insertedFreeformPoint(maskTarget.mask, point, docWidth, docHeight, id))
      setSelectedMaskPoint(id)
      return
    }
    const hit = hitTestRects(hitItems, point.x, point.y)
    if (!hit || hit.kind !== 'text') return
    store.getState().select([hit.clipId])
    setEditingClipId(hit.clipId)
  }

  const commitTextEdit = () => {
    store.getState().endGesture()
    setEditingClipId(null)
  }

  // Measured from the CLIP, not the scene plan: an empty content string has no
  // plan layer but the editor must stay mounted so replacement text can land.
  const editingMeasured = editingClip
    ? measureText({ content: editingClip.content, style: editingClip.style, fontScale: 1 })
    : null
  const editingRect = editingClip
    ? textLayerRect(
        editingClip.position,
        editingMeasured!.visualWidth,
        editingMeasured!.visualHeight,
        docWidth,
        docHeight
      )
    : null

  return (
    <div
      ref={rootRef}
      data-preview-overlay
      className="absolute inset-0 z-10"
      onPointerDown={onRootPointerDown}
      onPointerMove={onRootPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
      onDoubleClick={onRootDoubleClick}
    >
      {viewport
        ? hitItems
            .filter((item) => selection.has(item.clipId) && item.clipId !== editingClipId)
            .map((item) => {
              const topLeft = docToOverlay(
                viewport,
                item.rect.cx - item.rect.width / 2,
                item.rect.cy - item.rect.height / 2
              )
              const width = item.rect.width * viewport.scale
              const height = item.rect.height * viewport.scale
              return (
                <div key={item.clipId}>
                  <div
                    className={`pointer-events-none absolute border ${
                      item.kind === 'text' ? 'border-violet-400' : 'border-sky-400/70'
                    }`}
                    style={{ left: topLeft.x, top: topLeft.y, width, height }}
                  />
                  {item.kind === 'text'
                    ? CORNERS.map((corner) => {
                        const at = cornerPoint(item.rect, corner)
                        const screen = docToOverlay(viewport, at.x, at.y)
                        return (
                          <div
                            key={corner}
                            data-preview-handle={corner}
                            className="absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-[2px] border border-violet-400 bg-white"
                            style={{
                              left: screen.x,
                              top: screen.y,
                              cursor:
                                corner === 'top-left' || corner === 'bottom-right'
                                  ? 'nwse-resize'
                                  : 'nesw-resize'
                            }}
                            onPointerDown={(event) => onCornerPointerDown(event, item)}
                            onPointerMove={onCornerPointerMove}
                            onPointerUp={finishDrag}
                            onPointerCancel={finishDrag}
                          />
                        )
                      })
                    : null}
                </div>
              )
            })
        : null}
      {viewport && maskTarget && !editingClipId
        ? (() => {
            const mask = maskTarget.mask
            const stroke = 'rgb(52 211 153)' // emerald-400 — distinct from selection chrome
            const strokeWidth = 1.5 / viewport.scale
            const dash = `${4 / viewport.scale} ${3 / viewport.scale}`
            const svgShape =
              mask.type === 'freeform' ? (
                <path
                  d={freeformSvgPath(mask, docWidth, docHeight)}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  strokeDasharray={dash}
                />
              ) : (
                (() => {
                  const g = boxMaskGeometry(mask, docWidth, docHeight)
                  const rotate = `rotate(${mask.rotation ?? 0} ${g.cx} ${g.cy})`
                  return mask.type === 'ellipse' ? (
                    <ellipse
                      cx={g.cx}
                      cy={g.cy}
                      rx={g.width / 2}
                      ry={g.height / 2}
                      transform={rotate}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      strokeDasharray={dash}
                    />
                  ) : (
                    <rect
                      x={g.cx - g.width / 2}
                      y={g.cy - g.height / 2}
                      width={g.width}
                      height={g.height}
                      transform={rotate}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      strokeDasharray={dash}
                    />
                  )
                })()
              )
            const handles =
              mask.type === 'freeform'
                ? null
                : maskHandlePoints(boxMaskGeometry(mask, docWidth, docHeight), 24 / viewport.scale)
            const handleClass =
              'absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-emerald-400 bg-white'
            return (
              <>
                <svg
                  data-mask-outline
                  className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
                >
                  <g
                    transform={`translate(${viewport.left} ${viewport.top}) scale(${viewport.scale})`}
                  >
                    {svgShape}
                    {handles ? (
                      <line
                        x1={handles.edges.top.x}
                        y1={handles.edges.top.y}
                        x2={handles.rotation.x}
                        y2={handles.rotation.y}
                        stroke={stroke}
                        strokeWidth={strokeWidth}
                      />
                    ) : null}
                  </g>
                </svg>
                {mask.type === 'freeform' &&
                  (() => {
                    const anchors = freeformAnchors(mask, docWidth, docHeight)
                    const selectedIndex = mask.points.findIndex(
                      (point) => point.id === selectedMaskPoint
                    )
                    return (
                      <>
                        <div
                          className="absolute left-2 right-2 top-2 flex flex-wrap items-center gap-2 rounded bg-black/80 p-2 text-[11px] text-emerald-200"
                          onPointerDown={(event) => event.stopPropagation()}
                          onDoubleClick={(event) => event.stopPropagation()}
                        >
                          <span>{mask.points.length} points</span>
                          {selectedIndex >= 0 && (
                            <>
                              <button
                                onClick={() =>
                                  commitMask(smoothFreeformPoint(mask, selectedIndex, true))
                                }
                              >
                                Curve
                              </button>
                              <button
                                onClick={() =>
                                  commitMask(smoothFreeformPoint(mask, selectedIndex, false))
                                }
                              >
                                Corner
                              </button>
                              <button
                                disabled={mask.points.length <= 3}
                                className="disabled:opacity-40"
                                onClick={() => {
                                  commitMask({
                                    ...mask,
                                    points: mask.points.filter((_, i) => i !== selectedIndex)
                                  })
                                  setSelectedMaskPoint(null)
                                }}
                              >
                                Remove point
                              </button>
                            </>
                          )}
                          <span className="text-neutral-400">
                            Double-click to add · Shift-drag for mirrored handles
                          </span>
                        </div>
                        {anchors.map((anchor, index) => {
                          const selected = mask.points[index]!.id === selectedMaskPoint
                          const at = docToOverlay(viewport, anchor.anchor.x, anchor.anchor.y)
                          return (
                            <div key={mask.points[index]!.id}>
                              {selected && (
                                <svg className="pointer-events-none absolute inset-0 h-full w-full">
                                  {(['inHandle', 'outHandle'] as const).map((part) => {
                                    const handle = docToOverlay(
                                      viewport,
                                      anchor[part].x,
                                      anchor[part].y
                                    )
                                    return (
                                      <line
                                        key={part}
                                        x1={at.x}
                                        y1={at.y}
                                        x2={handle.x}
                                        y2={handle.y}
                                        stroke={stroke}
                                        strokeWidth={1}
                                      />
                                    )
                                  })}
                                </svg>
                              )}
                              {selected &&
                                (['inHandle', 'outHandle'] as const).map((part) => {
                                  const handle = docToOverlay(
                                    viewport,
                                    anchor[part].x,
                                    anchor[part].y
                                  )
                                  if (Math.hypot(handle.x - at.x, handle.y - at.y) < 2) return null
                                  return (
                                    <button
                                      key={part}
                                      aria-label={`${part === 'inHandle' ? 'Incoming' : 'Outgoing'} curve handle ${index + 1}`}
                                      data-mask-handle={`point:${index}:${part}`}
                                      className={`${handleClass} bg-emerald-300`}
                                      style={{ left: handle.x, top: handle.y, cursor: 'crosshair' }}
                                      onPointerDown={(event) => onPointDown(event, index, part)}
                                      onPointerMove={onPointMove}
                                      onPointerUp={finishDrag}
                                      onPointerCancel={finishDrag}
                                      onLostPointerCapture={finishDrag}
                                      onDoubleClick={(event) => event.stopPropagation()}
                                    />
                                  )
                                })}
                              <button
                                aria-label={`Mask point ${index + 1}`}
                                aria-pressed={selected}
                                data-mask-handle={`point:${index}:anchor`}
                                className={`${handleClass} ${selected ? 'ring-2 ring-emerald-400' : ''}`}
                                style={{ left: at.x, top: at.y, cursor: 'move' }}
                                onPointerDown={(event) => onPointDown(event, index, 'anchor')}
                                onPointerMove={onPointMove}
                                onPointerUp={finishDrag}
                                onPointerCancel={finishDrag}
                                onLostPointerCapture={finishDrag}
                                onDoubleClick={(event) => event.stopPropagation()}
                              />
                            </div>
                          )
                        })}
                      </>
                    )
                  })()}
                {handles
                  ? MASK_CORNERS.map((corner: MaskCorner) => {
                      const screen = docToOverlay(
                        viewport,
                        handles.corners[corner].x,
                        handles.corners[corner].y
                      )
                      return (
                        <div
                          key={corner}
                          data-mask-handle={`corner:${corner}`}
                          className={handleClass}
                          style={{
                            left: screen.x,
                            top: screen.y,
                            cursor:
                              corner === 'top-left' || corner === 'bottom-right'
                                ? 'nwse-resize'
                                : 'nesw-resize'
                          }}
                          onPointerDown={(event) => onMaskHandlePointerDown(event, 'mask-corner')}
                          onPointerMove={onMaskHandlePointerMove}
                          onPointerUp={finishDrag}
                          onPointerCancel={finishDrag}
                        />
                      )
                    })
                  : null}
                {handles
                  ? MASK_EDGES.map((edge: MaskEdge) => {
                      const screen = docToOverlay(
                        viewport,
                        handles.edges[edge].x,
                        handles.edges[edge].y
                      )
                      return (
                        <div
                          key={edge}
                          data-mask-handle={`edge:${edge}`}
                          className={handleClass}
                          style={{
                            left: screen.x,
                            top: screen.y,
                            cursor: edge === 'left' || edge === 'right' ? 'ew-resize' : 'ns-resize'
                          }}
                          onPointerDown={(event) =>
                            onMaskHandlePointerDown(event, 'mask-edge', edge)
                          }
                          onPointerMove={onMaskHandlePointerMove}
                          onPointerUp={finishDrag}
                          onPointerCancel={finishDrag}
                        />
                      )
                    })
                  : null}
                {handles
                  ? (() => {
                      const screen = docToOverlay(viewport, handles.rotation.x, handles.rotation.y)
                      return (
                        <div
                          data-mask-handle="rotation"
                          className={handleClass}
                          style={{ left: screen.x, top: screen.y, cursor: 'grab' }}
                          onPointerDown={(event) => onMaskHandlePointerDown(event, 'mask-rotate')}
                          onPointerMove={onMaskHandlePointerMove}
                          onPointerUp={finishDrag}
                          onPointerCancel={finishDrag}
                        />
                      )
                    })()
                  : null}
              </>
            )
          })()
        : null}
      {viewport && editingClip && editingMeasured && editingRect ? (
        <div
          className="absolute"
          style={{
            left: docToOverlay(viewport, editingRect.cx, editingRect.cy).x,
            top: docToOverlay(viewport, editingRect.cx, editingRect.cy).y,
            transform: `translate(-50%, -50%) scale(${viewport.scale})`,
            transformOrigin: 'center center'
          }}
        >
          <div
            ref={editRef}
            contentEditable
            suppressContentEditableWarning
            tabIndex={0}
            role="textbox"
            aria-label="Edit text"
            data-preview-text-editor
            className="cursor-text select-text whitespace-pre outline-none"
            style={{
              font: textFontString(editingClip.style, editingClip.style.fontSize),
              textAlign: editingClip.style.align,
              letterSpacing: `${editingClip.style.letterSpacing}px`,
              lineHeight: editingClip.style.lineHeight,
              color: 'transparent',
              caretColor: editingClip.style.color,
              minWidth: 1,
              minHeight: editingMeasured.lineHeightPx,
              padding: editingClip.style.background.enabled
                ? `${editingClip.style.background.paddingY}px ${editingClip.style.background.paddingX}px`
                : 0
            }}
            onInput={(event) => {
              // A cleared contentEditable keeps a <br> and reports "\n" — that
              // is empty content, not a newline.
              const text = (event.target as HTMLDivElement).innerText
              applyTransient({
                type: 'setTextProps',
                clipId: editingClip.id,
                content: text === '\n' ? '' : text
              })
            }}
            onBlur={commitTextEdit}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                commitTextEdit()
              }
              // Keep typing out of the editor-wide shortcut registry.
              event.stopPropagation()
            }}
            onPointerDown={(event) => event.stopPropagation()}
          />
        </div>
      ) : null}
    </div>
  )
}
