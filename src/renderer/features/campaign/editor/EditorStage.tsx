/**
 * The editor canvas: the compiled HyperFrames composition of the current
 * revision in a sandboxed iframe (scaled to fit), with a React overlay for
 * selection, move / resize handles, snapping guides and hover outlines.
 *
 * - Geometry comes from the design itself (boxes are frame percent), so the
 *   overlay never waits on the frame; the bridge reports which layers are on
 *   screen at the current time, text overflow, and inline-text results.
 * - Each commit is a new revision → a new frame URL. Frames are
 *   double-buffered: the previous frame stays visible (with the live preview
 *   applied) until the new one has loaded, seeked and laid out, so an edit
 *   never flashes.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { clsx } from 'clsx'
import type { CampaignDesign, DesignBox, DesignLayer } from '@shared/campaign/design'
import { compositionPreviewUrl } from '@shared/campaign/comp-url'
import { parseBridgeMessage, parentMsg, type BridgeLayerRect, type ParentMessage } from '@shared/campaign/hf-bridge'
import { control } from '../preview/html-player-state'
import {
  HANDLES,
  boxToScreen,
  clampBox,
  hitTest,
  moveBox,
  resizeBox,
  sameBox,
  screenToPct,
  snapBox,
  snapTargets,
  type Guide,
  type Handle
} from './editor-math'

export interface StageApi {
  /** Post to the frame currently on screen. */
  post: (msg: ParentMessage) => void
}

export interface StageReport {
  hidden: Set<string>
  overflow: Set<string>
}

interface Slot {
  key: string
  src: string
  ready: boolean
  seeked: boolean
}

interface Drag {
  kind: 'move' | 'resize'
  id: string
  handle: Handle | null
  startBox: DesignBox
  sx: number
  sy: number
  moved: boolean
  box: DesignBox
}

export interface EditorStageProps {
  projectId: string
  documentId: string
  revision: number
  design: CampaignDesign
  mode: 'static' | 'video'
  /** Seconds; motion masters are edited paused at this time. */
  time: number
  playing: boolean
  selectedId: string | null
  editingTextId: string | null
  /** Boxes committed but not yet in `design` (keeps the overlay from jumping back). */
  pendingBoxes: Readonly<Record<string, DesignBox>>
  names: Readonly<Record<string, string>>
  onSelect: (id: string | null) => void
  onCommitBox: (id: string, box: DesignBox, kind: 'move' | 'resize') => void
  onStartTextEdit: (id: string) => void
  onTextResult: (id: string, text: string | null) => void
  onActivateImage: (id: string) => void
  onTime: (t: number, playing: boolean) => void
  onReport: (report: StageReport) => void
}

const HANDLE_CURSOR: Record<Handle, string> = {
  n: 'cursor-ns-resize',
  s: 'cursor-ns-resize',
  e: 'cursor-ew-resize',
  w: 'cursor-ew-resize',
  ne: 'cursor-nesw-resize',
  sw: 'cursor-nesw-resize',
  nw: 'cursor-nwse-resize',
  se: 'cursor-nwse-resize'
}

function handleStyle(h: Handle): React.CSSProperties {
  const x = h.includes('w') ? '0%' : h.includes('e') ? '100%' : '50%'
  const y = h.includes('n') ? '0%' : h.includes('s') ? '100%' : '50%'
  return { left: x, top: y }
}

