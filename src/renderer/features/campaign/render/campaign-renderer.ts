/**
 * Campaign renderer: resolved campaign layers → the existing WebGPU
 * compositor (spec §5: one picture path for preview, stills and MP4).
 *
 * Canvas2D is used only to rasterize individual layer TEXTURES (text, shapes,
 * glitch dust, media crops). All compositing — transforms, opacity, stacking —
 * happens in the wasm compositor, the same as the editor's render path.
 *
 * The compositor is a global singleton (one canvas, one texture registry), so
 * this renderer holds the compositor lease while attached and serializes every
 * render/capture through one queue.
 */
import {
  layerRect,
  resolveFrame,
  textEffectPad,
  rotatedCenter,
  type ResolvedDust,
  type ResolvedFrame,
  type ResolvedLayer,
  type ResolvedMedia,
  type ResolvedShape,
  type ResolvedText
} from '@shared/campaign/resolve'
import type { CampaignComposition } from '@shared/campaign/composition'
import { layoutText, type TextLayoutResult } from '@shared/campaign/text-layout'
import { Compositor } from '../../editor/preview-engine/compositor'
import { acquireCompositorLease } from '../../editor/preview-engine/compositor-lease'
import { FrameSources } from '../../editor/preview-engine/frame-builder'
import type {
  FrameItemDescriptor,
  TextureUploadDescriptor
} from '../../editor/preview-engine/types'
import { ensureCompositorWasm } from '../../editor/preview-engine/wasm'
import { ensureFontsFor } from './campaign-fonts'

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
export type TextPart = 'all' | 'text' | 'background'

const MAX_TEXTURE = 8192

// ---------------------------------------------------------------------------
// Text measurement + drawing (the single layout path shared with PSD/AE)

export function textFont(layer: ResolvedText): string {
  const family = `"${layer.style.fontFamily.replace(/"/g, '\\"')}"`
  return `${layer.style.italic ? 'italic ' : ''}${layer.style.fontWeight} ${layer.fontPx}px ${family}`
}

let measureCtx: OffscreenCanvasRenderingContext2D | null = null
function getMeasureCtx(): OffscreenCanvasRenderingContext2D {
  if (!measureCtx) {
    const ctx = new OffscreenCanvas(1, 1).getContext('2d')
    if (!ctx) throw new Error('text measurement context unavailable')
    measureCtx = ctx
  }
  return measureCtx
}

function applyTextState(ctx: Ctx, layer: ResolvedText): void {
  ctx.font = textFont(layer)
  ctx.textBaseline = 'middle'
  if ('letterSpacing' in ctx) (ctx as Ctx & { letterSpacing: string }).letterSpacing = `${layer.trackingPx}px`
}

export function measureTextLayer(layer: ResolvedText): TextLayoutResult {
  const ctx = getMeasureCtx()
  ctx.save()
  applyTextState(ctx, layer)
  const result = layoutText(layer, (s) => ctx.measureText(s).width)
  ctx.restore()
  return result
}

/** Where the (optional) pill starts inside the layer box, per alignment. */
export function pillOffsetX(layer: ResolvedText, layout: TextLayoutResult): number {
  if (layer.style.align === 'left') return 0
  if (layer.style.align === 'right') return layer.w - layout.visualWidth
  return (layer.w - layout.visualWidth) / 2
}

