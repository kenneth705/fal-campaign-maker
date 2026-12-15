/**
 * Portable campaign export bundle (spec §9, adobe-handoff.md).
 *
 * The renderer renders pixels from a FROZEN snapshot of exact document
 * revisions and streams files here; main owns the file system, writes the
 * PSDs, the After Effects builder script, media copies, manifest and README,
 * checks outputs against the pinned placement rules, and promotes the staged
 * folder only when everything succeeded. Nothing private ships: no brand
 * guide PDF, no credentials, no .kirby review evidence, no font binaries.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { AppError } from '@shared/ipc/envelope'
import { canonicalJson, contentHash, type CampaignComposition } from '@shared/campaign/composition'
import { deliverableFileStem, type Deliverable } from '@shared/campaign/deliverables'
import { aeBundleSchema, type AeComp, type PsdDocument } from '@shared/campaign/export-types'
import type { ExportSnapshotItem } from '@shared/ipc/schema/campaign'
import { probeMedia } from '../../media/probe'
import type { MediaService } from '../../services/media'
import type { CampaignService } from '../../services/campaign/service'
import { buildAeJsx, buildAeReadme } from './ae-jsx'
import { writeCampaignPsd } from './psd'

const ALLOWED_TOP = new Set(['static', 'photoshop', 'video', 'audio', 'captions', 'previews', 'copy'])

interface FileRecord {
  path: string
  sha256: string
  bytes: number
}

interface ExportSession {
  id: string
  projectId: string
  campaignId: string
  bundleName: string
  stagingRoot: string
  bundleDir: string
  items: Array<ExportSnapshotItem & { deliverable: Deliverable }>
  prefer: 'approved' | 'latest'
  files: Map<string, FileRecord>
  warnings: string[]
  /** Frozen at begin: the copy deck and source attachments of that moment. */
  concept: { title: string; hook: string; voScript: string } | null
  /** PSD path → text layer name → intended PostScript font (for apply-brand-fonts.jsx). */
  psdFonts: Record<string, Array<FontFix>>
  sources: Array<{ relPath: string; originalName: string; sha256: string }>
  /** HyperFrames design items: how they were rendered (README + manifest). */
  designNotes: string[]
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'campaign'
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function safeRelPath(relPath: string): string {
  const parts = relPath.split('/')
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0') || parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new AppError('INVALID_INPUT', `Unsafe export path ${relPath}`)
  }
  if (!ALLOWED_TOP.has(parts[0]!)) throw new AppError('INVALID_INPUT', `Export path must start with one of ${[...ALLOWED_TOP].join(', ')}`)
  return relPath
}

