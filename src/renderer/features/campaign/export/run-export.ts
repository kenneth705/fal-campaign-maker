/**
 * Campaign export runner (renderer side, spec §9).
 *
 * Main freezes exact revisions (campaignExportBegin); this renders every item
 * through the ONE CampaignRenderer / WebGPU path and streams files back:
 *   statics → PNG, JPEG, layered PSD payload (isolated layer captures +
 *             native text metadata from the same text layout as the preview)
 *   videos  → MP4 (H.264/AAC via mediabunny), WAV stems, SRT, poster, and the
 *             After Effects comp payload (pure mapping of the same resolver)
 * Main then writes the PSDs, the AE builder script, media copies, manifest
 * and README, checks placement rules, and promotes the bundle atomically.
 */
import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  QUALITY_MEDIUM,
  canEncodeAudio,
  canEncodeVideo
} from 'mediabunny'
import type { CampaignComposition, TextLayer } from '@shared/campaign/composition'
import { layerRect, resolveCaption, resolveLayer, resolveLayerBase, type ResolvedText } from '@shared/campaign/resolve'
import { toAeComp } from '@shared/campaign/ae-mapping'
import type { AeComp, PsdLayer } from '@shared/campaign/export-types'
import type { TextLayoutResult } from '@shared/campaign/text-layout'
import type { ExportSnapshotItem } from '@shared/ipc/schema/campaign'
import { ipc } from '../../../lib/ipc'
import { measureTextLayer, type CampaignRenderer } from '../render/campaign-renderer'
import { encodeWav, renderCampaignAudio, srtFromCaptions } from './campaign-audio'

export interface ExportProgress {
  message: string
  /** 0..1 */
  fraction: number
}

export interface CampaignExportResult {
  path: string
  files: number
  warnings: string[]
}

type Opts = {
  projectId: string
  deliverableIds: string[]
  prefer: 'approved' | 'latest'
  renderer: CampaignRenderer
  onProgress: (progress: ExportProgress) => void
  signal?: AbortSignal
}

function toBytes(image: ImageData): Uint8Array<ArrayBuffer> {
  return new Uint8Array(image.data)
}

