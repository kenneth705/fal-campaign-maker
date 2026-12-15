import { randomUUID } from 'node:crypto'
import { copyFile } from 'node:fs/promises'
import { SceneQualityService } from '@main/services/scene-quality'
import { CropUpscaleService } from '@main/services/crop-upscale'
import { ProductionOperationsService } from '@main/services/production-operations'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import type { FalQueueAdapter } from '@main/generation/adapter'
import type { CompletionEvent } from '@main/generation/queue'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { ingestFile } from '@main/media/ingest'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import { EntityService } from '@main/services/entities'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { StoryboardService } from '@main/services/storyboard'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { LlmSceneCard } from '@shared/domain/scene-card'
import type { LlmBreakdown } from '@shared/domain/storyboard'

class JsonAdapter implements FalQueueAdapter {
  readonly submissions: Array<Record<string, unknown>> = []
  private index = 0
  constructor(private readonly outputs: string[]) {}
  async uploadFile(): Promise<string> {
    throw new Error('not used')
  }
  async submit(_endpoint: string, input: Record<string, unknown>) {
    this.submissions.push(input)
    return { requestId: `request-${this.submissions.length}` }
  }
  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }
  async result(): Promise<unknown> {
    return {
      data: {
        output: this.outputs[this.index++],
        usage: { prompt_tokens: 10, completion_tokens: 50 }
      }
    }
  }
  async cancel(): Promise<void> {}
  async download(): Promise<void> {
    throw new Error('not used')
  }
}

async function until<T>(read: () => T, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const value = read()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for scene-card state')
}

const plan: LlmSceneCard = {
  floorPlan: 'Table centered; door frame-left.',
  lineOfAction: 'Home side is south of the table.',
  fixedNotes: 'Wardrobe and practical light remain fixed.',
  stateAxisLabel: 'calm → alarmed',
  setups: [
    {
      code: 'S1',
      name: 'Wide master',
      kind: 'master',
      framing: 'wide two-shot',
      eyeline: 'inward',
      stillPrompt: 'Wide room geometry with both characters in place.'
    },
    {
      code: 'S2',
      name: 'Mara single',
      kind: 'crop',
      framing: 'medium close-up',
      eyeline: 'camera-right',
      cropRect: { x: 0, y: 0, width: 0.5, height: 1 },
      stillPrompt: 'Crop Mara from the approved master.'
    }
  ],
  ledger: [
    {
      clipIndex: 1,
      setupCode: 'S1',
      blocking: { Mara: 'seated' },
      stateAxis: 'calm',
      deltaPrompt: 'Mara looks up.'
    },
    {
      clipIndex: 2,
      setupCode: 'S2',
      blocking: { Mara: 'seated' },
      stateAxis: 'alarmed',
      deltaPrompt: 'Her eyes widen.'
    }
  ]
}

const revisionBoard: LlmBreakdown = {
  acts: [
    {
      title: 'Act',
      summary: '',
      scenes: [
        {
          title: 'Room',
          description: 'A fixed room.',
          clips: [
            {
              title: 'Beat one',
              videoPrompt: 'Original prompt one.',
              imagePrompt: 'Image one.',
              imageRole: 'reference',
              durationSeconds: 6
            },
            {
              title: 'Beat two',
              videoPrompt: 'Original prompt two.',
              imagePrompt: 'Image two.',
              imageRole: 'reference',
              durationSeconds: 6
            },
            {
              title: 'Transition: bridge',
              videoPrompt: 'Bridge.',
              imagePrompt: '',
              imageRole: 'first-frame',
              durationSeconds: 2
            }
          ]
        }
      ]
    }
  ]
}

let fixtureRoot: string
let imageFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-scene-card-fixture-'))
  imageFixture = join(fixtureRoot, 'master.png')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=200x100',
    '-frames:v',
    '1',
    '-threads',
    '1',
    imageFixture
  ])
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

