/**
 * Clip-mask rasterization (RF-EDIT W10e).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/services/renderer/compositor/
 * frame-descriptor.ts (buildMaskArtifacts), masks/builtin/box-like.ts and
 * masks/freeform/path.ts, pinned cf5e79e9 — collapsed onto OUR schema: mask
 * geometry is normalized against the OUTPUT FRAME (the schema contract; our
 * layers composite as full-frame contain plates), so masks rasterize straight
 * into a full-frame texture exactly like the W4 wipe masks instead of
 * upstream's element-local canvas + drawTransformedCanvas. Strokes and the
 * non-schema shapes (split/heart/star/text/…) have no counterpart here.
 * Upstream renders masks[0] only — the one active mask per element — and we
 * keep that contract (the UI never creates more than one).
 * See THIRD_PARTY_NOTICES.md.
 *
 * Feather boundary: the schema stores feather as a FRACTION of output height;
 * the wasm JFA pass measures in PIXELS (signed distance in pixel_coord space).
 * `maskFeatherPixels` is the one place that conversion happens.
 */
import type { Mask } from '@shared/editor/document'
import type { LayerMaskDescriptor, RenderedTextureDescriptor } from './types'
import type { WipeKeepRect } from './timing'

export const MIN_MASK_DIMENSION = 0.01

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** Schema fraction-of-output-height → JFA pixels. The ONE conversion site. */
export function maskFeatherPixels(feather: number, outHeight: number): number {
  return clamp01(feather) * outHeight
}

export function rotatePoint(
  x: number,
  y: number,
  rotationRad: number
): { x: number; y: number } {
  const cos = Math.cos(rotationRad)
  const sin = Math.sin(rotationRad)
  return { x: x * cos - y * sin, y: x * sin + y * cos }
}

export interface BoxMaskGeometry {
  cx: number
  cy: number
  width: number
  height: number
  rotationRad: number
}

/** Rectangle/ellipse geometry in output px. Our centerX/centerY are ABSOLUTE
 *  0..1 frame positions (upstream's are offsets from frame center). */
export function boxMaskGeometry(
  mask: Extract<Mask, { type: 'rectangle' | 'ellipse' }>,
  outWidth: number,
  outHeight: number
): BoxMaskGeometry {
  return {
    cx: mask.centerX * outWidth,
    cy: mask.centerY * outHeight,
    width: Math.max(mask.width, MIN_MASK_DIMENSION) * outWidth,
    height: Math.max(mask.height, MIN_MASK_DIMENSION) * outHeight,
    rotationRad: ((mask.rotation ?? 0) * Math.PI) / 180
  }
}

export interface FreeformAnchor {
  anchor: { x: number; y: number }
  inHandle: { x: number; y: number }
  outHandle: { x: number; y: number }
}

/** Freeform points are offsets from the mask center in fractions of the frame,
 *  scaled then rotated (upstream freeformLocalPointToCanvas). */
export function freeformAnchors(
  mask: Extract<Mask, { type: 'freeform' }>,
  outWidth: number,
  outHeight: number
): FreeformAnchor[] {
  const centerX = (mask.centerX ?? 0.5) * outWidth
  const centerY = (mask.centerY ?? 0.5) * outHeight
  const scale = mask.scale ?? 1
  const rotationRad = ((mask.rotation ?? 0) * Math.PI) / 180
  const toCanvas = (x: number, y: number): { x: number; y: number } => {
    const rotated = rotatePoint(x * outWidth * scale, y * outHeight * scale, rotationRad)
    return { x: centerX + rotated.x, y: centerY + rotated.y }
  }
  return mask.points.map((point) => ({
    anchor: toCanvas(point.x, point.y),
    inHandle: toCanvas(point.x + point.inX, point.y + point.inY),
    outHandle: toCanvas(point.x + point.outX, point.y + point.outY)
  }))
}

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

