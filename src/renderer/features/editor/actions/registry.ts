import { toast } from '../../../ui/kit'
import type { StoreApi } from 'zustand'
import { applyOp } from '@shared/editor/ops'
import { clipEnd, clipsAtTime, timelineDuration } from '@shared/editor/query'
import type { TransportEngine } from '../playback/transport'
import type { EditorStoreState } from '../store/types'
import { zoomTimeline } from '../timeline/zoomControl'
import { copySelection, duplicateSelection, pasteAt } from './clipboard'
import { showShortcutsDialog } from './keybindings'

/**
 * Editor action registry (RF-EDIT W7): every keyboard-reachable edit as a
 * named, remappable action. Default bindings seed the pre-registry shortcut
 * set exactly — keyboard-parity.test.ts is the characterization gate.
 * Registry order matters only for chord conflicts (later wins).
 */

export interface EditorActionContext {
  store: StoreApi<EditorStoreState>
  engine: TransportEngine
  timelineScrollRef?: React.RefObject<HTMLDivElement | null>
  /** Per-mount transport ramp state (J/L doubling, reset by K/Space). */
  shuttle: { speed: number }
}

export interface EditorAction {
  id: string
  title: string
  group: 'Transport' | 'Edit' | 'Clipboard' | 'Tools' | 'View'
  defaultBindings: string[]
  run: (ctx: EditorActionContext) => void
}

const MIN_SPLIT_MARGIN = 0.01

function splitAtPlayhead(ctx: EditorActionContext): void {
  const state = ctx.store.getState()
  const time = ctx.engine.currentTime
  const selected = [...state.session.selection]
  const targets = selected.length ? selected : clipsAtTime(state.doc, time).map((clip) => clip.id)
  if (targets.length) {
    try {
      state.commit({ type: 'splitClips', time, clipIds: targets })
    } catch {
      // nothing splittable at the playhead — ignore
    }
  }
}

/** Q/W: trim the playhead-spanning targets so only one side survives. */
function splitSide(ctx: EditorActionContext, keep: 'right' | 'left'): void {
  const state = ctx.store.getState()
  const time = ctx.engine.currentTime
  const selected = [...state.session.selection]
  const pool = selected.length
    ? state.doc.timeline.clips.filter((clip) => selected.includes(clip.id))
    : clipsAtTime(state.doc, time)
  const targets = pool.filter(
    (clip) =>
      time > clip.timelineStart + MIN_SPLIT_MARGIN && time < clipEnd(clip) - MIN_SPLIT_MARGIN
  )
  if (targets.length === 0) return
  try {
    state.applyExternal((doc) => {
      let next = doc
      for (const clip of targets) {
        next = applyOp(next, {
          type: 'trimClip',
          clipId: clip.id,
          edge: keep === 'right' ? 'start' : 'end',
          delta: keep === 'right' ? time - clip.timelineStart : time - clipEnd(clip),
          ripple: false
        })
      }
      return next
    })
  } catch {
    // locked track — leave untouched
  }
}

function removeSelection(ctx: EditorActionContext, ripple: boolean): void {
  const state = ctx.store.getState()
  const clipIds = [...state.session.selection]
  if (clipIds.length === 0) {
    // No clips selected: Delete on a selected GAP ripple-closes it.
    const gap = state.session.selectedGap
    if (gap) {
      try {
        state.commit({ type: 'closeGap', ...gap })
      } catch {
        // blocked by a spanning clip — leave the timeline untouched
      }
      state.setSession({ selectedGap: null })
    }
    return
  }
  try {
    state.commit({ type: 'removeClips', clipIds, ripple })
    state.select([], 'replace')
  } catch {
    // ripple blocked by a spanning clip — leave the timeline untouched
  }
}

function zoomBy(ctx: EditorActionContext, factor: number): void {
  zoomTimeline(ctx.store, ctx.timelineScrollRef?.current ?? null, factor, {
    playheadTime: ctx.engine.currentTime
  })
}

