import { describe, expect, it, vi } from 'vitest'
import { handleTimelineWheel } from './timelineWheel'

function makeEvent(overrides: Partial<Parameters<typeof handleTimelineWheel>[0]> = {}) {
  return {
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    deltaX: 0,
    deltaY: 0,
    clientX: 0,
    preventDefault: vi.fn(),
    ...overrides
  }
}

function makeContainer(scrollLeft = 0) {
  return {
    scrollLeft,
    getBoundingClientRect: () => ({ left: 100 }) as DOMRect
  }
}

function makeZoom() {
  return {
    xToTime: vi.fn((x: number) => x / 10),
    zoomBy: vi.fn()
  }
}

describe('handleTimelineWheel', () => {
  it('shift+wheel pans horizontally by deltaY when deltas are unswapped', () => {
    const event = makeEvent({ shiftKey: true, deltaY: 120 })
    const container = makeContainer(50)
    const zoom = makeZoom()
    handleTimelineWheel(event, container, zoom)
    expect(container.scrollLeft).toBe(170)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(zoom.zoomBy).not.toHaveBeenCalled()
  })

  it('shift+wheel prefers deltaX when Chromium pre-swapped the deltas', () => {
    const event = makeEvent({ shiftKey: true, deltaX: 120, deltaY: 120 })
    const container = makeContainer(0)
    handleTimelineWheel(event, container, makeZoom())
    expect(container.scrollLeft).toBe(120)
  })

  it('meta+wheel zooms anchored at the cursor and never pans', () => {
    const event = makeEvent({ metaKey: true, deltaY: -120, clientX: 300 })
    const container = makeContainer(400)
    const zoom = makeZoom()
    handleTimelineWheel(event, container, zoom)
    expect(container.scrollLeft).toBe(400)
    expect(zoom.xToTime).toHaveBeenCalledWith(300 - 100 + 400)
    expect(zoom.zoomBy).toHaveBeenCalledWith(1.15, 60)
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it('meta+wheel with positive deltaY zooms out', () => {
    const zoom = makeZoom()
    handleTimelineWheel(makeEvent({ ctrlKey: true, deltaY: 120 }), makeContainer(), zoom)
    expect(zoom.zoomBy).toHaveBeenCalledWith(1 / 1.15, expect.any(Number))
  })

  it('shift+meta+wheel routes to zoom, not pan', () => {
    const event = makeEvent({ shiftKey: true, metaKey: true, deltaY: 120 })
    const container = makeContainer(0)
    const zoom = makeZoom()
    handleTimelineWheel(event, container, zoom)
    expect(container.scrollLeft).toBe(0)
    expect(zoom.zoomBy).toHaveBeenCalled()
  })

  it('unmodified wheel is left to native scroll (no preventDefault, no pan, no zoom)', () => {
    const event = makeEvent({ deltaY: 120 })
    const container = makeContainer(0)
    const zoom = makeZoom()
    handleTimelineWheel(event, container, zoom)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(container.scrollLeft).toBe(0)
    expect(zoom.zoomBy).not.toHaveBeenCalled()
  })
})