export const EditorStage = forwardRef<StageApi, EditorStageProps>(function EditorStage(props, ref) {
  const {
    projectId,
    documentId,
    revision,
    design,
    mode,
    time,
    playing,
    selectedId,
    editingTextId,
    pendingBoxes,
    names
  } = props
  const frame = design.base
  const video = mode === 'video'
  const src = compositionPreviewUrl({ projectId, documentId, revision, mode })
  const boxRef = useRef<HTMLDivElement>(null)
  const frames = useRef(new Map<string, HTMLIFrameElement>())
  const [scale, setScale] = useState(0)
  const [slots, setSlots] = useState<Slot[]>(() => [{ key: src, src, ready: false, seeked: false }])
  const [drag, setDrag] = useState<Drag | null>(null)
  const [guides, setGuides] = useState<Guide[]>([])
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [report, setReport] = useState<BridgeLayerRect[] | null>(null)
  const cb = useRef(props)
  cb.current = props
  const timeRef = useRef(time)
  timeRef.current = time

  // New revision → a new buffered frame on top of the current one.
  useEffect(() => {
    setSlots((prev) => (prev.some((s) => s.src === src) ? prev : [...prev, { key: src, src, ready: false, seeked: false }]))
  }, [src])

  const slotsRef = useRef(slots)
  slotsRef.current = slots
  const active = useMemo(() => [...slots].reverse().find((s) => s.ready) ?? null, [slots])
  const activeRef = useRef(active)
  activeRef.current = active

  const postTo = useCallback((key: string, msg: unknown) => {
    frames.current.get(key)?.contentWindow?.postMessage(msg, '*')
  }, [])
  const post = useCallback(
    (msg: unknown) => {
      const a = activeRef.current
      if (a) postTo(a.key, msg)
    },
    [postTo]
  )
  useImperativeHandle(ref, () => ({ post }), [post])

  const markReady = useCallback(
    (key: string) => {
      setSlots((prev) => {
        const i = prev.findIndex((s) => s.key === key)
        if (i < 0 || prev[i]!.ready) return prev
        // Everything older than the newly ready frame can go.
        return prev.slice(i).map((s, j) => (j === 0 ? { ...s, ready: true } : s))
      })
      postTo(key, parentMsg.editMode(true))
    },
    [postTo]
  )

  // Fallback: a frame that never reports still replaces the old one.
  useEffect(() => {
    const pending = slots.filter((s) => !s.ready)
    if (pending.length === 0) return
    const timer = setTimeout(() => pending.forEach((s) => markReady(s.key)), 2500)
    return () => clearTimeout(timer)
  }, [slots, markReady])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      let key: string | null = null
      for (const [k, el] of frames.current) if (el.contentWindow && event.source === el.contentWindow) key = k
      if (!key) return
      const data = event.data as Record<string, unknown> | null
      if (data && data['source'] === 'hf-preview') {
        if (data['type'] === 'ready' && video) {
          postTo(key, control.seek(timeRef.current))
          postTo(key, control.pause())
          postTo(key, parentMsg.requestLayout())
          setSlots((prev) => prev.map((s) => (s.key === key ? { ...s, seeked: true } : s)))
        }
        if (data['type'] === 'state' && key === activeRef.current?.key) {
          const fps = Number((data['fps'] as { numerator?: number } | undefined)?.numerator) || design.fps
          const f = Number(data['frame'])
          if (Number.isFinite(f) && data['isPlaying'] === true) cb.current.onTime(f / fps, true)
          else if (data['isPlaying'] === false && cb.current.playing) cb.current.onTime(f / fps, false)
        }
        return
      }
      const msg = parseBridgeMessage(data)
      if (!msg) return
      const k = key
      switch (msg.type) {
        case 'layout': {
          const slot = slotsRef.current.find((s) => s.key === k)
          if (slot && !slot.ready && (!video || slot.seeked)) markReady(k)
          if (k === activeRef.current?.key || !activeRef.current) setReport(msg.layers)
          break
        }
        case 'select':
          if (k === activeRef.current?.key) cb.current.onSelect(msg.layerId)
          break
        case 'text-commit':
          cb.current.onTextResult(msg.layerId, msg.text)
          break
        case 'text-cancel':
          cb.current.onTextResult(msg.layerId, null)
          break
        default:
          break
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [video, design.fps, postTo, markReady])

  // A newly active frame reports its layout for the current time.
  useEffect(() => {
    if (active) postTo(active.key, parentMsg.requestLayout())
  }, [active, postTo])

  useEffect(() => {
    if (!props.onReport) return
    const hidden = new Set<string>()
    const overflow = new Set<string>()
    for (const l of report ?? []) {
      if (l.visible === false) hidden.add(l.id)
      if (l.overflow) overflow.add(l.id)
    }
    cb.current.onReport({ hidden, overflow })
  }, [report, props.onReport])

  // Scrub / play while editing a motion master.
  useEffect(() => {
    if (!video || playing) return
    post(control.seek(time))
    post(control.pause())
    post(parentMsg.requestLayout())
  }, [video, time, playing, post])
  useEffect(() => {
    if (!video) return
    post(playing ? control.play() : control.pause())
    if (!playing) post(parentMsg.requestLayout())
  }, [video, playing, post])

  // Inline text editing happens inside the frame.
  useEffect(() => {
    if (!editingTextId || !active) return
    const el = frames.current.get(active.key)
    el?.focus()
    postTo(active.key, parentMsg.editText(editingTextId))
  }, [editingTextId, active, postTo])

  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const measure = () => {
      const pad = 0
      const s = Math.min((box.clientWidth - pad) / frame.width, (box.clientHeight - pad) / frame.height)
      setScale(s > 0 ? s : 0)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [frame.width, frame.height])

  const hidden = useMemo(() => new Set((report ?? []).filter((l) => l.visible === false).map((l) => l.id)), [report])
  const layerOf = useCallback((id: string | null): DesignLayer | null => design.layers.find((l) => l.id === id) ?? null, [design])
  const boxOf = useCallback(
    (l: DesignLayer): DesignBox => (drag && drag.id === l.id && drag.moved ? drag.box : (pendingBoxes[l.id] ?? l.box)),
    [drag, pendingBoxes]
  )

  const stageW = frame.width * scale
  const stageH = frame.height * scale

  const pointPct = (e: { clientX: number; clientY: number }, el: HTMLElement): { x: number; y: number } => {
    const r = el.getBoundingClientRect()
    return { x: ((e.clientX - r.left) / r.width) * 100, y: ((e.clientY - r.top) / r.height) * 100 }
  }
  const layersForHit = useMemo(
    () => design.layers.map((l) => ({ ...l, box: pendingBoxes[l.id] ?? l.box })),
    [design.layers, pendingBoxes]
  )

  const beginDrag = (e: ReactPointerEvent<HTMLElement>, id: string, handle: Handle | null) => {
    const layer = layerOf(id)
    if (!layer) return
    const startBox = pendingBoxes[id] ?? layer.box
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    setDrag({ kind: handle ? 'resize' : 'move', id, handle, startBox, sx: e.clientX, sy: e.clientY, moved: false, box: startBox })
  }

  const onOverlayDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || editingTextId) return
    const id = hitTest(layersForHit, pointPct(e, e.currentTarget), hidden)
    cb.current.onSelect(id)
    if (id) beginDrag(e, id, null)
  }

  const onMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (!drag) {
      const overlay = (e.currentTarget as HTMLElement).closest<HTMLElement>('[data-overlay="true"]')
      if (overlay) setHoverId(hitTest(layersForHit, pointPct(e, overlay), hidden))
      return
    }
    const dist = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy)
    if (!drag.moved && dist < 3) return
    const d = screenToPct(e.clientX - drag.sx, e.clientY - drag.sy, frame, scale)
    const layer = layerOf(drag.id)
    // Corners of images keep their aspect (Shift frees them); anything else keeps it only with Shift.
    const isMedia = layer?.kind === 'image' || layer?.kind === 'video'
    const corner = drag.handle !== null && drag.handle.length === 2
    const keepAspect = drag.handle !== null && (corner ? isMedia !== e.shiftKey : e.shiftKey)
    let box = drag.handle ? resizeBox(drag.startBox, drag.handle, d.dx, d.dy, { frame, keepAspect }) : moveBox(drag.startBox, d.dx, d.dy)
    let g: Guide[] = []
    if (!e.altKey && !(keepAspect && drag.handle && drag.handle.length === 2)) {
      const others = design.layers.filter((l) => l.id !== drag.id && l.visible && !hidden.has(l.id)).map((l) => pendingBoxes[l.id] ?? l.box)
      const t = { x: (6 / Math.max(scale, 0.01) / frame.width) * 100, y: (6 / Math.max(scale, 0.01) / frame.height) * 100 }
      const snapped = snapBox(box, snapTargets(others), t, drag.handle)
      box = snapped.box
      g = snapped.guides
    }
    box = clampBox(box)
    setGuides(g)
    setDrag({ ...drag, moved: true, box })
    post(parentMsg.previewBox(drag.id, box))
  }

  const onUp = () => {
    if (!drag) return
    const d = drag
    setDrag(null)
    setGuides([])
    if (d.moved && !sameBox(d.box, d.startBox)) cb.current.onCommitBox(d.id, d.box, d.kind)
  }

  const onDouble = (e: React.MouseEvent<HTMLDivElement>) => {
    const id = hitTest(layersForHit, pointPct(e, e.currentTarget), hidden)
    const layer = layerOf(id)
    if (!layer) return
    if (layer.kind === 'text') cb.current.onStartTextEdit(layer.id)
    else if (layer.kind === 'image' || (layer.kind === 'video' && layer.role !== 'footage' && layer.role !== 'plate')) cb.current.onActivateImage(layer.id)
  }

  const selected = layerOf(selectedId)
  const hover = hoverId && hoverId !== selectedId ? layerOf(hoverId) : null
  const showChrome = !playing

  return (
    <div ref={boxRef} className="relative flex h-full w-full items-center justify-center" data-testid="editor-stage-box">
      <div
        className="relative overflow-hidden rounded-sm bg-black shadow-[0_0_0_1px_rgba(255,255,255,0.08),0_24px_80px_-24px_rgba(0,0,0,0.9)]"
        style={{ width: stageW, height: stageH, visibility: scale > 0 ? 'visible' : 'hidden' }}
        data-testid="editor-stage"
        data-revision={revision}
      >
        {slots.map((s) => (
          <iframe
            key={s.key}
            ref={(el) => {
              if (el) frames.current.set(s.key, el)
              else frames.current.delete(s.key)
            }}
            src={s.src}
            title="Design being edited"
            sandbox="allow-scripts"
            tabIndex={-1}
            className={clsx(
              'absolute left-0 top-0 block border-0',
              editingTextId && s.key === active?.key ? 'pointer-events-auto' : 'pointer-events-none'
            )}
            style={{
              width: frame.width,
              height: frame.height,
              transform: `scale(${scale})`,
              transformOrigin: '0 0',
              visibility: s.ready || (!active && s === slots[slots.length - 1]) ? 'visible' : 'hidden',
              zIndex: s.ready ? 1 : 0
            }}
            data-ready={s.ready}
          />
        ))}
        {!active && <div className="absolute inset-0 z-[2] animate-pulse bg-white/[0.04]" aria-hidden />}

        {/* Overlay */}
        <div
          className={clsx('absolute inset-0 z-[3] select-none', editingTextId ? 'pointer-events-none' : 'cursor-default')}
          data-overlay="true"
          data-testid="editor-overlay"
          onPointerDown={onOverlayDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onPointerLeave={() => !drag && setHoverId(null)}
          onDoubleClick={onDouble}
        >
          {showChrome && hover && !drag && (
            <div
              className="pointer-events-none absolute border border-accent/60"
              style={boxToScreen(boxOf(hover), frame, scale)}
              aria-hidden
            />
          )}
          {showChrome && selected && (
            <div
              className={clsx(
                'pointer-events-none absolute',
                editingTextId === selected.id ? 'border-2 border-accent/80' : 'border-[1.5px] border-accent'
              )}
              style={boxToScreen(boxOf(selected), frame, scale)}
              data-testid="editor-selection"
              data-layer-id={selected.id}
            >
              <span className="absolute -top-6 left-0 whitespace-nowrap rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-white">
                {names[selected.id] ?? selected.id}
              </span>
              {!editingTextId &&
                HANDLES.map((h) => (
                  <span
                    key={h}
                    role="presentation"
                    data-handle={h}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return
                      e.stopPropagation()
                      beginDrag(e, selected.id, h)
                    }}
                    onPointerMove={onMove}
                    onPointerUp={onUp}
                    className={clsx(
                      'pointer-events-auto absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-[2px] border border-accent bg-white shadow',
                      HANDLE_CURSOR[h]
                    )}
                    style={handleStyle(h)}
                  />
                ))}
            </div>
          )}
          {guides.map((g, i) => (
            <div
              key={i}
              className="pointer-events-none absolute bg-fuchsia-400"
              style={
                g.axis === 'x'
                  ? { left: (g.at / 100) * stageW, top: 0, width: 1, height: stageH }
                  : { top: (g.at / 100) * stageH, left: 0, height: 1, width: stageW }
              }
              aria-hidden
            />
          ))}
        </div>
      </div>
    </div>
  )
})
