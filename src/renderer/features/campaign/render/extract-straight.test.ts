import { describe, expect, it } from 'vitest'
import { extractStraight } from './campaign-renderer'

function img(width: number, height: number, fill: (x: number, y: number) => [number, number, number]): ImageData {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fill(x, y)
      const i = (y * width + x) * 4
      data.set([r, g, b, 255], i)
    }
  return { width, height, data, colorSpace: 'srgb' } as ImageData
}

describe('extractStraight (difference matting)', () => {
  it('recovers straight color and alpha without halos', () => {
    // A 50%-alpha pure red pixel at (2,1) over black and over white.
    const over = (bg: number) => (x: number, y: number): [number, number, number] =>
      x === 2 && y === 1 ? [Math.round(255 * 0.5 + bg * 0.5), Math.round(bg * 0.5), Math.round(bg * 0.5)] : [bg, bg, bg]
    const r = extractStraight(img(4, 3, over(0)), img(4, 3, over(255)))!
    expect(r).toMatchObject({ left: 2, top: 1, width: 1, height: 1 })
    expect(r.rgba[3]).toBeGreaterThanOrEqual(127)
    expect(r.rgba[3]).toBeLessThanOrEqual(128)
    expect(r.rgba[0]).toBeGreaterThanOrEqual(254)
    expect(r.rgba[1]).toBe(0)
  })

  it('returns null for an empty layer', () => {
    expect(extractStraight(img(2, 2, () => [0, 0, 0]), img(2, 2, () => [255, 255, 255]))).toBeNull()
  })
})
