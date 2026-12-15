import { useEffect } from 'react'
import type { StoreApi } from 'zustand'
import type { TransportEngine } from '../playback/transport'
import type { EditorStoreState } from '../store/types'
import {
  buildChordMap,
  chordFromEvent,
  chordWithoutShift,
  loadKeybindingOverrides,
  subscribeKeybindings
} from './keybindings'
import { ACTION_BY_ID, EDITOR_ACTIONS, type EditorActionContext } from './registry'
import { hasOpenOverlay } from '../../../ui/kit/overlay'
import { keyboardTargetOwnsEvent } from '../../../lib/keyboardTarget'

/**
 * Keyboard layer over the action registry (RF-EDIT W7; replaced
 * useEditorKeyboard — behavior pinned by keyboard-parity.test.ts).
 *
 * Chord resolution: exact chord first, then the shift-stripped chord for
 * letter-ish keys (the historical keyboard accepted `Shift+I` for `I`).
 * Remaps apply live via the keybindings change event.
 */

export function useEditorActions(
  store: StoreApi<EditorStoreState>,
  engine: TransportEngine,
  timelineScrollRef?: React.RefObject<HTMLDivElement | null>
): void {
  useEffect(() => {
    const ctx: EditorActionContext = { store, engine, timelineScrollRef, shuttle: { speed: 0 } }
    let chordMap = buildChordMap(EDITOR_ACTIONS, loadKeybindingOverrides())
    const unsubscribe = subscribeKeybindings(() => {
      chordMap = buildChordMap(EDITOR_ACTIONS, loadKeybindingOverrides())
    })

    const onKeyDown = (event: KeyboardEvent): void => {
      // A modal owns the keyboard while it's up: Space must reach the focused
      // button, Delete must not reach the timeline behind the scrim. Bail
      // BEFORE preventDefault so the overlay's own handling (Escape lives on
      // the kit escape stack, Tab on its focus trap) is untouched.
      if (store.getState().transactionBusy || keyboardTargetOwnsEvent(event, hasOpenOverlay()))
        return
      const chord = chordFromEvent(event)
      if (!chord) return
      const fallback = chordWithoutShift(chord)
      const actionId = chordMap.get(chord) ?? (fallback ? chordMap.get(fallback) : undefined)
      if (!actionId) return
      const action = ACTION_BY_ID.get(actionId)
      if (!action) return
      event.preventDefault()
      action.run(ctx)
    }

    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      unsubscribe()
    }
  }, [store, engine, timelineScrollRef])
}
