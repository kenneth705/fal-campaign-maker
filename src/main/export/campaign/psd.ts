import { readPsd, writePsdUint8Array, type Layer, type LayerTextData } from 'ag-psd'
import {
  psdDocumentSchema,
  type PsdDocument,
  type PsdLayer,
  type PsdText
} from '@shared/campaign/export-types'

export interface CampaignPsdResult {
  bytes: Uint8Array
  warnings: string[]
}

export interface InspectedPsdLayer {
  name: string
  group: string | null
  bounds: { left: number; top: number; width: number; height: number }
  hidden: boolean
  opacity: number
  /** Photoshop paragraph breaks (\r), matching PsdText.content. */
  text: string | null
  fonts: string[]
  fontSize: number | null
  /** Present only on folders; order is bottom → top at every level. */
  children?: InspectedPsdLayer[]
}

export interface PsdInspection {
  width: number
  height: number
  layers: InspectedPsdLayer[]
  fonts: string[]
}

function parseColor(value: string, label: string): { r: number; g: number; b: number; a: number } {
  if (!/^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) {
    throw new Error(`${label}: unsupported color ${JSON.stringify(value)}; expected #rgb, #rrggbb or #rrggbbaa`)
  }
  const hex = value.length === 4
    ? [...value.slice(1)].map((digit) => digit + digit).join('')
    : value.slice(1)
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
    a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255
  }
}

function rgb(value: string, label: string): { r: number; g: number; b: number } {
  const c = parseColor(value, `${label} effect`)
  return { r: c.r, g: c.g, b: c.b }
}

const WRITE_TEXT_EFFECTS = false

function checkPixels(rgba: Uint8Array, width: number, height: number, label: string): void {
  const expected = width * height * 4
  if (!Number.isSafeInteger(expected) || rgba.length !== expected) {
    throw new Error(`${label}: RGBA byte length must be ${expected} (${width}×${height}×4), got ${rgba.length}`)
  }
}

function nativeText(text: PsdText, label: string): LayerTextData {
  const angle = ((text.rotation % 360) * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const halfWidth = text.boxWidth / 2
  const halfHeight = text.boxHeight / 2
  // The payload has no pivot. Use the box center, keeping scale in font/box sizes.
  const x = text.boxLeft + halfWidth - cos * halfWidth + sin * halfHeight
  const y = text.boxTop + halfHeight - sin * halfWidth - cos * halfHeight
  if (![x, y, text.boxLeft + text.boxWidth, text.boxTop + text.boxHeight].every(Number.isFinite)) {
    throw new Error(`${label}: text box transform exceeds finite coordinates`)
  }
  return {
    text: text.content.replace(/\r\n|\n/g, '\r'),
    orientation: 'horizontal',
    shapeType: 'box',
    boxBounds: [0, 0, text.boxWidth, text.boxHeight],
    transform: [cos, sin, -sin, cos, x, y],
    left: 0,
    top: 0,
    right: text.boxWidth,
    bottom: text.boxHeight,
    style: {
      // Matches what Photoshop itself writes; without type 1 Photoshop maps a
      // variable-font instance (Focal-Medium) to the file's default (Light).
      font: { name: text.postscriptName, script: 0, type: 1, synthetic: 0 },
      fontSize: text.fontSizePx,
      fillColor: parseColor(text.color, `${label} text`),
      tracking: text.tracking,
      autoLeading: false,
      leading: text.lineHeightPx
    },
    paragraphStyle: { justification: text.align, autoHyphenate: false }
  }
}

function clippedLayer(layer: PsdLayer, doc: PsdDocument): Layer | null {
  const left = Math.max(0, layer.left)
  const top = Math.max(0, layer.top)
  const right = Math.min(doc.width, layer.left + layer.width)
  const bottom = Math.min(doc.height, layer.top + layer.height)
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0) return null

  // Copy rows as straight RGBA; a canvas round-trip would corrupt translucent RGB.
  const data = new Uint8ClampedArray(width * height * 4)
  const offsetX = left - layer.left
  const offsetY = top - layer.top
  for (let row = 0; row < height; row++) {
    const start = ((offsetY + row) * layer.width + offsetX) * 4
    data.set(layer.rgba.subarray(start, start + width * 4), row * width * 4)
  }
  return {
    name: layer.name,
    left,
    top,
    right,
    bottom,
    opacity: layer.opacity,
    hidden: layer.hidden,
    blendMode: 'normal',
    imageData: { width, height, data }
  }
}

