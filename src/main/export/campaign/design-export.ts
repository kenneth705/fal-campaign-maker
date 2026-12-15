/**
 * Export of HyperFrames design documents (plan 2026-10-01 §8), main side.
 *
 *   static → PNG + JPEG (exact output pixels, from html-capture) + layered PSD
 *            (plate with copy hidden, separate raster layers, native text)
 *   video  → MP4 from the pinned HyperFrames CLI render of a temp project,
 *            verified with ffprobe, plus a poster JPEG
 *
 * Files land in the open export session (bundle.ts), which then writes the
 * manifest/README and runs the placement checks exactly as for WebGPU items.
 * There is no silent fallback to the WebGPU path.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CampaignDesign } from '@shared/campaign/design'
import { probeMedia } from '../../media/probe'
import type { MediaService } from '../../services/media'
import type { CampaignService } from '../../services/campaign/service'
import { readFontMeta, postscriptFor } from '../../services/campaign/font-meta'
import type { CampaignExportService } from './bundle'
import type { HtmlCaptureService } from './html-capture'
import { buildDesignPsd, planDesignPsd, type Rgba } from './design-psd'
import { HYPERFRAMES_VERSION, findToolchain, renderMp4, verifyMp4, writeRenderProject } from './hf-render'

export interface DesignExportDeps {
  capture: HtmlCaptureService
  exports: CampaignExportService
  campaigns: Pick<CampaignService, 'brandFontFile'>
  media: Pick<MediaService, 'getRevisionFile'> & Partial<Pick<MediaService, 'revisionHasAudio'>>
  hyperframesDir: string
  progress: (p: { exportId: string; deliverableId: string; message: string; fraction: number }) => void
}

/** Decode a PNG to straight RGBA via Electron's nativeImage (BGRA bitmap on macOS/Windows). */
export async function decodePng(bytes: Buffer): Promise<Rgba> {
  const { nativeImage } = await import('electron')
  const img = nativeImage.createFromBuffer(bytes, { scaleFactor: 1 })
  const { width, height } = img.getSize()
  const bitmap = img.toBitmap()
  if (bitmap.length !== width * height * 4) throw new Error(`PNG decode: unexpected bitmap size ${bitmap.length} for ${width}×${height}`)
  const data = new Uint8Array(bitmap.length)
  for (let i = 0; i < bitmap.length; i += 4) {
    const a = bitmap[i + 3]!
    // Skia N32 is BGRA, premultiplied; un-premultiply partial alpha.
    const k = a > 0 && a < 255 ? 255 / a : 1
    data[i] = Math.min(255, Math.round(bitmap[i + 2]! * k))
    data[i + 1] = Math.min(255, Math.round(bitmap[i + 1]! * k))
    data[i + 2] = Math.min(255, Math.round(bitmap[i]! * k))
    data[i + 3] = a
  }
  return { width, height, data }
}

async function toJpeg(png: Buffer, maxMB: number | null): Promise<{ bytes: Buffer; quality: number }> {
  const { nativeImage } = await import('electron')
  const img = nativeImage.createFromBuffer(png, { scaleFactor: 1 })
  const limit = maxMB ? maxMB * 1024 * 1024 : Infinity
  let last: { bytes: Buffer; quality: number } | null = null
  for (const quality of [92, 85, 78, 70, 62, 55, 48, 40]) {
    last = { bytes: img.toJPEG(quality), quality }
    if (last.bytes.byteLength <= limit) return last
  }
  return last!
}