/** PNG IHDR / JPEG SOF dimensions without decoding. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: v.getUint32(16), height: v.getUint32(20) }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return null
      const marker = bytes[i + 1]!
      const len = (bytes[i + 2]! << 8) | bytes[i + 3]!
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: (bytes[i + 5]! << 8) | bytes[i + 6]!, width: (bytes[i + 7]! << 8) | bytes[i + 8]! }
      }
      i += 2 + len
    }
  }
  return null
}

export class CampaignExportService {
  private readonly sessions = new Map<string, ExportSession>()

  constructor(
    private readonly deps: {
      campaigns: CampaignService
      media: MediaService
      projectPath: (projectId: string) => string
    }
  ) {}

  begin(projectId: string, deliverableIds: string[], prefer: 'approved' | 'latest') {
    const { store, campaign } = this.deps.campaigns.context(projectId)
    const deliverables = store.listDeliverables(campaign.id)
    const views = store.listDeliverableViews(campaign.id)
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
    const bundleName = `${slug(campaign.name)}-${stamp}`
    const items = deliverableIds.map((id) => {
      const d = deliverables.find((x) => x.id === id)
      const view = views.find((v) => v.id === id)
      if (!d || !view) throw new AppError('NOT_FOUND', `Deliverable ${id} not found`)
      // Exact revision choice, frozen now (spec §3.3): approved by default,
      // otherwise an explicitly marked draft — never a silent mix.
      const revision = prefer === 'approved' && view.approvedRevision !== null ? view.approvedRevision : view.headRevision
      const approval: ExportSnapshotItem['approval'] =
        view.approvedRevision === revision ? 'approved' : view.status === 'stale' ? 'stale' : 'draft'
      const doc = store.getDocumentRevision(d.documentId, revision).doc
      return {
        deliverableId: d.id,
        label: d.label,
        documentId: d.documentId,
        revision,
        approval,
        fileStem: deliverableFileStem(campaign.name, d, revision),
        maxFileSizeMB: d.rules.maxFileSizeMB ?? null,
        doc,
        deliverable: d
      }
    })
    const exported = store.createExport(campaign.id)
    const stagingRoot = join(this.deps.projectPath(projectId), 'exports', `.staging-${exported.id}`)
    const session: ExportSession = {
      id: exported.id,
      projectId,
      campaignId: campaign.id,
      bundleName,
      stagingRoot,
      bundleDir: join(stagingRoot, bundleName),
      items,
      prefer,
      files: new Map(),
      warnings: [],
      psdFonts: {},
      designNotes: [],
      concept: (() => {
        const c = store.listConcepts(campaign.id).find((x) => x.status === 'selected')
        return c ? { title: c.title, hook: c.hook, voScript: c.voScript } : null
      })(),
      sources: store
        .listSourceAttachments(campaign.id)
        .filter((a) => a.mime === 'image/svg+xml')
        .map((a) => ({ relPath: a.relPath, originalName: a.originalName, sha256: a.sha256 }))
    }
    for (const item of items) {
      if (item.approval !== 'approved') session.warnings.push(`${item.label}: exporting ${item.approval} revision r${item.revision} (not approved).`)
    }
    this.sessions.set(exported.id, session)
    return {
      exportId: exported.id,
      bundleName,
      items: items.map((item) => {
        const { deliverable, ...rest } = item
        void deliverable
        return rest
      })
    }
  }

  private session(exportId: string): ExportSession {
    const s = this.sessions.get(exportId)
    if (!s) throw new AppError('NOT_FOUND', 'Export session not found (it may have been cancelled)')
    return s
  }

  private async put(s: ExportSession, relPath: string, bytes: Uint8Array): Promise<FileRecord> {
    const path = join(s.bundleDir, relPath)
    if (!resolve(path).startsWith(resolve(s.bundleDir) + sep)) throw new AppError('INVALID_INPUT', 'Path escapes bundle')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
    const record = { path: relPath, sha256: sha256(bytes), bytes: bytes.byteLength }
    s.files.set(relPath, record)
    return record
  }

  /** One frozen snapshot item of an open export session (design-doc export runs in main). */
  item(exportId: string, deliverableId: string): { projectId: string; stagingRoot: string; item: ExportSnapshotItem & { deliverable: Deliverable } } {
    const s = this.session(exportId)
    const item = s.items.find((i) => i.deliverableId === deliverableId)
    if (!item) throw new AppError('NOT_FOUND', `Deliverable ${deliverableId} is not part of this export`)
    return { projectId: s.projectId, stagingRoot: s.stagingRoot, item }
  }

  /** Move a finished file (e.g. a rendered MP4) into the bundle and record it. */
  async adoptFile(exportId: string, relPath: string, absPath: string): Promise<FileRecord> {
    const s = this.session(exportId)
    const rel = safeRelPath(relPath)
    const dest = join(s.bundleDir, rel)
    if (!resolve(dest).startsWith(resolve(s.bundleDir) + sep)) throw new AppError('INVALID_INPUT', 'Path escapes bundle')
    await mkdir(dirname(dest), { recursive: true })
    try {
      await rename(absPath, dest)
    } catch {
      await copyFile(absPath, dest)
      await rm(absPath, { force: true })
    }
    const record = { path: rel, sha256: await fileSha(dest), bytes: (await stat(dest)).size }
    s.files.set(rel, record)
    return record
  }

  /** Bundle notes for design (HyperFrames) items, written into README/manifest. */
  noteDesign(exportId: string, note: string): void {
    const s = this.session(exportId)
    if (!s.designNotes.includes(note)) s.designNotes.push(note)
  }

  async writeFile(exportId: string, relPath: string, bytes: Uint8Array): Promise<FileRecord> {
    return this.put(this.session(exportId), safeRelPath(relPath), bytes)
  }

  async writePsd(exportId: string, relPath: string, psd: PsdDocument): Promise<FileRecord & { warnings: string[] }> {
    const s = this.session(exportId)
    const { bytes, warnings } = writeCampaignPsd(psd)
    const record = await this.put(s, safeRelPath(relPath), bytes)
    s.psdFonts[relPath] = psd.layers.flatMap((l) =>
      l.text ? [{ layer: l.name, postscriptName: l.text.postscriptName, stroke: l.text.stroke ?? null, shadow: l.text.shadow ?? null }] : []
    )
    s.warnings.push(...warnings.map((w) => `${relPath}: ${w}`))
    return { ...record, warnings }
  }

  async finish(exportId: string, aeComps: AeComp[], notes: string[]): Promise<{ path: string; manifestPath: string; files: number; warnings: string[] }> {
    const s = this.session(exportId)
    try {
      const { store, campaign } = this.deps.campaigns.context(s.projectId)
      s.warnings.push(...notes)

      // --- Media referenced by the snapshot (AE footage + audio stems source).
      const footage = new Map<string, { id: string; relPath: string; kind: 'video' | 'image' | 'audio' }>()
      const copyMedia = async (revisionId: string, kind: 'video' | 'image' | 'audio') => {
        if (footage.has(revisionId)) return
        const file = this.deps.media.getRevisionFile(s.projectId, revisionId)
        const ext = extname(file.absolutePath).toLowerCase() || (kind === 'audio' ? '.wav' : kind === 'video' ? '.mp4' : '.png')
        const relPath = `media/${revisionId.replace(/[^a-z0-9-]/gi, '').slice(0, 36)}${ext}`
        const dest = join(s.bundleDir, relPath)
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(file.absolutePath, dest)
        const info = await stat(dest)
        s.files.set(relPath, { path: relPath, sha256: await fileSha(dest), bytes: info.size })
        footage.set(revisionId, { id: revisionId, relPath, kind })
      }
      for (const item of s.items) {
        for (const layer of item.doc.layers) {
          if (layer.kind === 'image') await copyMedia(layer.media.revisionId, 'image')
          if (layer.kind === 'video') {
            await copyMedia(layer.media.revisionId, 'video')
            if (layer.poster) await copyMedia(layer.poster.revisionId, 'image')
          }
        }
        for (const audio of item.doc.audio) await copyMedia(audio.media.revisionId, 'audio')
      }

      // --- Fonts: requirements only, never binaries.
      const fonts = new Map<string, { postscriptName: string; family: string; weight: number }>()
      for (const item of s.items) {
        const styles = item.doc.layers.flatMap((l) => (l.kind === 'text' ? [l.style] : []))
        if (item.doc.captions) styles.push(item.doc.captions.style)
        for (const st of styles) fonts.set(st.postscriptName, { postscriptName: st.postscriptName, family: st.fontFamily, weight: st.fontWeight })
      }
      await this.putText(s, 'fonts/required-fonts.json', JSON.stringify({ note: 'Install these fonts before opening the PSD / running the AE script. Font files are not redistributed with this bundle.', fonts: [...fonts.values()] }, null, 2))

      // --- After Effects builder (media + JSX; the designer saves the .aep).
      // HyperFrames design videos have no After Effects adapter (README says so).
      const videoItems = s.items.filter((i) => i.doc.output.kind === 'video' && !i.doc.design)
      const designVideos = s.items.filter((i) => i.doc.output.kind === 'video' && i.doc.design)
      if (designVideos.length) {
        s.warnings.push(`After Effects: not generated for HyperFrames masters (${designVideos.map((i) => i.label).join(', ')}); the MP4 is rendered from the HyperFrames composition.`)
      }
      if (videoItems.length) {
        if (aeComps.length !== videoItems.length) throw new AppError('INVALID_INPUT', `Expected ${videoItems.length} AE comps, got ${aeComps.length}`)
        const bundle = aeBundleSchema.parse({
          campaignName: campaign.name,
          bundleName: s.bundleName,
          footage: [...footage.values()],
          fonts: [...fonts.values()].map((f) => ({ postscriptName: f.postscriptName, family: f.family })),
          comps: aeComps
        })
        for (const comp of bundle.comps) {
          for (const id of [...comp.layers.map((l) => l.footageId), ...comp.audio.map((a) => a.footageId)]) {
            if (id && !footage.has(id)) throw new AppError('INVALID_INPUT', `AE comp ${comp.name} references media ${id} that is not in the bundle`)
          }
        }
        await this.putText(s, 'after-effects/build-campaign.jsx', buildAeJsx(bundle))
        await this.putText(s, 'after-effects/README.txt', buildAeReadme(bundle))
      }

      // --- Photoshop font resolver. Verified natively (Photoshop 27.10): a
      // PSD written without Photoshop's document-level Txt2 font table opens a
      // variable-font instance (e.g. Focal-Medium) as the file's default
      // (Focal-Light). Setting textItem.font by PostScript name fixes it.
      if (Object.keys(s.psdFonts).length) await this.putText(s, 'photoshop/apply-brand-fonts.jsx', applyFontsJsx(s.psdFonts))

      // --- Original vector/source artwork (e.g. the logo SVG). Brand guides never ship.
      for (const a of s.sources) {
        const src = join(this.deps.projectPath(s.projectId), a.relPath)
        if (!existsSync(src)) continue
        const relPath = `sources/${a.sha256.slice(0, 8)}-${a.originalName.replace(/[^A-Za-z0-9._-]+/g, '-')}`
        await mkdir(join(s.bundleDir, 'sources'), { recursive: true })
        await copyFile(src, join(s.bundleDir, relPath))
        s.files.set(relPath, { path: relPath, sha256: a.sha256, bytes: (await stat(join(s.bundleDir, relPath))).size })
      }

      // --- Copy deck.
      const concept = s.concept
      const copyLines = [`${campaign.name} — campaign copy`, '']
      if (concept) copyLines.push(`Concept: ${concept.title}`, `Hook: ${concept.hook}`, '', 'Voiceover script:', concept.voScript || '(none)', '')
      for (const item of s.items) {
        const text = (role: string) => item.doc.layers.find((l) => l.kind === 'text' && l.role === role)
        const get = (role: string) => {
          if (item.doc.design) {
            return item.doc.design.layers.filter((l) => l.kind === 'text' && l.role === role && l.visible).map((l) => l.text ?? '').join(' / ')
          }
          const l = text(role)
          return l && l.kind === 'text' ? l.text : ''
        }
        copyLines.push(`[${item.label} · r${item.revision}]`, `Headline: ${get('headline')}`, `Subhead: ${get('subhead')}`, `CTA: ${get('cta')}`, '')
      }
      await this.putText(s, 'copy/campaign-copy.txt', copyLines.join('\n'))

      // --- Checks against pinned placement rules (spec A17). A missing,
      // undecodable or wrong-size output is a failed export, never "complete";
      // an over-limit upload size is reported (the user may accept it).
      const checks = await this.check(s)
      const hard = Object.values(checks).flat().filter((c) => c.startsWith('FAIL') && !/exceeds the .* limit/.test(c))
      if (hard.length) throw new AppError('INVALID_OUTPUT', `Export checks failed: ${hard.join('; ')}`)

      // --- Forbidden content audit.
      const all = await listFiles(s.bundleDir)
      const forbidden = all.filter((p) => /\.pdf$/i.test(p) || /(^|\/)\.kirby(\/|$)/.test(p) || /\.(ttf|otf|woff2?)$/i.test(p) || /fal-brand-guidelines/i.test(p))
      if (forbidden.length) throw new AppError('INVALID_OUTPUT', `Export contains forbidden files: ${forbidden.join(', ')}`)

      const manifest = {
        schema: 'campaign-maker-export-v1',
        campaign: { id: campaign.id, name: campaign.name, brand: campaign.brief.brand },
        exportedAt: new Date().toISOString(),
        prefer: s.prefer,
        placementCatalogVersion: campaign.placementCatalogVersion,
        items: s.items.map((item) => ({
          deliverableId: item.deliverableId,
          label: item.label,
          platform: item.deliverable.platform,
          placement: item.deliverable.placement,
          kind: item.deliverable.kind,
          width: item.deliverable.width,
          height: item.deliverable.height,
          creativeVersion: item.deliverable.creativeVersion,
          documentId: item.documentId,
          revision: item.revision,
          approval: item.approval,
          documentHash: contentHash(item.doc),
          dependsOn: item.doc.dependsOn,
          rules: { presetId: item.deliverable.presetId, status: item.deliverable.rules.status, source: item.deliverable.rules.source, safeArea: item.deliverable.rules.safeArea },
          files: [...s.files.values()].filter((f) => f.path.includes(item.fileStem)).map((f) => f.path),
          checks: checks[item.deliverableId] ?? []
        })),
        fonts: [...fonts.values()],
        capabilities: {
          psd: 'RGB 8-bit; native editable horizontal text; separate named raster layers for logo/background/graphics (rotation/scale baked); groups',
          afterEffects: 'JSX builder (not a prebuilt .aep): footage/stills, native text, shape triangle, glitch dust as shape layers, position/scale/rotation/opacity keyframes, separate VO/music/SFX layers, timed caption layer',
          rasterized: ['Generated imagery and footage are media elements (their contents are not separately editable).', 'In the PSD, glitch dust and shapes are raster layers; source geometry is native in the AE script.']
        },
        ...(s.designNotes.length ? { hyperframes: s.designNotes } : {}),
        warnings: s.warnings,
        files: [...s.files.values()].sort((a, b) => a.path.localeCompare(b.path))
      }
      await this.putText(s, 'manifest.json', JSON.stringify(manifest, null, 2))
      await this.putText(s, 'README.txt', readme(campaign.name, s, videoItems.length > 0))

      // Promote only a complete bundle.
      const finalDir = join(this.deps.projectPath(s.projectId), 'exports', s.bundleName)
      await rename(s.bundleDir, finalDir)
      await rm(s.stagingRoot, { recursive: true, force: true })
      store.finishExport(s.id, { status: 'complete', manifest: JSON.parse(canonicalJson(manifest)) as never, relPath: relative(this.deps.projectPath(s.projectId), finalDir).split(sep).join('/'), error: null })
      this.sessions.delete(exportId)
      return { path: finalDir, manifestPath: join(finalDir, 'manifest.json'), files: s.files.size, warnings: s.warnings }
    } catch (error) {
      await this.abort(exportId, error instanceof Error ? error.message : String(error), 'failed')
      throw error
    }
  }

  async abort(exportId: string, reason: string, status: 'cancelled' | 'failed' = 'cancelled'): Promise<void> {
    const s = this.sessions.get(exportId)
    if (!s) return
    this.sessions.delete(exportId)
    await rm(s.stagingRoot, { recursive: true, force: true })
    try {
      const { store } = this.deps.campaigns.context(s.projectId)
      store.finishExport(s.id, { status, manifest: null, relPath: null, error: reason })
    } catch {
      // session may already be closed; the staging folder is gone either way
    }
  }

  private async putText(s: ExportSession, relPath: string, text: string): Promise<void> {
    const path = join(s.bundleDir, relPath)
    await mkdir(dirname(path), { recursive: true })
    const bytes = new TextEncoder().encode(text)
    await writeFile(path, bytes)
    s.files.set(relPath, { path: relPath, sha256: sha256(bytes), bytes: bytes.byteLength })
  }

  private async check(s: ExportSession): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {}
    for (const item of s.items) {
      const results: string[] = []
      const rules = item.deliverable.rules
      const files = [...s.files.values()].filter((f) => f.path.includes(item.fileStem))
      for (const f of files) {
        const abs = join(s.bundleDir, f.path)
        const mb = f.bytes / (1024 * 1024)
        if (rules.maxFileSizeMB && /\.(png|jpe?g|mp4)$/i.test(f.path) && mb > rules.maxFileSizeMB) {
          const format = extname(f.path).slice(1)
          // PNG masters are delivered alongside; the size rule applies to the upload format.
          results.push(`FAIL ${f.path}: ${Math.round(f.bytes / 1024)} KB exceeds the ${Math.round(rules.maxFileSizeMB * 1024)} KB limit${format === 'png' ? ' (upload the JPEG instead)' : ''}`)
        }
        if (/\.(png|jpe?g)$/i.test(f.path) && f.path.startsWith('static/')) {
          const { readFile } = await import('node:fs/promises')
          const size = imageSize(await readFile(abs))
          results.push(size && size.width === item.deliverable.width && size.height === item.deliverable.height ? `ok ${f.path} ${size.width}×${size.height}` : `FAIL ${f.path}: dimensions ${size ? `${size.width}×${size.height}` : 'unreadable'}`)
        }
        if (f.path.endsWith('.mp4')) {
          try {
            const probe = await probeMedia(abs)
            const dimsOk = probe.width === item.deliverable.width && probe.height === item.deliverable.height
            const durOk = !rules.maxDurationSec || (probe.durationSeconds ?? 0) <= rules.maxDurationSec + 0.05
            const minOk = !rules.minDurationSec || (probe.durationSeconds ?? 0) >= rules.minDurationSec - 0.05
            results.push(`${dimsOk && durOk && minOk ? 'ok' : 'FAIL'} ${f.path} ${probe.width}×${probe.height} ${probe.durationSeconds?.toFixed(2)}s audio:${probe.hasAudio ? 'yes' : 'no'}`)
          } catch (error) {
            results.push(`FAIL ${f.path}: does not decode (${error instanceof Error ? error.message : String(error)})`)
          }
        }
        if (rules.formats.length && /\.(png|jpe?g|mp4|mov)$/i.test(f.path) && !f.path.startsWith('photoshop/')) {
          const ext = extname(f.path).slice(1).toLowerCase().replace('jpeg', 'jpg')
          if (!rules.formats.map((x) => x.replace('jpeg', 'jpg')).includes(ext)) results.push(`note ${f.path}: .${ext} is not in the platform's accepted formats (${rules.formats.join(', ')})`)
        }
      }
      if (!files.length) results.push('FAIL no files were rendered for this deliverable')
      out[item.deliverableId] = results
      for (const r of results) if (r.startsWith('FAIL')) s.warnings.push(`${item.label}: ${r}`)
    }
    return out
  }
}

