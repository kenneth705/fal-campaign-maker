/**
 * Compositor frame-descriptor vocabulary (RF-EDIT W4).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/services/renderer/compositor/types.ts,
 * pinned cf5e79e9 — trimmed to what our editor produces: no blend modes beyond 'normal',
 * no sceneEffect items. See THIRD_PARTY_NOTICES.md.
 */

/** One fullscreen effect pass, applied inside the wasm renderFrame per layer
 *  (rust frame.rs EffectPassDescriptor — uniforms are a name → number|vector
 *  map). The W10 color-correct pass is the first producer. */
export type EffectPassDescriptor = {
  shader: string
  uniforms: Record<string, number | number[]>
}

export type FrameDescriptor = {
  width: number
  height: number
  clear: {
    color: [number, number, number, number]
  }
  items: FrameItemDescriptor[]
}

/** One composited quad, drawn in array order (bottom → top). */
export type FrameItemDescriptor = {
  type: 'layer'
  textureId: string
  transform: QuadTransformDescriptor
  opacity: number
  blendMode: 'normal'
  effectPassGroups: EffectPassDescriptor[][]
  mask: LayerMaskDescriptor | null
}

export type QuadTransformDescriptor = {
  centerX: number
  centerY: number
  width: number
  height: number
  rotationDegrees: number
  flipX: boolean
  flipY: boolean
}

export type LayerMaskDescriptor = {
  textureId: string
  /** PIXELS fed to the wasm JFA feather pass (0 = hard edge) — the shader's
   *  smoothstep runs on pixel-space signed distance. The schema stores feather
   *  as a fraction of output height; mask-render's maskFeatherPixels is the
   *  one conversion site. */
  feather: number
  inverted: boolean
}

export type TextureCanvasDrawFn = (
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
) => void

/**
 * A layer texture whose pixels come from outside the renderer — a decoded
 * video frame. Cached by reference identity of the source object (decoded
 * frames change identity frame-to-frame; the CanvasSink pool guarantees two
 * consecutive frames of one texture id never alias the same canvas).
 */
export type ExternalTextureDescriptor = {
  kind: 'external'
  id: string
  source: CanvasImageSource
  width: number
  height: number
  /** Frame identity (decoded frame timestamp). REQUIRED for correctness on
   *  pooled sources: mediabunny's CanvasSink recycles ~3 canvases, so a new
   *  frame can arrive in a reference-equal canvas object — source equality
   *  alone would skip the GPU upload and freeze the picture (W6 finding). */
  contentKey: string | number
}

/**
 * A layer texture the renderer rasterizes itself (dip color plates, wipe mask
 * shapes, the placeholder slate). Cached by `contentHash`: when it matches the
 * previous frame's hash for this id the upload is skipped entirely.
 */
export type RenderedTextureDescriptor = {
  kind: 'rendered'
  id: string
  contentHash: string
  width: number
  height: number
  draw: TextureCanvasDrawFn
}

export type TextureUploadDescriptor = ExternalTextureDescriptor | RenderedTextureDescriptor
