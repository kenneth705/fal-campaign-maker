import { describe, expect, it } from 'vitest'
import {
  MIN_THUMB_PX,
  handleDragZoom,
  scrollLeftForBarClick,
  scrollLeftForThumb,
  thumbGeometry,
  visibleWindow,
  type NavigatorLayout
} from './navigatorMath'

const layout = (overrides: Partial<NavigatorLayout> = {}): NavigatorLayout => ({
  contentWidth: 4000,
  viewportWidth: 1000,
  scrollLeft: 0,
  barWidth: 1000,
  ...overrides
})

describe('thumbGeometry', () => {
  it('maps the visible fraction onto the bar', () => {
    // viewport is 1/4 of content → thumb is 1/4 of the bar
    expect(thumbGeometry(layout())).toEqual({ left: 0, width: 250 })
  })

  it('positions the thumb by scroll fraction over the travel range', () => {
    // maxScroll = 3000, travel = 750 → half-scrolled thumb sits at 375
    expect(thumbGeometry(layout({ scrollLeft: 1500 }))).toEqual({ left: 375, width: 250 })
    expect(thumbGeometry(layout({ scrollLeft: 3000 }))).toEqual({ left: 750, width: 250 })
  })

  it('is a full-width thumb when content fits in the viewport', () => {
    expect(thumbGeometry(layout({ contentWidth: 800 }))).toEqual({ left: 0, width: 1000 })
  })

  it('never shrinks the thumb below MIN_THUMB_PX', () => {
    const geometry = thumbGeometry(layout({ contentWidth: 1_000_000 }))
    expect(geometry.width).toBe(MIN_THUMB_PX)
  })

  it('clamps left into the travel range for out-of-range scrollLeft', () => {
    expect(thumbGeometry(layout({ scrollLeft: 99999 })).left).toBe(750)
    expect(thumbGeometry(layout({ scrollLeft: -50 })).left).toBe(0)
  })

  it('is degenerate but safe at zero bar width', () => {
    expect(thumbGeometry(layout({ barWidth: 0 }))).toEqual({ left: 0, width: 0 })
  })
})

describe('scrollLeftForThumb', () => {
  it('inverts thumbGeometry across the travel range', () => {
    const base = layout()
    for (const scrollLeft of [0, 700, 1500, 3000]) {
      const { left } = thumbGeometry({ ...base, scrollLeft })
      expect(scrollLeftForThumb(base, left)).toBeCloseTo(scrollLeft, 6)
    }
  })

  it('clamps beyond both ends', () => {
    expect(scrollLeftForThumb(layout(), -100)).toBe(0)
    expect(scrollLeftForThumb(layout(), 5000)).toBe(3000)
  })

  it('pans nowhere when content fits', () => {
    expect(scrollLeftForThumb(layout({ contentWidth: 500 }), 400)).toBe(0)
  })
})

describe('scrollLeftForBarClick', () => {
  it('centers the window on the clicked content position', () => {
    // click at bar center → content x 2000 → window [1500, 2500]
    expect(scrollLeftForBarClick(layout(), 500)).toBe(1500)
  })

  it('clamps at both content ends', () => {
    expect(scrollLeftForBarClick(layout(), 0)).toBe(0)
    expect(scrollLeftForBarClick(layout(), 1000)).toBe(3000)
  })

  it('does nothing when content fits', () => {
    expect(scrollLeftForBarClick(layout({ contentWidth: 900 }), 500)).toBe(0)
  })
})

describe('visibleWindow', () => {
  it('converts the scroll window into seconds', () => {
    expect(visibleWindow({ scrollLeft: 100, viewportWidth: 1000 }, 10)).toEqual({
      t0: 10,
      t1: 110
    })
  })

  it('does NOT clamp t1 to the content — fitting content extends past it', () => {
    expect(visibleWindow({ scrollLeft: 0, viewportWidth: 1000 }, 10)).toEqual({ t0: 0, t1: 100 })
  })
})

const dragArgs = {
  window0: { t0: 100, t1: 200 }, // 100s window in a 1000px viewport → 10 px/s
  thumbWidth0: 250, // rendered thumb: (1000/4000)·1000 — scale 100s/250px = 0.4 s/px
  contentDuration: 400,
  viewportWidth: 1000,
  minPxPerSecond: 2,
  maxPxPerSecond: 500
}

