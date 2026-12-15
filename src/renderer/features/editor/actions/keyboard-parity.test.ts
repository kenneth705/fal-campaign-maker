import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { audio, doc, video, PROJECT_ID } from '@shared/editor/test-fixtures'
import { timelineDuration } from '@shared/editor/query'
import type { TransportEngine } from '../playback/transport'
import type { EditorStoreState } from '../store/types'
import type { StoreApi } from 'zustand'

/**
 * RF-EDIT W7 keyboard-parity characterization: written against the
 * pre-registry useEditorKeyboard and green there FIRST; the action registry
 * replaced that hook and must keep every case byte-identical (only the mount
 * line changed, as authorized by the original header).
 */

const ipc = vi.hoisted(() => ({
  saveEditorDocumentById: vi.fn(),
  getEditorDocumentById: vi.fn(),
  listAssets: vi.fn(),
  getProjectSnapshot: vi.fn()
}))
vi.mock('../../../lib/ipc', () => ({ ipc }))

const zoomTimeline = vi.hoisted(() => vi.fn())
vi.mock('../timeline/zoomControl', () => ({ zoomTimeline }))

import { createEditorStore } from '../store/createEditorStore'
import { useOverlay } from '../../../ui/kit/overlay'
import { useEditorActions } from './useEditorActions'

const DOCUMENT_ID = '00000000-0000-4000-8000-000000000042'

function makeStore(): StoreApi<EditorStoreState> {
  return createEditorStore({
    projectId: PROJECT_ID,
    documentId: DOCUMENT_ID,
    initialDoc: doc({
      clips: [
        video({ id: 'v1', trackId: 'track-v1', timelineStart: 0, sourceOut: 4 }),
        video({ id: 'v2', trackId: 'track-v1', timelineStart: 4, sourceOut: 4 }),
        audio({ id: 'a1', trackId: 'track-a1', timelineStart: 0, sourceOut: 6 })
      ]
    }),
    initialRevision: 1
  })
}

function makeEngine(): TransportEngine & {
  play: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  togglePlay: ReturnType<typeof vi.fn>
  setShuttle: ReturnType<typeof vi.fn>
  seek: ReturnType<typeof vi.fn>
  stepFrames: ReturnType<typeof vi.fn>
} {
  return {
    currentTime: 2,
    isPlaying: false,
    attach: vi.fn(),
    detach: vi.fn(),
    subscribeTime: vi.fn(() => () => {}),
    play: vi.fn(),
    pause: vi.fn(),
    togglePlay: vi.fn(),
    setShuttle: vi.fn(),
    seek: vi.fn(),
    stepFrames: vi.fn()
  }
}

function press(key: string, modifiers: { meta?: boolean; shift?: boolean; alt?: boolean } = {}): void {
  window.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      metaKey: modifiers.meta ?? false,
      shiftKey: modifiers.shift ?? false,
      altKey: modifiers.alt ?? false,
      bubbles: true,
      cancelable: true
    })
  )
}

/** Same press, but originating from a real DOM node (target gating). */
function pressOn(target: EventTarget, key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event
}

