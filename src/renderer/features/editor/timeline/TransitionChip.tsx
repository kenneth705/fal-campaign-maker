import { useCallback, useRef, useState } from 'react'
import { TRANSITION_TYPES, type CutTransition } from '@shared/editor/document'
import { MIN_TRANSITION_DURATION_SECONDS } from '@shared/editor/ops'
import { Popover } from '../../../ui/kit'
import { useEditorStore } from '../store/context'

const TYPE_LABELS: Record<CutTransition['type'], string> = {
  dissolve: 'Cross dissolve',
  'dip-to-black': 'Dip to black',
  'dip-to-white': 'Dip to white',
  'wipe-left': 'Wipe left',
  'wipe-right': 'Wipe right',
  'wipe-up': 'Wipe up',
  'wipe-down': 'Wipe down'
}

const TYPE_GLYPHS: Record<CutTransition['type'], string> = {
  dissolve: '⧓',
  'dip-to-black': '◐',
  'dip-to-white': '◑',
  'wipe-left': '◀',
  'wipe-right': '▶',
  'wipe-up': '▲',
  'wipe-down': '▼'
}

/**
 * Transition affordance v2 (RF-EDIT W3): a chip spanning the transition's
 * duration, centered on the cut. Drag either edge to resize the duration
 * (transient → one undo entry); click opens the type/duration editor.
 */
export function TransitionChip({
  transition,
  cutTime,
  pxPerSecond
}: {
  transition: CutTransition
  cutTime: number
  pxPerSecond: number
}) {
  const store = useEditorStore()
  const [editorAnchor, setEditorAnchor] = useState<HTMLElement | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startClientX: number
    baseDuration: number
    edge: 'left' | 'right'
    moved: boolean
  } | null>(null)

  const widthPx = Math.max(12, transition.duration * pxPerSecond)
  const leftPx = cutTime * pxPerSecond - widthPx / 2

  const commitDuration = useCallback(
    (duration: number, transient: boolean) => {
      const op = {
        type: 'setTransition' as const,
        trackId: transition.trackId,
        leftClipId: transition.leftClipId,
        rightClipId: transition.rightClipId,
        transition: { type: transition.type, duration }
      }
      try {
        if (transient) store.getState().transient(op)
        else store.getState().commit(op)
      } catch {
        // clamped by available media — hold last valid frame
      }
    },
    [store, transition]
  )

  const onEdgePointerDown = useCallback(
    (event: React.PointerEvent, edge: 'left' | 'right') => {
      if (event.button !== 0) return
      event.stopPropagation()
      event.preventDefault()
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
      dragRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        baseDuration: transition.duration,
        edge,
        moved: false
      }
    },
    [transition.duration]
  )

  const onPointerMove = useCallback(
    (event: React.PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return
      const dx = event.clientX - drag.startClientX
      if (Math.abs(dx) > 2) drag.moved = true
      // The chip stays centered on the cut, so moving one edge by dx changes
      // the duration by 2·dx (symmetric growth).
      const deltaSeconds = ((drag.edge === 'right' ? dx : -dx) * 2) / pxPerSecond
      const next = Math.max(MIN_TRANSITION_DURATION_SECONDS, drag.baseDuration + deltaSeconds)
      commitDuration(next, true)
    },
    [commitDuration, pxPerSecond]
  )

  const onPointerUp = useCallback(
    (event: React.PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return
      dragRef.current = null
      if (drag.moved) store.getState().endGesture()
    },
    [store]
  )

  return (
    <>
      <div
        className="group absolute top-0 z-10 flex h-3.5 items-center justify-center rounded-b border border-fuchsia-300/50 bg-fuchsia-500/70 text-[9px] font-semibold leading-none text-white hover:bg-fuchsia-400/80"
        style={{ left: leftPx, width: widthPx }}
        title={`${TYPE_LABELS[transition.type]} · ${transition.duration.toFixed(2)}s — drag edges to resize, click to edit`}
        onPointerDown={(event) => event.stopPropagation()}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={(event) => {
          if (dragRef.current?.moved) return
          setEditorAnchor(event.currentTarget as HTMLElement)
        }}
      >
        <span className="pointer-events-none">{TYPE_GLYPHS[transition.type]}</span>
        <div
          className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize rounded-bl group-hover:bg-white/40"
          onPointerDown={(event) => onEdgePointerDown(event, 'left')}
        />
        <div
          className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize rounded-br group-hover:bg-white/40"
          onPointerDown={(event) => onEdgePointerDown(event, 'right')}
        />
      </div>
      {editorAnchor ? (
        <Popover anchorEl={editorAnchor} onClose={() => setEditorAnchor(null)} className="w-52 p-2">
          <div className="flex flex-col gap-2 text-xs">
            <label className="flex flex-col gap-1 text-neutral-400">
              Type
              <select
                className="rounded border border-white/[0.1] bg-neutral-900 px-1.5 py-1 text-neutral-200"
                value={transition.type}
                onChange={(event) => {
                  try {
                    store.getState().commit({
                      type: 'setTransition',
                      trackId: transition.trackId,
                      leftClipId: transition.leftClipId,
                      rightClipId: transition.rightClipId,
                      transition: {
                        type: event.target.value as CutTransition['type'],
                        duration: transition.duration
                      }
                    })
                  } catch {
                    // refused — keep current
                  }
                }}
              >
                {TRANSITION_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {TYPE_LABELS[type]}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-neutral-400">
              Duration (s)
              <input
                type="number"
                min={MIN_TRANSITION_DURATION_SECONDS}
                step={0.1}
                className="rounded border border-white/[0.1] bg-neutral-900 px-1.5 py-1 text-neutral-200"
                value={transition.duration}
                onChange={(event) => {
                  const value = Number(event.target.value)
                  if (Number.isFinite(value) && value >= MIN_TRANSITION_DURATION_SECONDS) {
                    commitDuration(value, false)
                  }
                }}
              />
            </label>
            <button
              className="rounded border border-red-400/40 px-2 py-1 text-red-300 hover:bg-red-400/10"
              onClick={() => {
                setEditorAnchor(null)
                try {
                  store.getState().commit({
                    type: 'setTransition',
                    trackId: transition.trackId,
                    leftClipId: transition.leftClipId,
                    rightClipId: transition.rightClipId,
                    transition: null
                  })
                } catch {
                  // already gone
                }
              }}
            >
              Remove transition
            </button>
          </div>
        </Popover>
      ) : null}
    </>
  )
}
