import { Lock, LockOpen, Plus, Volume2, VolumeX } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { EditorTrack } from '@shared/editor/document'
import { ContextMenu, ContextMenuItem, toast } from '../../../ui/kit'
import { useEditor, useEditorStore } from '../store/context'
import { removeTrackEligibility } from './trackMenu'

export const TRACK_HEIGHT_PX = 48

export function TrackHeaderColumn({
  rulerHeight,
  scrollRef
}: {
  rulerHeight: number
  scrollRef: React.MutableRefObject<HTMLDivElement | null>
}) {
  const tracks = useEditor((state) => state.doc.timeline.tracks)
  const store = useEditorStore()
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; trackId: string } | null>(null)
  // Header drag-reorder (RF-EDIT W7 → moveTrack op): index of the row being
  // dragged and the boundary the drop indicator sits on.
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const columnRef = useRef<HTMLDivElement | null>(null)
  const rowsRef = useRef<HTMLDivElement | null>(null)

  // Freeze-pane vertical sync: header rows mirror the timeline's scrollTop
  // (imperative transform, no React state per scroll frame — the playhead
  // discipline). Without this the headers stay put while the rows scroll and
  // every mute/lock button aligns with the WRONG track.
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    const sync = (): void => {
      if (rowsRef.current) {
        rowsRef.current.style.transform = `translateY(${-container.scrollTop}px)`
      }
    }
    sync() // the container may already be scrolled when we mount
    container.addEventListener('scroll', sync, { passive: true })
    return () => container.removeEventListener('scroll', sync)
  }, [scrollRef])

  const toggle = (track: EditorTrack, key: 'muted' | 'locked'): void => {
    store.getState().commit({
      type: 'setTrackProps',
      trackId: track.id,
      [key]: !track[key]
    })
  }

  const addTrack = (type: 'video' | 'audio' | 'text'): void => {
    const state = store.getState()
    const existing = state.doc.timeline.tracks.filter((track) => track.type === type)
    const prefix = type === 'video' ? 'V' : type === 'audio' ? 'A' : 'T'
    state.commit({
      type: 'addTrack',
      track: {
        id: globalThis.crypto.randomUUID(),
        type,
        name: `${prefix}${existing.length + 1}`,
        muted: false,
        locked: false,
        assemblyManaged: false
      }
    })
  }

  const removeTrack = (trackId: string): void => {
    try {
      store.getState().commit({ type: 'removeTrack', trackId })
    } catch (error) {
      // Surface a refused edit instead of swallowing it (RF-EDIT W1).
      toast({
        title: 'Edit refused',
        detail: error instanceof Error ? error.message : String(error),
        tone: 'warning'
      })
    }
  }

  const commitRename = (track: EditorTrack, name: string): void => {
    setRenamingId(null)
    const trimmed = name.trim()
    if (trimmed && trimmed !== track.name) {
      store.getState().commit({ type: 'setTrackProps', trackId: track.id, name: trimmed })
    }
  }

  /** Row index (clamped) for a drag pointer, measured from the first row.
   *  Measures the rows wrapper directly — its rect already carries the
   *  freeze-pane translateY, so this stays correct at any vertical scroll. */
  const rowIndexAtClientY = (clientY: number): number => {
    const rows = rowsRef.current
    if (!rows) return 0
    const top = rows.getBoundingClientRect().top
    return Math.max(
      0,
      Math.min(Math.round((clientY - top) / TRACK_HEIGHT_PX), tracks.length)
    )
  }

  const beginReorder = (event: React.PointerEvent, index: number): void => {
    // Ctrl-left-click is the macOS context-menu gesture — it must open the
    // menu, never arm a reorder that a later pointerup would commit.
    if (event.button !== 0 || event.ctrlKey) return
    // Buttons and the rename input keep their own pointer behavior.
    if ((event.target as HTMLElement).closest('button, input')) return
    event.preventDefault()
    setDragIndex(index)
    setDropIndex(null)
    const onMove = (move: PointerEvent): void => setDropIndex(rowIndexAtClientY(move.clientY))
    const onUp = (up: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      const boundary = rowIndexAtClientY(up.clientY)
      setDragIndex(null)
      setDropIndex(null)
      // Boundary N means "before row N": moving down needs the -1 for the
      // removed row; same-position drops are no-ops.
      const toIndex = boundary > index ? boundary - 1 : boundary
      if (toIndex === index) return
      const track = store.getState().doc.timeline.tracks[index]
      if (!track) return
      store.getState().commit({ type: 'moveTrack', trackId: track.id, toIndex })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <div
      ref={columnRef}
      className="relative w-36 shrink-0 overflow-hidden border-r border-white/[0.08] bg-white/[0.02]"
    >
      {/* Corner block — frozen like the ruler chrome; rows slide UNDER it. */}
      <div style={{ height: rulerHeight }} className="relative z-10 flex items-end justify-end gap-1 border-b border-white/[0.08] bg-neutral-950 p-1">
        <button
          className="rounded border border-white/[0.08] px-1 text-[10px] text-neutral-400 hover:bg-white/[0.08]"
          onClick={() => addTrack('video')}
          title="Add video track"
        >
          <Plus className="inline h-3 w-3" />V
        </button>
        <button
          className="rounded border border-white/[0.08] px-1 text-[10px] text-neutral-400 hover:bg-white/[0.08]"
          onClick={() => addTrack('audio')}
          title="Add audio track"
        >
          <Plus className="inline h-3 w-3" />A
        </button>
        <button
          className="rounded border border-white/[0.08] px-1 text-[10px] text-neutral-400 hover:bg-white/[0.08]"
          onClick={() => addTrack('text')}
          title="Add text track (titles/captions)"
        >
          <Plus className="inline h-3 w-3" />T
        </button>
      </div>
      {/* Rows — translated by the freeze-pane scroll sync (see useEffect above).
          The drop indicator lives inside so it translates for free. */}
      <div ref={rowsRef} className="relative will-change-transform">
      {tracks.map((track, index) => (
        <div
          key={track.id}
          className={`flex select-none items-center justify-between border-b border-white/[0.06] px-2 ${
            dragIndex === index ? 'bg-white/[0.06]' : ''
          } ${dragIndex !== null ? 'cursor-grabbing' : 'cursor-grab'}`}
          style={{ height: TRACK_HEIGHT_PX }}
          onPointerDown={(event) => beginReorder(event, index)}
          onContextMenu={(event) => {
            event.preventDefault()
            setMenu({ x: event.clientX, y: event.clientY, trackId: track.id })
          }}
        >
          <div className="min-w-0">
            {renamingId === track.id ? (
              <input
                autoFocus
                defaultValue={track.name}
                className="w-24 rounded border border-white/[0.2] bg-black/40 px-1 text-xs text-neutral-100 outline-none"
                onBlur={(event) => commitRename(track, event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commitRename(track, event.currentTarget.value)
                  if (event.key === 'Escape') setRenamingId(null)
                  event.stopPropagation()
                }}
              />
            ) : (
              <div
                className="truncate text-xs text-neutral-200"
                title="Double-click to rename"
                onDoubleClick={() => setRenamingId(track.id)}
              >
                {track.name}
              </div>
            )}
            {track.assemblyManaged ? (
              <div className="text-[9px] uppercase tracking-wide text-neutral-500">assembly</div>
            ) : null}
          </div>
          <div className="flex gap-1 text-neutral-500">
            <button onClick={() => toggle(track, 'muted')} title={track.muted ? 'Unmute' : 'Mute'}>
              {track.muted ? <VolumeX className="h-3.5 w-3.5 text-red-400" /> : <Volume2 className="h-3.5 w-3.5" />}
            </button>
            <button onClick={() => toggle(track, 'locked')} title={track.locked ? 'Unlock' : 'Lock'}>
              {track.locked ? <Lock className="h-3.5 w-3.5 text-amber-400" /> : <LockOpen className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      ))}
      {/* Reorder drop indicator — positioned in row space, rides the translate */}
      {dragIndex !== null && dropIndex !== null ? (
        <div
          className="pointer-events-none absolute left-0 right-0 z-10 h-0.5 bg-cyan-300 shadow-[0_0_6px_rgba(103,232,249,0.8)]"
          style={{ top: dropIndex * TRACK_HEIGHT_PX - 1 }}
        />
      ) : null}
      </div>
      {menu ? (
        <TrackContextMenu
          x={menu.x}
          y={menu.y}
          trackId={menu.trackId}
          onClose={() => setMenu(null)}
          onRename={() => setRenamingId(menu.trackId)}
          onRemove={() => removeTrack(menu.trackId)}
        />
      ) : null}
    </div>
  )
}

function TrackContextMenu({
  x,
  y,
  trackId,
  onClose,
  onRename,
  onRemove
}: {
  x: number
  y: number
  trackId: string
  onClose: () => void
  onRename: () => void
  onRemove: () => void
}) {
  const doc = useEditor((state) => state.doc)
  const track = doc.timeline.tracks.find((candidate) => candidate.id === trackId)
  // If the doc changes under the open menu and the track is gone (undo, sync),
  // CLOSE rather than just hide — otherwise a redo restoring the same id would
  // resurrect the menu at its stale position.
  useEffect(() => {
    if (!track) onClose()
  }, [track, onClose])
  if (!track) return null
  const eligibility = removeTrackEligibility(doc, trackId)
  return (
    <ContextMenu x={x} y={y} onClose={onClose}>
      <ContextMenuItem
        onSelect={() => {
          onClose()
          onRename()
        }}
      >
        Rename
      </ContextMenuItem>
      <ContextMenuItem
        danger
        disabled={!eligibility.allowed}
        title={eligibility.reason}
        onSelect={() => {
          onClose()
          onRemove()
        }}
      >
        Remove track
      </ContextMenuItem>
    </ContextMenu>
  )
}