async function encodeImage(image: ImageData, type: 'image/png' | 'image/jpeg', quality?: number): Promise<Uint8Array<ArrayBuffer>> {
  const canvas = new OffscreenCanvas(image.width, image.height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2d context unavailable')
  ctx.putImageData(image, 0, 0)
  const blob = await canvas.convertToBlob(quality === undefined ? { type } : { type, quality })
  return new Uint8Array(await blob.arrayBuffer())
}

/** JPEG under the placement's byte limit when one is pinned (e.g. 150 KB display ads). */
async function encodeJpeg(image: ImageData, maxMB: number | null): Promise<{ bytes: Uint8Array<ArrayBuffer>; quality: number }> {
  const limit = maxMB ? maxMB * 1024 * 1024 : Infinity
  let last: { bytes: Uint8Array<ArrayBuffer>; quality: number } | null = null
  for (const quality of [0.92, 0.85, 0.78, 0.7, 0.62, 0.55, 0.48, 0.4]) {
    const bytes = await encodeImage(image, 'image/jpeg', quality)
    last = { bytes, quality }
    if (bytes.byteLength <= limit) return last
  }
  return last!
}

function textLayoutsFor(doc: CampaignComposition): Record<string, TextLayoutResult> {
  const out: Record<string, TextLayoutResult> = {}
  for (const base of resolveLayerBase(doc)) {
    if (base.kind === 'text') out[base.id] = measureTextLayer(base)
  }
  return out
}

function captionLayoutsFor(doc: CampaignComposition): TextLayoutResult[] {
  if (!doc.captions) return []
  return doc.captions.segments.map((seg) => {
    // Force the caption visible at its own start (burn-in may be off).
    const probe: CampaignComposition = { ...doc, captions: { ...doc.captions!, burnIn: true } }
    const layer = resolveCaption(probe, seg.start + 0.001)
    if (!layer) return { lines: [seg.text], lineWidths: [0], blockWidth: 1, blockHeight: 1, visualWidth: 1, visualHeight: 1 }
    return measureTextLayer({ ...layer, text: seg.text })
  })
}

function textRole(role: string): string | null {
  return ['headline', 'subhead', 'body', 'cta', 'legal', 'caption'].includes(role) ? 'Copy' : null
}

async function psdLayers(renderer: CampaignRenderer, doc: CampaignComposition): Promise<{ layers: PsdLayer[]; notes: string[] }> {
  const layers: PsdLayer[] = []
  const notes: string[] = []
  for (const base of resolveLayerBase(doc)) {
    const group = base.group ?? textRole(base.role)
    if (base.kind === 'text') {
      const layout = measureTextLayer(base)
      if (base.background) {
        const pill = await renderer.captureIsolated(doc, base.id, 'background')
        if (pill) layers.push({ id: `${base.id}-bg`, name: `${base.name} button`, group, hidden: false, opacity: base.opacity, ...pill, rasterizedReason: 'Button shape rendered as pixels' })
      }
      const cached = await renderer.captureIsolated(doc, base.id, 'text')
      if (!cached) continue
      const rect = layerRect(base, layout.visualHeight)
      const padX = base.background?.paddingX ?? 0
      const padY = base.background?.paddingY ?? 0
      const layer = doc.layers.find((l) => l.id === base.id) as TextLayer
      layers.push({
        id: base.id,
        name: base.name,
        group,
        hidden: false,
        opacity: base.opacity,
        ...cached,
        text: {
          content: layout.lines.join('\r'),
          lines: layout.lines,
          postscriptName: layer.style.postscriptName,
          fontFamily: layer.style.fontFamily,
          fontSizePx: base.fontPx,
          lineHeightPx: base.lineHeightPx,
          tracking: layer.style.tracking,
          color: layer.style.color,
          align: layer.style.align,
          boxLeft: rect.x + padX,
          boxTop: rect.y + padY,
          boxWidth: Math.max(1, base.w - padX * 2),
          boxHeight: Math.max(1, layout.blockHeight + base.lineHeightPx * 0.3),
          rotation: base.rotation,
          hasBackground: Boolean(base.background),
          stroke: base.stroke,
          shadow: base.shadow
        }
      })
      continue
    }
    const captured = await renderer.captureIsolated(doc, base.id)
    if (!captured) {
      notes.push(`${base.name}: nothing visible inside the frame, omitted from PSD`)
      continue
    }
    layers.push({
      id: base.id,
      name: base.name,
      group,
      hidden: false,
      opacity: base.opacity,
      ...captured,
      ...(base.kind === 'dust'
        ? { rasterizedReason: 'Glitch dust rendered as pixels (the AE script builds it as native shapes)' }
        : base.kind === 'shape'
          ? { rasterizedReason: 'Shape rendered as pixels' }
          : {})
    })
  }
  return { layers, notes }
}

async function exportStatic(o: Opts, exportId: string, item: ExportSnapshotItem, notes: string[]): Promise<void> {
  const { image, missingFonts } = await o.renderer.capture(item.doc, 0)
  if (missingFonts.length) notes.push(`${item.label}: font substitute used for ${missingFonts.join(', ')}`)
  await ipc.campaignExportWriteFile({ projectId: o.projectId, exportId, relPath: `static/${item.fileStem}.png`, bytes: await encodeImage(image, 'image/png') })
  const jpeg = await encodeJpeg(image, item.maxFileSizeMB)
  if (jpeg.quality < 0.92) notes.push(`${item.label}: JPEG quality ${Math.round(jpeg.quality * 100)} to meet the ${item.maxFileSizeMB} MB limit`)
  await ipc.campaignExportWriteFile({ projectId: o.projectId, exportId, relPath: `static/${item.fileStem}.jpg`, bytes: jpeg.bytes })
  const { layers, notes: layerNotes } = await psdLayers(o.renderer, item.doc)
  notes.push(...layerNotes.map((n) => `${item.label}: ${n}`))
  const result = await ipc.campaignExportWritePsd({
    projectId: o.projectId,
    exportId,
    relPath: `photoshop/${item.fileStem}.psd`,
    psd: { width: item.doc.output.width, height: item.doc.output.height, background: item.doc.background, composite: toBytes(image), layers }
  })
  notes.push(...result.warnings.map((w) => `${item.label}: ${w}`))
}

async function exportVideo(o: Opts, exportId: string, item: ExportSnapshotItem, notes: string[], progress: (f: number) => void): Promise<AeComp> {
  const doc = item.doc
  const { width, height, fps, duration } = doc.output
  const urlFor = (rev: string) => `falmm-media://media/${o.projectId}/${rev}`
  if (!(await canEncodeVideo('avc', { width, height }))) throw new Error(`This Mac cannot encode H.264 at ${width}×${height}`)
  const audio = await renderCampaignAudio(doc, urlFor)
  for (const [role, buffer] of Object.entries(audio.stems)) {
    if (buffer) await ipc.campaignExportWriteFile({ projectId: o.projectId, exportId, relPath: `audio/${item.fileStem}_${role}.wav`, bytes: encodeWav(buffer) })
  }
  const srt = srtFromCaptions(doc)
  if (srt) await ipc.campaignExportWriteFile({ projectId: o.projectId, exportId, relPath: `captions/${item.fileStem}.srt`, bytes: new TextEncoder().encode(srt) })

  const canvas = await o.renderer.prepare(doc)
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target })
  const video = new CanvasSource(canvas, { codec: 'avc', bitrate: QUALITY_HIGH })
  output.addVideoTrack(video, { frameRate: fps })
  let audioSource: AudioBufferSource | null = null
  if (audio.mix) {
    if (!(await canEncodeAudio('aac'))) throw new Error('This Mac cannot encode AAC audio')
    audioSource = new AudioBufferSource({ codec: 'aac', bitrate: QUALITY_MEDIUM })
    output.addAudioTrack(audioSource)
  }
  await output.start()
  if (audio.mix && audioSource) {
    await audioSource.add(audio.mix)
    audioSource.close()
  }
  const frames = Math.max(1, Math.round(duration * fps))
  try {
    for (let i = 0; i < frames; i++) {
      if (o.signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
      const t = i / fps
      await o.renderer.renderForEncode(doc, t, () => video.add(t, 1 / fps))
      if (i % 10 === 0) progress(i / frames)
    }
    video.close()
    await output.finalize()
  } catch (error) {
    await output.cancel().catch(() => undefined)
    throw error
  }
  const buffer = target.buffer
  if (!buffer) throw new Error('MP4 encoder produced no output')
  await ipc.campaignExportWriteFile({ projectId: o.projectId, exportId, relPath: `video/${item.fileStem}.mp4`, bytes: new Uint8Array(buffer) })

  const poster = await o.renderer.capture(doc, Math.min(duration * 0.6, Math.max(0, duration - 0.5)))
  await ipc.campaignExportWriteFile({ projectId: o.projectId, exportId, relPath: `previews/${item.fileStem}.jpg`, bytes: (await encodeJpeg(poster.image, null)).bytes })
  if (poster.missingFonts.length) notes.push(`${item.label}: font substitute used for ${poster.missingFonts.join(', ')}`)

  return toAeComp(doc, {
    compName: item.fileStem,
    footageIdFor: (rev) => rev,
    textLayouts: textLayoutsFor(doc),
    captionLayouts: captionLayoutsFor(doc)
  })
}

