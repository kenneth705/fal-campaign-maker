import { describe, expect, it } from 'vitest'
import {
  freeformAnchors,
  insertedFreeformPoint,
  movedFreeformPoint,
  smoothFreeformPoint,
  type FreeformMask
} from './mask-overlay-geometry'
const mask = (): FreeformMask => ({
  id: 'mask',
  type: 'freeform',
  centerX: 0.5,
  centerY: 0.5,
  rotation: 0,
  scale: 1,
  closed: true,
  feather: 0,
  inverted: false,
  points: [
    [-0.25, -0.25],
    [0.25, -0.25],
    [0.25, 0.25],
    [-0.25, 0.25]
  ].map(([x, y], i) => ({ id: String(i), x: x!, y: y!, inX: 0, inY: 0, outX: 0, outY: 0 }))
})
describe('freeform mask editing', () => {
  it('moves an anchor in renderer coordinates even on a rotated scaled non-square frame', () => {
    const start = { ...mask(), rotation: 70, scale: 1.7 }
    const moved = movedFreeformPoint(start, 1, 'anchor', { x: 1200, y: 300 }, 1920, 1080)
    const rendered = freeformAnchors(moved, 1920, 1080)[1]!.anchor
    expect(rendered.x).toBeCloseTo(1200)
    expect(rendered.y).toBeCloseTo(300)
    expect(moved.points[0]).toEqual(start.points[0])
  })
  it('edits curve handles relative to the anchor and optionally mirrors the partner', () => {
    const start = { ...mask(), rotation: 45, scale: 0.8 }
    const moved = movedFreeformPoint(start, 0, 'outHandle', { x: 850, y: 340 }, 1920, 1080, true)
    const rendered = freeformAnchors(moved, 1920, 1080)[0]!
    expect(rendered.outHandle.x).toBeCloseTo(850)
    expect(rendered.outHandle.y).toBeCloseTo(340)
    expect(rendered.inHandle.x - rendered.anchor.x).toBeCloseTo(
      -(rendered.outHandle.x - rendered.anchor.x)
    )
    expect(moved.points[0]!.x).toBe(start.points[0]!.x)
  })
  it('adds a point on the closing edge without losing endpoints or shifting the outline', () => {
    const start = mask()
    const next = insertedFreeformPoint(start, { x: 480, y: 540 }, 1920, 1080, 'new')
    expect(next.points).toHaveLength(5)
    const point = next.points.at(-1)!
    expect(point.id).toBe('new')
    expect(point.x).toBeCloseTo(-0.25)
    expect(point.y).toBeCloseTo(0)
    expect(next.points[0]!.x).toBe(start.points[0]!.x)
  })
  it('can create and collapse a smooth tangent without changing the anchor', () => {
    const start = mask()
    const smooth = smoothFreeformPoint(start, 0, true)
    expect(smooth.points[0]!.outX).not.toBe(0)
    expect(smooth.points[0]!.x).toBe(start.points[0]!.x)
    expect(smoothFreeformPoint(smooth, 0, false).points[0]).toEqual(start.points[0])
  })
})
