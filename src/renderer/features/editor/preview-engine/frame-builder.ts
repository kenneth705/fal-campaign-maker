/**
 * Shared frame construction (RF-EDIT W9): plan a scene and lower it to
 * compositor textures + draw items. Extracted verbatim from
 * CompositorPlaybackEngine.renderCurrent/buildLayer so the realtime preview
 * and the offline exporter build IDENTICAL frames — this module is the single
 * place layer lowering happens.
 *
 * Callers own what happens around a built frame (slate DOM, preload warming,
 * syncTextures + render); this module owns the lowering itself plus the
 * per-consumer decode state (FrameSources).
 *
 * Invariant carried over from the engine: layers are built with a STRICTLY
 * SEQUENTIAL await — VideoCache deliberately short-circuits overlapping
 * getFrameAt calls for the same revision (drop-frames-to-keep-up), so a
 * parallel Promise.all here would silently produce wrong frames.
 */
import type { EditorDocument } from '@shared/editor/document'
import { colorCorrectPass } from './color-correct'
import { ensureEditorFont } from './font-loader'
import { clipMaskArtifacts } from './mask-render'
import { drawText, measureText } from './text-render'
import {
  planScene,
  wipeKeepRect,
  type ScenePlan,
  type SceneTextLayer,
  type SceneVideoLayer
} from './timing'
import { StillCache } from './still-cache'
import { VideoCache } from './video-cache'
import type {
  FrameItemDescriptor,
  QuadTransformDescriptor,
  TextureUploadDescriptor
} from './types'

const FROZEN_SOURCE_KEY = (clipId: string, sourceTime: number): string =>
  `${clipId}@${sourceTime.toFixed(3)}`

/** What buildFrame needs from a source provider (FrameSources in production;
 *  stubs in tests). */
export interface FrameSourceReader {
  getVideoFrame(
    revisionId: string,
    time: number
  ): Promise<{ canvas: HTMLCanvasElement | OffscreenCanvas; timestamp: number } | null>
  getStill(revisionId: string): Promise<OffscreenCanvas | null>
  getFrozen(layer: SceneVideoLayer): Promise<OffscreenCanvas | null>
}

/** Per-consumer decode state: video sinks, stills, frozen transition handles.
 *  The preview engine and the exporter each own one, so an export walk never
 *  disturbs the preview's sequential iterators. */
export class FrameSources implements FrameSourceReader {
  readonly videoCache: VideoCache
  private readonly stills: StillCache
  /** Frozen transition handles snapshotted once per window (seek-thrash guard). */
  private readonly frozenFrames = new Map<string, OffscreenCanvas>()

  constructor(urlFor: (revisionId: string) => string) {
    this.videoCache = new VideoCache(urlFor)
    this.stills = new StillCache(urlFor)
  }

  getVideoFrame(revisionId: string, time: number): ReturnType<VideoCache['getFrameAt']> {
    return this.videoCache.getFrameAt({ revisionId, time })
  }

  getStill(revisionId: string): Promise<OffscreenCanvas | null> {
    return this.stills.getStill(revisionId)
  }

  /** One decode per transition window; avoids seek-thrash when the outgoing
   *  handle shares a revision with the advancing incoming clip (split cuts). */
  async getFrozen(layer: SceneVideoLayer): Promise<OffscreenCanvas | null> {
    if (layer.revisionId === null) return null
    const key = FROZEN_SOURCE_KEY(layer.clipId, layer.sourceTime)
    const cached = this.frozenFrames.get(key)
    if (cached) return cached
    const frame = await this.getVideoFrame(layer.revisionId, layer.sourceTime)
    if (!frame) return null
    const snapshot = new OffscreenCanvas(frame.canvas.width, frame.canvas.height)
    const ctx = snapshot.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(frame.canvas, 0, 0)
    this.frozenFrames.set(key, snapshot)
    return snapshot
  }

  /** Drop frozen snapshots whose transition window has passed. */
  sweepFrozen(plan: ScenePlan): void {
    const liveFrozen = new Set(
      plan.layers
        .filter((layer) => layer.frozen)
        .map((layer) => FROZEN_SOURCE_KEY(layer.clipId, layer.sourceTime))
    )
    for (const key of this.frozenFrames.keys()) {
      if (!liveFrozen.has(key)) this.frozenFrames.delete(key)
    }
  }

