import { useEffect, useRef } from 'react'

/**
 * Auto-scroll the timeline while a drag/marquee/scrub is held near a viewport
 * edge — speed ramps with proximity. Adapted from OpenCut-classic
 * (timeline/hooks/use-edge-auto-scroll.ts, MIT — see THIRD_PARTY_NOTICES.md)
 * to our single scroll container.
 *
 * NOTE: gesture math must be content-space (clientX + scrollLeft) for this to
 * extend a drag — a pure clientX delta stands still while the viewport slides.
 */
export function useEdgeAutoScroll({
  isActive,
  getMouseClientX,
  scrollRef,
  edgeThreshold = 80,
  maxScrollSpeed = 16
}: {
  isActive: boolean
  getMouseClientX: () => number
  scrollRef: React.RefObject<HTMLDivElement | null>
  edgeThreshold?: number
  maxScrollSpeed?: number
}): void {
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    if (!isActive) return

    const step = (): void => {
      const container = scrollRef.current
      if (!container) {
        rafRef.current = requestAnimationFrame(step)
        return
      }
      const rect = container.getBoundingClientRect()
      const mouseX = getMouseClientX() - rect.left
      const viewportWidth = container.clientWidth
      const scrollMax = Math.max(0, container.scrollWidth - viewportWidth)

      let speed = 0
      if (mouseX < edgeThreshold && container.scrollLeft > 0) {
        speed = -maxScrollSpeed * (1 - Math.max(0, mouseX) / edgeThreshold)
      } else if (mouseX > viewportWidth - edgeThreshold && container.scrollLeft < scrollMax) {
        speed = maxScrollSpeed * (1 - Math.max(0, viewportWidth - mouseX) / edgeThreshold)
      }
      if (speed !== 0) {
        container.scrollLeft = Math.max(0, Math.min(scrollMax, container.scrollLeft + speed))
      }
      rafRef.current = requestAnimationFrame(step)
    }

    rafRef.current = requestAnimationFrame(step)
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [isActive, getMouseClientX, scrollRef, edgeThreshold, maxScrollSpeed])
}
