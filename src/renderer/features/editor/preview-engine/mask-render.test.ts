import { describe, expect, it } from 'vitest'
import type { Mask } from '@shared/editor/document'
import {
  boxMaskGeometry,
  clipMaskArtifacts,
  freeformAnchors,
  maskFeatherPixels
} from './mask-render'

const rect = (overrides: Partial<Extract<Mask, { type: 'rectangle' }>> = {}): Mask => ({
  id: 'mask-1',
  type: 'rectangle',
  centerX: 0.5,
  centerY: 0.5,
  width: 0.4,
  height: 0.3,
  rotation: 0,
  feather: 0,
  inverted: false,
  ...overrides
})

describe('maskFeatherPixels', () => {
  it('converts the schema fraction-of-height to JFA pixels (the one boundary)', () => {
    expect(maskFeatherPixels(0.1, 1080)).toBeCloseTo(108)
    expect(maskFeatherPixels(0, 1080)).toBe(0)
  })

  it('clamps out-of-range fractions instead of feeding the shader garbage', () => {
    expect(maskFeatherPixels(2, 1080)).toBe(1080)
    expect(maskFeatherPixels(-1, 1080)).toBe(0)
  })
})

describe('boxMaskGeometry', () => {
  it('maps absolute 0..1 centers and fractional sizes to output px', () => {
    const g = boxMaskGeometry(rect({ centerX: 0.25, centerY: 0.5 }) as never, 1920, 1080)
    expect(g).toEqual({
      cx: 480,
      cy: 540,
      width: 0.4 * 1920,
      height: 0.3 * 1080,
      rotationRad: 0
    })
  })

  it('floors degenerate dimensions at the minimum and converts rotation to radians', () => {
    const g = boxMaskGeometry(rect({ width: 0, rotation: 90 }) as never, 1000, 1000)
    expect(g.width).toBeCloseTo(10) // MIN_MASK_DIMENSION
    expect(g.rotationRad).toBeCloseTo(Math.PI / 2)
  })

  it('defaults an absent rotation (in-memory mask without zod round-trip) to 0, never NaN', () => {
    const bare = {
      id: 'mask-bare',
      type: 'rectangle',
      centerX: 0.5,
      centerY: 0.5,
      width: 0.4,
      height: 0.3
    }
    const g = boxMaskGeometry(bare as never, 1000, 1000)
    expect(g.rotationRad).toBe(0)
    expect(Number.isNaN(g.cx)).toBe(false)
  })
})

describe('freeformAnchors', () => {
  const freeform: Mask = {
    id: 'mask-f',
    type: 'freeform',
    feather: 0,
    inverted: false,
    points: [
      { id: 'p1', x: -0.1, y: 0, inX: 0, inY: 0, outX: 0.05, outY: 0 },
      { id: 'p2', x: 0.1, y: 0, inX: -0.05, inY: 0, outX: 0, outY: 0 },
      { id: 'p3', x: 0, y: 0.1, inX: 0, inY: 0, outX: 0, outY: 0 }
    ],
    closed: true,
    centerX: 0.5,
    centerY: 0.5,
    rotation: 0,
    scale: 1
  }

  it('places points as frame-fraction offsets around the center (upstream local→canvas)', () => {
    const anchors = freeformAnchors(freeform as never, 1000, 1000)
    expect(anchors[0]!.anchor).toEqual({ x: 400, y: 500 })
    expect(anchors[0]!.outHandle).toEqual({ x: 450, y: 500 })
    expect(anchors[2]!.anchor).toEqual({ x: 500, y: 600 })
  })

  it('applies scale then rotation around the center', () => {
    const anchors = freeformAnchors(
      { ...freeform, rotation: 90, scale: 2 } as never,
      1000,
      1000
    )
    // (-0.1, 0) → scaled (-200, 0) → rotated 90° → (0, -200) → centered (500, 300)
    expect(anchors[0]!.anchor.x).toBeCloseTo(500)
    expect(anchors[0]!.anchor.y).toBeCloseTo(300)
  })
})

describe('clipMaskArtifacts', () => {
  it('lowers to a full-frame rendered texture with pixel feather and the schema inverted flag', () => {
    const { texture, descriptor } = clipMaskArtifacts({
      clipId: 'clip-a',
      mask: rect({ feather: 0.05, inverted: true }),
      wipe: null,
      outWidth: 1920,
      outHeight: 1080
    })
    expect(texture.id).toBe('clipmask:clip-a')
    expect(texture.width).toBe(1920)
    expect(texture.height).toBe(1080)
    expect(descriptor).toEqual({
      textureId: 'clipmask:clip-a',
      feather: 0.05 * 1080,
      inverted: true
    })
  })

  it('bakes inversion into the raster when intersecting a wipe (descriptor reports false)', () => {
    const { descriptor } = clipMaskArtifacts({
      clipId: 'clip-a',
      mask: rect({ inverted: true }),
      wipe: { keep: { x: 0, y: 0, width: 0.5, height: 1 }, key: 'wipe:wipe-left:256' },
      outWidth: 1920,
      outHeight: 1080
    })
    expect(descriptor.inverted).toBe(false)
  })

  it('hashes on mask params, wipe key and resolution so edits re-upload', () => {
    const base = clipMaskArtifacts({
      clipId: 'clip-a',
      mask: rect(),
      wipe: null,
      outWidth: 1920,
      outHeight: 1080
    }).texture.contentHash
    const movedMask = clipMaskArtifacts({
      clipId: 'clip-a',
      mask: rect({ centerX: 0.6 }),
      wipe: null,
      outWidth: 1920,
      outHeight: 1080
    }).texture.contentHash
    const withWipe = clipMaskArtifacts({
      clipId: 'clip-a',
      mask: rect(),
      wipe: { keep: { x: 0, y: 0, width: 0.5, height: 1 }, key: 'wipe:wipe-left:256' },
      outWidth: 1920,
      outHeight: 1080
    }).texture.contentHash
    const resized = clipMaskArtifacts({
      clipId: 'clip-a',
      mask: rect(),
      wipe: null,
      outWidth: 1280,
      outHeight: 720
    }).texture.contentHash
    expect(new Set([base, movedMask, withWipe, resized]).size).toBe(4)
  })

  it('reads optional v2 fields defensively (in-memory masks without zod defaults)', () => {
    const bare = {
      id: 'mask-b',
      type: 'rectangle',
      centerX: 0.5,
      centerY: 0.5,
      width: 0.5,
      height: 0.5,
      rotation: 0
    } as Mask
    const { descriptor } = clipMaskArtifacts({
      clipId: 'clip-a',
      mask: bare,
      wipe: null,
      outWidth: 1920,
      outHeight: 1080
    })
    expect(descriptor.feather).toBe(0)
    expect(descriptor.inverted).toBe(false)
  })
})