async function fileSha(path: string): Promise<string> {
  const { readFile } = await import('node:fs/promises')
  return sha256(await readFile(path))
}

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await listFiles(root, rel)))
    else out.push(rel)
  }
  return out
}

function readme(campaignName: string, s: ExportSession, hasVideo: boolean): string {
  const lines = [
    `${campaignName} — campaign export`,
    '',
    'What is in this folder',
    '  static/        Ready-to-upload PNG and JPEG stills at exact placement sizes',
    '  photoshop/     Layered PSDs: live headline/CTA text, separate logo, background and graphics layers',
    ...(hasVideo
      ? [
          '  video/         Finished MP4s (H.264 + AAC)',
          '  audio/         Separate voiceover, music and sound-effect stems (WAV)',
          '  captions/      SRT captions timed to the actual voiceover',
          '  after-effects/ build-campaign.jsx — run it inside After Effects to build editable comps',
          '  media/         Footage/stills/audio the After Effects script imports (keep this folder next to it)'
        ]
      : []),
    '  sources/       Original vector artwork (e.g. the logo SVG)',
    '  fonts/         Required fonts (install them; font files are not included)',
    '  copy/          All copy and the voiceover script as plain text',
    '  manifest.json  Exact revisions, approval state, checks and checksums',
    '',
    'Photoshop: install the fonts in fonts/required-fonts.json, then run File → Scripts → Browse… → photoshop/apply-brand-fonts.jsx once.',
    '  It re-applies the exact brand font weights to every text layer (needed for variable fonts such as Focal),',
    '  adds the text stroke / drop shadow as editable Layer Styles, and saves the PSDs in place.',
    '  If Photoshop asks to update text layers, choose Update — the text is live and editable.',
    ...(hasVideo
      ? [
          'After Effects: File → Scripts → Run Script File… and pick after-effects/build-campaign.jsx.',
          'The script builds comps in your open project and never saves or overwrites anything; save the .aep yourself.',
          'This bundle is NOT a prebuilt .aep — the script builds it on your machine. The folder can be moved anywhere.'
        ]
      : []),
    '',
    'Revisions in this export:',
    ...s.items.map((i) => `  ${i.label}: r${i.revision} (${i.approval})`),
    ...(s.designNotes.length ? ['', 'HyperFrames masters:', ...s.designNotes.map((n) => `  - ${n}`)] : []),
    ...(s.warnings.length ? ['', 'Warnings:', ...s.warnings.map((w) => `  - ${w}`)] : [])
  ]
  return lines.join('\n') + '\n'
}

