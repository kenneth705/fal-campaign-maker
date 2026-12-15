import { describe, expect, it } from 'vitest'
import { inspectPsd, writeCampaignPsd } from './psd'
import { buildDesignPsd, cssColorToHex, differenceMatte, planDesignPsd, type Rgba } from './design-psd'
import { isolationCss, type CaptureLayout } from './html-capture'

function solid(w: number, h: number, rgb: [number, number, number]): Rgba {
  const data = new Uint8Array(w * h * 4)
  for (let i = 0; i < data.length; i += 4) data.set([...rgb, 255], i)
  return { width: w, height: h, data }
}

/** A layer of colour `c` at alpha `a` over a box, composited on a solid matte. */
function over(base: Rgba, box: [number, number, number, number], c: [number, number, number], a: number): Rgba {
  const out = { ...base, data: new Uint8Array(base.data) }
  const [x0, y0, w, h] = box
  for (let y = y0; y < y0 + h; y++)
    for (let x = x0; x < x0 + w; x++) {
      const i = (y * base.width + x) * 4
      for (let k = 0; k < 3; k++) out.data[i + k] = Math.round(c[k]! * a + base.data[i + k]! * (1 - a))
    }
  return out
}

const LAYOUT: CaptureLayout = {
  width: 100,
  height: 100,
  layers: [
    { id: 'plate', role: 'plate', kind: 'image', z: 1, rect: { x: 0, y: 0, w: 100, h: 100 }, blend: 'normal' },
    { id: 'glow', role: 'shape', kind: 'shape', z: 2, rect: { x: 0, y: 0, w: 100, h: 100 }, blend: 'normal' },
    { id: 'headline', role: 'headline', kind: 'text', z: 3, rect: { x: 10, y: 10, w: 50, h: 20 }, blend: 'normal' },
    { id: 'cta', role: 'cta', kind: 'text', z: 4, rect: { x: 10, y: 60, w: 30, h: 10 }, blend: 'normal' },
    { id: 'logo', role: 'logo', kind: 'image', z: 5, rect: { x: 70, y: 5, w: 20, h: 10 }, blend: 'normal' }
  ],
  texts: [
    { id: 'headline', role: 'headline', box: { x: 10, y: 10, w: 50, h: 20 }, outer: { x: 10, y: 10, w: 50, h: 20 }, lines: ['Big', 'idea.'], fontFamily: 'Focal', fontWeight: 500, fontSizePx: 9, lineHeightPx: 10, letterSpacingPx: -0.18, color: 'rgb(255, 255, 255)', align: 'left', hasBackground: false, rotation: 0, opacity: 1 },
    { id: 'cta', role: 'cta', box: { x: 12, y: 62, w: 26, h: 6 }, outer: { x: 10, y: 60, w: 30, h: 10 }, lines: ['Try it'], fontFamily: 'HAL', fontWeight: 400, fontSizePx: 5, lineHeightPx: 6, letterSpacingPx: 0, color: 'rgb(0, 0, 0)', align: 'center', hasBackground: true, rotation: 0, opacity: 1 }
  ]
}

describe('differenceMatte', () => {
  it('recovers straight colour and alpha, cropped to the visible bounds', () => {
    const black = over(solid(20, 20, [0, 0, 0]), [5, 6, 4, 3], [200, 100, 50], 0.5)
    const white = over(solid(20, 20, [255, 255, 255]), [5, 6, 4, 3], [200, 100, 50], 0.5)
    const m = differenceMatte(black, white)!
    expect([m.left, m.top, m.width, m.height]).toEqual([5, 6, 4, 3])
    const px = [...m.rgba.subarray(0, 4)]
    expect(px[3]).toBeGreaterThanOrEqual(126)
    expect(px[3]).toBeLessThanOrEqual(129)
    expect(Math.abs(px[0]! - 200)).toBeLessThanOrEqual(2)
    expect(Math.abs(px[1]! - 100)).toBeLessThanOrEqual(2)
  })
  it('returns null when nothing is visible', () => {
    expect(differenceMatte(solid(4, 4, [0, 0, 0]), solid(4, 4, [255, 255, 255]))).toBeNull()
  })
})

