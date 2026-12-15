import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editorDocumentSchema, type EditorDocument, type TransitionType } from '@shared/editor/document'
import { buildFrame, type FrameSourceReader } from './frame-builder'
import type { ExternalTextureDescriptor, RenderedTextureDescriptor } from './types'

/**
 * RF-EDIT W9: buildFrame is the SHARED lowering used by both the preview
 * engine and the exporter — these tests pin the texture/item vocabulary the
 * compositor receives (ids, contentKeys, transforms, dip overlays, wipe
 * masks) against stub sources, independent of mediabunny/wasm.
 */

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const REV_A = '22222222-2222-4222-8222-222222222222'
const REV_B = '33333333-3333-4333-8333-333333333333'

function makeDoc(options: {
  transition?: { type: TransitionType; duration: number }
  placeholder?: boolean
  imageSecond?: boolean
  masksFirst?: unknown[]
} = {}): EditorDocument {
  const clipA = {
    id: 'clip-a',
    trackId: 'track-v1',
    timelineStart: 0,
    linkId: null,
    slotId: null,
    kind: 'video',
    source: { revisionId: REV_A },
    sourceIn: 0,
    sourceOut: 4,
    speed: 1,
    videoFadeIn: 0,
    videoFadeOut: 0,
    ...(options.masksFirst ? { masks: options.masksFirst } : {})
  }
  const clipB = options.placeholder
    ? {
        id: 'clip-b',
        trackId: 'track-v1',
        timelineStart: 4,
        linkId: null,
        slotId: PROJECT_ID,
        kind: 'placeholder',
        duration: 4,
        label: 'Shot 2'
      }
    : options.imageSecond
      ? {
          id: 'clip-b',
          trackId: 'track-v1',
          timelineStart: 4,
          linkId: null,
          slotId: null,
          kind: 'image',
          source: { revisionId: REV_B },
          duration: 4
        }
      : {
          id: 'clip-b',
          trackId: 'track-v1',
          timelineStart: 4,
          linkId: null,
          slotId: null,
          kind: 'video',
          source: { revisionId: REV_B },
          sourceIn: 1,
          sourceOut: 5,
          speed: 1,
          videoFadeIn: 0,
          videoFadeOut: 0
        }
  return editorDocumentSchema.parse({
    schemaVersion: 2,
    projectId: PROJECT_ID,
    settings: { width: 1920, height: 1080, fps: 30 },
    timeline: {
      id: 'timeline-1',
      tracks: [
        { id: 'track-v1', type: 'video', name: 'V1', assemblyManaged: true },
        { id: 'track-a1', type: 'audio', name: 'A1', assemblyManaged: true }
      ],
      clips: [clipA, clipB],
      transitions: options.transition
        ? [
            {
              id: 'transition-1',
              trackId: 'track-v1',
              leftClipId: 'clip-a',
              rightClipId: 'clip-b',
              type: options.transition.type,
              duration: options.transition.duration
            }
          ]
        : [],
      markers: []
    }
  })
}

function fakeCanvas(width: number, height: number): OffscreenCanvas {
  return { width, height } as unknown as OffscreenCanvas
}

function stubSources(overrides: Partial<FrameSourceReader> = {}): FrameSourceReader {
  return {
    getVideoFrame: (_revisionId, time) =>
      Promise.resolve({ canvas: fakeCanvas(960, 540) as unknown as HTMLCanvasElement, timestamp: time }),
    getStill: () => Promise.resolve(fakeCanvas(800, 800)),
    getFrozen: () => Promise.resolve(fakeCanvas(960, 540)),
    ...overrides
  }
}

const externals = (built: Awaited<ReturnType<typeof buildFrame>>): ExternalTextureDescriptor[] =>
  built.textures.filter((t): t is ExternalTextureDescriptor => t.kind === 'external')
const rendered = (built: Awaited<ReturnType<typeof buildFrame>>): RenderedTextureDescriptor[] =>
  built.textures.filter((t): t is RenderedTextureDescriptor => t.kind === 'rendered')

