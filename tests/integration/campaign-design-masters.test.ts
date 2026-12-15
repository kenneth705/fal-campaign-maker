import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'
import { CampaignStore } from '@main/services/campaign/store'
import { CampaignAssetsRepository } from '@main/services/campaign/assets-repo'
import { ENDPOINTS, MediaPipeline, type PipelineDeps } from '@main/services/campaign/pipeline'
import { concept as fixtureConcept, llmDesign } from '@main/services/campaign/fixtures/design-llm-fixture'
import { compileDesign } from '@shared/campaign/design-compile'
import type { CampaignComposition } from '@shared/campaign'

const now = '2026-10-01T12:00:00.000Z'

describe('HyperFrames design masters (pipeline)', () => {
  let root: string
  let db: Database
  let store: CampaignStore
  let assets: CampaignAssetsRepository
  let campaignId: string
  let media: Array<{ asset: { id: string; kind: 'image' | 'video' | 'audio' }; activeRevision: { id: string; width: number; height: number; durationSeconds: number | null; checksum: string } }>
  let submits: Array<{ endpointId: string; purpose: string; providerInput: Record<string, unknown>; target: Record<string, unknown> }>
  let prompts: string[]
  let mechanisms: string[]
  let pipeline: MediaPipeline

  const addMedia = (id: string, kind: 'image' | 'video' | 'audio', width: number, height: number, durationSeconds: number | null = null) => {
    db.prepare(`INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at) VALUES (?, 'project', ?, ?, 'imported', ?, ?)`).run(id, kind, id, now, now)
    media.push({ asset: { id, kind }, activeRevision: { id: `${id}-r1`, width, height, durationSeconds, checksum: id } })
  }
  const generated = (id: string, role: string, slot: string | null, run: string, kind: 'image' | 'video' | 'audio', w: number, h: number, d: number | null = null, meta: Record<string, unknown> = {}) => {
    addMedia(id, kind, w, h, d)
    assets.upsert({ assetId: id, campaignId, role, slot, name: id, source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null, meta: { run, purpose: role, ...meta } })
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-design-'))
    db = openDatabase(join(root, 'project.sqlite'))
    runMigrations(db, projectMigrations)
    db.prepare(`INSERT INTO project_meta (id, name, slug, schema_version, prompt_document, default_settings, assembly_timeline_id, created_at, updated_at)
      VALUES ('project', 'Test', 'test', 44, '', '{}', 'timeline', ?, ?)`).run(now, now)
    store = new CampaignStore(db)
    assets = new CampaignAssetsRepository(db)
    campaignId = store.createCampaign({ projectId: 'project', name: 'H3' }).id
    const c = store.getCampaign('project')!
    store.updateBrief(campaignId, { ...c.brief, brand: 'fal', product: 'H3 Max', cta: 'Experience the triangle', wantsVideo: true, videoDurationsSec: [10] }, c.revision)
    media = []
    submits = []
    prompts = []
    mechanisms = ['type-as-image over a cropped subject', 'split diptych of speed and quality']
    const deps = {
      media: { listAssets: () => media, extractFrame: vi.fn() },
      context: () => ({ store, campaign: store.getCampaign('project')!, assets, projectPath: root }),
      notify: vi.fn(),
      emit: vi.fn(),
      brandFonts: () => [
        { family: 'Focal', weightPs: () => 'Focal-Medium', libraryRevisionId: 'font-focal', style: 'normal', weight: '100 900' },
        { family: 'HAL Timezone', weightPs: () => 'HALTimezone-Regular', libraryRevisionId: 'font-hal', style: 'normal', weight: '400' }
      ],
      logger: { warn: vi.fn(), info: vi.fn() },
      designCall: vi.fn(async (_system: string, user: string) => {
        prompts.push(user)
        return { output: JSON.stringify(llmDesign(mechanisms[prompts.length - 1])), model: 'mock-opus' }
      })
    } as unknown as PipelineDeps
    pipeline = new MediaPipeline(deps)
    Reflect.set(pipeline, 'submit', (_p: string, opts: (typeof submits)[number]) => {
      submits.push(opts)
      return `job-${submits.length}`
    })
    addMedia('logo', 'image', 800, 240)
    assets.upsert({ assetId: 'logo', campaignId, role: 'logo', slot: null, name: 'fal lockup white', source: 'library', libraryAssetId: null, libraryRevisionId: null, jobId: null })
    store.addConcepts(campaignId, [fixtureConcept])
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('designs first, then submits plates from the plate briefs and only the montage shots the design uses', async () => {
    const labels = await pipeline.startMasterRun('project', fixtureConcept)
    expect(labels[0]).toContain('type-as-image over a cropped subject')
    const plates = submits.filter((s) => s.purpose.startsWith('bg:'))
    expect(plates.map((p) => p.purpose).sort()).toEqual(['bg:square', 'bg:tall'])
    const tall = String(plates.find((p) => p.purpose === 'bg:tall')!.providerInput['prompt'])
    expect(tall).toContain('A glowing triangle prism in the upper half')
    expect(tall).toContain('keep these regions calm')
    expect(tall).toContain('no text, letters')
    expect(plates.find((p) => p.purpose === 'bg:tall')!.providerInput['aspect_ratio']).toBe('9:16')
    // The design uses montage-2 only → one montage job (index 1) for the tall video.
    expect(submits.filter((s) => s.endpointId === ENDPOINTS.montage).map((s) => s.purpose)).toEqual(['montage:tall:1'])
    const target = submits[0]!.target
    expect(target).toMatchObject({ design: true, skipFootage: false, footagePrompt: 'slow push in', designInfo: { model: 'mock-opus', mechanism: 'type-as-image over a cropped subject' } })
    const run = target['run'] as string
    expect(existsSync(join(root, 'designs', `${run}.json`))).toBe(true)
    expect(JSON.parse(readFileSync(join(root, 'designs', `${run}.json`), 'utf8')).promptVersion).toMatch(/^campaign-design-/)
  })

  it('builds design masters that compile, with plates, H3 footage, montage, audio and captions filled', async () => {
    await pipeline.startMasterRun('project', fixtureConcept)
    const target = submits[0]!.target
    const run = target['run'] as string
    generated('plate-sq', 'background', 'square', run, 'image', 2048, 2048)
    generated('plate-tall', 'background', 'tall', run, 'image', 1536, 2752)
    generated('h3-tall', 'footage', 'tall', run, 'video', 1080, 1920, 10)
    generated('m2', 'montage', 'tall:1', run, 'video', 1080, 1920, 5)
    generated('vo', 'vo', null, run, 'audio', 0, 0, 11, { words: [
      { text: 'Fast.', start: 0, end: 0.4, type: 'word' }, { text: 'Sharp.', start: 0.5, end: 0.9, type: 'word' },
      { text: 'Cheap.', start: 1, end: 1.4, type: 'word' }, { text: 'Pick', start: 1.6, end: 1.8, type: 'word' }, { text: 'three.', start: 1.9, end: 2.3, type: 'word' }
    ] })
    generated('music', 'music', null, run, 'audio', 0, 0, 12)
    await (Reflect.get(pipeline, 'buildMasters') as (p: string, r: string, t: unknown) => Promise<void>).call(pipeline, 'project', run, { ...target, index: null, subject: null, chainOf: null })
    const docs = store.listDeliverables(campaignId).map((d) => store.getDocument(d.documentId).doc as CampaignComposition)
    const still = docs.find((d) => d.output.kind === 'static')!
    const motion = docs.find((d) => d.output.kind === 'video')!
    expect(still.layers).toEqual([])
    expect(still.design!.mechanism).toBe('type-as-image over a cropped subject')
    expect(still.output).toMatchObject({ width: 1080, height: 1080 })
    expect(motion.output).toMatchObject({ width: 1080, height: 1920 })
    expect(motion.output.duration).toBe(motion.design!.duration)
    expect(motion.design!.duration).toBeGreaterThan(11.5)
    expect(motion.design!.audio.map((a) => a.revisionId).sort()).toEqual(['music-r1', 'vo-r1'])
    expect(motion.design!.layers.filter((l) => l.role === 'caption').length).toBeGreaterThan(0)
    const url = (id: string) => `assets/${id}`
    const sHtml = compileDesign(still.design!, { target: 'render', mode: 'static', mediaUrl: url, fontUrl: url })
    expect(sHtml).toContain('assets/plate-sq-r1')
    expect(sHtml).toContain('assets/logo-r1')
    expect(sHtml).toContain('assets/font-focal')
    const vHtml = compileDesign(motion.design!, { target: 'render', mode: 'video', mediaUrl: url, fontUrl: url })
    expect(vHtml).toContain('assets/h3-tall-r1')
    expect(vHtml).toContain('assets/m2-r1')
    expect(vHtml).toContain('data-height="1920"')

    // Placement derivation keeps the design, rebased onto the nearest family.
    const derived = await pipeline.deriveForOutput('project', still, 1, {
      compositionId: 'd-li', deliverableId: 'li', ratioClass: 'landscape',
      output: { kind: 'static', width: 1200, height: 627, fps: 30, duration: 0, safeArea: [0.05, 0.05, 0.05, 0.05] }
    }, null)
    expect(derived.design!.base).toEqual({ width: 1200, height: 627 })
    expect(derived.dependsOn).toEqual({ masterDocumentId: still.id, masterRevision: 1 })
    expect(compileDesign(derived.design!, { target: 'render', mode: 'static', mediaUrl: url, fontUrl: url })).toContain('data-width="1200"')
  })

  it('a remake (reroll) sends the previous mechanism and gets a different design', async () => {
    await pipeline.startMasterRun('project', fixtureConcept)
    await pipeline.startMasterRun('project', fixtureConcept)
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).not.toContain('REROLL')
    expect(prompts[1]).toContain('mechanism "type-as-image over a cropped subject"')
    const infos = submits.map((s) => (s.target['designInfo'] as { mechanism: string }).mechanism)
    expect(new Set(infos)).toEqual(new Set(mechanisms))
  })
})
