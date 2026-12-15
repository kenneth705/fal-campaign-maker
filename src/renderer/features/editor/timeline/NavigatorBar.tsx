import { useCallback, useEffect, useRef, useState } from 'react'
import { useEditorStore } from '../store/context'
import {
  handleDragZoom,
  scrollLeftForBarClick,
  scrollLeftForThumb,
  thumbGeometry,
  visibleWindow,
  type NavigatorLayout
} from './navigatorMath'
import { MAX_PX_PER_SECOND, MIN_PX_PER_SECOND, zoomTimeline } from './zoomControl'

const BAR_HEIGHT_PX = 20

/**
 * Premiere-style navigator bar under the timeline (RF-EDIT W13): the thumb is
 * the visible window over the full content. Drag the thumb to pan, drag an end
 * handle to zoom (the opposite edge stays put), click the track to jump.
 * Pure view-state — pans write DOM scrollLeft (the authority), zooms route
 * through zoomControl's anchored zoom. Never touches the undo stack.
 */
export function NavigatorBar({
  scrollRef,
  contentWidth,
  contentDuration
}: {
  scrollRef: React.MutableRefObject<HTMLDivElement | null>
  contentWidth: number
  contentDuration: number
}) {
  const store = useEditorStore()
  const barRef = useRef<HTMLDivElement | null>(null)
  const [view, setView] = useState({ scrollLeft: 0, viewportWidth: 0, barWidth: 0 })

  // Mirror the scroll container + bar geometry into local state. The DOM is
  // the authority; we only ever read it (scroll events cover programmatic
  // assignments too — Timeline's zoom layout effect fires one).
  useEffect(() => {
    const container = scrollRef.current
    const bar = barRef.current
    if (!container || !bar) return
    const read = (): void => {
      setView({
        scrollLeft: container.scrollLeft,
        viewportWidth: container.clientWidth,
        barWidth: bar.clientWidth
      })
    }
    read()
    container.addEventListener('scroll', read, { passive: true })
    const observer = new ResizeObserver(read)
    observer.observe(container)
    observer.observe(bar)
    return () => {
      container.removeEventListener('scroll', read)
      observer.disconnect()
    }
  }, [scrollRef])

  // Content width changes (zoom) don't fire scroll events when scrollLeft is
  // unchanged — re-read so the thumb tracks the new proportions.
  useEffect(() => {
    const container = scrollRef.current
    const bar = barRef.current
    if (!container || !bar) return
    setView({
      scrollLeft: container.scrollLeft,
      viewportWidth: container.clientWidth,
      barWidth: bar.clientWidth
    })
  }, [contentWidth, scrollRef])

  const layout: NavigatorLayout = {
    contentWidth,
    viewportWidth: view.viewportWidth,
    scrollLeft: view.scrollLeft,
    barWidth: view.barWidth
  }
  const thumb = thumbGeometry(layout)

  /** Pan: pointer-captured drag of the thumb body (or a track click-jump). */
  const beginPan = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, grabOffset: number) => {
      const container = scrollRef.current
      const bar = barRef.current
      if (!container || !bar) return
      event.preventDefault()
      const target = event.currentTarget
      target.setPointerCapture(event.pointerId)
      const barLeft = bar.getBoundingClientRect().left
      const applyAt = (clientX: number): void => {
        const current: NavigatorLayout = {
          contentWidth: container.scrollWidth,
          viewportWidth: container.clientWidth,
          scrollLeft: container.scrollLeft,
          barWidth: bar.clientWidth
        }
        container.scrollLeft = scrollLeftForThumb(current, clientX - barLeft - grabOffset)
      }
      applyAt(event.clientX)
      const onMove = (move: PointerEvent): void => applyAt(move.clientX)
      const onUp = (): void => {
        target.removeEventListener('pointermove', onMove)
        target.removeEventListener('pointerup', onUp)
        target.removeEventListener('pointercancel', onUp)
        target.removeEventListener('lostpointercapture', onUp)
      }
      target.addEventListener('pointermove', onMove)
      target.addEventListener('pointerup', onUp)
      target.addEventListener('pointercancel', onUp)
      target.addEventListener('lostpointercapture', onUp)
    },
    [scrollRef]
  )

  /** Zoom: pointer-captured drag of an end handle; opposite edge stays fixed. */
  const beginHandleDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, edge: 'start' | 'end') => {
      if (event.button !== 0) return
      const container = scrollRef.current
      const bar = barRef.current
      if (!container || !bar) return
      event.preventDefault()
      event.stopPropagation() // don't also start a thumb pan
      const target = event.currentTarget
      target.setPointerCapture(event.pointerId)
      const startX = event.clientX
      const viewportWidth = container.clientWidth
      const startPps = store.getState().session.zoom.pxPerSecond
      const window0 = visibleWindow({ scrollLeft: container.scrollLeft, viewportWidth }, startPps)
      // The drag's distance scale is the RENDERED thumb at drag start.
      const thumbWidth0 = thumbGeometry({
        contentWidth: container.scrollWidth,
        viewportWidth,
        scrollLeft: container.scrollLeft,
        barWidth: bar.clientWidth
      }).width
      const onMove = (move: PointerEvent): void => {
        const { pxPerSecond: nextPps, anchorTime } = handleDragZoom({
          edge,
          barDeltaPx: move.clientX - startX,
          window0,
          thumbWidth0,
          contentDuration,
          viewportWidth,
          minPxPerSecond: MIN_PX_PER_SECOND,
          maxPxPerSecond: MAX_PX_PER_SECOND
        })
        const currentPps = store.getState().session.zoom.pxPerSecond
        if (nextPps !== currentPps) {
          zoomTimeline(store, container, nextPps / currentPps, { anchorTime })
        }
      }
      const onUp = (): void => {
        target.removeEventListener('pointermove', onMove)
        target.removeEventListener('pointerup', onUp)
        target.removeEventListener('pointercancel', onUp)
        target.removeEventListener('lostpointercapture', onUp)
      }
      target.addEventListener('pointermove', onMove)
      target.addEventListener('pointerup', onUp)
      target.addEventListener('pointercancel', onUp)
      target.addEventListener('lostpointercapture', onUp)
    },
    [scrollRef, store, contentDuration]
  )

  const onTrackPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const container = scrollRef.current
      const bar = barRef.current
      if (!container || !bar) return
      const barX = event.clientX - bar.getBoundingClientRect().left
      const current: NavigatorLayout = {
        contentWidth: container.scrollWidth,
        viewportWidth: container.clientWidth,
        scrollLeft: container.scrollLeft,
        barWidth: bar.clientWidth
      }
      container.scrollLeft = scrollLeftForBarClick(current, barX)
      // Keep holding = pan from the re-centered thumb.
      beginPan(event, thumbGeometry({ ...current, scrollLeft: container.scrollLeft }).width / 2)
    },
    [scrollRef, beginPan]
  )

  return (
    <div
      ref={barRef}
      data-timeline-navigator
      className="relative shrink-0 cursor-pointer border-t border-white/[0.06] bg-white/[0.03]"
      style={{ height: BAR_HEIGHT_PX }}
      onPointerDown={onTrackPointerDown}
    >
      <div
        data-navigator-thumb
        className="group absolute top-[2px] bottom-[2px] rounded-full bg-white/[0.12] hover:bg-white/[0.18] active:bg-white/[0.22]"
        style={{ left: thumb.left, width: thumb.width, cursor: 'grab' }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.stopPropagation()
          const bar = barRef.current
          if (!bar) return
          beginPan(event, event.clientX - bar.getBoundingClientRect().left - thumb.left)
        }}
      >
        <div
          data-navigator-handle="start"
          className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize rounded-l-full"
          onPointerDown={(event) => beginHandleDrag(event, 'start')}
        >
          <div className="absolute left-[3px] top-[3px] bottom-[3px] w-[2px] rounded bg-white/[0.45] group-hover:bg-white/[0.65]" />
        </div>
        <div
          data-navigator-handle="end"
          className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize rounded-r-full"
          onPointerDown={(event) => beginHandleDrag(event, 'end')}
        >
          <div className="absolute right-[3px] top-[3px] bottom-[3px] w-[2px] rounded bg-white/[0.45] group-hover:bg-white/[0.65]" />
        </div>
      </div>
    </div>
  )
}