export const EDITOR_ACTIONS: EditorAction[] = [
  // --- Transport ------------------------------------------------------------
  {
    id: 'transport.togglePlay',
    title: 'Play / pause',
    group: 'Transport',
    defaultBindings: ['Space'],
    run: (ctx) => {
      ctx.shuttle.speed = 0
      ctx.engine.togglePlay()
    }
  },
  {
    id: 'transport.shuttleReverse',
    title: 'Shuttle backward (doubles)',
    group: 'Transport',
    defaultBindings: ['J'],
    run: (ctx) => {
      ctx.shuttle.speed = ctx.shuttle.speed < 0 ? ctx.shuttle.speed * 2 : -1
      ctx.engine.setShuttle(Math.max(ctx.shuttle.speed, -8))
    }
  },
  {
    id: 'transport.stop',
    title: 'Stop',
    group: 'Transport',
    defaultBindings: ['K'],
    run: (ctx) => {
      ctx.shuttle.speed = 0
      ctx.engine.pause()
    }
  },
  {
    id: 'transport.shuttleForward',
    title: 'Shuttle forward (doubles)',
    group: 'Transport',
    defaultBindings: ['L'],
    run: (ctx) => {
      ctx.shuttle.speed = ctx.shuttle.speed > 0 ? ctx.shuttle.speed * 2 : 1
      ctx.engine.setShuttle(Math.min(ctx.shuttle.speed, 8))
    }
  },
  {
    id: 'transport.stepBack',
    title: 'Step 1 frame back',
    group: 'Transport',
    defaultBindings: ['ArrowLeft'],
    run: (ctx) => ctx.engine.stepFrames(-1)
  },
  {
    id: 'transport.stepForward',
    title: 'Step 1 frame forward',
    group: 'Transport',
    defaultBindings: ['ArrowRight'],
    run: (ctx) => ctx.engine.stepFrames(1)
  },
  {
    id: 'transport.stepBack10',
    title: 'Step 10 frames back',
    group: 'Transport',
    defaultBindings: ['Shift+ArrowLeft'],
    run: (ctx) => ctx.engine.stepFrames(-10)
  },
  {
    id: 'transport.stepForward10',
    title: 'Step 10 frames forward',
    group: 'Transport',
    defaultBindings: ['Shift+ArrowRight'],
    run: (ctx) => ctx.engine.stepFrames(10)
  },
  {
    id: 'transport.goToStart',
    title: 'Go to start',
    group: 'Transport',
    defaultBindings: ['Home'],
    run: (ctx) => {
      ctx.engine.pause()
      ctx.engine.seek(0)
    }
  },
  {
    id: 'transport.goToEnd',
    title: 'Go to end',
    group: 'Transport',
    defaultBindings: ['End'],
    run: (ctx) => {
      ctx.engine.pause()
      ctx.engine.seek(timelineDuration(ctx.store.getState().doc))
    }
  },
  {
    id: 'marks.setIn',
    title: 'Set in point',
    group: 'Transport',
    defaultBindings: ['I'],
    run: (ctx) => ctx.store.getState().setSession({ inPoint: ctx.engine.currentTime })
  },
  {
    id: 'marks.setOut',
    title: 'Set out point',
    group: 'Transport',
    defaultBindings: ['O'],
    run: (ctx) => ctx.store.getState().setSession({ outPoint: ctx.engine.currentTime })
  },
  {
    id: 'markers.add',
    title: 'Add marker at playhead',
    group: 'Transport',
    defaultBindings: ['M'],
    run: (ctx) =>
      ctx.store.getState().commit({
        type: 'addMarker',
        marker: {
          id: globalThis.crypto.randomUUID(),
          kind: 'user',
          name: 'Marker',
          time: ctx.engine.currentTime
        }
      })
  },
  // --- Edit -------------------------------------------------------------------
  {
    id: 'clips.split',
    title: 'Split at playhead',
    group: 'Edit',
    defaultBindings: ['Meta+K'],
    run: splitAtPlayhead
  },
  {
    id: 'clips.splitKeepRight',
    title: 'Split — keep right side',
    group: 'Edit',
    defaultBindings: ['Q'],
    run: (ctx) => splitSide(ctx, 'right')
  },
  {
    id: 'clips.splitKeepLeft',
    title: 'Split — keep left side',
    group: 'Edit',
    defaultBindings: ['W'],
    run: (ctx) => splitSide(ctx, 'left')
  },
  {
    id: 'clips.delete',
    title: 'Delete selection (or close selected gap)',
    group: 'Edit',
    defaultBindings: ['Delete', 'Backspace'],
    run: (ctx) => removeSelection(ctx, false)
  },
  {
    id: 'clips.rippleDelete',
    title: 'Ripple delete selection',
    group: 'Edit',
    defaultBindings: ['Shift+Delete', 'Shift+Backspace'],
    run: (ctx) => removeSelection(ctx, true)
  },
  {
    id: 'history.undo',
    title: 'Undo',
    group: 'Edit',
    defaultBindings: ['Meta+Z'],
    run: (ctx) => {
      void Promise.resolve(ctx.store.getState().undo()).catch((error: unknown) =>
        toast({
          title: 'Could not undo',
          detail: error instanceof Error ? error.message : String(error),
          tone: 'error'
        })
      )
    }
  },
  {
    id: 'history.redo',
    title: 'Redo',
    group: 'Edit',
    defaultBindings: ['Meta+Shift+Z'],
    run: (ctx) => {
      void Promise.resolve(ctx.store.getState().redo()).catch((error: unknown) =>
        toast({
          title: 'Could not redo',
          detail: error instanceof Error ? error.message : String(error),
          tone: 'error'
        })
      )
    }
  },
  // --- Clipboard ---------------------------------------------------------------
  {
    id: 'clipboard.copy',
    title: 'Copy selection',
    group: 'Clipboard',
    defaultBindings: ['Meta+C'],
    run: (ctx) => void copySelection(ctx.store)
  },
  {
    id: 'clipboard.paste',
    title: 'Paste at playhead (overwrite)',
    group: 'Clipboard',
    defaultBindings: ['Meta+V'],
    run: (ctx) => void pasteAt(ctx.store, ctx.engine.currentTime, { insert: false })
  },
  {
    id: 'clipboard.pasteInsert',
    title: 'Paste-insert at playhead (ripple)',
    group: 'Clipboard',
    defaultBindings: ['Meta+Shift+V'],
    run: (ctx) => void pasteAt(ctx.store, ctx.engine.currentTime, { insert: true })
  },
  {
    id: 'clipboard.duplicate',
    title: 'Duplicate selection',
    group: 'Clipboard',
    defaultBindings: ['Meta+D'],
    run: (ctx) => void duplicateSelection(ctx.store)
  },
  // --- Tools ---------------------------------------------------------------
  {
    id: 'tool.select',
    title: 'Select tool',
    group: 'Tools',
    defaultBindings: ['V'],
    run: (ctx) => ctx.store.getState().setSession({ tool: 'select' })
  },
  {
    id: 'tool.razor',
    title: 'Razor tool (toggles)',
    group: 'Tools',
    defaultBindings: ['C'],
    run: (ctx) => {
      const state = ctx.store.getState()
      state.setSession({ tool: state.session.tool === 'razor' ? 'select' : 'razor' })
    }
  },
  {
    id: 'tool.ripple',
    title: 'Ripple tool (toggles)',
    group: 'Tools',
    defaultBindings: ['R'],
    run: (ctx) => {
      const state = ctx.store.getState()
      state.setSession({ tool: state.session.tool === 'ripple' ? 'select' : 'ripple' })
    }
  },
  {
    id: 'tool.slip',
    title: 'Slip tool (toggles)',
    group: 'Tools',
    defaultBindings: ['Y'],
    run: (ctx) => {
      const state = ctx.store.getState()
      state.setSession({ tool: state.session.tool === 'slip' ? 'select' : 'slip' })
    }
  },
  {
    id: 'tool.roll',
    title: 'Roll tool (toggles)',
    group: 'Tools',
    defaultBindings: ['T'],
    run: (ctx) => {
      const state = ctx.store.getState()
      state.setSession({ tool: state.session.tool === 'roll' ? 'select' : 'roll' })
    }
  },
  {
    id: 'timeline.toggleSnap',
    title: 'Toggle snapping',
    group: 'Tools',
    defaultBindings: ['N'],
    run: (ctx) => {
      const state = ctx.store.getState()
      state.setSession({ snapEnabled: !state.session.snapEnabled })
    }
  },
  // --- View ------------------------------------------------------------------
  {
    id: 'timeline.zoomIn',
    title: 'Zoom in',
    group: 'View',
    defaultBindings: ['=', '+'],
    run: (ctx) => zoomBy(ctx, 1.25)
  },
  {
    id: 'timeline.zoomOut',
    title: 'Zoom out',
    group: 'View',
    defaultBindings: ['-'],
    run: (ctx) => zoomBy(ctx, 1 / 1.25)
  },
  {
    id: 'help.shortcuts',
    title: 'Show keyboard shortcuts',
    group: 'View',
    defaultBindings: ['?'],
    run: () => showShortcutsDialog()
  }
]

export const ACTION_BY_ID = new Map(EDITOR_ACTIONS.map((action) => [action.id, action]))
