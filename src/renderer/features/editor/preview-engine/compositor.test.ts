import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./wasm', () => ({
  bindings: {
    uploadTexture: vi.fn(),
    releaseTexture: vi.fn(),
    renderFrame: vi.fn(),
    initCompositor: vi.fn(),
    resizeCompositor: vi.fn(),
    getCompositorCanvas: vi.fn()
  }
}))

import { bindings } from './wasm'
import { Compositor } from './compositor'

/** Minimal OffscreenCanvas stand-in (jsdom has none) — instanceof-compatible
 *  so ensureOffscreenCanvas passes sources through untouched. */
class FakeOffscreenCanvas {
  constructor(
    public width: number,
    public height: number
  ) {}
  getContext(): unknown {
    return { clearRect: vi.fn(), drawImage: vi.fn() }
  }
}

describe('Compositor external-texture upload skip (W6 stale-frame regression)', () => {
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  const external = (source: unknown, contentKey: number) => ({
    kind: 'external' as const,
    id: 'clip:c1',
    source: source as CanvasImageSource,
    contentKey,
    width: 640,
    height: 360
  })

  it('re-uploads when a POOLED canvas object returns with a new frame', () => {
    // mediabunny's CanvasSink recycles ~3 canvases: a later seek can hand back
    // the SAME canvas object holding different pixels. Reference equality
    // alone froze the picture — contentKey (frame timestamp) must break the tie.
    const compositor = new Compositor()
    const pooled = new FakeOffscreenCanvas(640, 360)
    compositor.syncTextures([external(pooled, 0.5)])
    expect(bindings.uploadTexture).toHaveBeenCalledTimes(1)
    compositor.syncTextures([external(pooled, 6.5)])
    expect(bindings.uploadTexture).toHaveBeenCalledTimes(2)
  })

  it('skips the upload when source AND contentKey are unchanged', () => {
    const compositor = new Compositor()
    const pooled = new FakeOffscreenCanvas(640, 360)
    compositor.syncTextures([external(pooled, 0.5)])
    compositor.syncTextures([external(pooled, 0.5)])
    expect(bindings.uploadTexture).toHaveBeenCalledTimes(1)
  })

  it('releases textures absent from the frame', () => {
    const compositor = new Compositor()
    const pooled = new FakeOffscreenCanvas(640, 360)
    compositor.syncTextures([external(pooled, 0.5)])
    compositor.syncTextures([])
    expect(bindings.releaseTexture).toHaveBeenCalledWith('clip:c1')
  })
})