  clearAll(): void {
    this.videoCache.clearAll()
    this.stills.clearAll()
    this.frozenFrames.clear()
  }
}

export interface BuiltFrame {
  plan: ScenePlan
  textures: TextureUploadDescriptor[]
  items: FrameItemDescriptor[]
}

/** Plan the scene at `time` and lower it to textures + items (bottom → top). */
export async function buildFrame({
  document,
  time,
  width,
  height,
  sources
}: {
  document: EditorDocument
  time: number
  width: number
  height: number
  sources: FrameSourceReader
}): Promise<BuiltFrame> {
  const plan = planScene(document, time)
  const textures: TextureUploadDescriptor[] = []
  const items: FrameItemDescriptor[] = []

  for (const layer of plan.layers) {
    if (layer.revisionId === null) continue // placeholder — callers render slates
    const built = await buildLayer(layer, width, height, sources)
    if (!built) continue
    textures.push(...built.textures)
    items.push(built.item)
  }

  if (plan.overlay) {
    const color = plan.overlay.color === 'white' ? '#ffffff' : '#000000'
    textures.push({
      kind: 'rendered',
      id: 'overlay:dip',
      contentHash: `dip:${color}:${width}x${height}`,
      width,
      height,
      draw: (ctx) => {
        ctx.fillStyle = color
        ctx.fillRect(0, 0, width, height)
      }
    })
    items.push({
      type: 'layer',
      textureId: 'overlay:dip',
      transform: fullFrameTransform(width, height),
      opacity: Math.min(1, Math.max(0, plan.overlay.opacity)),
      blendMode: 'normal',
      effectPassGroups: [],
      mask: null
    })
  }

  // Text layers (W10) draw above everything, including the dip plate — the
  // ffmpeg lowering puts drawtext/subtitles at the end of the chain too.
  const fontScale = height / document.settings.height
  for (const textLayer of plan.textLayers) {
    const built = await buildTextLayer(textLayer, width, height, fontScale)
    textures.push(built.texture)
    items.push(built.item)
  }

  return { plan, textures, items }
}

/** Block-sized rendered texture positioned by transform (deliberate deviation
 *  from upstream's full-canvas text textures: moving a caption re-uploads
 *  nothing, and a 20px caption never allocates a 1080p texture). */
async function buildTextLayer(
  layer: SceneTextLayer,
  outWidth: number,
  outHeight: number,
  fontScale: number
): Promise<{ item: FrameItemDescriptor; texture: TextureUploadDescriptor }> {
  // Fonts must be usable BEFORE measuring — a fallback-face raster would be
  // cached under the real family's contentHash.
  await ensureEditorFont(layer.style.fontFamily, {
    bold: layer.style.fontWeight === 'bold',
    italic: layer.style.italic
  })
  const measured = measureText({ content: layer.content, style: layer.style, fontScale })
  const textureWidth = Math.max(1, Math.ceil(measured.visualWidth))
  const textureHeight = Math.max(1, Math.ceil(measured.visualHeight))
  const contentHash = `text:${textureWidth}x${textureHeight}:${JSON.stringify({
    content: layer.content,
    style: layer.style,
    fontScale
  })}`
  return {
    texture: {
      kind: 'rendered',
      id: `text:${layer.clipId}`,
      contentHash,
      width: textureWidth,
      height: textureHeight,
      draw: (ctx) => {
        drawText({
          ctx,
          measured,
          style: layer.style,
          fontScale,
          originX: textureWidth / 2,
          originY: textureHeight / 2
        })
      }
    },
    item: {
      type: 'layer',
      textureId: `text:${layer.clipId}`,
      transform: {
        centerX: layer.position.x * outWidth,
        centerY: layer.position.y * outHeight,
        width: textureWidth,
        height: textureHeight,
        rotationDegrees: 0,
        flipX: false,
        flipY: false
      },
      opacity: 1,
      blendMode: 'normal',
      effectPassGroups: [],
      mask: null
    }
  }
}

