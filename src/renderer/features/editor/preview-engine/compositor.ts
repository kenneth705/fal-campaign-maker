/**
 * Texture-cached wrapper over the wasm compositor (RF-EDIT W4).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/services/renderer/compositor/
 * wasm-compositor.ts, pinned cf5e79e9 — minus their render-perf counters. See
 * THIRD_PARTY_NOTICES.md.
 *
 * Two hard-won facts this file encodes (W0 spike):
 * - `uploadTexture` REQUIRES OffscreenCanvas sources; anything else is blitted
 *   through one first (`ensureOffscreenCanvas`).
 * - Rendered textures keep a persistent backing canvas and skip the upload
 *   entirely on a contentHash match — that keeps static plates (dip colors,
 *   slates, settled wipe masks) off the per-frame critical path.
 */
import { bindings } from './wasm'
import type {
  ExternalTextureDescriptor,
  FrameDescriptor,
  RenderedTextureDescriptor,
  TextureUploadDescriptor
} from './types'

type RenderedCacheEntry = {
  kind: 'rendered'
  canvas: OffscreenCanvas
  contentHash: string
  width: number
  height: number
}

type ExternalCacheEntry = {
  kind: 'external'
  source: CanvasImageSource
  contentKey: string | number
  width: number
  height: number
}

export class Compositor {
  private canvas: HTMLCanvasElement | null = null
  private initializedSize: { width: number; height: number } | null = null
  private cache = new Map<string, RenderedCacheEntry | ExternalCacheEntry>()

  /** Requires ensureCompositorWasm() to have resolved. */
  ensureInitialized({ width, height }: { width: number; height: number }): void {
    if (!this.canvas) {
      bindings.initCompositor(width, height)
      this.canvas = bindings.getCompositorCanvas()
      this.initializedSize = { width, height }
      return
    }
    if (
      !this.initializedSize ||
      this.initializedSize.width !== width ||
      this.initializedSize.height !== height
    ) {
      bindings.resizeCompositor(width, height)
      this.initializedSize = { width, height }
    }
  }

  getCanvas(): HTMLCanvasElement {
    if (!this.canvas) throw new Error('Compositor is not initialized')
    return this.canvas
  }

  /** Upload changed textures, release ones absent from this frame. */
  syncTextures(textures: TextureUploadDescriptor[]): void {
    const nextIds = new Set(textures.map((texture) => texture.id))
    for (const previousId of this.cache.keys()) {
      if (!nextIds.has(previousId)) {
        bindings.releaseTexture(previousId)
        this.cache.delete(previousId)
      }
    }
    for (const texture of textures) {
      if (texture.kind === 'external') this.syncExternalTexture(texture)
      else this.syncRenderedTexture(texture)
    }
  }

  render(frame: FrameDescriptor): void {
    bindings.renderFrame(frame)
  }

  releaseAll(): void {
    for (const id of this.cache.keys()) bindings.releaseTexture(id)
    this.cache.clear()
  }

  private syncExternalTexture(texture: ExternalTextureDescriptor): void {
    const previous = this.cache.get(texture.id)
    // Source equality is NOT sufficient: pooled decoder canvases are recycled,
    // so the same object can carry a new frame — contentKey must match too.
    if (
      previous?.kind === 'external' &&
      previous.source === texture.source &&
      previous.contentKey === texture.contentKey &&
      previous.width === texture.width &&
      previous.height === texture.height
    ) {
      return
    }
    bindings.uploadTexture({
      id: texture.id,
      source: ensureOffscreenCanvas({
        source: texture.source,
        width: texture.width,
        height: texture.height,
        label: `texture upload ${texture.id}`
      }),
      width: texture.width,
      height: texture.height
    })
    this.cache.set(texture.id, {
      kind: 'external',
      source: texture.source,
      contentKey: texture.contentKey,
      width: texture.width,
      height: texture.height
    })
  }

  private syncRenderedTexture(texture: RenderedTextureDescriptor): void {
    const previous = this.cache.get(texture.id)
    if (
      previous?.kind === 'rendered' &&
      previous.contentHash === texture.contentHash &&
      previous.width === texture.width &&
      previous.height === texture.height
    ) {
      return
    }
    const canvas =
      previous?.kind === 'rendered' &&
      previous.width === texture.width &&
      previous.height === texture.height
        ? previous.canvas
        : new OffscreenCanvas(texture.width, texture.height)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error(`Failed to get 2d context for texture ${texture.id}`)
    ctx.clearRect(0, 0, texture.width, texture.height)
    texture.draw(ctx)
    bindings.uploadTexture({
      id: texture.id,
      source: canvas,
      width: texture.width,
      height: texture.height
    })
    this.cache.set(texture.id, {
      kind: 'rendered',
      canvas,
      contentHash: texture.contentHash,
      width: texture.width,
      height: texture.height
    })
  }
}

function ensureOffscreenCanvas({
  source,
  width,
  height,
  label
}: {
  source: CanvasImageSource
  width: number
  height: number
  label: string
}): OffscreenCanvas {
  if (source instanceof OffscreenCanvas) return source
  if (typeof OffscreenCanvas === 'undefined') {
    throw new Error(`OffscreenCanvas is required for ${label}`)
  }
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d')
  if (!context) throw new Error(`Failed to get 2d context for ${label}`)
  context.clearRect(0, 0, width, height)
  context.drawImage(source, 0, 0, width, height)
  return canvas
}