function hexBackground(design: CampaignDesign): string {
  const c = design.background.color.trim()
  if (/^#[\da-f]{6}$/i.test(c) || /^#[\da-f]{3}$/i.test(c)) return c
  if (/^#[\da-f]{8}$/i.test(c)) return c.slice(0, 7)
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(c)
  if (m) return `#${[m[1], m[2], m[3]].map((n) => Math.round(Number(n)).toString(16).padStart(2, '0')).join('')}`
  return c === 'white' ? '#ffffff' : '#000000'
}

export class DesignExportService {
  constructor(private readonly deps: DesignExportDeps) {}

  private fontFile(projectId: string, revisionId: string): string {
    try {
      return this.deps.campaigns.brandFontFile(revisionId)
    } catch {
      return this.deps.media.getRevisionFile(projectId, revisionId).absolutePath
    }
  }

  private postscriptLookup(projectId: string, design: CampaignDesign): (family: string, weight: number) => string {
    const cache = new Map<string, ReturnType<typeof readFontMeta> | null>()
    return (family, weight) => {
      const font = design.fonts.find((f) => f.family === family && 'revisionId' in f) as { revisionId: string } | undefined
      if (font) {
        if (!cache.has(font.revisionId)) {
          try {
            cache.set(font.revisionId, readFontMeta(this.fontFile(projectId, font.revisionId)))
          } catch {
            cache.set(font.revisionId, null)
          }
        }
        const meta = cache.get(font.revisionId)
        if (meta) return postscriptFor(meta, weight).name
      }
      return family.replace(/\s+/g, '')
    }
  }

  /** Render one design deliverable of an open export session into its bundle. Returns notes. */
  async exportItem(exportId: string, deliverableId: string, signal?: AbortSignal): Promise<{ notes: string[]; renderMs?: number }> {
    const { projectId, item } = this.deps.exports.item(exportId, deliverableId)
    const design = item.doc.design
    if (!design) throw new Error(`${item.label} is not a HyperFrames design document`)
    const report = (message: string, fraction: number) => this.deps.progress({ exportId, deliverableId, message, fraction })
    const target = { projectId, documentId: item.documentId, revision: item.revision, width: item.doc.output.width, height: item.doc.output.height }
    const notes: string[] = []
    if (item.doc.output.kind === 'static') {
      report(`Capturing ${item.label}…`, 0.1)
      const frame = await this.deps.capture.captureFrame({ ...target, mode: 'static', t: 0, format: 'png' })
      if (frame.width !== item.doc.output.width || frame.height !== item.doc.output.height) {
        throw new Error(`${item.label}: captured ${frame.width}×${frame.height}, expected ${item.doc.output.width}×${item.doc.output.height}`)
      }
      if (frame.failedFonts.length) notes.push(`${item.label}: font substitute used for ${frame.failedFonts.join(', ')}`)
      await this.deps.exports.writeFile(exportId, `static/${item.fileStem}.png`, frame.bytes)
      const jpeg = await toJpeg(frame.bytes, item.maxFileSizeMB)
      if (jpeg.quality < 92) notes.push(`${item.label}: JPEG quality ${jpeg.quality} to meet the ${item.maxFileSizeMB} MB limit`)
      await this.deps.exports.writeFile(exportId, `static/${item.fileStem}.jpg`, jpeg.bytes)
      if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
      report(`Building the layered PSD for ${item.label}…`, 0.5)
      const caps = await this.deps.capture.captureLayers({ ...target, mode: 'static' }, (layout) => planDesignPsd(layout))
      const decode = (b: Buffer) => decodePng(b)
      const layers = []
      for (const l of caps.layers) layers.push({ id: l.id, ...(l.part ? { part: l.part } : {}), black: await decode(l.black), white: await decode(l.white) })
      const { psd, notes: psdNotes } = buildDesignPsd({
        width: item.doc.output.width,
        height: item.doc.output.height,
        background: hexBackground(design),
        composite: await decode(caps.composite),
        plate: await decode(caps.plate),
        layout: caps.layout,
        layers,
        postscriptFor: this.postscriptLookup(projectId, design)
      })
      notes.push(...psdNotes.map((n) => `${item.label}: ${n}`))
      // (writePsd records its own warnings in the bundle.)
      await this.deps.exports.writePsd(exportId, `photoshop/${item.fileStem}.psd`, psd)
      this.deps.exports.noteDesign(exportId, 'Stills are captured from the HyperFrames composition in Chromium at exact placement pixels; the PSD has the plate, separate logo/character/image layers and live text measured from the same render.')
      report(`${item.label} done`, 1)
      return { notes }
    }

    // --- video: HyperFrames CLI render
    const toolchain = findToolchain()
    const dir = await mkdtemp(join(tmpdir(), 'cm-hf-render-'))
    try {
      report(`Preparing the HyperFrames render of ${item.label}…`, 0.02)
      const renderDesign: CampaignDesign = { ...design, base: { width: item.doc.output.width, height: item.doc.output.height } }
      writeRenderProject({
        dir,
        design: renderDesign,
        hyperframesDir: this.deps.hyperframesDir,
        fileFor: (rev, kind) => (kind === 'font' ? this.fontFile(projectId, rev) : this.deps.media.getRevisionFile(projectId, rev).absolutePath),
        hasAudio: (rev) => this.deps.media.revisionHasAudio?.(projectId, rev) ?? false
      })
      const output = join(dir, 'out.mp4')
      const { ms } = await renderMp4({
        projectDir: dir,
        output,
        fps: design.fps,
        quality: 'looks',
        toolchain,
        ...(signal ? { signal } : {}),
        onProgress: (p) => report(`Rendering ${item.label}: ${p.message}`, 0.05 + p.fraction * 0.85)
      })
      const probe = await probeMedia(output)
      const problems = verifyMp4(probe, {
        width: item.doc.output.width,
        height: item.doc.output.height,
        duration: design.duration,
        fps: design.fps,
        hasAudio: design.audio.length > 0
      })
      if (problems.length) throw new Error(`${item.label}: the HyperFrames render is wrong — ${problems.join('; ')}`)
      await this.deps.exports.adoptFile(exportId, `video/${item.fileStem}.mp4`, output)
      report(`Poster frame for ${item.label}…`, 0.95)
      const posterT = Math.min(design.duration * 0.6, Math.max(0, design.duration - 0.5))
      const poster = await this.deps.capture.captureFrame({ ...target, mode: 'video', t: posterT, format: 'jpeg', quality: 90 })
      await this.deps.exports.writeFile(exportId, `previews/${item.fileStem}.jpg`, poster.bytes)
      notes.push(`${item.label}: MP4 rendered by HyperFrames ${HYPERFRAMES_VERSION} in ${(ms / 1000).toFixed(1)} s (${probe.width}×${probe.height}, ${probe.durationSeconds?.toFixed(2)} s, audio ${probe.hasAudio ? 'yes' : 'no'})`)
      this.deps.exports.noteDesign(exportId, `Videos are rendered with the HyperFrames CLI (npx hyperframes@${HYPERFRAMES_VERSION} render, Node ${toolchain.nodeVersion}) from the same composition as the preview. No After Effects script is generated for them; audio is mixed into the MP4 (no separate stems).`)
      report(`${item.label} done`, 1)
      return { notes, renderMs: ms }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
