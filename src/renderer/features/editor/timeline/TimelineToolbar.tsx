import { useEditor, useEditorStore } from '../store/context'
import type { TransportEngine } from '../playback/transport'
import { showShortcutsDialog } from '../actions/keybindings'
import { insertTitleAtPlayhead } from '../lib/insertTextClip'
import { zoomTimeline, zoomToFit } from './zoomControl'

/** Clickable tool strip (RF-EDIT W1) — replaces the read-only indicator spans.
 *  Keyboard shortcuts stay authoritative; this is the discoverable mirror. */
export function TimelineToolbar({
  engine,
  timelineScrollRef
}: {
  engine: TransportEngine
  timelineScrollRef: React.RefObject<HTMLDivElement | null>
}) {
  const store = useEditorStore()
  const tool = useEditor((state) => state.session.tool)
  const snapEnabled = useEditor((state) => state.session.snapEnabled)

  const toolButton = (
    value: 'select' | 'ripple' | 'razor' | 'slip' | 'roll',
    label: string,
    activeClass: string
  ) => (
    <button
      className={`rounded px-1.5 py-0.5 hover:bg-white/[0.08] ${
        tool === value ? activeClass : 'text-neutral-500'
      }`}
      title={`${label} tool`}
      onClick={() => store.getState().setSession({ tool: value })}
    >
      {label}
    </button>
  )

  return (
    <div className="flex items-center gap-1">
      {toolButton('select', 'Select (V)', 'bg-white/[0.08] text-neutral-200')}
      {toolButton('ripple', 'Ripple (R)', 'bg-white/[0.08] text-amber-300')}
      {toolButton('razor', 'Razor (C)', 'bg-white/[0.08] text-cyan-300')}
      {toolButton('slip', 'Slip (Y)', 'bg-white/[0.08] text-fuchsia-300')}
      {toolButton('roll', 'Roll (T)', 'bg-white/[0.08] text-orange-300')}
      <button
        className={`rounded px-1.5 py-0.5 hover:bg-white/[0.08] ${
          snapEnabled ? 'text-neutral-200' : 'text-neutral-700'
        }`}
        title={snapEnabled ? 'Snapping on — click to disable (N)' : 'Snapping off — click to enable (N)'}
        onClick={() => store.getState().setSession({ snapEnabled: !snapEnabled })}
      >
        Snap (N)
      </button>
      <span className="mx-1 h-3.5 w-px bg-white/[0.1]" />
      <button
        className="rounded px-1.5 py-0.5 text-neutral-400 hover:bg-white/[0.08]"
        title="Zoom out (−)"
        onClick={() =>
          zoomTimeline(store, timelineScrollRef.current, 1 / 1.25, {
            playheadTime: engine.currentTime
          })
        }
      >
        −
      </button>
      <button
        className="rounded px-1.5 py-0.5 text-neutral-400 hover:bg-white/[0.08]"
        title="Zoom in (+)"
        onClick={() =>
          zoomTimeline(store, timelineScrollRef.current, 1.25, {
            playheadTime: engine.currentTime
          })
        }
      >
        +
      </button>
      <button
        className="rounded px-1.5 py-0.5 text-neutral-400 hover:bg-white/[0.08]"
        title="Zoom to fit the whole timeline"
        onClick={() => zoomToFit(store, timelineScrollRef.current)}
      >
        Fit
      </button>
      <span className="mx-1 h-3.5 w-px bg-white/[0.1]" />
      <button
        className="rounded px-1.5 py-0.5 text-violet-300 hover:bg-white/[0.08]"
        title="Add a title at the playhead"
        onClick={() => {
          const clipId = insertTitleAtPlayhead(store, engine.currentTime)
          if (clipId) store.getState().select([clipId])
        }}
      >
        + Title
      </button>
      <span className="mx-1 h-3.5 w-px bg-white/[0.1]" />
      <button
        className="rounded px-1.5 py-0.5 text-neutral-400 hover:bg-white/[0.08]"
        title="Keyboard shortcuts (?)"
        onClick={() => showShortcutsDialog()}
      >
        ⌘?
      </button>
    </div>
  )
}