describe('buildFrame', () => {
  it('lowers a plain video frame: decoder contentKey + letterboxed contain transform', async () => {
    const built = await buildFrame({
      document: makeDoc(),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(built.items).toHaveLength(1)
    const [texture] = externals(built)
    expect(texture!.id).toBe('clip:clip-a')
    expect(texture!.contentKey).toBe(1) // the decoded frame's timestamp
    const item = built.items[0]!
    // 960x540 into 1920x1080 = scale 2, centered, full cover here.
    expect(item.transform).toMatchObject({ centerX: 960, centerY: 540, width: 1920, height: 1080 })
    expect(item.opacity).toBe(1)
    expect(item.mask).toBeNull()
  })

  it('dissolve window: incoming plays live, outgoing rides on top as a frozen handle', async () => {
    const built = await buildFrame({
      document: makeDoc({ transition: { type: 'dissolve', duration: 1 } }),
      time: 4.5,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(built.items).toHaveLength(2)
    const ids = externals(built).map((t) => t.id)
    expect(ids).toEqual(['clip:clip-b', 'clip:clip-a:frozen'])
    const frozen = externals(built)[1]!
    // Frozen handles key on clipId@sourceTime, not decoder timestamps.
    expect(frozen.contentKey).toBe('clip-a@3.999')
    // Outgoing fades out across the window: opacity = 1 - progress.
    expect(built.items[1]!.opacity).toBeCloseTo(0.5, 5)
  })

  it('wipe window: outgoing gets a quantized keep-rect mask texture', async () => {
    const built = await buildFrame({
      document: makeDoc({ transition: { type: 'wipe-left', duration: 1 } }),
      time: 4.25,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    const mask = rendered(built).find((t) => t.id === 'mask:clip-a')
    expect(mask).toBeDefined()
    expect(mask!.contentHash).toBe(`wipe:wipe-left:${Math.round(0.25 * 512)}:1920x1080`)
    expect(built.items[1]!.mask).toEqual({ textureId: 'mask:clip-a', feather: 0, inverted: false })
  })

  it('dip window: a full-frame color plate rides above everything', async () => {
    const built = await buildFrame({
      document: makeDoc({ transition: { type: 'dip-to-black', duration: 1 } }),
      time: 4, // the cut = plate peak
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    const plate = rendered(built).find((t) => t.id === 'overlay:dip')
    expect(plate).toBeDefined()
    expect(plate!.contentHash).toBe('dip:#000000:1920x1080')
    const item = built.items[built.items.length - 1]!
    expect(item.textureId).toBe('overlay:dip')
    expect(item.opacity).toBeCloseTo(1, 5)
    expect(item.transform).toMatchObject({ width: 1920, height: 1080 })
  })

  it('image clips lower as stills with a revision-stable contentKey', async () => {
    const built = await buildFrame({
      document: makeDoc({ imageSecond: true }),
      time: 5,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    const [texture] = externals(built)
    expect(texture!.id).toBe('clip:clip-b')
    expect(texture!.contentKey).toBe(`still:${REV_B}`)
    // 800x800 into 1920x1080 letterboxes to 1080x1080 centered.
    expect(built.items[0]!.transform).toMatchObject({ width: 1080, height: 1080, centerX: 960, centerY: 540 })
  })

  it('placeholders produce no items but surface the slate in the plan', async () => {
    const built = await buildFrame({
      document: makeDoc({ placeholder: true }),
      time: 5,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(built.items).toHaveLength(0)
    expect(built.plan.slate).toEqual({ label: 'Shot 2' })
  })

  it('a layer whose frame cannot be decoded is skipped, not black-boxed', async () => {
    const built = await buildFrame({
      document: makeDoc(),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources({ getVideoFrame: () => Promise.resolve(null) })
    })
    expect(built.items).toHaveLength(0)
    expect(built.textures).toHaveLength(0)
  })
})

describe('buildFrame clip masks (W10e)', () => {
  const MASK = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    type: 'ellipse',
    centerX: 0.5,
    centerY: 0.5,
    width: 0.4,
    height: 0.4,
    rotation: 0,
    feather: 0.1,
    inverted: true
  }

  it('lowers masks[0] to a full-frame clipmask texture with PIXEL feather', async () => {
    const built = await buildFrame({
      document: makeDoc({ masksFirst: [MASK] }),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    const texture = rendered(built).find((t) => t.id === 'clipmask:clip-a')
    expect(texture).toBeDefined()
    expect(texture!.width).toBe(1920)
    expect(texture!.height).toBe(1080)
    expect(built.items[0]!.mask).toEqual({
      textureId: 'clipmask:clip-a',
      feather: 0.1 * 1080, // fraction-of-height → JFA pixels, converted exactly once
      inverted: true
    })
  })

  it('a masked wipe-outgoing layer intersects both into ONE texture (inversion baked)', async () => {
    const built = await buildFrame({
      document: makeDoc({
        masksFirst: [MASK],
        transition: { type: 'wipe-left', duration: 1 }
      }),
      time: 4.25,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    // items[1] is the frozen outgoing clip-a handle carrying wipe + clip mask.
    const outgoing = built.items[1]!
    expect(outgoing.mask!.textureId).toBe('clipmask:clip-a')
    expect(outgoing.mask!.inverted).toBe(false)
    expect(outgoing.mask!.feather).toBeCloseTo(0.1 * 1080)
    const texture = rendered(built).find((t) => t.id === 'clipmask:clip-a')
    expect(texture!.contentHash).toContain('wipe:wipe-left:128')
    // No separate wipe-only mask texture is emitted for this layer.
    expect(rendered(built).find((t) => t.id === 'mask:clip-a')).toBeUndefined()
  })

  it('unmasked clips still lower with mask: null', async () => {
    const built = await buildFrame({
      document: makeDoc(),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(built.items[0]!.mask).toBeNull()
  })
})

describe('buildFrame color correction (W10)', () => {
  const withColor = (colorCorrection: Record<string, number> | null) => {
    const doc = makeDoc()
    return {
      ...doc,
      timeline: {
        ...doc.timeline,
        clips: doc.timeline.clips.map((clip) =>
          clip.id === 'clip-a' && clip.kind === 'video' ? { ...clip, colorCorrection } : clip
        )
      }
    } as typeof doc
  }

  it('lowers a corrected clip to one color-correct effect pass with shader-ready uniforms', async () => {
    const built = await buildFrame({
      document: withColor({
        brightness: 100,
        contrast: 0,
        saturation: 0,
        temperature: 0,
        tint: 0,
        exposure: 0,
        highlights: 0,
        shadows: 0
      }),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    const groups = built.items[0]!.effectPassGroups
    expect(groups).toHaveLength(1)
    const pass = groups[0]![0]!
    expect(pass.shader).toBe('color-correct')
    expect(pass.uniforms['u_brightness']).toBe(0.5)
    expect(pass.uniforms['u_contrast']).toBe(1)
    expect(pass.uniforms['u_gamma']).toBe(1)
    expect(pass.uniforms['u_temperature_gain']).toEqual([1, 1, 1])
    expect(pass.uniforms['u_shadow_point']).toBeCloseTo(0.25, 9)
    expect(pass.uniforms['u_highlight_point']).toBeCloseTo(0.75, 9)
  })

  it('an all-neutral correction emits NO effect pass (no wasted GPU pass)', async () => {
    const built = await buildFrame({
      document: withColor({
        brightness: 0,
        contrast: 0,
        saturation: 0,
        temperature: 0,
        tint: 0,
        exposure: 0,
        highlights: 0,
        shadows: 0
      }),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(built.items[0]!.effectPassGroups).toEqual([])
  })

  it('a null correction emits no pass either', async () => {
    const built = await buildFrame({
      document: withColor(null),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(built.items[0]!.effectPassGroups).toEqual([])
  })
})

describe('buildFrame text layers (W10)', () => {
  const measureCtx = {
    save() {},
    restore() {},
    font: '',
    textBaseline: '',
    letterSpacing: '',
    textAlign: '',
    fillStyle: '',
    measureText: (text: string) => ({ width: text.length * 10 }),
    translate() {},
    fillText() {},
    fillRect() {},
    clearRect() {},
    beginPath() {},
    roundRect() {},
    fill() {},
    drawImage() {}
  }

  beforeEach(() => {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        width: number
        height: number
        constructor(width: number, height: number) {
          this.width = width
          this.height = height
        }
        getContext() {
          return measureCtx
        }
      }
    )
    // font-loader: manifest fetch fails → warn once → fallback face (fine for tests).
    vi.stubGlobal('fetch', () => Promise.reject(new Error('no fonts in jsdom')))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const withTextClip = (content: string) => {
    const doc = makeDoc()
    return {
      ...doc,
      timeline: {
        ...doc.timeline,
        tracks: [
          ...doc.timeline.tracks,
          { id: 'track-t1', type: 'text' as const, name: 'Titles', muted: false, locked: false, assemblyManaged: false }
        ],
        clips: [
          ...doc.timeline.clips,
          {
            id: 'clip-t',
            trackId: 'track-t1',
            timelineStart: 0.5,
            linkId: null,
            slotId: null,
            kind: 'text' as const,
            duration: 3,
            role: 'title' as const,
            content,
            style: {
              fontFamily: 'Inter',
              fontSize: 48,
              fontWeight: 'bold' as const,
              italic: false,
              color: '#ffffff',
              align: 'center' as const,
              letterSpacing: 0,
              lineHeight: 1.2,
              background: { enabled: true, color: '#000000', cornerRadius: 4, paddingX: 12, paddingY: 6 }
            },
            position: { x: 0.5, y: 0.9 },
            segmentId: null,
            characterId: null
          }
        ]
      }
    } as EditorDocument
  }

  it('lowers an active text clip to a block-sized rendered texture above the video', async () => {
    const built = await buildFrame({
      document: withTextClip('Hello'),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    const textTexture = rendered(built).find((t) => t.id === 'text:clip-t')
    expect(textTexture).toBeDefined()
    // 5 chars * 10px + 2 * 12px padding (fontScale 1).
    expect(textTexture!.width).toBe(74)
    // one line: 48 * 1.2 lineHeight + 2 * 6 padding = 69.6 → ceil 70.
    expect(textTexture!.height).toBe(70)
    const item = built.items[built.items.length - 1]!
    expect(item.textureId).toBe('text:clip-t')
    expect(item.transform).toMatchObject({ centerX: 960, centerY: 972 }) // 0.5 * 1920, 0.9 * 1080
    // Block-sized + transform-positioned: the hash must NOT include position,
    // so dragging a caption never re-rasterizes.
    expect(textTexture!.contentHash).not.toContain('0.9')
  })

  it('scales text geometry by renderHeight/docHeight for non-doc-resolution exports', async () => {
    const built = await buildFrame({
      document: withTextClip('Hello'),
      time: 1,
      width: 960,
      height: 540,
      sources: stubSources()
    })
    const textTexture = rendered(built).find((t) => t.id === 'text:clip-t')
    // fontScale 0.5: paddings halve (measure stub is font-size-independent).
    expect(textTexture!.width).toBe(62) // 50 + 2 * 6
    expect(textTexture!.height).toBe(35) // 48*0.5*1.2 + 2*3 = 34.8 → 35
  })

  it('skips empty-content and out-of-window text clips', async () => {
    const empty = await buildFrame({
      document: withTextClip(''),
      time: 1,
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(empty.plan.textLayers).toHaveLength(0)

    const outside = await buildFrame({
      document: withTextClip('Hello'),
      time: 4.5, // clip spans [0.5, 3.5)
      width: 1920,
      height: 1080,
      sources: stubSources()
    })
    expect(outside.plan.textLayers).toHaveLength(0)
    expect(outside.textures.find((t) => t.id === 'text:clip-t')).toBeUndefined()
  })
})
