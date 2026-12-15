import { describe, expect, it } from 'vitest'
import {
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  docToOverlay,
  draggedPosition,
  fitContain,
  hitTestRects,
  overlayToDoc,
  pointInRect,
  scaledFontSize,
  textLayerRect
} from './preview-overlay-geometry'

describe('fitContain', () => {
  it('letterboxes a wide doc in a tall box (top/bottom bars)', () => {
    const vp = fitContain(1920, 1080, 960, 960)
    expect(vp.scale).toBeCloseTo(0.5)
    expect(vp.width).toBeCloseTo(960)
    expect(vp.height).toBeCloseTo(540)
    expect(vp.left).toBeCloseTo(0)
    expect(vp.top).toBeCloseTo(210)
  })

  it('pillarboxes a tall doc in a wide box (side bars)', () => {
    const vp = fitContain(1080, 1920, 1920, 1080)
    expect(vp.scale).toBeCloseTo(1080 / 1920)
    expect(vp.height).toBeCloseTo(1080)
    expect(vp.left).toBeCloseTo((1920 - 1080 * (1080 / 1920)) / 2)
    expect(vp.top).toBeCloseTo(0)
  })

  it('matches frame-builder containTransform scaling (min of ratios)', () => {
    const vp = fitContain(1920, 1080, 384, 216)
    expect(vp.scale).toBeCloseTo(Math.min(384 / 1920, 216 / 1080))
  })
})

describe('coordinate round-trip', () => {
  it('overlayToDoc inverts docToOverlay exactly', () => {
    const vp = fitContain(1920, 1080, 777, 431)
    const points = [
      { x: 0, y: 0 },
      { x: 960, y: 540 },
      { x: 1920, y: 1080 },
      { x: 123.4, y: 987.6 }
    ]
    for (const p of points) {
      const overlay = docToOverlay(vp, p.x, p.y)
      const back = overlayToDoc(vp, overlay.x, overlay.y)
      expect(back.x).toBeCloseTo(p.x, 6)
      expect(back.y).toBeCloseTo(p.y, 6)
    }
  })

  it('doc center lands at the overlay box center', () => {
    const vp = fitContain(1920, 1080, 500, 500)
    const center = docToOverlay(vp, 960, 540)
    expect(center.x).toBeCloseTo(250)
    expect(center.y).toBeCloseTo(250)
  })
})

describe('textLayerRect / pointInRect', () => {
  it('centers the measured visual box at the normalized position', () => {
    const rect = textLayerRect({ x: 0.5, y: 0.9 }, 400, 100, 1920, 1080)
    expect(rect).toEqual({ cx: 960, cy: 972, width: 400, height: 100 })
    expect(pointInRect(rect, 960, 972)).toBe(true)
    expect(pointInRect(rect, 760, 972)).toBe(true) // left edge inclusive
    expect(pointInRect(rect, 759, 972)).toBe(false)
    expect(pointInRect(rect, 960, 1023)).toBe(false)
  })
})

describe('hitTestRects', () => {
  const frame = { cx: 960, cy: 540, width: 1920, height: 1080 }
  it('returns the TOPMOST hit (last in draw order)', () => {
    const items = [
      { id: 'video', rect: frame },
      { id: 'text-below', rect: { cx: 960, cy: 972, width: 400, height: 100 } },
      { id: 'text-top', rect: { cx: 960, cy: 972, width: 400, height: 100 } }
    ]
    expect(hitTestRects(items, 960, 972)?.id).toBe('text-top')
    expect(hitTestRects(items, 100, 100)?.id).toBe('video')
  })

  it('returns null outside every rect', () => {
    expect(hitTestRects([{ rect: { cx: 10, cy: 10, width: 4, height: 4 } }], 100, 100)).toBeNull()
  })
})

describe('draggedPosition', () => {
  it('applies the doc-pixel delta as a normalized offset from the gesture base', () => {
    const next = draggedPosition({ x: 0.5, y: 0.9 }, 192, -108, 1920, 1080)
    expect(next.x).toBeCloseTo(0.6)
    expect(next.y).toBeCloseTo(0.8)
  })

  it('clamps to the schema unit range (the op throws outside 0..1)', () => {
    expect(draggedPosition({ x: 0.9, y: 0.1 }, 500, -500, 1000, 1000)).toEqual({ x: 1, y: 0 })
  })
})

describe('scaledFontSize', () => {
  const center = { x: 960, y: 540 }
  it('scales by the ratio of pointer distances from the block center', () => {
    expect(scaledFontSize(48, center, { x: 1060, y: 540 }, { x: 1160, y: 540 })).toBe(96)
    expect(scaledFontSize(48, center, { x: 1060, y: 540 }, { x: 1010, y: 540 })).toBe(24)
  })

  it('clamps to the panel limits and holds on a degenerate start', () => {
    expect(scaledFontSize(48, center, { x: 1060, y: 540 }, { x: 960, y: 540 })).toBe(MIN_FONT_SIZE)
    expect(
      scaledFontSize(500, center, { x: 961, y: 540 }, { x: 5000, y: 540 })
    ).toBe(MAX_FONT_SIZE)
    expect(scaledFontSize(48, center, center, { x: 1200, y: 540 })).toBe(48)
  })
})