export async function runCampaignExport(o: Opts): Promise<CampaignExportResult> {
  o.onProgress({ message: 'Freezing the selected revisions…', fraction: 0 })
  const begin = await ipc.campaignExportBegin({ projectId: o.projectId, deliverableIds: o.deliverableIds, prefer: o.prefer })
  const notes: string[] = []
  const aeComps: AeComp[] = []
  try {
    const n = begin.items.length
    for (let i = 0; i < n; i++) {
      const item = begin.items[i]!
      if (o.signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
      const base = i / n
      o.onProgress({ message: `Rendering ${item.label} (${i + 1}/${n})…`, fraction: base })
      if (item.doc.design) {
        // HyperFrames design documents render in main: Chromium capture for
        // stills/PSD, the HyperFrames CLI for MP4. No WebGPU fallback.
        const off = window.falmm.onCampaignExportProgress((p) => {
          if (p.exportId !== begin.exportId || p.deliverableId !== item.deliverableId) return
          o.onProgress({ message: `${p.message} (${i + 1}/${n})`, fraction: base + p.fraction / n })
        })
        try {
          const result = await ipc.campaignExportDesignItem({ projectId: o.projectId, exportId: begin.exportId, deliverableId: item.deliverableId })
          notes.push(...result.notes)
        } finally {
          off()
        }
      } else if (item.doc.output.kind === 'static') {
        await exportStatic(o, begin.exportId, item, notes)
      } else {
        aeComps.push(
          await exportVideo(o, begin.exportId, item, notes, (f) =>
            o.onProgress({ message: `Encoding ${item.label} (${i + 1}/${n})…`, fraction: base + f / n })
          )
        )
      }
    }
    const cancelled = Boolean(o.signal?.aborted)
    o.onProgress({ message: cancelled ? 'Cancelling…' : 'Writing Photoshop / After Effects handoff and manifest…', fraction: 0.97 })
    const result = await ipc.campaignExportFinish({ projectId: o.projectId, exportId: begin.exportId, aeComps, notes, cancelled })
    o.onProgress({ message: 'Export complete', fraction: 1 })
    return { path: result.path, files: result.files, warnings: result.warnings }
  } catch (error) {
    await ipc.campaignExportAbort({ projectId: o.projectId, exportId: begin.exportId, reason: error instanceof Error ? error.message : String(error) }).catch(() => undefined)
    throw error
  }
}

/** Exposed for tests / QA scripts: resolve a layer at t without rendering. */
export const _internal = { resolveLayer, textLayoutsFor, captionLayoutsFor }
export type { ResolvedText }
