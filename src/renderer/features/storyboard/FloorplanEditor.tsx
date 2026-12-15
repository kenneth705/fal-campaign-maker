import { useEffect, useId, useRef, useState } from 'react'
import type { Floorplan, FloorplanItem } from '@shared/domain/floorplan'
import { Button } from '../../ui/kit'

const EMPTY: Floorplan = { version: 1, items: [] }
const clamp = (value: number) => Math.max(0, Math.min(1, value))

/** A normalized plan, independent of scene image resolution. One drag = one undo. */
export function FloorplanEditor({
  value,
  onCommit
}: {
  value: Floorplan | null | undefined
  onCommit: (value: Floorplan) => Promise<boolean>
}) {
  const [layout, setLayout] = useState(value ?? EMPTY)
  const [selected, setSelected] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [, refreshHistory] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const undo = useRef<Floorplan[]>([])
  const redo = useRef<Floorplan[]>([])
  const current = useRef(layout)
  current.current = layout
  const drag = useRef<{ before: Floorplan; id: string; endpoint: boolean } | null>(null)
  const svg = useRef<SVGSVGElement>(null)
  const saved = useRef(JSON.stringify(value ?? EMPTY))
  const pending = useRef<string | null>(null)
  const epoch = useRef(0)
  const gridId = useId()
  useEffect(() => {
    const encoded = JSON.stringify(value ?? EMPTY)
    if (encoded !== saved.current) {
      if (encoded !== pending.current) {
        epoch.current += 1
        drag.current = null
        undo.current = []
        redo.current = []
        setSelected(null)
        setError(null)
      }
      current.current = value ?? EMPTY
      setLayout(value ?? EMPTY)
      saved.current = encoded
    }
  }, [value])
  const commit = async (next: Floorplan, previous = layout, history = true) => {
    if (pending.current !== null) return false
    if (JSON.stringify(next) === JSON.stringify(previous)) return true
    const commitEpoch = epoch.current
    pending.current = JSON.stringify(next)
    setBusy(true)
    setError(null)
    setLayout(next)
    try {
      if (!(await onCommit(next)))
        throw new Error('The floor plan was not saved. Your previous plan is still intact.')
      if (commitEpoch !== epoch.current) return false
      if (history) {
        undo.current.push(previous)
        redo.current = []
      }
      saved.current = JSON.stringify(next)
      return true
    } catch (failure) {
      if (commitEpoch === epoch.current) {
        current.current = previous
        setLayout(previous)
        setError(failure instanceof Error ? failure.message : String(failure))
      }
      return false
    } finally {
      pending.current = null
      setBusy(false)
    }
  }
  const travel = async (direction: 'undo' | 'redo') => {
    const source = direction === 'undo' ? undo.current : redo.current
    const target = direction === 'undo' ? redo.current : undo.current
    const next = source.at(-1)
    if (!next) return
    if (await commit(next, layout, false)) {
      source.pop()
      target.push(layout)
      refreshHistory((version) => version + 1)
    }
  }
  const add = (kind: FloorplanItem['kind']) => {
    const item: FloorplanItem = {
      id: crypto.randomUUID(),
      kind,
      label: label.trim() || kind,
      x: 0.3,
      y: 0.5,
      x2: 0.7,
      y2: 0.5,
      angle: 0
    }
    setSelected(item.id)
    void commit({ ...layout, items: [...layout.items, item] })
  }
  const point = (event: React.PointerEvent) => {
    const bounds = svg.current!.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return null
    return {
      x: clamp((event.clientX - bounds.left) / bounds.width),
      y: clamp((event.clientY - bounds.top) / bounds.height)
    }
  }
  const move = (event: React.PointerEvent) => {
    const gesture = drag.current
    if (!gesture) return
    const p = point(event)
    if (!p) return
    const next = {
      ...current.current,
      items: current.current.items.map((item) =>
        item.id !== gesture.id
          ? item
          : gesture.endpoint
            ? { ...item, x2: p.x, y2: p.y }
            : { ...item, ...p }
      )
    }
    current.current = next
    setLayout(next)
  }
  const finish = () => {
    const gesture = drag.current
    if (!gesture) return
    drag.current = null
    void commit(current.current, gesture.before)
  }
  return (
    <div className="space-y-2 rounded border border-white/10 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-neutral-400">
          Label{' '}
          <input
            maxLength={100}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            className="ml-2 rounded bg-white/5 px-2 py-1 text-neutral-100"
            placeholder="Mara, window, camera A…"
          />
        </label>
        {(['wall', 'character', 'prop', 'camera', 'axis'] as const).map((kind) => (
          <Button
            key={kind}
            size="sm"
            disabled={busy || layout.items.length >= 100}
            onClick={() => add(kind)}
          >
            + {kind}
          </Button>
        ))}
        <Button
          size="sm"
          disabled={busy || !undo.current.length}
          onClick={() => void travel('undo')}
        >
          Undo
        </Button>
        <Button
          size="sm"
          disabled={busy || !redo.current.length}
          onClick={() => void travel('redo')}
        >
          Redo
        </Button>
      </div>
      <svg
        ref={svg}
        viewBox="0 0 600 360"
        preserveAspectRatio="none"
        tabIndex={0}
        role="application"
        aria-label="Scene floor plan. Select an item and use arrow keys to move; Alt arrows rotate cameras; Delete removes."
        className="h-64 w-full touch-none rounded bg-neutral-950 outline-none focus:ring-1 focus:ring-accent"
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={() => {
          if (drag.current) {
            current.current = drag.current.before
            setLayout(drag.current.before)
          }
          drag.current = null
        }}
        onKeyDown={(event) => {
          if (busy || event.nativeEvent.isComposing) return
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
            event.preventDefault()
            void travel(event.shiftKey ? 'redo' : 'undo')
            return
          }
          const item = layout.items.find((entry) => entry.id === selected)
          if (!item) return
          if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault()
            void commit({ ...layout, items: layout.items.filter((entry) => entry.id !== item.id) })
            return
          }
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
          event.preventDefault()
          const step = event.shiftKey ? 0.05 : 0.01
          const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
          const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
          const moved =
            event.altKey && item.kind === 'camera'
              ? { ...item, angle: (item.angle + (dx + dy > 0 ? 5 : -5) + 360) % 360 }
              : {
                  ...item,
                  x: clamp(item.x + dx),
                  y: clamp(item.y + dy),
                  x2: clamp(item.x2 + dx),
                  y2: clamp(item.y2 + dy)
                }
          void commit({
            ...layout,
            items: layout.items.map((entry) => (entry.id === item.id ? moved : entry))
          })
        }}
      >
        <defs>
          <pattern id={gridId} width="30" height="30" patternUnits="userSpaceOnUse">
            <path d="M30 0H0V30" fill="none" stroke="#262626" />
          </pattern>
        </defs>
        <rect width="600" height="360" fill={`url(#${gridId})`} />
        {layout.items.map((item) => {
          const color =
            item.id === selected
              ? '#fbbf24'
              : item.kind === 'character'
                ? '#a78bfa'
                : item.kind === 'camera'
                  ? '#22d3ee'
                  : '#a3a3a3'
          const begin = (event: React.PointerEvent, endpoint = false) => {
            if (busy) return
            event.preventDefault()
            event.stopPropagation()
            svg.current?.focus()
            svg.current?.setPointerCapture(event.pointerId)
            setSelected(item.id)
            drag.current = { before: layout, id: item.id, endpoint }
          }
          return (
            <g key={item.id}>
              {(item.kind === 'wall' || item.kind === 'axis') && (
                <line
                  x1={item.x * 600}
                  y1={item.y * 360}
                  x2={item.x2 * 600}
                  y2={item.y2 * 360}
                  stroke={color}
                  strokeWidth={item.kind === 'axis' ? 2 : 5}
                  strokeDasharray={item.kind === 'axis' ? '8 5' : undefined}
                  onPointerDown={(event) => begin(event)}
                />
              )}
              {item.kind === 'camera' && (
                <path
                  d="M0 0L42 -22L42 22Z"
                  transform={`translate(${item.x * 600} ${item.y * 360}) rotate(${item.angle})`}
                  fill="#22d3ee22"
                  stroke={color}
                  onPointerDown={(event) => begin(event)}
                />
              )}
              <circle
                cx={item.x * 600}
                cy={item.y * 360}
                r={item.kind === 'character' ? 9 : 6}
                fill={color}
                onPointerDown={(event) => begin(event)}
              />
              {(item.kind === 'wall' || item.kind === 'axis') && (
                <circle
                  cx={item.x2 * 600}
                  cy={item.y2 * 360}
                  r={6}
                  fill={color}
                  onPointerDown={(event) => begin(event, true)}
                />
              )}
              <text
                x={item.x * 600 + 11}
                y={item.y * 360 - 10}
                fill={color}
                fontSize={12}
                pointerEvents="none"
              >
                {item.label}
              </text>
            </g>
          )
        })}
      </svg>
      <p className="text-[11px] text-neutral-500">
        Drag points to place walls, cast, props, cameras and the action axis. Arrow keys move; Alt +
        arrow rotates a camera. Changes mark existing setup stills stale.
      </p>
      {error && (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      )}
    </div>
  )
}
