import { useCallback } from 'react'
import { useEditor, useEditorStore } from '../store/context'
import { zoomTimeline } from './zoomControl'

export { MAX_PX_PER_SECOND, MIN_PX_PER_SECOND } from './zoomControl'

export interface ZoomApi {
  pxPerSecond: number
  /** Anchor-preserving scroll target for the LAST zoom — the Timeline applies
   *  it to the DOM after the new content width renders. The DOM is otherwise
   *  the authority on scroll position. */
  scrollTarget: number
  timeToX: (time: number) => number
  xToTime: (x: number) => number
  zoomBy: (factor: number, anchorTime?: number) => void
}

export function useZoom(scrollRef: React.RefObject<HTMLDivElement | null>): ZoomApi {
  const zoom = useEditor((state) => state.session.zoom)
  const store = useEditorStore()

  const timeToX = useCallback((time: number) => time * zoom.pxPerSecond, [zoom.pxPerSecond])
  const xToTime = useCallback(
    (x: number) => Math.max(0, x / zoom.pxPerSecond),
    [zoom.pxPerSecond]
  )

  const zoomBy = useCallback(
    (factor: number, anchorTime?: number) => {
      zoomTimeline(store, scrollRef.current, factor, { anchorTime })
    },
    [store, scrollRef]
  )

  return {
    pxPerSecond: zoom.pxPerSecond,
    scrollTarget: zoom.scrollLeft,
    timeToX,
    xToTime,
    zoomBy
  }
}