describe('planDesignPsd', () => {
  it('merges everything below the first copy/brand layer into the plate and isolates the rest in order', () => {
    const plan = planDesignPsd(LAYOUT)
    expect(plan.plateHide).toEqual(['headline', 'cta', 'logo'])
    expect(plan.isolate).toEqual([
      { id: 'headline', part: 'text' },
      { id: 'cta', part: 'background' },
      { id: 'cta', part: 'text' },
      { id: 'logo' }
    ])
  })
})

describe('buildDesignPsd → writeCampaignPsd', () => {
  it('maps live text to native Photoshop text and keeps raster layers separate', () => {
    const W = 100
    const mk = (box: [number, number, number, number], c: [number, number, number]) => ({
      black: over(solid(W, W, [0, 0, 0]), box, c, 1),
      white: over(solid(W, W, [255, 255, 255]), box, c, 1)
    })
    const { psd, notes } = buildDesignPsd({
      width: W,
      height: W,
      background: '#101010',
      composite: solid(W, W, [16, 16, 16]),
      plate: solid(W, W, [30, 20, 40]),
      layout: LAYOUT,
      layers: [
        { id: 'headline', part: 'text', ...mk([10, 10, 40, 18], [255, 255, 255]) },
        { id: 'cta', part: 'background', ...mk([10, 60, 30, 10], [255, 255, 255]) },
        { id: 'cta', part: 'text', ...mk([14, 62, 20, 5], [0, 0, 1]) },
        { id: 'logo', ...mk([70, 5, 20, 10], [250, 250, 250]) }
      ],
      postscriptFor: (family, weight) => `${family}-${weight === 500 ? 'Medium' : 'Regular'}`
    })
    expect(notes).toEqual([])
    expect(psd.layers.map((l) => l.name)).toEqual(['Plate', 'Headline', 'CTA button', 'CTA', 'Logo'])
    const headline = psd.layers.find((l) => l.name === 'Headline')!
    expect(headline.text).toMatchObject({ content: 'Big\ridea.', postscriptName: 'Focal-Medium', fontSizePx: 9, color: '#ffffff', align: 'left', boxLeft: 10, boxTop: 10 })
    expect(headline.text!.tracking).toBe(-20)
    expect(psd.layers.find((l) => l.name === 'Logo')!.group).toBe('Brand')

    const { bytes } = writeCampaignPsd(psd)
    const inspected = inspectPsd(bytes)
    expect(inspected.width).toBe(100)
    const flat = inspected.layers.flatMap((l) => [l, ...(l.children ?? [])])
    expect(flat.find((l) => l.name === 'Headline')!.text).toBe('Big\ridea.')
    expect(flat.find((l) => l.name === 'CTA')!.fonts).toEqual(['HAL-Regular'])
  })
})

describe('cssColorToHex / isolationCss', () => {
  it('converts computed colours', () => {
    expect(cssColorToHex('rgb(255, 128, 0)')).toBe('#ff8000')
    expect(cssColorToHex('rgba(1, 2, 3, 0.5)')).toBe('#010203')
    expect(cssColorToHex('#ABC')).toBe('#aabbcc')
    expect(cssColorToHex('oklch(1 0 0)', '#ffffff')).toBe('#ffffff')
  })
  it('builds isolation CSS for plates and mattes', () => {
    expect(isolationCss({ hideText: true })).toContain('[data-layer-kind="text"]{visibility:hidden!important}')
    const css = isolationCss({ only: 'cta', matte: 'white', part: 'background' })
    expect(css).toContain('#L-cta,#L-cta *{visibility:visible!important}')
    expect(css).toContain('#C-cta{color:transparent!important')
    expect(css).toContain('background:#fff!important')
  })
})