function drawTextLayer(ctx: Ctx, layer: ResolvedText, layout: TextLayoutResult, part: TextPart): void {
  const padX = layer.background?.paddingX ?? 0
  const padY = layer.background?.paddingY ?? 0
  const x0 = pillOffsetX(layer, layout)
  if (layer.background && part !== 'text') {
    ctx.fillStyle = layer.background.color
    ctx.beginPath()
    ctx.roundRect(
      x0,
      0,
      layout.visualWidth,
      layout.visualHeight,
      Math.min(layer.background.radius, layout.visualHeight / 2)
    )
    ctx.fill()
  }
  if (part === 'background') return
  const x =
    layer.style.align === 'left' ? x0 + padX : layer.style.align === 'right' ? x0 + layout.visualWidth - padX : x0 + layout.visualWidth / 2
  const glyphs = (g: Ctx) => {
    applyTextState(g, layer)
    g.textAlign = layer.style.align
    g.lineJoin = 'round'
    layout.lines.forEach((line, i) => {
      const y = padY + layer.lineHeightPx * (i + 0.5)
      if (layer.stroke) {
        // Outside stroke (Photoshop "outside"): 2× width centred, fill covers the inner half.
        g.strokeStyle = layer.stroke.color
        g.lineWidth = layer.stroke.widthPx * 2
        g.strokeText(line, x, y)
      }
      g.fillStyle = layer.style.color
      g.fillText(line, x, y)
    })
  }
  if (!layer.shadow) {
    glyphs(ctx)
    return
  }
  // The shadow is cast by the finished glyphs (stroke + fill), like a PSD layer effect.
  const w = ctx.canvas.width
  const h = ctx.canvas.height
  const off = new OffscreenCanvas(Math.max(1, w), Math.max(1, h))
  const g = off.getContext('2d')
  if (!g) return glyphs(ctx)
  g.setTransform(ctx.getTransform())
  glyphs(g)
  const m = ctx.getTransform()
  const k = Math.hypot(m.a, m.b) || 1
  const rad = (layer.shadow.angle * Math.PI) / 180
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.shadowColor = withAlpha(layer.shadow.color, layer.shadow.opacity)
  ctx.shadowBlur = layer.shadow.sizePx * k
  ctx.shadowOffsetX = -Math.cos(rad) * layer.shadow.distancePx * k
  ctx.shadowOffsetY = Math.sin(rad) * layer.shadow.distancePx * k
  ctx.drawImage(off, 0, 0)
  ctx.restore()
}

function withAlpha(color: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})/i.exec(color)
  if (!m) return color
  const n = parseInt(m[1]!, 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
}

// ---------------------------------------------------------------------------
// Shapes / dust

/** Triangle path shared with the AE builder: (w/2,0) (w,h) (0,h). */
function drawShape(ctx: Ctx, layer: ResolvedShape, pad: number): void {
  const w = layer.w
  const h = layer.h ?? layer.w
  ctx.translate(pad, pad)
  ctx.beginPath()
  if (layer.shape === 'rect') ctx.roundRect(0, 0, w, h, layer.cornerRadiusPx)
  else if (layer.shape === 'ellipse') ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
  else {
    ctx.moveTo(w / 2, 0)
    ctx.lineTo(w, h)
    ctx.lineTo(0, h)
    ctx.closePath()
  }
  const fill = layer.fill
  if (typeof fill === 'string') {
    ctx.fillStyle = fill
    ctx.fill()
  } else if (fill?.kind === 'linear') {
    // Gradient spans the box's projection on the direction (layer-local).
    const r = (fill.angle * Math.PI) / 180
    const dx = Math.cos(r)
    const dy = Math.sin(r)
    const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2
    const g = ctx.createLinearGradient(w / 2 - dx * half, h / 2 - dy * half, w / 2 + dx * half, h / 2 + dy * half)
    for (const stop of fill.stops) g.addColorStop(stop.at, stop.color)
    ctx.fillStyle = g
    ctx.fill()
  } else if (fill?.kind === 'radial') {
    // Unit circle scaled to the box: the glow follows the box aspect.
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
    for (const stop of fill.stops) g.addColorStop(stop.at, stop.color)
    ctx.save()
    ctx.translate(fill.center[0] * w, fill.center[1] * h)
    ctx.scale(Math.max(1e-3, (w / 2) * fill.radius), Math.max(1e-3, (h / 2) * fill.radius))
    ctx.fillStyle = g
    ctx.fill()
    ctx.restore()
  }
  if (layer.stroke && layer.strokeWidthPx > 0) {
    ctx.strokeStyle = layer.stroke
    ctx.lineWidth = layer.strokeWidthPx
    ctx.lineJoin = 'miter'
    ctx.miterLimit = 10
    ctx.stroke()
  }
}

/** Miter joins on a sharp triangle overshoot well past half the stroke. */
function shapePad(layer: ResolvedShape): number {
  if (!layer.stroke || layer.strokeWidthPx <= 0) return 0
  return layer.shape === 'triangle' ? layer.strokeWidthPx * 2 : layer.strokeWidthPx / 2 + 1
}