describe('editor keyboard parity (characterization)', () => {
  let store: StoreApi<EditorStoreState>
  let engine: ReturnType<typeof makeEngine>
  let unmount: () => void

  beforeEach(() => {
    for (const mock of Object.values(ipc)) mock.mockReset()
    zoomTimeline.mockReset()
    store = makeStore()
    engine = makeEngine()
    const rendered = renderHook(() => useEditorActions(store, engine))
    unmount = rendered.unmount
  })

  afterEach(() => {
    unmount()
    cleanup()
  })

  it('Space toggles play', () => {
    press(' ')
    expect(engine.togglePlay).toHaveBeenCalledTimes(1)
  })

  it('J doubles reverse shuttle and caps at -8; K pauses and resets', () => {
    press('j')
    press('j')
    press('j')
    press('j')
    press('j')
    expect(engine.setShuttle.mock.calls.map((call) => call[0])).toEqual([-1, -2, -4, -8, -8])
    press('k')
    expect(engine.pause).toHaveBeenCalledTimes(1)
    press('l')
    expect(engine.setShuttle).toHaveBeenLastCalledWith(1)
  })

  it('L doubles forward shuttle and caps at 8', () => {
    press('l')
    press('l')
    press('l')
    press('l')
    press('l')
    expect(engine.setShuttle.mock.calls.map((call) => call[0])).toEqual([1, 2, 4, 8, 8])
  })

  it('Space resets the shuttle ramp', () => {
    press('j')
    press(' ')
    press('j')
    expect(engine.setShuttle.mock.calls.map((call) => call[0])).toEqual([-1, -1])
  })

  it('arrows step frames; Shift steps 10', () => {
    press('ArrowLeft')
    expect(engine.stepFrames).toHaveBeenLastCalledWith(-1)
    press('ArrowRight')
    expect(engine.stepFrames).toHaveBeenLastCalledWith(1)
    press('ArrowLeft', { shift: true })
    expect(engine.stepFrames).toHaveBeenLastCalledWith(-10)
    press('ArrowRight', { shift: true })
    expect(engine.stepFrames).toHaveBeenLastCalledWith(10)
  })

  it('Home/End pause and seek to the timeline bounds', () => {
    press('Home')
    expect(engine.pause).toHaveBeenCalled()
    expect(engine.seek).toHaveBeenLastCalledWith(0)
    press('End')
    expect(engine.seek).toHaveBeenLastCalledWith(timelineDuration(store.getState().doc))
  })

  it('I/O set in/out points at the playhead', () => {
    press('i')
    expect(store.getState().session.inPoint).toBe(2)
    press('o')
    expect(store.getState().session.outPoint).toBe(2)
  })

  it('M drops a user marker at the playhead', () => {
    press('m')
    const markers = store.getState().doc.timeline.markers
    expect(markers).toHaveLength(1)
    expect(markers[0]).toMatchObject({ kind: 'user', name: 'Marker', time: 2 })
  })

  it('N toggles snapping', () => {
    const before = store.getState().session.snapEnabled
    press('n')
    expect(store.getState().session.snapEnabled).toBe(!before)
    press('n')
    expect(store.getState().session.snapEnabled).toBe(before)
  })

  it('V/C/R pick tools; C and R toggle back to select; meta passes through', () => {
    press('c')
    expect(store.getState().session.tool).toBe('razor')
    press('c')
    expect(store.getState().session.tool).toBe('select')
    press('r')
    expect(store.getState().session.tool).toBe('ripple')
    press('v')
    expect(store.getState().session.tool).toBe('select')
    press('r', { meta: true })
    press('c', { meta: true })
    expect(store.getState().session.tool).toBe('select')
  })

  it('+/-/= zoom through zoomTimeline with the playhead anchor', () => {
    press('=')
    expect(zoomTimeline).toHaveBeenLastCalledWith(store, null, 1.25, { playheadTime: 2 })
    press('+')
    expect(zoomTimeline).toHaveBeenLastCalledWith(store, null, 1.25, { playheadTime: 2 })
    press('-')
    expect(zoomTimeline).toHaveBeenLastCalledWith(store, null, 1 / 1.25, { playheadTime: 2 })
  })

  it('⌘K splits every clip under the playhead when nothing is selected', () => {
    press('k', { meta: true })
    // v1 (0..4) and a1 (0..6) both span t=2 → 5 clips total.
    expect(store.getState().doc.timeline.clips).toHaveLength(5)
    expect(engine.pause).not.toHaveBeenCalled() // meta+k must NOT hit the K stop binding
  })

  it('⌘K splits only the selection when one exists', () => {
    store.getState().select(['v1'], 'replace')
    press('k', { meta: true })
    expect(store.getState().doc.timeline.clips).toHaveLength(4)
  })

  it('Delete removes the selection and clears it; Shift+Delete ripples', () => {
    store.getState().select(['v1'], 'replace')
    press('Delete')
    expect(store.getState().doc.timeline.clips.map((clip) => clip.id).sort()).toEqual(['a1', 'v2'])
    expect(store.getState().session.selection.size).toBe(0)

    store.getState().select(['v2'], 'replace')
    press('Delete', { shift: true })
    // Ripple after removing v2 (4..8): a1 spans the gap start so nothing shifts,
    // but the clip itself must be gone.
    expect(store.getState().doc.timeline.clips.map((clip) => clip.id)).toEqual(['a1'])
  })

  it('Delete with a selected gap ripple-closes it', () => {
    // Make a gap on track-v1: remove v1 (0..4) non-ripple, then also remove a1
    // so nothing spans the gap.
    store.getState().commit({ type: 'removeClips', clipIds: ['v1', 'a1'], ripple: false })
    store.getState().setSession({ selectedGap: { trackId: 'track-v1', start: 0, end: 4 } })
    press('Delete')
    expect(store.getState().session.selectedGap).toBeNull()
    const v2 = store.getState().doc.timeline.clips.find((clip) => clip.id === 'v2')
    expect(v2?.timelineStart).toBe(0)
  })

  it('⌘Z undoes and ⇧⌘Z redoes', () => {
    press('m')
    expect(store.getState().doc.timeline.markers).toHaveLength(1)
    press('z', { meta: true })
    expect(store.getState().doc.timeline.markers).toHaveLength(0)
    press('z', { meta: true, shift: true })
    expect(store.getState().doc.timeline.markers).toHaveLength(1)
  })

  it('ignores keys typed into inputs and editable fields', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    )
    expect(engine.togglePlay).not.toHaveBeenCalled()
    input.remove()
  })

  // --- gating added with the "shortcuts fire behind modals" fix ---
  // New cases only; every characterization case above is unchanged.

  it('stands down while a kit overlay is open and resumes when it closes', () => {
    store.getState().select(['v1'], 'replace')
    const overlay = renderHook(() => useOverlay({ onDismiss: () => {} }))

    const space = pressOn(document.body, ' ')
    const del = pressOn(document.body, 'Delete')
    expect(engine.togglePlay).not.toHaveBeenCalled()
    expect(store.getState().doc.timeline.clips).toHaveLength(3)
    // No preventDefault: the overlay's own Escape/Tab/activation handling and
    // any focused control must see the event untouched.
    expect(space.defaultPrevented).toBe(false)
    expect(del.defaultPrevented).toBe(false)

    overlay.unmount()
    pressOn(document.body, ' ')
    expect(engine.togglePlay).toHaveBeenCalledTimes(1)
  })

  it('leaves focused buttons and summaries their ACTIVATION keys only', () => {
    store.getState().select(['v1'], 'replace')
    const button = document.createElement('button')
    const buttonLabel = document.createElement('span')
    button.appendChild(buttonLabel)
    const summary = document.createElement('summary')
    document.body.append(button, summary)

    // Space/Enter activate the focused control natively — the shortcut layer
    // stands down for those.
    for (const target of [button, buttonLabel, summary]) {
      expect(pressOn(target, ' ').defaultPrevented).toBe(false)
      expect(pressOn(target, 'Enter').defaultPrevented).toBe(false)
    }
    expect(engine.togglePlay).not.toHaveBeenCalled()

    // Every OTHER key falls through: Chromium leaves focus on the last-clicked
    // button (a tool, the transport, the tab), and deferring all keys there
    // made Delete go silently dead after any button click (2026-08-25 field bug).
    expect(pressOn(button, 'Delete').defaultPrevented).toBe(true)
    expect(store.getState().doc.timeline.clips.map((clip) => clip.id).sort()).toEqual(['a1', 'v2'])

    button.remove()
    summary.remove()
  })

  it('leaves a focused select the whole keyboard (arrows, typeahead)', () => {
    store.getState().select(['v2'], 'replace')
    const select = document.createElement('select')
    document.body.appendChild(select)

    for (const key of [' ', 'Enter', 'Delete', 'j']) {
      expect(pressOn(select, key).defaultPrevented).toBe(false)
    }
    expect(engine.togglePlay).not.toHaveBeenCalled()
    expect(store.getState().doc.timeline.clips).toHaveLength(3)

    select.remove()
  })

  it('skips presses inside a modal panel or an editable region', () => {
    const panel = document.createElement('div')
    panel.setAttribute('role', 'dialog')
    const panelChild = document.createElement('div')
    panel.appendChild(panelChild)
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const editableChild = document.createElement('span')
    editable.appendChild(editableChild)
    document.body.append(panel, editable)

    for (const target of [panel, panelChild, editable, editableChild]) {
      expect(pressOn(target, ' ').defaultPrevented).toBe(false)
    }
    expect(engine.togglePlay).not.toHaveBeenCalled()

    panel.remove()
    editable.remove()
  })

  it('still fires for presses on body and on timeline surfaces', () => {
    // Timeline clips are plain divs, so clicking one leaves focus on body and
    // the press targets a non-interactive element either way.
    const timelineClip = document.createElement('div')
    document.body.appendChild(timelineClip)

    expect(pressOn(document.body, ' ').defaultPrevented).toBe(true)
    expect(engine.togglePlay).toHaveBeenCalledTimes(1)

    store.getState().select(['v1'], 'replace')
    expect(pressOn(timelineClip, 'Delete').defaultPrevented).toBe(true)
    expect(store.getState().doc.timeline.clips.map((clip) => clip.id).sort()).toEqual(['a1', 'v2'])

    timelineClip.remove()
  })
})