describe('handleDragZoom', () => {
  it('start-handle drag right narrows the window and anchors the END', () => {
    // +125 bar px = +50s → window [150, 200] → 20 px/s
    const result = handleDragZoom({ ...dragArgs, edge: 'start', barDeltaPx: 125 })
    expect(result.pxPerSecond).toBeCloseTo(20)
    expect(result.anchorTime).toBe(200)
  })

  it('end-handle drag left narrows the window and anchors the START', () => {
    const result = handleDragZoom({ ...dragArgs, edge: 'end', barDeltaPx: -125 })
    expect(result.pxPerSecond).toBeCloseTo(20)
    expect(result.anchorTime).toBe(100)
  })

  it('widening zooms out', () => {
    // end handle +250px = +100s → window [100, 300] → 5 px/s
    const result = handleDragZoom({ ...dragArgs, edge: 'end', barDeltaPx: 250 })
    expect(result.pxPerSecond).toBeCloseTo(5)
  })

  it('never inverts the window (min span from maxPxPerSecond)', () => {
    const result = handleDragZoom({ ...dragArgs, edge: 'start', barDeltaPx: 100000 })
    expect(result.pxPerSecond).toBe(500)
  })

  it('clamps the moving start edge at 0 and the end edge at the content end', () => {
    const start = handleDragZoom({ ...dragArgs, edge: 'start', barDeltaPx: -100000 })
    // window [0, 200] → 5 px/s
    expect(start.pxPerSecond).toBeCloseTo(5)
    const end = handleDragZoom({ ...dragArgs, edge: 'end', barDeltaPx: 100000 })
    // window [100, 400] → 10/3 px/s
    expect(end.pxPerSecond).toBeCloseTo(1000 / 300)
  })

  it('respects minPxPerSecond when the max span binds first', () => {
    const result = handleDragZoom({
      ...dragArgs,
      contentDuration: 100000,
      edge: 'end',
      barDeltaPx: 1_000_000
    })
    expect(result.pxPerSecond).toBe(2)
  })

  it('is total-delta based: same delta from the same window0 is idempotent', () => {
    const a = handleDragZoom({ ...dragArgs, edge: 'start', barDeltaPx: 50 })
    const b = handleDragZoom({ ...dragArgs, edge: 'start', barDeltaPx: 50 })
    expect(a).toEqual(b)
  })

  it('zero delta is the identity — INCLUDING when the content fits the viewport', () => {
    // 60s content at 2 px/s in a 1000px viewport: window extends to 500s.
    const fitting = {
      ...dragArgs,
      window0: { t0: 0, t1: 500 },
      thumbWidth0: 1000, // full-width thumb
      contentDuration: 60
    }
    for (const edge of ['start', 'end'] as const) {
      expect(handleDragZoom({ ...fitting, edge, barDeltaPx: 0 }).pxPerSecond).toBeCloseTo(2)
    }
    // and plain zero-delta in the normal regime too
    expect(handleDragZoom({ ...dragArgs, edge: 'end', barDeltaPx: 0 }).pxPerSecond).toBeCloseTo(10)
  })

  it('fitting content can still zoom in from the end handle', () => {
    const fitting = {
      ...dragArgs,
      window0: { t0: 0, t1: 500 },
      thumbWidth0: 1000,
      contentDuration: 60
    }
    // -500px = half the thumb → window [0, 250] → 4 px/s
    const result = handleDragZoom({ ...fitting, edge: 'end', barDeltaPx: -500 })
    expect(result.pxPerSecond).toBeCloseTo(4)
    expect(result.anchorTime).toBe(0)
  })

  it('scales by the RENDERED thumb: a MIN_THUMB_PX thumb maps its width to the window span', () => {
    // Deep zoom: dragging a 24px thumb's end handle by -12px halves the window.
    const deep = { ...dragArgs, thumbWidth0: 24, contentDuration: 100000 }
    const result = handleDragZoom({ ...deep, edge: 'end', barDeltaPx: -12 })
    expect(result.pxPerSecond).toBeCloseTo(20) // span 100 → 50
  })

  it('is safe at zero thumb width', () => {
    const result = handleDragZoom({ ...dragArgs, thumbWidth0: 0, edge: 'start', barDeltaPx: 50 })
    expect(result.pxPerSecond).toBeCloseTo(10) // unchanged window
  })
})