function drawDust(ctx: Ctx, layer: ResolvedDust): void {
  const s = Math.max(1, Math.round(layer.nodeDrawPx))
  for (const node of layer.nodes) {
    ctx.fillStyle = node.color
    ctx.fillRect(Math.round(node.x), Math.round(node.y), s, s)
  }
}

// ---------------------------------------------------------------------------

export interface BuiltFrame {
  textures: TextureUploadDescriptor[]
  items: FrameItemDescriptor[]
  textLayouts: Record<string, TextLayoutResult>
}

export interface BuildOptions {
  /** Only this layer (isolated capture for PSD). */
  only?: string
  textPart?: TextPart
  /** Ignore layer opacity (PSD stores opacity as layer metadata, not in pixels). */
  fullOpacity?: boolean
}

function clampTex(n: number): number {
  return Math.max(1, Math.min(MAX_TEXTURE, Math.ceil(n)))
}

function hashParts(...parts: unknown[]): string {
  return JSON.stringify(parts)
}

export class CampaignRenderer {
  private readonly compositor = new Compositor()
  private readonly sources: FrameSources
  private releaseLease: (() => void) | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private initialized = false

  constructor(urlFor: (revisionId: string) => string) {
    this.sources = new FrameSources(urlFor)
  }

  async attach(): Promise<void> {
    if (this.releaseLease) return
    this.releaseLease = acquireCompositorLease(this)
    await ensureCompositorWasm()
  }

  dispose(): void {
    this.compositor.releaseAll()
    this.releaseLease?.()
    this.releaseLease = null
  }

  getCanvas(): HTMLCanvasElement | null {
    return this.initialized ? this.compositor.getCanvas() : null
  }