/**
 * Writes RGB/8 PSD with caller-supplied caches, without canvas or font access.
 * Returns warnings for cropped/skipped artwork and rasterization disclosures.
 * Invalid/zero input sizes fail the schema; zero-area canvas intersections skip.
 * PSD stores opacity in 1/255 steps. Text rotation uses the paragraph box center.
 */
export function writeCampaignPsd(input: PsdDocument): CampaignPsdResult {
  const doc = psdDocumentSchema.parse(input)
  if (doc.width > 30000 || doc.height > 30000) {
    throw new Error('Campaign PSD dimensions cannot exceed 30000×30000 pixels (PSD format limit)')
  }
  checkPixels(doc.composite, doc.width, doc.height, 'Composite')
  for (const layer of doc.layers) {
    checkPixels(layer.rgba, layer.width, layer.height, `Layer ${JSON.stringify(layer.name)}`)
    if (![layer.left + layer.width, layer.top + layer.height].every(Number.isSafeInteger)) {
      throw new Error(`Layer ${JSON.stringify(layer.name)}: bounds exceed safe integer coordinates`)
    }
  }

  const warnings: string[] = []
  const color = parseColor(doc.background, 'Background')
  const background = new Uint8ClampedArray(doc.width * doc.height * 4)
  for (let i = 0; i < background.length; i += 4) {
    background[i] = color.r
    background[i + 1] = color.g
    background[i + 2] = color.b
    background[i + 3] = color.a
  }
  const children: Layer[] = [{
    name: 'Background color',
    left: 0,
    top: 0,
    right: doc.width,
    bottom: doc.height,
    opacity: 1,
    hidden: false,
    imageData: { width: doc.width, height: doc.height, data: background }
  }]
  let previousGroup: string | null = null
  let folder: Layer | undefined
  for (const source of doc.layers) {
    // Even a skipped separator ends a run; equal folder names never collapse it.
    if (source.group !== previousGroup) folder = undefined
    previousGroup = source.group
    const label = `Layer ${JSON.stringify(source.name)}`
    const text = source.text ? nativeText(source.text, label) : undefined
    const layer = clippedLayer(source, doc)
    if (!layer) {
      warnings.push(`${label} skipped: zero-area intersection with the canvas`)
      continue
    }
    if (layer.left !== source.left || layer.top !== source.top ||
        layer.imageData!.width !== source.width || layer.imageData!.height !== source.height) {
      warnings.push(`${label}: cached pixels cropped to the canvas`)
    }
    if (text) layer.text = text
    // Text effects are NOT written as layer-effects data: Photoshop 27.10 rejects
    // ag-psd's effects block on text layers ("program error f376f9.870").
    // The cached pixels already show them; photoshop/apply-brand-fonts.jsx
    // re-applies them as real, editable layer styles (verified natively).
    if (WRITE_TEXT_EFFECTS && (source.text?.stroke || source.text?.shadow)) {
      // Native, editable layer effects (Layer Style), matching the preview.
      // Field-for-field what Photoshop 27.10 itself writes (verified natively).
      // An empty contour curve — ag-psd's default — makes Photoshop fail with
      // "problem reading layer … program error (f376f9.870)"; sizes are whole px.
      const px = (value: number) => ({ units: 'Pixels' as const, value: Math.max(0, Math.round(value)) })
      const linear = { name: 'Linear', curve: [{ x: 0, y: 0 }, { x: 255, y: 255 }] }
      layer.effects = {
        ...(source.text.stroke
          ? { stroke: [{ enabled: true, present: true, showInDialog: true, overprint: false, size: px(Math.max(1, source.text.stroke.widthPx)), position: 'outside' as const, fillType: 'color' as const, blendMode: 'normal' as const, opacity: 1, color: rgb(source.text.stroke.color, label) }] }
          : {}),
        ...(source.text.shadow
          ? { dropShadow: [{ enabled: true, present: true, showInDialog: true, size: px(source.text.shadow.sizePx), distance: px(source.text.shadow.distancePx), angle: Math.round(source.text.shadow.angle), useGlobalLight: false, color: rgb(source.text.shadow.color, label), opacity: source.text.shadow.opacity, blendMode: 'multiply' as const, choke: px(0), antialiased: true, contour: linear, layerConceals: true }] }
          : {})
      }
    }
    if (source.text && source.text.rotation % 360 !== 0) {
      warnings.push(`${label}: native text rotates about its box center; the payload has no pivot`)
    }
    if (source.rasterizedReason) warnings.push(`${label} rasterized: ${source.rasterizedReason}`)
    if (source.group === null) {
      children.push(layer)
    } else {
      if (!folder) {
        folder = { name: source.group, children: [], blendMode: 'pass through', opened: true }
        children.push(folder)
      }
      folder.children!.push(layer)
    }
  }

  for (let i = 3; i < doc.composite.length; i += 4) {
    if (doc.composite[i]! > 0 && doc.composite[i]! < 255) {
      warnings.push('Composite has partial transparency: PSD white-matte encoding can round RGB on read-back')
      break
    }
  }
  const bytes = writePsdUint8Array({
    width: doc.width,
    height: doc.height,
    bitsPerChannel: 8,
    colorMode: 3, // RGB; ag-psd's ambient const enum cannot be used with isolatedModules.
    imageData: { width: doc.width, height: doc.height, data: new Uint8ClampedArray(doc.composite) },
    children
  }, {
    // Keep the color layer editable and retain even fully transparent cache pixels.
    noBackground: true,
    trimImageData: false,
    generateThumbnail: false
  })
  return { bytes, warnings }
}

