import { describe, expect, it } from 'vitest'
import type { Mask } from '@shared/editor/document'
import {
  boxMaskGeometry,
  cornerResizedBox,
  edgeResizedBox,
  freeformSvgPath,
  maskHandlePoints,
  movedMaskCenter,
  pointInBoxMask,
  rotatedMask,
  type BoxMask
} from './mask-overlay-geometry'

const rect = (overrides: Partial<Extract<Mask, { type: 'rectangle' }>> = {}): BoxMask =>
  ({
    id: 'mask-1',
    type: 'rectangle',
    centerX: 0.5,
    centerY: 0.5,
    width: 0.4,
    height: 0.2,
    rotation: 0,
    feather: 0,
    inverted: false,
    ...overrides
  }) as BoxMask

describe('maskHandlePoints', () => {
  it('places corner/edge handles on the unrotated box', () => {
    const handles = maskHandlePoints(boxMaskGeometry(rect(), 1000, 1000), 24)
    expect(handles.corners['top-left']).toEqual({ x: 300, y: 400 })
    expect(handles.edges.right).toEqual({ x: 700, y: 500 })
    expect(handles.rotation).toEqual({ x: 500, y: 400 - 24 })
  })

  it('rotates every handle around the mask center', () => {
    const handles = maskHandlePoints(boxMaskGeometry(rect({ rotation: 90 }), 1000, 1000), 24)
    // right edge midpoint (200, 0) local → (0, 200) rotated
    expect(handles.edges.right.x).toBeCloseTo(500)
    expect(handles.edges.right.y).toBeCloseTo(700)
    // rotation stem points along the rotated "up"
    expect(handles.rotation.x).toBeCloseTo(500 + 100 + 24)
    expect(handles.rotation.y).toBeCloseTo(500)
  })
})

describe('pointInBoxMask', () => {
  it('hits inside an axis-aligned rect and misses outside', () => {
    const g = boxMaskGeometry(rect(), 1000, 1000)
    expect(pointInBoxMask(g, false, 500, 500)).toBe(true)
    expect(pointInBoxMask(g, false, 699, 599)).toBe(true)
    expect(pointInBoxMask(g, false, 701, 500)).toBe(false)
  })

  it('inverse-rotates the pointer before the test', () => {
    const g = boxMaskGeometry(rect({ rotation: 90 }), 1000, 1000)
    // Rotated 90°, the 400×200 box now spans x∈[400,600], y∈[300,700]
    expect(pointInBoxMask(g, false, 500, 690)).toBe(true)
    expect(pointInBoxMask(g, false, 690, 500)).toBe(false)
  })

  it('uses the normalized-radius test for ellipses (corners miss)', () => {
    const g = boxMaskGeometry(rect(), 1000, 1000)
    expect(pointInBoxMask(g, true, 500, 500)).toBe(true)
    // Rect corner is inside the box but outside the inscribed ellipse
    expect(pointInBoxMask(g, true, 690, 590)).toBe(false)
  })
})

describe('param updates', () => {
  it('movedMaskCenter applies doc-px deltas as clamped fractions', () => {
    expect(movedMaskCenter(rect(), 100, -50, 1000, 500)).toEqual({ centerX: 0.6, centerY: 0.4 })
    expect(movedMaskCenter(rect(), 10000, 0, 1000, 500).centerX).toBe(1)
  })

  it('movedMaskCenter defaults missing centers (bare in-memory freeform)', () => {
    const bare = { id: 'm', type: 'freeform', points: [], closed: false } as unknown as Mask
    expect(movedMaskCenter(bare, 0, 0, 1000, 1000)).toEqual({ centerX: 0.5, centerY: 0.5 })
  })

  it('cornerResizedBox scales both dimensions by the center-distance ratio', () => {
    const next = cornerResizedBox(
      rect(),
      { x: 500, y: 500 },
      { x: 700, y: 600 },
      { x: 900, y: 700 }
    )
    expect(next.width).toBeCloseTo(0.8)
    expect(next.height).toBeCloseTo(0.4)
  })

  it('cornerResizedBox clamps to the schema unit range', () => {
    const next = cornerResizedBox(
      rect({ width: 0.9, height: 0.9 }),
      { x: 500, y: 500 },
      { x: 600, y: 600 },
      { x: 900, y: 900 }
    )
    expect(next.width).toBe(1)
    expect(next.height).toBe(1)
  })

  it('edgeResizedBox grows symmetrically around the center', () => {
    expect(edgeResizedBox(rect(), 'right', 50, 0, 1000, 1000)).toEqual({ width: 0.5 })
    expect(edgeResizedBox(rect(), 'left', 50, 0, 1000, 1000)).toEqual({
      width: 0.30000000000000004
    })
    expect(edgeResizedBox(rect(), 'bottom', 0, 100, 1000, 1000)).toEqual({ height: 0.4 })
  })

  it('edgeResizedBox projects deltas onto the rotated axis', () => {
    // At 90°, the local x-axis points down the screen: a vertical drag resizes width.
    const next = edgeResizedBox(rect({ rotation: 90 }), 'right', 0, 50, 1000, 1000)
    expect('width' in next && next.width).toBeCloseTo(0.5)
  })

  it('edgeResizedBox defaults an absent rotation to 0 (no NaN dimensions)', () => {
    const bare = {
      id: 'm',
      type: 'rectangle',
      centerX: 0.5,
      centerY: 0.5,
      width: 0.4,
      height: 0.2
    } as unknown as BoxMask
    expect(edgeResizedBox(bare, 'right', 50, 0, 1000, 1000)).toEqual({ width: 0.5 })
  })

  it('rotatedMask reports the pointer angle delta normalized to 0..360', () => {
    const center = { x: 500, y: 500 }
    const next = rotatedMask(350, center, { x: 600, y: 500 }, { x: 500, y: 600 })
    expect(next.rotation).toBeCloseTo(80)
  })
})

describe('freeformSvgPath', () => {
  it('treats an absent closed flag as closed (the schema default)', () => {
    const bare = {
      id: 'm',
      type: 'freeform',
      points: [
        { id: 'p1', x: -0.1, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
        { id: 'p2', x: 0.1, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
        { id: 'p3', x: 0, y: 0.1, inX: 0, inY: 0, outX: 0, outY: 0 }
      ]
    } as unknown as Extract<Mask, { type: 'freeform' }>
    expect(freeformSvgPath(bare, 1000, 1000).endsWith('Z')).toBe(true)
  })
})