  /** Serialize all compositor use (one global canvas). */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.catch(() => undefined)
    return next
  }

  async build(frame: ResolvedFrame, options: BuildOptions = {}): Promise<BuiltFrame> {
    const textures: TextureUploadDescriptor[] = []
    const items: FrameItemDescriptor[] = []
    const textLayouts: Record<string, TextLayoutResult> = {}
    for (const layer of frame.layers) {
      if (options.only && layer.id !== options.only) continue
      const built = await this.buildLayer(layer, options)
      if (!built) continue
      if (built.layout) textLayouts[layer.id] = built.layout
      textures.push(built.texture)
      items.push({
        type: 'layer',
        textureId: built.texture.id,
        transform: {
          centerX: built.center[0],
          centerY: built.center[1],
          width: built.size[0],
          height: built.size[1],
          rotationDegrees: layer.rotation,
          flipX: false,
          flipY: false
        },
        opacity: options.fullOpacity ? 1 : layer.opacity,
        blendMode: 'normal',
        effectPassGroups: [],
        mask: null
      })
    }
    return { textures, items, textLayouts }
  }

  private async buildLayer(
    layer: ResolvedLayer,
    options: BuildOptions
  ): Promise<{ texture: TextureUploadDescriptor; center: [number, number]; size: [number, number]; layout?: TextLayoutResult } | null> {
    switch (layer.kind) {
      case 'image':
      case 'video':
        return this.buildMedia(layer)
      case 'text': {
        const layout = measureTextLayer(layer)
        const part = options.textPart ?? 'all'
        // Stroke/shadow reach past the text box: pad symmetrically so the
        // quad centre (and every geometry contract) is unchanged.
        const pad = part === 'background' ? 0 : textEffectPad(layer)
        const bw = layer.w + pad * 2
        const bh = layout.visualHeight + pad * 2
        const w = clampTex(bw)
        const h = clampTex(bh)
        return {
          layout,
          center: rotatedCenter(layer, layout.visualHeight),
          size: [bw, bh],
          texture: {
            kind: 'rendered',
            id: `${layer.id}:${part}`,
            contentHash: hashParts(layer.text, layer.style, layer.fontPx, layer.w, layer.background, layer.stroke, layer.shadow, layout.lines, part),
            width: w,
            height: h,
            draw: (ctx) => {
              ctx.scale(w / bw, h / bh)
              ctx.translate(pad, pad)
              drawTextLayer(ctx, layer, layout, part)
            }
          }
        }
      }
      case 'shape': {
        const pad = shapePad(layer)
        const h = layer.h ?? layer.w
        const tw = clampTex(layer.w + pad * 2)
        const th = clampTex(h + pad * 2)
        return {
          center: rotatedCenter(layer),
          size: [layer.w + pad * 2, h + pad * 2],
          texture: {
            kind: 'rendered',
            id: layer.id,
            contentHash: hashParts(layer.shape, layer.w, h, layer.fill, layer.stroke, layer.strokeWidthPx, layer.cornerRadiusPx),
            width: tw,
            height: th,
            draw: (ctx) => {
              ctx.scale(tw / (layer.w + pad * 2), th / (h + pad * 2))
              drawShape(ctx, layer, pad)
            }
          }
        }
      }
      case 'dust': {
        const h = layer.h ?? layer.w
        const tw = clampTex(layer.w)
        const th = clampTex(h)
        return {
          center: rotatedCenter(layer),
          size: [layer.w, h],
          texture: {
            kind: 'rendered',
            id: layer.id,
            contentHash: hashParts(layer.nodes.length, layer.nodePx, layer.w, h, layer.nodes[0], layer.nodes.at(-1)),
            width: tw,
            height: th,
            draw: (ctx) => {
              ctx.scale(tw / layer.w, th / h)
              drawDust(ctx, layer)
            }
          }
        }
      }
    }
  }

  private async buildMedia(layer: ResolvedMedia) {
    const source =
      layer.kind === 'video'
        ? await this.sources.getVideoFrame(layer.media.revisionId, layer.mediaTime ?? 0)
        : await this.sources.getStill(layer.media.revisionId)
    if (!source) return null
    const canvas = 'canvas' in source ? source.canvas : source
    const stamp = 'timestamp' in source ? source.timestamp : 0
    const h = layer.h ?? layer.w
    // Texture at output resolution of the box (never larger than the crop).
    const tw = clampTex(Math.min(layer.w, layer.crop.w * 2))
    const th = clampTex(Math.min(h, layer.crop.h * 2))
    const { crop } = layer
    const sx = canvas.width / layer.media.width
    const sy = canvas.height / layer.media.height
    return {
      center: rotatedCenter(layer),
      size: [layer.w, h] as [number, number],
      texture: {
        kind: 'rendered' as const,
        id: layer.id,
        contentHash: hashParts(layer.media.revisionId, stamp, crop, tw, th),
        width: tw,
        height: th,
        draw: (ctx: Ctx) => {
          ctx.imageSmoothingQuality = 'high'
          ctx.drawImage(canvas, crop.x * sx, crop.y * sy, crop.w * sx, crop.h * sy, 0, 0, tw, th)
        }
      }
    }
  }

  private present(frame: ResolvedFrame, built: BuiltFrame, clear: [number, number, number, number]): void {
    this.compositor.ensureInitialized({ width: frame.width, height: frame.height })
    this.initialized = true
    this.compositor.syncTextures(built.textures)
    this.compositor.render({ width: frame.width, height: frame.height, clear: { color: clear }, items: built.items })
  }

  /** Render a frame onto the compositor canvas (preview). */
  render(doc: CampaignComposition, t: number): Promise<{ textLayouts: Record<string, TextLayoutResult>; missingFonts: string[] }> {
    return this.run(async () => {
      const missingFonts = await ensureFontsFor(doc)
      const frame = resolveFrame(doc, t)
      const built = await this.build(frame)
      this.present(frame, built, hexToClear(doc.background))
      return { textLayouts: built.textLayouts, missingFonts }
    })
  }

  /**
   * Encoder hook: present a frame and hand the canvas to `onPresented` inside
   * the same queued task (mediabunny's CanvasSource.add captures the frame
   * synchronously before its first await; a WebGPU canvas clears after present).
   */
  renderForEncode(doc: CampaignComposition, t: number, onPresented: (canvas: HTMLCanvasElement) => Promise<void>): Promise<void> {
    return this.run(async () => {
      const frame = resolveFrame(doc, t)
      const built = await this.build(frame)
      this.present(frame, built, hexToClear(doc.background))
      await onPresented(this.compositor.getCanvas())
    })
  }

  /** Prepare the compositor at a size so an encoder can bind to its canvas. */
  prepare(doc: CampaignComposition): Promise<HTMLCanvasElement> {
    return this.run(async () => {
      await ensureFontsFor(doc)
      this.compositor.ensureInitialized({ width: doc.output.width, height: doc.output.height })
      this.initialized = true
      return this.compositor.getCanvas()
    })
  }

  /**
   * Render + read back in the SAME task (a WebGPU canvas clears after
   * present). Returns straight RGBA of the full frame.
   */
  capture(
    doc: CampaignComposition,
    t: number,
    options: BuildOptions & { clear?: [number, number, number, number] } = {}
  ): Promise<{ image: ImageData; textLayouts: Record<string, TextLayoutResult>; missingFonts: string[] }> {
    return this.run(async () => {
      const missingFonts = await ensureFontsFor(doc)
      const frame = resolveFrame(doc, t)
      const built = await this.build(frame, options)
      this.present(frame, built, options.clear ?? hexToClear(doc.background))
      return { image: readback(this.compositor.getCanvas(), frame.width, frame.height), textLayouts: built.textLayouts, missingFonts }
    })
  }

  /**
   * One layer isolated on a transparent background, cropped to its pixels.
   * The compositor surface is opaque, so the layer is rendered over black and
   * over white and straight alpha is recovered exactly:
   *   a = 1 − (W − B), color = B / a     (per channel, 0..1)
   * Still the single WebGPU path — no second compositor.
   */
  async captureIsolated(
    doc: CampaignComposition,
    layerId: string,
    textPart: TextPart = 'all'
  ): Promise<{ rgba: Uint8Array<ArrayBuffer>; left: number; top: number; width: number; height: number } | null> {
    const black = await this.capture(doc, 0, { only: layerId, textPart, fullOpacity: true, clear: [0, 0, 0, 1] })
    const white = await this.capture(doc, 0, { only: layerId, textPart, fullOpacity: true, clear: [1, 1, 1, 1] })
    return extractStraight(black.image, white.image)
  }

  /** Layer rect helper for adapters (text needs its measured height). */
  static rectOf(layer: ResolvedLayer, layout?: TextLayoutResult) {
    return layerRect(layer, layout?.visualHeight)
  }
}

