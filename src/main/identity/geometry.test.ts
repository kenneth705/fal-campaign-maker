import { describe, expect, it } from 'vitest'
import { estimateSimilarityTransform, warpToPatch } from './geometry'

describe('estimateSimilarityTransform', () => {
  const points = [
    { x: 0, y: 0 },
    { x: 2, y: 0 },
    { x: 0, y: 1 }
  ]

  it('estimates the identity transform', () => {
    expect(estimateSimilarityTransform(points, points)).toEqual({ a: 1, b: 0, tx: 0, ty: 0 })
  })

  it('estimates a pure translation', () => {
    const destination = points.map(({ x, y }) => ({ x: x + 4, y: y - 3 }))
    const transform = estimateSimilarityTransform(points, destination)
    expect(transform.a).toBeCloseTo(1)
    expect(transform.b).toBeCloseTo(0)
    expect(transform.tx).toBeCloseTo(4)
    expect(transform.ty).toBeCloseTo(-3)
  })

  it('estimates a 90-degree rotation with scale two', () => {
    const destination = points.map(({ x, y }) => ({ x: -2 * y + 5, y: 2 * x + 7 }))
    const transform = estimateSimilarityTransform(points, destination)
    expect(transform.a).toBeCloseTo(0)
    expect(transform.b).toBeCloseTo(2)
    expect(transform.tx).toBeCloseTo(5)
    expect(transform.ty).toBeCloseTo(7)
  })
})

describe('warpToPatch', () => {
  const source = {
    width: 2,
    height: 2,
    data: new Uint8Array([0, 10, 20, 100, 110, 120, 200, 210, 220, 240, 250, 255])
  }

  it('copies pixels exactly for the identity transform', () => {
    expect(warpToPatch(source, { a: 1, b: 0, tx: 0, ty: 0 }, { width: 2, height: 2 })).toEqual(
      source.data
    )
  })

  it('bilinearly blends at a half-pixel translation', () => {
    expect(warpToPatch(source, { a: 1, b: 0, tx: -0.5, ty: 0 }, { width: 1, height: 1 })).toEqual(
      new Uint8Array([50, 60, 70])
    )
  })
})
