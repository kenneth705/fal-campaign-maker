import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'
import { CampaignStore } from '@main/services/campaign/store'
import { CampaignAssetsRepository } from '@main/services/campaign/assets-repo'
import { CampaignService } from '@main/services/campaign/service'
import { ENDPOINTS, MediaPipeline, type PipelineDeps } from '@main/services/campaign/pipeline'
import { conceptSchema, emptyBrief, type Concept } from '@shared/campaign/domain'
import type { CampaignComposition } from '@shared/campaign'

const now = '2026-09-30T12:00:00.000Z'

describe('production honours supplied media (art direction)', () => {
  let root: string
  let db: Database
  let store: CampaignStore
  let assets: CampaignAssetsRepository
  let campaignId: string
  let media: Array<{ asset: { id: string; kind: 'image' | 'video' | 'audio' }; activeRevision: { id: string; width: number; height: number; durationSeconds: number | null; checksum: string } }>
  let submits: Array<{ endpointId: string; purpose: string; uploads?: unknown[]; providerInput: Record<string, unknown>; target: Record<string, unknown> }>
  let frames: Array<{ revisionId: string; seconds: number }>
  let pipeline: MediaPipeline

  const addMedia = (id: string, kind: 'image' | 'video', width: number, height: number, durationSeconds: number | null = null) => {
    db.prepare(`INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at) VALUES (?, 'project', ?, ?, 'imported', ?, ?)`).run(id, kind, id, now, now)
    media.push({ asset: { id, kind }, activeRevision: { id: `${id}-r1`, width, height, durationSeconds, checksum: id } })
  }
  const supply = (id: string, role: string, name: string, kind: 'image' | 'video', width: number, height: number, duration: number | null = null) => {
    addMedia(id, kind, width, height, duration)
    assets.upsert({ assetId: id, campaignId, role, slot: null, name, source: 'import', libraryAssetId: null, libraryRevisionId: null, jobId: null })
  }
  const setBrief = (patch: Partial<ReturnType<typeof emptyBrief>>) => {
    const c = store.getCampaign('project')!
    store.updateBrief(campaignId, { ...c.brief, ...patch }, c.revision)
  }
  const concept = (over: Record<string, unknown> = {}): Concept => {
    const c = conceptSchema.parse({
      id: 'concept-1', title: 'Haul the Tide', hook: 'Build a fleet', message: 'Play now', compositionIdea: 'Gameplay with a pixel dust sparkle and triangle sails',
      headline: 'Ride the tide', subhead: 'Build your trash-hauling empire.', cta: 'Wishlist now',
      voScript: 'Haul trash. Upgrade boats. Rule the harbor.', voDirection: 'Playful', musicDirection: 'Chiptune', sfxDirection: 'Coin pickup',
      mediaPlan: [{ role: 'footage', description: 'gameplay', source: 'supplied', assets: ['take_01', 'take_02'] }, { role: 'background', description: 'gameplay frame', source: 'supplied' }],
      montage: [{ subject: 'boats', prompt: 'boats' }], beats: ['Haul.', 'Upgrade.'],
      overlays: [{ asset: 'PopperLeft', position: 'bottom-left', motion: 'pop' }],
      palette: { background: '#0E2A3A', text: '#FFFFFF', accent: '#F2B134', ctaText: '#0E2A3A', dust: '#FFFFFF', dustSecondary: null },
      createdAt: now,
      ...over
    })
    store.addConcepts(campaignId, [c])
    return c
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-supplied-'))
    db = openDatabase(join(root, 'project.sqlite'))
    runMigrations(db, projectMigrations)
    db.prepare(`INSERT INTO project_meta (id, name, slug, schema_version, prompt_document, default_settings, assembly_timeline_id, created_at, updated_at)
      VALUES ('project', 'Test', 'test', 44, '', '{}', 'timeline', ?, ?)`).run(now, now)
    store = new CampaignStore(db)
    assets = new CampaignAssetsRepository(db)
    campaignId = store.createCampaign({ projectId: 'project', name: 'Harbor Haulers' }).id
    media = []
    submits = []
    frames = []
    const deps = {
      media: {
        listAssets: () => media,
        extractFrame: vi.fn(async (_p: string, revisionId: string, seconds: number) => {
          const id = `frame-${frames.length + 1}`
          frames.push({ revisionId, seconds })
          addMedia(id, 'image', 1920, 1080)
          return { asset: { id } }
        })
      },
      context: () => ({ store, campaign: store.getCampaign('project')!, assets, projectPath: root }),
      notify: vi.fn(),
      emit: vi.fn(),
      brandFonts: () => [],
      logger: { warn: vi.fn(), info: vi.fn() }
    } as unknown as PipelineDeps
    pipeline = new MediaPipeline(deps)
    Reflect.set(pipeline, 'submit', (_p: string, opts: (typeof submits)[number]) => {
      submits.push(opts)
      return `job-${submits.length}`
    })
    supply('clip1', 'footage', 'take_01', 'video', 3840, 2160, 15)
    supply('clip2', 'footage', 'take_02', 'video', 3840, 2160, 15)
    supply('logo', 'logo', 'Logo_july', 'image', 1200, 800)
    supply('popper', 'character', 'PopperLeft', 'image', 1024, 1024)
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('submits no H3 footage or montage jobs and builds the motion master from the supplied clips', async () => {
    setBrief({ brand: 'Harbor Haulers', wantsVideo: true, videoDurationsSec: [15], artDirection: 'Use our gameplay footage, not generated video. Keep the pixel-art style. Show #PopperLeft animated in the bottom-left corner. Use #Logo_july.' })
    const c = concept()
    const labels = await pipeline.startMasterRun('project', c)
    const endpoints = submits.map((s) => s.endpointId)
    expect(endpoints).not.toContain(ENDPOINTS.footage)
    expect(endpoints).not.toContain(ENDPOINTS.montage)
    expect(endpoints).not.toContain(ENDPOINTS.image)
    expect(endpoints).toEqual(expect.arrayContaining([ENDPOINTS.vo, ENDPOINTS.music, ENDPOINTS.sfx]))
    expect(labels.join(' ')).toContain('your footage')
    // Backgrounds are frames of the user's clips (one per ratio family).
    expect(frames.map((f) => f.revisionId)).toEqual(['clip1-r1', 'clip2-r1'])
    const target = submits[0]!.target
    expect(target).toMatchObject({ footageSource: 'supplied', suppliedClips: ['clip1', 'clip2'], logoAssetId: 'logo', characters: [{ assetId: 'popper', position: 'bottom-left', motion: 'pop' }], brandOrnaments: { dust: false, triangle: false } })
    expect(target['planned']).toEqual(['vo', 'music', 'sfx'])

    // (Provider jobs are stubbed here, so the run plan is handed over as the completion path would read it.)
    await (Reflect.get(pipeline, 'buildMasters') as (p: string, r: string, t: unknown) => Promise<void>).call(pipeline, 'project', target['run'] as string, { ...target, index: null, subject: null, chainOf: null })
    const docs = store.listDeliverables(campaignId).map((d) => store.getDocument(d.documentId).doc as CampaignComposition)
    const motion = docs.find((d) => d.output.kind === 'video')!
    const still = docs.find((d) => d.output.kind === 'static')!
    const videoAssets = new Set(motion.layers.flatMap((l) => (l.kind === 'video' ? [l.media.assetId] : [])))
    expect([...videoAssets].every((id) => id === 'clip1' || id === 'clip2')).toBe(true)
    expect(motion.layers.filter((l) => l.id.startsWith('montage-cut')).length).toBeGreaterThan(1)
    for (const doc of [motion, still]) {
      expect(doc.layers.some((l) => l.kind === 'dust')).toBe(false)
      expect(doc.layers.some((l) => l.role === 'triangle')).toBe(false)
      const logo = doc.layers.find((l) => l.role === 'logo')
      expect(logo?.kind === 'image' && logo.media.assetId).toBe('logo')
      const character = doc.layers.find((l) => l.role === 'character')
      expect(character).toMatchObject({ slot: 'character-bottom-left', visible: true })
    }
    const character = motion.layers.find((l) => l.role === 'character')!
    expect(character.tracks.map((t) => t.property).sort()).toEqual(['dy', 'opacity', 'scale'])
    const bg = still.layers.find((l) => l.role === 'background')
    expect(bg?.kind === 'image' && bg.media.assetId).toMatch(/^frame-/)
  })

  it('generates backgrounds in the user style (reference images on the edit endpoint) when the plan says generate', async () => {
    setBrief({ brand: 'Harbor Haulers', wantsVideo: false, artDirection: 'Keep our pixel-art style.' })
    const c = concept({ mediaPlan: [{ role: 'background', description: 'harbour', prompt: 'A pixel-art harbour at dusk', source: 'generate' }], overlays: [] })
    await pipeline.startMasterRun('project', c)
    const bg = submits.filter((s) => s.purpose.startsWith('bg:'))
    expect(bg).toHaveLength(1)
    expect(bg[0]!.endpointId).toBe(ENDPOINTS.imageEdit)
    expect(bg[0]!.uploads).toEqual([{ payloadPath: 'image_urls[]', revisionId: 'popper-r1' }])
    expect(String(bg[0]!.providerInput['prompt'])).toContain('Keep our pixel-art style.')
    expect(String(bg[0]!.providerInput['prompt'])).toContain('visual style of the reference images')
  })

  it('assembles immediately when everything comes from the user (no provider job)', async () => {
    supply('bgimg', 'background', 'Harbour', 'image', 2048, 2048)
    setBrief({ brand: 'Harbor Haulers', wantsVideo: false, artDirection: '' })
    const c = concept({ mediaPlan: [{ role: 'background', description: 'their art', source: 'supplied', assets: ['Harbour'] }], voScript: '', overlays: [] })
    await pipeline.startMasterRun('project', c)
    expect(submits).toHaveLength(0)
    const still = store.listDeliverables(campaignId).map((d) => store.getDocument(d.documentId).doc as CampaignComposition)[0]!
    const bg = still.layers.find((l) => l.role === 'background')
    expect(bg?.kind === 'image' && bg.media.assetId).toBe('bgimg')
  })

  it('lets the user correct an asset role, keeping an append-only history', () => {
    const service = Object.create(CampaignService.prototype) as CampaignService
    Reflect.set(service, 'deps', { media: { listAssets: () => media }, logger: { info: vi.fn() } })
    Reflect.set(service, 'context', () => ({ db, store, campaign: store.getCampaign('project'), assets, projectPath: root }))
    Reflect.set(service, 'pipeline', pipeline)
    Reflect.set(service, 'changed', vi.fn())
    Reflect.set(service, 'busy', new Map())
    Reflect.set(service, 'brandFonts', () => [])
    const state = service.setAssetRole('project', 'popper', 'reference')
    expect(state.assets.find((a) => a.assetId === 'popper')?.role).toBe('reference')
    service.setAssetRole('project', 'popper', 'character')
    const row = assets.get('popper')!
    expect(row.role).toBe('character')
    expect((row.meta['roleHistory'] as Array<{ from: string; to: string }>).map((h) => `${h.from}>${h.to}`)).toEqual(['character>reference', 'reference>character'])
    addMedia('gen', 'image', 10, 10)
    assets.upsert({ assetId: 'gen', campaignId, role: 'background', slot: 'square', name: 'background 1:1', source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null })
    expect(() => service.setAssetRole('project', 'gen', 'logo')).toThrow(/keeps its role/)
  })
})
