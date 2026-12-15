import { useCallback, useRef, useState } from 'react'
import type { EditorMarker } from '@shared/editor/document'
import { ContextMenu, ContextMenuItem, Popover } from '../../../ui/kit'
import { useEditorStore } from '../store/context'

const MARKER_STYLES: Record<EditorMarker['kind'], string> = {
  act: 'bg-amber-400 text-amber-950',
  scene: 'bg-sky-400/80 text-sky-950',
  user: 'bg-fuchsia-400/80 text-fuchsia-950'
}

/**
 * Marker lane v2 (RF-EDIT W3): user markers are draggable (one undo entry per
 * drag), double-click renames, right-click offers rename/delete. Act/scene
 * markers stay assembly-owned and read-only (the reducer enforces it too).
 */
export function MarkerLane({
  markers,
  pxPerSecond,
  width
}: {
  markers: EditorMarker[]
  pxPerSecond: number
  width: number
}) {
  const store = useEditorStore()
  const [menu, setMenu] = useState<{ x: number; y: number; markerId: string } | null>(null)
  const [renaming, setRenaming] = useState<{ anchor: HTMLElement; markerId: string } | null>(null)
  const dragRef = useRef<{ pointerId: number; markerId: string; startClientX: number; baseTime: number; moved: boolean } | null>(null)

  const onMarkerPointerDown = useCallback(
    (event: React.PointerEvent, marker: EditorMarker) => {
      if (event.button !== 0 || marker.kind !== 'user') return
      event.stopPropagation()
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
      dragRef.current = {
        pointerId: event.pointerId,
        markerId: marker.id,
        startClientX: event.clientX,
        baseTime: marker.time,
        moved: false
      }
    },
    []
  )

  const onPointerMove = useCallback(
    (event: React.PointerEvent) => {
      const drag = dragRef.current
      if (!drag || event.pointerId !== drag.pointerId) return
      const deltaSeconds = (event.clientX - drag.startClientX) / pxPerSecond
      if (Math.abs(deltaSeconds * pxPerSecond) > 2) drag.moved = true
      try {
        store.getState().transient({
          type: 'updateMarker',
          markerId: drag.markerId,
          time: Math.max(0, drag.baseTime + deltaSeconds)
        })
      } catch {
        // refused — hold last valid position
      }
    },
    [store, pxPerSecond]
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

  const renameTarget = renaming ? markers.find((m) => m.id === renaming.markerId) : undefined

  return (
    <div className="relative h-5 border-b border-white/[0.06]" style={{ width }}>
      {markers.map((marker) => (
        <div
          key={marker.id}
          className={`absolute top-0 flex h-full items-center ${marker.kind === 'user' ? 'cursor-grab' : ''}`}
          style={{ left: marker.time * pxPerSecond }}
          title={`${marker.kind}: ${marker.name}${marker.kind === 'user' ? ' — drag to move, double-click to rename' : ''}`}
          onPointerDown={(event) => onMarkerPointerDown(event, marker)}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={(event) => {
            if (marker.kind !== 'user') return
            event.stopPropagation()
            setRenaming({ anchor: event.currentTarget as HTMLElement, markerId: marker.id })
          }}
          onContextMenu={(event) => {
            if (marker.kind !== 'user') return
            event.preventDefault()
            event.stopPropagation()
            setMenu({ x: event.clientX, y: event.clientY, markerId: marker.id })
          }}
        >
          <div className={`h-full w-px ${marker.kind === 'act' ? 'bg-amber-400' : marker.kind === 'scene' ? 'bg-sky-400/70' : 'bg-fuchsia-400/70'}`} />
          <span
            className={`ml-0.5 max-w-32 truncate rounded-sm px-1 text-[9px] font-medium leading-3 ${MARKER_STYLES[marker.kind]} ${marker.kind === 'scene' ? 'opacity-80' : ''}`}
          >
            {marker.name}
          </span>
        </div>
      ))}
      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          <ContextMenuItem
            onSelect={() => {
              const anchor = document.querySelector<HTMLElement>('[data-timeline-scroll]')
              setMenu(null)
              if (anchor) setRenaming({ anchor, markerId: menu.markerId })
            }}
          >
            Rename…
          </ContextMenuItem>
          <ContextMenuItem
            danger
            onSelect={() => {
              try {
                store.getState().commit({ type: 'removeMarker', markerId: menu.markerId })
              } catch {
                // already gone
              }
              setMenu(null)
            }}
          >
            Delete marker
          </ContextMenuItem>
        </ContextMenu>
      ) : null}
      {renaming && renameTarget ? (
        <Popover anchorEl={renaming.anchor} onClose={() => setRenaming(null)} className="p-2">
          <form
            onSubmit={(event) => {
              event.preventDefault()
              const input = (event.currentTarget.elements.namedItem('name') as HTMLInputElement | null)?.value.trim()
              if (input) {
                try {
                  store.getState().commit({ type: 'updateMarker', markerId: renaming.markerId, name: input })
                } catch {
                  // refused — keep old name
                }
              }
              setRenaming(null)
            }}
          >
            <input
              name="name"
              autoFocus
              defaultValue={renameTarget.name}
              className="w-44 rounded border border-white/[0.1] bg-neutral-900 px-1.5 py-1 text-xs text-neutral-200"
              onKeyDown={(event) => event.stopPropagation()}
            />
          </form>
        </Popover>
      ) : null}
    </div>
  )
}