export function hexToClear(hex: string): [number, number, number, number] {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return [0, 0, 0, 1]
  let h = m[1]!
  if (h.length === 3) h = h.split('').map((c) => c + c).join('')
  const n = parseInt(h, 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1]
}

function readback(source: HTMLCanvasElement, width: number, height: number): ImageData {
  const probe = new OffscreenCanvas(width, height)
  const ctx = probe.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('readback context unavailable')
  ctx.drawImage(source, 0, 0, width, height)
  return ctx.getImageData(0, 0, width, height)
}

/** Difference matting of two opaque renders → straight RGBA cropped to content. */
export function extractStraight(
  black: ImageData,
  white: ImageData
): { rgba: Uint8Array<ArrayBuffer>; left: number; top: number; width: number; height: number } | null {
  const { width, height } = black
  const b = black.data
  const w = white.data
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  const alpha = new Uint8ClampedArray(width * height)
  for (let i = 0, p = 0; p < width * height; p++, i += 4) {
    const diff = (w[i]! - b[i]! + (w[i + 1]! - b[i + 1]!) + (w[i + 2]! - b[i + 2]!)) / 3
    const a = Math.max(0, Math.min(255, Math.round(255 - diff)))
    alpha[p] = a
    if (a > 0) {
      const x = p % width
      const y = (p - x) / width
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (maxX < 0) return null
  const cw = maxX - minX + 1
  const ch = maxY - minY + 1
  const out = new Uint8Array(cw * ch * 4)
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const p = (minY + y) * width + (minX + x)
      const i = p * 4
      const o = (y * cw + x) * 4
      const a = alpha[p]!
      out[o + 3] = a
      if (a === 0) continue
      const k = 255 / a
      out[o] = Math.min(255, Math.round(b[i]! * k))
      out[o + 1] = Math.min(255, Math.round(b[i + 1]! * k))
      out[o + 2] = Math.min(255, Math.round(b[i + 2]! * k))
    }
  }
  return { rgba: out, left: minX, top: minY, width: cw, height: ch }
}