function traceMaskPath(ctx: Ctx, mask: Mask, outWidth: number, outHeight: number): void {
  ctx.beginPath()
  if (mask.type === 'rectangle' || mask.type === 'ellipse') {
    const g = boxMaskGeometry(mask, outWidth, outHeight)
    if (mask.type === 'ellipse') {
      ctx.ellipse(g.cx, g.cy, g.width / 2, g.height / 2, g.rotationRad, 0, Math.PI * 2)
      return
    }
    ctx.save()
    ctx.translate(g.cx, g.cy)
    ctx.rotate(g.rotationRad)
    ctx.rect(-g.width / 2, -g.height / 2, g.width, g.height)
    ctx.restore()
    return
  }
  const anchors = freeformAnchors(mask, outWidth, outHeight)
  if (anchors.length === 0) return
  ctx.moveTo(anchors[0]!.anchor.x, anchors[0]!.anchor.y)
  for (let index = 1; index < anchors.length; index++) {
    const previous = anchors[index - 1]!
    const current = anchors[index]!
    ctx.bezierCurveTo(
      previous.outHandle.x,
      previous.outHandle.y,
      current.inHandle.x,
      current.inHandle.y,
      current.anchor.x,
      current.anchor.y
    )
  }
  if ((mask.closed ?? true) && anchors.length > 1) {
    const last = anchors[anchors.length - 1]!
    const first = anchors[0]!
    ctx.bezierCurveTo(
      last.outHandle.x,
      last.outHandle.y,
      first.inHandle.x,
      first.inHandle.y,
      first.anchor.x,
      first.anchor.y
    )
    ctx.closePath()
  }
}

/** White-on-transparent mask shape (the compositor samples the red channel). */
export function drawClipMask(ctx: Ctx, mask: Mask, outWidth: number, outHeight: number): void {
  ctx.fillStyle = '#ffffff'
  traceMaskPath(ctx, mask, outWidth, outHeight)
  ctx.fill()
}

export interface ClipMaskArtifacts {
  texture: RenderedTextureDescriptor
  descriptor: LayerMaskDescriptor
}

/**
 * Lower a clip mask (optionally intersected with an active wipe keep-rect) to
 * one rendered texture + layer mask descriptor. With a wipe present the
 * inversion is baked into the raster (fill frame, punch the shape out) so the
 * intersection composes in one texture — the descriptor then reports
 * inverted:false. Without a wipe the compositor's inverted flag is used
 * directly (invert-after-feather equals feather-after-invert: the JFA
 * smoothstep is symmetric around the edge).
 */
export function clipMaskArtifacts({
  clipId,
  mask,
  wipe,
  outWidth,
  outHeight
}: {
  clipId: string
  mask: Mask
  wipe: { keep: WipeKeepRect; key: string } | null
  outWidth: number
  outHeight: number
}): ClipMaskArtifacts {
  const textureId = `clipmask:${clipId}`
  const contentHash = `clipmask:${JSON.stringify(mask)}:${wipe ? wipe.key : 'nowipe'}:${outWidth}x${outHeight}`
  return {
    texture: {
      kind: 'rendered',
      id: textureId,
      contentHash,
      width: outWidth,
      height: outHeight,
      draw: (ctx) => {
        if (wipe && mask.inverted) {
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, outWidth, outHeight)
          ctx.globalCompositeOperation = 'destination-out'
          drawClipMask(ctx, mask, outWidth, outHeight)
          ctx.globalCompositeOperation = 'source-over'
        } else {
          drawClipMask(ctx, mask, outWidth, outHeight)
        }
        if (wipe) {
          ctx.globalCompositeOperation = 'destination-in'
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(
            wipe.keep.x * outWidth,
            wipe.keep.y * outHeight,
            wipe.keep.width * outWidth,
            wipe.keep.height * outHeight
          )
          ctx.globalCompositeOperation = 'source-over'
        }
      }
    },
    descriptor: {
      textureId,
      feather: maskFeatherPixels(mask.feather ?? 0, outHeight),
      inverted: wipe ? false : (mask.inverted ?? false)
    }
  }
}
