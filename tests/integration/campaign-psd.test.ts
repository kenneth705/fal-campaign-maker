import { initializeCanvas, readPsd, type Layer } from 'ag-psd'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { inspectPsd, writeCampaignPsd } from '@main/export/campaign/psd'
import type { PsdDocument, PsdLayer, PsdText } from '@shared/campaign/export-types'

// Electron's Node environment proves neither export nor verification needs a DOM.
const createCanvas = vi.fn((): never => { throw new Error('Unexpected canvas access') })
beforeAll(() => {
  initializeCanvas(createCanvas, (width, height) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
    colorSpace: 'srgb'
  }))
})

function pixels(width: number, height: number, color: (x: number, y: number) => number[]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set(color(x, y), (y * width + x) * 4)
  }
  return rgba
}

function raster(name: string, overrides: Partial<PsdLayer> = {}): PsdLayer {
  const width = overrides.width ?? 8
  const height = overrides.height ?? 6
  return {
    id: name,
    name,
    group: null,
    hidden: false,
    opacity: 1,
    left: 0,
    top: 0,
    width,
    height,
    rgba: pixels(width, height, () => [211, 67, 139, 128]),
    ...overrides
  }
}

function text(overrides: Partial<PsdText> = {}): PsdText {
  return {
    content: 'Create faster\rFinish beautifully',
    lines: ['Create faster', 'Finish beautifully'],
    postscriptName: 'Inter-Medium',
    fontFamily: 'Inter',
    fontSizePx: 28,
    lineHeightPx: 34,
    tracking: 25,
    color: '#f8E',
    align: 'center',
    boxLeft: 40,
    boxTop: 80,
    boxWidth: 320,
    boxHeight: 72,
    rotation: 0,
    hasBackground: false,
    ...overrides
  }
}

function fixture(): PsdDocument {
  return {
    width: 400,
    height: 300,
    background: '#123456',
    composite: pixels(400, 300, (x, y) => [x % 256, y % 256, (x + y) % 256, 255]),
    layers: [
      raster('Background image', {
        width: 400,
        height: 300,
        rgba: pixels(400, 300, (x, y) => [x % 256, 70, y % 256, 255])
      }),
      raster('Logo', {
        group: 'Brand',
        left: 30,
        top: 25,
        width: 256,
        height: 2,
        opacity: 0.6,
        rgba: pixels(256, 2, (x) => [213, 57, 139, x])
      }),
      raster('Headline', {
        group: 'Brand', left: 40, top: 80, width: 320, height: 72, text: text()
      }),
      raster('CTA pill', {
        group: 'CTA', left: 95, top: 170, width: 210, height: 50,
        rgba: pixels(210, 50, () => [220, 120, 40, 255])
      }),
      raster('CTA text', {
        group: 'CTA', left: 110, top: 180, width: 180, height: 30,
        text: text({
          content: 'Try H3 Max', lines: ['Try H3 Max'], postscriptName: 'Inter-Bold',
          fontSizePx: 20, lineHeightPx: 24, tracking: 10, color: '#19375980',
          boxLeft: 110, boxTop: 180, boxWidth: 180, boxHeight: 30, hasBackground: true
        })
      }),
      raster('Ornament left', {
        left: -20, top: 180, width: 80, height: 90, opacity: 0.75,
        rgba: pixels(80, 90, (x, y) => [x, y, 200, 128])
      }),
      raster('Ornament top', {
        group: 'Brand', left: 30, top: 200, width: 80, height: 90, opacity: 0.37, hidden: true
      })
    ]
  }
}

function smallDoc(layers: PsdLayer[] = []): PsdDocument {
  return { width: 8, height: 6, background: '#123', composite: pixels(8, 6, () => [17, 34, 51, 255]), layers }
}

function read(bytes: Uint8Array) {
  return readPsd(bytes, {
    skipLayerImageData: false,
    skipCompositeImageData: false,
    useImageData: true,
    skipThumbnail: true
  })
}

function leaves(layers: Layer[]): Layer[] {
  return layers.flatMap((layer) => layer.children ? leaves(layer.children) : [layer])
}