export function newExportId(): string {
  return randomUUID()
}

export type { CampaignComposition }

/** Trusted ES3 template; layer/font data is embedded as a JSON literal only. */
export interface FontFix {
  layer: string
  postscriptName: string
  stroke?: { color: string; widthPx: number } | null
  shadow?: { color: string; opacity: number; angle: number; distancePx: number; sizePx: number } | null
}

export function applyFontsJsx(map: Record<string, Array<FontFix>>): string {
  const data = JSON.stringify(
    Object.fromEntries(Object.entries(map).map(([path, layers]) => [path.replace(/^photoshop\//, ''), layers]))
  )
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/\*\//g, '*\\/')
  return `// Campaign Maker — apply brand fonts to the PSDs in this folder.
// Generated file. Opens each PSD, sets every text layer's font to the exact
// PostScript name the design uses, saves in place, and reports what it did.
#target photoshop
(function () {
  var MAP = ${data};
  var folder = File($.fileName).parent;
  var missing = {};
  function hasFont(name) {
    try { for (var i = 0; i < app.fonts.length; i++) if (app.fonts[i].postScriptName === name) return true } catch (e) {}
    return false;
  }
  function find(layers, name) {
    for (var i = 0; i < layers.length; i++) {
      if (layers[i].name === name && layers[i].typename === 'ArtLayer' && layers[i].kind === LayerKind.TEXT) return layers[i];
      if (layers[i].typename === 'LayerSet') { var r = find(layers[i].layers, name); if (r) return r; }
    }
    return null;
  }
  // Photoshop ignores a font change between instances of the same variable
  // font file on an existing layer, so each text layer is rebuilt natively with
  // identical content, box, size, colour, alignment, leading and tracking.
  function rebuild(doc, old, font) {
    var t = old.textItem;
    var fresh = doc.artLayers.add();
    fresh.kind = LayerKind.TEXT;
    var n = fresh.textItem;
    var paragraph = t.kind === TextType.PARAGRAPHTEXT;
    if (paragraph) { n.kind = TextType.PARAGRAPHTEXT; n.width = t.width; n.height = t.height; }
    n.position = t.position;
    n.contents = t.contents;
    n.font = font;
    n.size = t.size;
    try { n.color = t.color; } catch (e1) {}
    try { n.justification = t.justification; } catch (e2) {}
    try { n.useAutoLeading = false; n.leading = t.leading; } catch (e3) {}
    try { n.tracking = t.tracking; } catch (e4) {}
    fresh.name = old.name;
    fresh.opacity = old.opacity;
    fresh.visible = old.visible;
    fresh.move(old, ElementPlacement.PLACEBEFORE);
    old.remove();
    return fresh;
  }
  function hex(v) {
    var h = v.charAt(0) === '#' ? v.substring(1) : v;
    return [parseInt(h.substring(0, 2), 16), parseInt(h.substring(2, 4), 16), parseInt(h.substring(4, 6), 16)];
  }
  function rgbDesc(v) {
    var c = hex(v), d = new ActionDescriptor();
    d.putDouble(charIDToTypeID('Rd  '), c[0]); d.putDouble(charIDToTypeID('Grn '), c[1]); d.putDouble(charIDToTypeID('Bl  '), c[2]);
    return d;
  }
  // Native, editable Layer Style (Stroke + Drop Shadow) on the active layer.
  function applyEffects(doc, layer, e) {
    if (!e.stroke && !e.shadow) return;
    var C = charIDToTypeID;
    doc.activeLayer = layer;
    var desc = new ActionDescriptor(), ref = new ActionReference();
    ref.putProperty(C('Prpr'), C('Lefx')); ref.putEnumerated(C('Lyr '), C('Ordn'), C('Trgt'));
    desc.putReference(C('null'), ref);
    var fx = new ActionDescriptor();
    fx.putUnitDouble(C('Scl '), C('#Prc'), 100);
    if (e.shadow) {
      var ds = new ActionDescriptor();
      ds.putBoolean(C('enab'), true); ds.putEnumerated(C('Md  '), C('BlnM'), C('Mltp'));
      ds.putObject(C('Clr '), C('RGBC'), rgbDesc(e.shadow.color));
      ds.putUnitDouble(C('Opct'), C('#Prc'), Math.round(e.shadow.opacity * 100));
      ds.putBoolean(C('uglg'), false); ds.putUnitDouble(C('lagl'), C('#Ang'), e.shadow.angle);
      ds.putUnitDouble(C('Dstn'), C('#Pxl'), Math.round(e.shadow.distancePx));
      ds.putUnitDouble(C('Ckmt'), C('#Pxl'), 0);
      ds.putUnitDouble(C('blur'), C('#Pxl'), Math.round(e.shadow.sizePx));
      fx.putObject(C('DrSh'), C('DrSh'), ds);
    }
    if (e.stroke) {
      var st = new ActionDescriptor();
      st.putBoolean(C('enab'), true); st.putEnumerated(C('Styl'), C('FStl'), C('OutF'));
      st.putEnumerated(C('PntT'), C('FrFl'), C('SClr')); st.putEnumerated(C('Md  '), C('BlnM'), C('Nrml'));
      st.putUnitDouble(C('Opct'), C('#Prc'), 100);
      st.putUnitDouble(C('Sz  '), C('#Pxl'), Math.max(1, Math.round(e.stroke.widthPx)));
      st.putObject(C('Clr '), C('RGBC'), rgbDesc(e.stroke.color));
      fx.putObject(C('FrFX'), C('FrFX'), st);
    }
    desc.putObject(C('T   '), C('Lefx'), fx);
    executeAction(C('setd'), desc, DialogModes.NO);
  }
  var done = 0, fixed = 0;
  var prev = app.displayDialogs;
  app.displayDialogs = DialogModes.NO;
  for (var file in MAP) {
    if (!MAP.hasOwnProperty(file)) continue;
    var f = new File(folder.fsName + '/' + file);
    if (!f.exists) continue;
    var doc = app.open(f);
    var entries = MAP[file];
    for (var j = 0; j < entries.length; j++) {
      var e = entries[j];
      if (!hasFont(e.postscriptName)) { missing[e.postscriptName] = true; continue; }
      var layer = find(doc.layers, e.layer);
      if (layer) { var rebuilt = rebuild(doc, layer, e.postscriptName); try { applyEffects(doc, rebuilt, e); } catch (fxError) { missing['layer style on ' + e.layer + ': ' + fxError] = true; } fixed++; }
    }
    doc.save();
    doc.close(SaveOptions.DONOTSAVECHANGES);
    done++;
  }
  app.displayDialogs = prev;
  var names = [];
  for (var m in missing) if (missing.hasOwnProperty(m)) names.push(m);
  var summary = 'Campaign Maker: applied brand fonts to ' + fixed + ' text layers in ' + done + ' PSDs.' + (names.length ? '\\nMissing fonts (install, then run again): ' + names.join(', ') : '');
  var report = new File(folder.fsName + '/apply-brand-fonts-report.txt');
  if (report.open('w')) { report.write(summary); report.close(); }
  if (typeof CM_SILENT === 'undefined') alert(summary);
})();
`
}