/** Metadata-only verification avoids canvas initialization and bitmap allocation. */
export function inspectPsd(bytes: Uint8Array): PsdInspection {
  const psd = readPsd(bytes, {
    useImageData: true,
    skipLayerImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
    skipLinkedFilesData: true
  })
  const allFonts = new Set<string>()
  function inspect(layer: Layer, group: string | null): InspectedPsdLayer {
    const fonts = new Set<string>()
    for (const style of [layer.text?.style, ...(layer.text?.styleRuns?.map((run) => run.style) ?? [])]) {
      if (style?.font?.name) {
        fonts.add(style.font.name)
        allFonts.add(style.font.name)
      }
    }
    const left = layer.left ?? 0
    const top = layer.top ?? 0
    return {
      name: layer.name ?? '',
      group,
      bounds: { left, top, width: (layer.right ?? left) - left, height: (layer.bottom ?? top) - top },
      hidden: layer.hidden ?? false,
      opacity: layer.opacity ?? 1,
      text: layer.text ? layer.text.text.replace(/\r\n|\n/g, '\r') : null,
      fonts: [...fonts],
      fontSize: layer.text?.style?.fontSize ?? layer.text?.styleRuns?.[0]?.style.fontSize ?? null,
      ...(layer.children ? { children: layer.children.map((child) => inspect(child, layer.name ?? '')) } : {})
    }
  }
  const layers = (psd.children ?? []).map((layer) => inspect(layer, null))
  return { width: psd.width, height: psd.height, layers, fonts: [...allFonts] }
}
