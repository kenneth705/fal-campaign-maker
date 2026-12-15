import type { StoreApi } from 'zustand'
import { timelineDuration } from '@shared/editor/query'
import type { EditorStoreState } from '../store/types'

export const MIN_PX_PER_SECOND = 2
export const MAX_PX_PER_SECOND = 500

/**
 * Anchored zoom, shared by wheel / keyboard / toolbar (RF-EDIT W1).
 *
 * The DOM scroll container is the authority on scroll position. Zooming writes
 * BOTH pxPerSecond and the anchor-preserving scrollLeft into session.zoom; the
 * Timeline applies that scrollLeft to the DOM in a layout effect AFTER the new
 * content width has rendered (applying it here would clamp against the old,
 * narrower content). This is the fix for the historical dead-zoom-anchor bug:
 * the target was computed but never reached the DOM.
 */
export function zoomTimeline(
  store: StoreApi<EditorStoreState>,
  container: HTMLDivElement | null,
  factor: number,
  options: { anchorTime?: number; playheadTime?: number } = {}
): void {
  const state = store.getState()
  const current = state.session.zoom
  const next = Math.min(MAX_PX_PER_SECOND, Math.max(MIN_PX_PER_SECOND, current.pxPerSecond * factor))
  if (next === current.pxPerSecond) return
  if (!container) {
    state.setSession({ zoom: { ...current, pxPerSecond: next } })
    return
  }

  // Anchor priority: explicit (cursor) → playhead if visible → viewport center.
  const scrollLeft = container.scrollLeft
  const viewportWidth = container.clientWidth
  let anchorTime = options.anchorTime
  if (anchorTime === undefined && options.playheadTime !== undefined) {
    const playheadX = options.playheadTime * current.pxPerSecond
    if (playheadX >= scrollLeft && playheadX <= scrollLeft + viewportWidth) {
      anchorTime = options.playheadTime
    }
  }
  if (anchorTime === undefined) {
    anchorTime = (scrollLeft + viewportWidth / 2) / current.pxPerSecond
  }

  const anchorViewportX = anchorTime * current.pxPerSecond - scrollLeft
  const nextScrollLeft = Math.max(0, anchorTime * next - anchorViewportX)
  state.setSession({ zoom: { pxPerSecond: next, scrollLeft: nextScrollLeft } })
}

/** Fit the whole timeline (plus a little air) into the viewport. */
export function zoomToFit(
  store: StoreApi<EditorStoreState>,
  container: HTMLDivElement | null
): void {
  if (!container) return
  const state = store.getState()
  const duration = Math.max(timelineDuration(state.doc), 1) + 2
  const next = Math.min(
    MAX_PX_PER_SECOND,
    Math.max(MIN_PX_PER_SECOND, container.clientWidth / duration)
  )
  state.setSession({ zoom: { pxPerSecond: next, scrollLeft: 0 } })
}