describe('Campaign Maker PSD writer', () => {
  it('round-trips the 400×300 campaign, caches, native text and separate folder runs without canvas', () => {
    expect(typeof document).toBe('undefined')
    const doc = fixture()
    const originalComposite = doc.composite.slice()
    const originalLayers = doc.layers.map((layer) => layer.rgba.slice())
    const { bytes, warnings } = writeCampaignPsd(doc)
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(warnings).toEqual(['Layer "Ornament left": cached pixels cropped to the canvas'])

    const psd = read(bytes)
    expect(psd).toMatchObject({ width: 400, height: 300, bitsPerChannel: 8, colorMode: 3 })
    expect(psd.children!.map((layer) => layer.name)).toEqual([
      'Background color', 'Background image', 'Brand', 'CTA', 'Ornament left', 'Brand'
    ])
    expect(psd.children![2]!.children!.map((layer) => layer.name)).toEqual(['Logo', 'Headline'])
    expect(psd.children![3]!.children!.map((layer) => layer.name)).toEqual(['CTA pill', 'CTA text'])
    expect(psd.children![5]!.children!.map((layer) => layer.name)).toEqual(['Ornament top'])
    expect(psd.children![2]!.blendMode).toBe('pass through')
    const layers = leaves(psd.children!)
    expect(layers.map((layer) => layer.name)).toEqual(['Background color', ...doc.layers.map((layer) => layer.name)])
    const byName = (name: string) => layers.find((layer) => layer.name === name)!

    expect(byName('Background color').imageData!.data).toEqual(
      new Uint8ClampedArray(pixels(400, 300, () => [18, 52, 86, 255]))
    )
    const logo = byName('Logo')
    expect(logo.imageData!.data).toEqual(new Uint8ClampedArray(doc.layers[1]!.rgba))
    expect(Array.from(logo.imageData!.data.slice(128 * 4, 129 * 4))).toEqual([213, 57, 139, 128])
    expect(Array.from(logo.imageData!.data.slice(0, 4))).toEqual([213, 57, 139, 0])
    expect(logo.opacity).toBe(0.6)

    for (const source of doc.layers) {
      const layer = byName(source.name)
      expect(layer.hidden).toBe(source.hidden)
      expect(layer.opacity).toBe(Math.round(source.opacity * 255) / 255)
      if (source.text) {
        expect(layer.text!.text).toBe(source.text.content.replace(/\r/g, '\n'))
        expect(layer.text!.style).toMatchObject({
          font: { name: source.text.postscriptName },
          fontSize: source.text.fontSizePx,
          leading: source.text.lineHeightPx,
          autoLeading: false,
          tracking: source.text.tracking
        })
        expect(layer.text!.paragraphStyle!.justification).toBe(source.text.align)
        expect(layer.text!.shapeType).toBe('box')
        expect(layer.text!.boxBounds).toEqual([0, 0, source.text.boxWidth, source.text.boxHeight])
        expect(layer.text!.transform).toEqual([1, 0, -0, 1, source.text.boxLeft, source.text.boxTop])
        expect(layer.imageData!.data).toEqual(new Uint8ClampedArray(source.rgba))
      }
    }
    const ctaColor = byName('CTA text').text!.style!.fillColor as { r: number; g: number; b: number; a: number }
    // EngineData serializes color fractions to decimal text; allow its rounding.
    for (const [channel, value] of Object.entries({ r: 25, g: 55, b: 89, a: 128 })) {
      expect(ctaColor[channel as keyof typeof ctaColor]).toBeCloseTo(value, 2)
    }
    expect(byName('Ornament left')).toMatchObject({ left: 0, top: 180, right: 60, bottom: 270 })
    expect(byName('Ornament left').imageData!.data).toEqual(
      new Uint8ClampedArray(pixels(60, 90, (x, y) => [x + 20, y, 200, 128]))
    )
    expect(psd.imageData!.data).toEqual(new Uint8ClampedArray(doc.composite))
    expect(doc.composite).toEqual(originalComposite)
    expect(doc.layers.map((layer) => layer.rgba)).toEqual(originalLayers)
    expect(createCanvas).not.toHaveBeenCalled()
  })

  it('inspects names, repeated folders, bounds, text and fonts using metadata only', () => {
    const { bytes } = writeCampaignPsd(fixture())
    const metadata = inspectPsd(bytes)
    expect(metadata).toMatchObject({ width: 400, height: 300, fonts: ['Inter-Medium', 'Inter-Bold'] })
    expect(metadata.layers.map((layer) => layer.name)).toEqual([
      'Background color', 'Background image', 'Brand', 'CTA', 'Ornament left', 'Brand'
    ])
    expect(metadata.layers[2]!.children![1]).toMatchObject({
      name: 'Headline', group: 'Brand', text: 'Create faster\rFinish beautifully',
      bounds: { left: 40, top: 80, width: 320, height: 72 },
      fonts: ['Inter-Medium'], fontSize: 28, opacity: 1, hidden: false
    })
    expect(metadata.layers[4]!.bounds).toEqual({ left: 0, top: 180, width: 60, height: 90 })
    expect(metadata.layers[5]!.children![0]!.hidden).toBe(true)
    expect(createCanvas).not.toHaveBeenCalled()
  })

  it('skips zero-area intersections, retaining folder boundaries across a skipped separator', () => {
    const doc = smallDoc([
      raster('Brand below', { group: 'Brand' }),
      raster('Outside separator', { left: 8 }),
      raster('Brand above', { group: 'Brand' }),
      raster('Outside folder', { group: 'Omitted', top: -6 }),
      raster('Edge below', { top: 6 }),
      raster('Edge left', { left: -8 })
    ])
    const { bytes, warnings } = writeCampaignPsd(doc)
    expect(warnings).toEqual([
      'Layer "Outside separator" skipped: zero-area intersection with the canvas',
      'Layer "Outside folder" skipped: zero-area intersection with the canvas',
      'Layer "Edge below" skipped: zero-area intersection with the canvas',
      'Layer "Edge left" skipped: zero-area intersection with the canvas'
    ])
    const psd = read(bytes)
    expect(psd.children!.map((layer) => layer.name)).toEqual(['Background color', 'Brand', 'Brand'])
    expect(psd.children![1]!.children![0]!.name).toBe('Brand below')
    expect(psd.children![2]!.children![0]!.name).toBe('Brand above')
  })

  it('crops on all four edges without shifting rows or applying opacity to pixels', () => {
    const doc = smallDoc([raster('Oversized', {
      left: -2, top: -3, width: 14, height: 12, opacity: 0,
      rgba: pixels(14, 12, (x, y) => [x, y, 97, 128])
    })])
    const psd = read(writeCampaignPsd(doc).bytes)
    expect(psd.children![1]).toMatchObject({ left: 0, top: 0, right: 8, bottom: 6, opacity: 0 })
    expect(psd.children![1]!.imageData!.data).toEqual(
      new Uint8ClampedArray(pixels(8, 6, (x, y) => [x + 2, y + 3, 97, 128]))
    )
  })

  it('preserves rotated paragraph metadata while leaving already-rotated cache pixels alone', () => {
    const source = raster('Rotated', { text: text({
      content: 'One\r\nTwo\nThree', lines: ['One', 'Two', 'Three'], rotation: 90,
      boxLeft: 2, boxTop: 1, boxWidth: 4, boxHeight: 2, align: 'right'
    }) })
    const { bytes, warnings } = writeCampaignPsd(smallDoc([source]))
    const layer = read(bytes).children![1]!
    expect(layer.text!.text).toBe('One\nTwo\nThree')
    const transform = [0, 1, -1, 0, 5, 0]
    layer.text!.transform!.forEach((value, i) => expect(value).toBeCloseTo(transform[i]!, 10))
    expect(layer.text!.paragraphStyle!.justification).toBe('right')
    expect(layer.text!.boxBounds).toEqual([0, 0, 4, 2])
    expect(layer.imageData!.data).toEqual(new Uint8ClampedArray(source.rgba))
    expect(warnings).toEqual(['Layer "Rotated": native text rotates about its box center; the payload has no pivot'])
  })

  it.each([
    ['#aBc', [170, 187, 204, 255]],
    ['#1a2B3c', [26, 43, 60, 255]],
    ['#1a2B3c80', [26, 43, 60, 128]]
  ])('parses %s for the separate background color layer', (background, expected) => {
    const psd = read(writeCampaignPsd({ ...smallDoc(), background }).bytes)
    expect(Array.from(psd.children![0]!.imageData!.data.slice(0, 4))).toEqual(expected)
  })

  it.each(['red', '#12', '#1234', '#12345g', '#123456789', ' #123456', 'rgb(1, 2, 3)'])('rejects invalid color %s', (color) => {
    expect(() => writeCampaignPsd({ ...smallDoc(), background: color })).toThrow('Background: unsupported color')
    expect(() => writeCampaignPsd(smallDoc([raster('Copy', { text: text({ color }) })]))).toThrow('text: unsupported color')
  })

  it('rejects wrong byte lengths, including invisible layers, before writing', () => {
    const doc = smallDoc()
    expect(() => writeCampaignPsd({ ...doc, composite: doc.composite.slice(4) })).toThrow('Composite: RGBA byte length must be 192')
    expect(() => writeCampaignPsd(smallDoc([raster('Broken', {
      hidden: true, left: 100, rgba: new Uint8Array(1)
    })]))).toThrow('Layer "Broken": RGBA byte length must be 192')
  })

  it('validates schema sizes, opacity and PSD limits', () => {
    expect(() => writeCampaignPsd(smallDoc([raster('Zero', { width: 0, rgba: new Uint8Array() })]))).toThrow()
    expect(() => writeCampaignPsd(smallDoc([raster('Fractional', { left: 0.5 })]))).toThrow()
    expect(() => writeCampaignPsd(smallDoc([raster('Opacity', { opacity: 2 })]))).toThrow()
    expect(() => writeCampaignPsd({ ...smallDoc(), width: 30001 })).toThrow('PSD format limit')
    expect(() => writeCampaignPsd(smallDoc([raster('Overflow', { left: Number.MAX_SAFE_INTEGER })]))).toThrow('bounds exceed safe integer')
  })

  it('discloses rasterization and transparent composite precision, preserving alpha', () => {
    const doc = smallDoc([raster('Dust', { rasterizedReason: 'Particle effect cache' })])
    doc.composite = pixels(8, 6, (x) => [213, 57, 139, x * 32])
    const { bytes, warnings } = writeCampaignPsd(doc)
    expect(warnings).toEqual([
      'Layer "Dust" rasterized: Particle effect cache',
      'Composite has partial transparency: PSD white-matte encoding can round RGB on read-back'
    ])
    const decoded = read(bytes).imageData!.data
    for (let i = 3; i < decoded.length; i += 4) expect(decoded[i]).toBe(doc.composite[i])
    expect(doc.composite).toEqual(pixels(8, 6, (x) => [213, 57, 139, x * 32]))
  })
})