async function buildLayer(
  layer: SceneVideoLayer,
  outWidth: number,
  outHeight: number,
  sources: FrameSourceReader
): Promise<{ item: FrameItemDescriptor; textures: TextureUploadDescriptor[] } | null> {
  if (layer.revisionId === null) return null
  const textures: TextureUploadDescriptor[] = []
  let source: CanvasImageSource
  let contentKey: string | number
  let sourceWidth: number
  let sourceHeight: number

  if (layer.still) {
    // Image clip (W8): a fetched still, not a decoder frame.
    const still = await sources.getStill(layer.revisionId)
    if (!still) return null
    source = still
    contentKey = `still:${layer.revisionId}`
    sourceWidth = still.width
    sourceHeight = still.height
  } else if (layer.frozen) {
    const snapshot = await sources.getFrozen(layer)
    if (!snapshot) return null
    source = snapshot
    contentKey = FROZEN_SOURCE_KEY(layer.clipId, layer.sourceTime)
    sourceWidth = snapshot.width
    sourceHeight = snapshot.height
  } else {
    const frame = await sources.getVideoFrame(layer.revisionId, layer.sourceTime)
    if (!frame) return null
    source = frame.canvas
    // Decoded-frame identity — the canvas OBJECT is pooled and recycled, so
    // the upload skip must key on which frame the canvas currently holds.
    contentKey = frame.timestamp
    sourceWidth = frame.canvas.width
    sourceHeight = frame.canvas.height
  }

  const textureId = `clip:${layer.clipId}${layer.frozen ? ':frozen' : ''}`
  textures.push({
    kind: 'external',
    id: textureId,
    source,
    contentKey,
    width: sourceWidth,
    height: sourceHeight
  })

  let mask: FrameItemDescriptor['mask'] = null
  // W10e clip masks: masks[0] is the one active mask (upstream contract — the
  // UI never creates more). When the layer is also a wipe's outgoing handle,
  // the wipe keep-rect intersects into the same texture (one mask slot per
  // item); the wipe-only path below stays as W4 shipped it.
  const clipMask = layer.masks.length > 0 ? layer.masks[0]! : null
  if (clipMask) {
    const wipe = layer.wipe
      ? {
          keep: wipeKeepRect(layer.wipe.type, layer.wipe.progress),
          key: `wipe:${layer.wipe.type}:${Math.round(layer.wipe.progress * 512)}`
        }
      : null
    const artifacts = clipMaskArtifacts({
      clipId: layer.clipId,
      mask: clipMask,
      wipe,
      outWidth,
      outHeight
    })
    textures.push(artifacts.texture)
    mask = artifacts.descriptor
  } else if (layer.wipe) {
    const keep = wipeKeepRect(layer.wipe.type, layer.wipe.progress)
    // Quantized progress keeps the hash stable within a display frame while
    // still redrawing every step of the wipe.
    const step = Math.round(layer.wipe.progress * 512)
    const maskTextureId = `mask:${layer.clipId}`
    textures.push({
      kind: 'rendered',
      id: maskTextureId,
      contentHash: `wipe:${layer.wipe.type}:${step}:${outWidth}x${outHeight}`,
      width: outWidth,
      height: outHeight,
      draw: (ctx) => {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(
          keep.x * outWidth,
          keep.y * outHeight,
          keep.width * outWidth,
          keep.height * outHeight
        )
      }
    })
    mask = { textureId: maskTextureId, feather: 0, inverted: false }
  }

  // W10 color correction: one effect-pass group per corrected layer, applied
  // inside the wasm renderFrame (transform → effects → mask → blend).
  const colorPass = colorCorrectPass(layer.colorCorrection)

  return {
    item: {
      type: 'layer',
      textureId,
      transform: containTransform(sourceWidth, sourceHeight, outWidth, outHeight, layer),
      opacity: Math.min(1, Math.max(0, layer.opacity * layer.clipOpacity)),
      blendMode: 'normal',
      effectPassGroups: colorPass ? [[colorPass]] : [],
      mask
    },
    textures
  }
}

function fullFrameTransform(width: number, height: number): QuadTransformDescriptor {
  return {
    centerX: width / 2,
    centerY: height / 2,
    width,
    height,
    rotationDegrees: 0,
    flipX: false,
    flipY: false
  }
}

function containTransform(
  sourceWidth: number,
  sourceHeight: number,
  outWidth: number,
  outHeight: number,
  layer: SceneVideoLayer
): QuadTransformDescriptor {
  const scale = Math.min(outWidth / sourceWidth, outHeight / sourceHeight)
  return {
    centerX: outWidth / 2,
    centerY: outHeight / 2,
    width: sourceWidth * scale,
    height: sourceHeight * scale,
    rotationDegrees: 0,
    flipX: layer.flipH,
    flipY: layer.flipV
  }
}