describe('scene-card coverage backend', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projectPath: string
  let projectId: string
  let logger: Logger
  let settings: SettingsRepository
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let catalog: CatalogService
  let sceneId: string
  let clipIds: string[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-scene-cards-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'scene-cards-test' })
    settings = new SettingsRepository(globalDb)
    const authorizer = new PathAuthorizer()
    authorizer.addRoot(workspace.root)
    authorizer.addRoot(fixtureRoot)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer: authorizer
    })
    projectId = projects.create('Scene cards').id
    projectPath = projects.getPath(projectId)
    projects.open(projectId)
    session = new ProjectSessionService({ projects, logger })
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer: authorizer, logger })
    entities = new EntityService({ session, media, logger })
    const credentials = new SecureCredentialService({
      settings,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value),
        decryptString: (value) => value.toString()
      },
      logger,
      env: {}
    })
    catalog = new CatalogService({ db: globalDb, settings, logger, credentials })
    seedDraft()
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  function seedDraft(): void {
    const now = new Date().toISOString()
    const draftId = randomUUID()
    const actId = randomUUID()
    sceneId = randomUUID()
    clipIds = [randomUUID(), randomUUID(), randomUUID()]
    projectDb
      .prepare(
        `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at) VALUES (?, ?, 'ready', 'Story', 'test/model', ?, ?)`
      )
      .run(draftId, projectId, now, now)
    projectDb
      .prepare(
        `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key) VALUES (?, ?, 'Act', '', 'U')`
      )
      .run(actId, draftId)
    projectDb
      .prepare(
        `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key) VALUES (?, ?, 'Room', 'A fixed room.', 'U')`
      )
      .run(sceneId, actId)
    const clips = [
      ['Beat one', 'Original prompt one.', 'Image one.', 'U'],
      ['Beat two', 'Original prompt two.', 'Image two.', 'j'],
      ['Transition: bridge', 'Bridge.', '', 'r']
    ]
    for (const [index, values] of clips.entries()) {
      projectDb
        .prepare(
          `INSERT INTO storyboard_clips (id, scene_id, order_key, title, video_prompt, image_prompt, image_role, duration_seconds, entity_tags, edited, image_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'reference', 6, '[]', 0, 'none', ?, ?)`
        )
        .run(clipIds[index], sceneId, values[3], values[0], values[1], values[2], now, now)
    }
  }

  function serviceWith(
    outputs: unknown[],
    adapterOut?: { current?: JsonAdapter },
    generationSubmit?: ReturnType<typeof vi.fn>
  ): StoryboardService {
    const adapter = new JsonAdapter(
      outputs.map((output) => (typeof output === 'string' ? output : JSON.stringify(output)))
    )
    if (adapterOut) adapterOut.current = adapter
    return new StoryboardService({
      session,
      entities,
      catalog,
      media,
      generation: { submit: generationSubmit ?? vi.fn() } as never,
      imageJudge: { judgeImage: vi.fn().mockResolvedValue({ verdict: 'pass', score: 9 }) } as never,
      adapter,
      settings,
      logger,
      emit: () => undefined
    })
  }

  async function planned(service: StoryboardService) {
    service.planSceneCoverage(projectId, sceneId)
    return until(
      () => service.getSceneCard(projectId, sceneId),
      (card) => card?.status === 'draft'
    )
  }

  async function ingestMaster() {
    return ingestFile(
      {},
      { projectId, projectDb, projectPath, sourcePath: imageFixture, origin: 'imported' }
    )
  }

  it('plans a bijective, one-master card and excludes transition clips', async () => {
    const out: { current?: JsonAdapter } = {}
    const service = serviceWith([plan], out)
    const card = await planned(service)
    expect(card!.setups.filter((setup) => setup.kind === 'master')).toHaveLength(1)
    expect(new Set(card!.ledger.map((row) => row.clipId))).toEqual(new Set(clipIds.slice(0, 2)))
    expect(String(out.current!.submissions[0]?.['prompt'])).not.toContain('Transition: bridge')
  })

  it('retries invalid coverage once, then fails without partial setup or ledger rows', async () => {
    const invalid = { ...plan, setups: plan.setups.map((setup) => ({ ...setup, kind: 'crop' })) }
    const out: { current?: JsonAdapter } = {}
    const service = serviceWith([invalid, invalid], out)
    service.planSceneCoverage(projectId, sceneId)
    const card = await until(
      () => service.getSceneCard(projectId, sceneId),
      (value) => value?.status === 'failed'
    )
    expect(card!.error).toContain('exactly one master')
    expect(out.current!.submissions).toHaveLength(2)
    expect(
      projectDb.prepare('SELECT COUNT(*) AS n FROM scene_setups').get<{ n: number }>()!.n
    ).toBe(0)
    expect(
      projectDb.prepare('SELECT COUNT(*) AS n FROM scene_ledger_rows').get<{ n: number }>()!.n
    ).toBe(0)
  })

  it('samples real video frames and preserves their source/time provenance with durable scene evidence', async () => {
    const movie = join(fixtureRoot, 'quality.mp4')
    await runFfmpeg([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=160x90:rate=10',
      '-t',
      '1',
      '-pix_fmt',
      'yuv420p',
      '-threads',
      '1',
      movie
    ])
    const imported = await ingestFile(
      {},
      { projectId, projectDb, projectPath, sourcePath: movie, origin: 'imported' }
    )
    const storyboard = serviceWith([plan])
    const draft = storyboard.getDraft(projectId)!
    const clip = draft.acts[0]!.scenes[0]!.clips[0]!
    clip.appliedSlotId = 'test-slot'
    draft.acts[0]!.scenes[0]!.clips = [clip]
    const operations = new ProductionOperationsService(session)
    const quality = new SceneQualityService({
      session: {
        getSnapshot: () => ({
          clipSlots: [{ id: 'test-slot', activeAssetRevisionId: imported.revision.id }]
        }),
        getOpenProjectContext: () => ({ projectPath })
      },
      storyboard: { getDraft: () => draft },
      entities,
      media,
      operations,
      imageJudge: {
        judgeImage: async (_projectId: string, input: { candidateRevisionId: string }) => ({
          candidateRevisionId: input.candidateRevisionId,
          status: 'judged'
        })
      }
    } as never)
    const result = await quality.sweep(projectId, [sceneId])
    expect(result.evidence).toHaveLength(3)
    for (const sample of result.evidence) {
      const revision = projectDb
        .prepare('SELECT provenance,width,height FROM asset_revisions WHERE id=?')
        .get<{ provenance: string; width: number; height: number }>(
          sample.judgement.candidateRevisionId
        )!
      expect(JSON.parse(revision.provenance)).toMatchObject({
        kind: 'scene-quality-frame',
        sourceRevisionId: imported.revision.id,
        sampleSeconds: sample.sampleSeconds,
        sceneId,
        clipId: clip.id
      })
      expect([revision.width, revision.height]).toEqual([160, 90])
    }
    expect(operations.list(projectId)[0]).toMatchObject({
      status: 'completed',
      result: { advisory: true, evidence: result.evidence }
    })
  })

  it('persists floorplan geometry, marks stills stale and carries the saved plan into planning and generation prompts', async () => {
    const out: { current?: JsonAdapter } = {}
    const submit = vi.fn<(input: unknown) => { id: string }>(() => ({ id: randomUUID() }))
    const service = serviceWith([plan, plan], out, submit)
    const card = (await planned(service))!
    const layout = {
      version: 1 as const,
      items: [
        {
          id: randomUUID(),
          kind: 'camera' as const,
          label: 'camera west',
          x: 0.1,
          y: 0.5,
          x2: 0.1,
          y2: 0.5,
          angle: 90
        }
      ]
    }
    service.sceneCardCommand(projectId, {
      type: 'card.update',
      sceneId,
      patch: { floorPlanLayout: layout }
    })
    expect(service.getSceneCard(projectId, sceneId)?.floorPlanLayout).toEqual(layout)
    expect(service.getSceneCard(projectId, sceneId)?.setups.every((setup) => setup.stale)).toBe(
      true
    )
    service.refreshSceneCoverage(projectId, sceneId, 'Keep the camera geometry')
    await until(
      () => service.getSceneCard(projectId, sceneId),
      (value) => value?.status === 'draft'
    )
    expect(String(out.current!.submissions.at(-1)?.['prompt'])).toContain('camera west')
    expect(String(out.current!.submissions.at(-1)?.['prompt'])).toContain('facing 90 degrees')
    expect(service.getSceneCard(projectId, sceneId)?.floorPlanLayout).toEqual(layout)
    catalog.seedFromFixtures(join(process.cwd(), 'resources/catalog-seed'))
    const family = catalog
      .listFamilies()
      .find((item) => item.mediaType === 'image' && item.enabled)!
    projectDb
      .prepare('UPDATE storyboard_drafts SET image_family_id=? WHERE project_id=?')
      .run(family.id, projectId)
    service.sceneCardCommand(projectId, {
      type: 'card.update',
      sceneId,
      patch: { status: 'approved' }
    })
    const master = service
      .getSceneCard(projectId, sceneId)!
      .setups.find((item) => item.kind === 'master')!
    service.generateSetupStill(projectId, master.id)
    const input = submit.mock.calls[0]![0] as { provenance: { effectivePrompt: string } }
    expect(input.provenance.effectivePrompt).toContain('camera west')
    expect(input.provenance.effectivePrompt).toContain('(0.10,0.50) facing 90 degrees')
    expect(input.provenance.effectivePrompt).toContain(plan.lineOfAction)
    expect(input.provenance.effectivePrompt).toContain(plan.fixedNotes)
    expect(card.id).toBe(service.getSceneCard(projectId, sceneId)!.id)
  })

  it('enforces the card approval transition and master-first still gate', async () => {
    const service = serviceWith([plan])
    const card = (await planned(service))!
    expect(() =>
      service.sceneCardCommand(projectId, {
        type: 'card.update',
        sceneId,
        patch: { status: 'approved' }
      })
    ).not.toThrow()
    expect(() =>
      service.sceneCardCommand(projectId, {
        type: 'card.update',
        sceneId,
        patch: { status: 'approved' }
      })
    ).toThrowError(/Only a draft/)
    const crop = card.setups.find((setup) => setup.kind === 'crop')!
    expect(() => service.generateSetupStill(projectId, crop.id)).toThrowError(
      /Crop setups are derived|Approve the master/
    )
  })

  it('lands setup completion once with CAS replay protection', async () => {
    const service = serviceWith([plan])
    const card = (await planned(service))!
    const master = card.setups.find((setup) => setup.kind === 'master')!
    const mediaResult = await ingestMaster()
    const jobId = randomUUID()
    projectDb
      .prepare(`UPDATE scene_setups SET still_job_id = ?, still_status = 'queued' WHERE id = ?`)
      .run(jobId, master.id)
    const event: CompletionEvent = {
      projectId,
      ownerType: 'scene-setup',
      ownerId: master.id,
      jobId,
      batchId: null,
      state: 'succeeded',
      capability: 'image',
      familyId: randomUUID(),
      provenance: { referenceRevisionIds: [], normalizedSettings: { judgeBrief: 'wide master' } },
      providerOutputMetadata: {},
      resultAssetId: mediaResult.asset.id
    }
    await service.onSceneSetupStillCompletion(event)
    await service.onSceneSetupStillCompletion(event)
    const landed = service
      .getSceneCard(projectId, sceneId)!
      .setups.find((setup) => setup.id === master.id)!
    expect(landed.stillStatus).toBe('ready')
    expect(landed.attempts).toHaveLength(1)
  })

  it('refuses a crop before master approval, then ingests a setup-crop revision', async () => {
    const service = serviceWith([plan])
    const card = (await planned(service))!
    const master = card.setups.find((setup) => setup.kind === 'master')!
    const crop = card.setups.find((setup) => setup.kind === 'crop')!
    await expect(
      service.cropSetupStill(projectId, crop.id, { x: 0, y: 0, width: 0.5, height: 1 })
    ).rejects.toThrow(/Approve the master/)
    const imported = await ingestMaster()
    projectDb
      .prepare(
        `INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, created_at) VALUES (?, ?, ?, ?)`
      )
      .run(randomUUID(), master.id, imported.revision.id, new Date().toISOString())
    service.approveSetupStill(projectId, master.id, imported.revision.id)
    const result = await service.cropSetupStill(projectId, crop.id, {
      x: 0,
      y: 0,
      width: 0.5,
      height: 1
    })
    const revision = projectDb
      .prepare('SELECT provenance, width, height FROM asset_revisions WHERE id = ?')
      .get<{ provenance: string; width: number; height: number }>(result.stillAssetRevisionId!)!
    expect(JSON.parse(revision.provenance)).toMatchObject({
      kind: 'setup-crop',
      sourceRevisionId: imported.revision.id
    })
    expect(revision.width / revision.height).toBeCloseTo(1, 1)
  })

  it('upscales an explicit crop attempt, retains approval, records accepted request and recovers interruption', async () => {
    const storyboard = serviceWith([plan])
    const card = (await planned(storyboard))!
    const crop = card.setups.find((setup) => setup.kind === 'crop')!
    const source = await ingestMaster()
    projectDb
      .prepare(
        'INSERT INTO scene_setup_attempts (id,setup_id,asset_revision_id,created_at) VALUES (?,?,?,?)'
      )
      .run(randomUUID(), crop.id, source.revision.id, new Date().toISOString())
    projectDb
      .prepare(
        "UPDATE scene_setups SET still_asset_revision_id=?,approved_revision_id=?,still_status='approved' WHERE id=?"
      )
      .run(source.revision.id, source.revision.id, crop.id)
    const operations = new ProductionOperationsService(session)
    const adapter: FalQueueAdapter = {
      uploadFile: vi.fn(async () => 'https://example.test/source.png'),
      submit: vi.fn(async () => ({ requestId: 'accepted-esrgan' })),
      status: vi.fn(async () => {
        expect(operations.list(projectId)[0]?.result).toMatchObject({
          requestId: 'accepted-esrgan'
        })
        return { phase: 'completed' as const }
      }),
      result: vi.fn(async () => ({ image: { url: 'https://example.test/upscale.png' } })),
      cancel: vi.fn(async () => {}),
      download: vi.fn(async (_url, path) => copyFile(imageFixture, path))
    }
    const service = new CropUpscaleService({
      session,
      media,
      operations,
      storyboard,
      adapter,
      logger
    })
    const { setup } = await service.upscale(projectId, {
      setupId: crop.id,
      sourceRevisionId: source.revision.id,
      scale: 2
    })
    expect(setup.approvedRevisionId).toBe(source.revision.id)
    expect(setup.stillAssetRevisionId).not.toBe(source.revision.id)
    expect(setup.attempts).toHaveLength(2)
    expect(setup.stillStatus).toBe('ready')
    expect(adapter.submit).toHaveBeenCalledWith(
      'fal-ai/esrgan',
      expect.objectContaining({ model: 'RealESRGAN_x2plus', scale: 2, face: false })
    )
    expect(operations.list(projectId)[0]).toMatchObject({
      status: 'ready',
      result: { revisionId: setup.stillAssetRevisionId, approved: false }
    })
    const provenance = projectDb
      .prepare('SELECT provenance FROM asset_revisions WHERE id=?')
      .get<{ provenance: string }>(setup.stillAssetRevisionId!)!
    expect(JSON.parse(provenance.provenance)).toMatchObject({
      sourceRevisionId: source.revision.id,
      requestId: 'accepted-esrgan'
    })
    operations.start(projectId, { kind: 'crop-upscale', targetId: crop.id, input: {} })
    projectDb.prepare("UPDATE scene_setups SET still_status='generating' WHERE id=?").run(crop.id)
    operations.recover(projectId)
    service.recover(projectId)
    expect(
      storyboard.getSceneCard(projectId, sceneId)!.setups.find((item) => item.id === crop.id)
    ).toMatchObject({ stillStatus: 'failed', approvedRevisionId: source.revision.id })
    await expect(
      service.upscale(projectId, { setupId: crop.id, sourceRevisionId: 'wrong', scale: 4 })
    ).rejects.toThrow(/saved attempt/)
    vi.mocked(adapter.submit).mockRejectedValueOnce(new Error('budget is not active'))
    await expect(
      service.upscale(projectId, {
        setupId: crop.id,
        sourceRevisionId: source.revision.id,
        scale: 4
      })
    ).rejects.toThrow('budget is not active')
    expect(operations.list(projectId)[0]).toMatchObject({
      status: 'failed',
      error: 'budget is not active'
    })
  })

  it('marks only already-approved siblings stale when a master is re-approved', async () => {
    const service = serviceWith([plan])
    let card = (await planned(service))!
    const master = card.setups.find((setup) => setup.kind === 'master')!
    const crop = card.setups.find((setup) => setup.kind === 'crop')!
    service.sceneCardCommand(projectId, {
      type: 'setup.add',
      sceneId,
      setup: {
        code: 'S3',
        name: 'Reverse',
        kind: 'generated',
        framing: 'reverse',
        eyeline: 'left',
        stillPrompt: 'Reverse angle.'
      }
    })
    const imported = await ingestMaster()
    for (const setupId of [master.id, crop.id])
      projectDb
        .prepare(
          `INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, created_at) VALUES (?, ?, ?, ?)`
        )
        .run(randomUUID(), setupId, imported.revision.id, new Date().toISOString())
    service.approveSetupStill(projectId, crop.id, imported.revision.id)
    service.approveSetupStill(projectId, master.id, imported.revision.id)
    card = service.getSceneCard(projectId, sceneId)!
    expect(card.setups.find((setup) => setup.id === crop.id)!.stale).toBe(true)
    expect(card.setups.find((setup) => setup.code === 'S3')!.stale).toBe(false)
  })

  it('stamps coverage and restores original prompts, images, roles and confirmations on removal', async () => {
    const service = serviceWith([plan])
    service.apply(projectId, service.getDraft(projectId)!.id)
    const card = (await planned(service))!
    const master = card.setups.find((setup) => setup.kind === 'master')!
    const imported = await ingestMaster()
    projectDb
      .prepare(
        `INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, created_at) VALUES (?, ?, ?, ?)`
      )
      .run(randomUUID(), master.id, imported.revision.id, new Date().toISOString())
    service.approveSetupStill(projectId, master.id, imported.revision.id)
    for (const row of card.ledger)
      service.sceneCardCommand(projectId, {
        type: 'ledger.update',
        ledgerRowId: row.id,
        patch: { setupId: master.id, deltaPrompt: `delta ${row.clipId}` }
      })
    expect(service.stampSceneCoverage(projectId, sceneId)).toEqual({ stamped: 2 })
    const clips = projectDb
      .prepare(
        `SELECT id, video_prompt, image_asset_revision_id, confirmed_image_revision_id, applied_slot_id FROM storyboard_clips WHERE id IN (?, ?) ORDER BY order_key`
      )
      .all<{
        id: string
        video_prompt: string
        image_asset_revision_id: string
        confirmed_image_revision_id: string
        applied_slot_id: string
      }>(...clipIds.slice(0, 2))
    expect(new Set(clips.map((clip) => clip.image_asset_revision_id))).toEqual(
      new Set([imported.revision.id])
    )
    expect(clips.every((clip) => clip.confirmed_image_revision_id === imported.revision.id)).toBe(
      true
    )
    for (const clip of clips)
      expect(
        projectDb
          .prepare(
            `SELECT 1 FROM reference_bindings WHERE owner_type = 'clip' AND owner_id = ? AND role = 'first-frame' AND asset_revision_id = ?`
          )
          .get(clip.applied_slot_id, imported.revision.id)
      ).toBeTruthy()
    service.removeSceneCoverage(projectId, sceneId, true)
    const restored = projectDb
      .prepare(`SELECT video_prompt FROM storyboard_clips WHERE id IN (?, ?) ORDER BY order_key`)
      .all<{ video_prompt: string }>(...clipIds.slice(0, 2))
      .map((row) => row.video_prompt)
    expect(restored).toEqual(['Original prompt one.', 'Original prompt two.'])
    const images = projectDb
      .prepare(
        'SELECT image_asset_revision_id, image_role, confirmed_image_revision_id FROM storyboard_clips WHERE id IN (?, ?)'
      )
      .all(...clipIds.slice(0, 2))
    expect(images).toEqual(
      Array.from({ length: 2 }, () => ({
        image_asset_revision_id: null,
        image_role: 'reference',
        confirmed_image_revision_id: null
      }))
    )
  })

  it('preserves post-stamp manual changes while restoring untouched fields', async () => {
    const service = serviceWith([plan])
    const card = (await planned(service))!
    const master = card.setups.find((setup) => setup.kind === 'master')!
    const imported = await ingestMaster()
    projectDb
      .prepare(
        'INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(randomUUID(), master.id, imported.revision.id, new Date().toISOString())
    service.approveSetupStill(projectId, master.id, imported.revision.id)
    for (const row of card.ledger)
      service.sceneCardCommand(projectId, {
        type: 'ledger.update',
        ledgerRowId: row.id,
        patch: { setupId: master.id }
      })
    service.stampSceneCoverage(projectId, sceneId)
    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId: clipIds[0]!,
      patch: {
        videoPromptDocument: {
          version: 1,
          nodes: [{ type: 'text', text: 'Manual edit after stamp' }]
        }
      }
    })
    const result = service.removeSceneCoverage(projectId, sceneId, true)
    expect(result.warnings).toEqual([])
    const clip = service.getDraft(projectId)!.acts[0]!.scenes[0]!.clips[0]!
    expect(clip.videoPrompt).toBe('Manual edit after stamp')
    expect(clip.imageAssetRevisionId).toBeNull()
    expect(clip.imageRole).toBe('reference')
  })

  it('preserves legacy stamped images and reports unavailable originals', async () => {
    const service = serviceWith([plan])
    const card = (await planned(service))!
    const master = card.setups.find((setup) => setup.kind === 'master')!
    const imported = await ingestMaster()
    projectDb
      .prepare(
        'INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(randomUUID(), master.id, imported.revision.id, new Date().toISOString())
    service.approveSetupStill(projectId, master.id, imported.revision.id)
    service.stampSceneCoverage(projectId, sceneId)
    projectDb
      .prepare(
        'UPDATE scene_ledger_rows SET original_clip_json = NULL, stamped_clip_json = NULL WHERE card_id = ?'
      )
      .run(card.id)
    expect(service.removeSceneCoverage(projectId, sceneId, true).warnings).toHaveLength(1)
    expect(service.getDraft(projectId)!.acts[0]!.scenes[0]!.clips[0]!.imageAssetRevisionId).toBe(
      imported.revision.id
    )
  })

  it('reconcile remap moves the card and ledger to the new revision draft scene and clips', async () => {
    const service = serviceWith([plan, revisionBoard])
    const originalDraft = service.getDraft(projectId)!
    service.apply(projectId, originalDraft.id)
    const card = (await planned(service))!
    service.sceneCardCommand(projectId, {
      type: 'card.update',
      sceneId,
      patch: { status: 'approved' }
    })
    const imported = await ingestMaster()
    const master = card.setups.find((setup) => setup.kind === 'master')!
    projectDb
      .prepare(
        `INSERT INTO scene_setup_attempts (id, setup_id, asset_revision_id, created_at) VALUES (?, ?, ?, ?)`
      )
      .run(randomUUID(), master.id, imported.revision.id, new Date().toISOString())
    service.approveSetupStill(projectId, master.id, imported.revision.id)
    for (const row of card.ledger)
      service.sceneCardCommand(projectId, {
        type: 'ledger.update',
        ledgerRowId: row.id,
        patch: { setupId: master.id }
      })
    service.stampSceneCoverage(projectId, sceneId)
    const { draftId } = service.revise(projectId, originalDraft.id, 'Keep the scene unchanged.')
    const revision = await until(
      () => service.getDraft(projectId),
      (draft) => draft?.id === draftId && draft.status === 'ready'
    )
    const newScene = revision!.acts[0]!.scenes[0]!
    service.apply(projectId, draftId)
    const remapped = service.getSceneCard(projectId, newScene.id)
    expect(remapped?.id).toBe(card.id)
    expect(new Set(remapped!.ledger.map((row) => row.clipId))).toEqual(
      new Set(newScene.clips.slice(0, 2).map((clip) => clip.id))
    )
    expect(remapped!.ledger.some((row) => clipIds.includes(row.clipId))).toBe(false)
  })
})
