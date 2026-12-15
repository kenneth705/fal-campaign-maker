import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { createFakeAdapter, type FakeFalQueueAdapter } from '@main/generation/adapter'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { CharacterSheetService } from '@main/services/character-sheet'
import { EntityService } from '@main/services/entities'
import { IdentityQcService } from '@main/services/identity-qc'
import { ImageJudgeService } from '@main/services/image-judge'
import { JudgedGenerationRunner } from '@main/services/judged-generation-runner'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProductionOperationsService } from '@main/services/production-operations'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { CharacterSheetEvent } from '@shared/domain/character-sheet'
import type { JudgeRubricKind } from '@shared/domain/image-judgement'
import { AppError } from '@shared/ipc/envelope'

const PASS_VERDICT = JSON.stringify({
  pass: true,
  score: 8,
  issues: [],
  fix_instructions: ''
})

const repoRoot = resolve(import.meta.dirname, '../..')
const faceA = resolve(repoRoot, 'tests/fixtures/identity/face-a.jpg')
const EXTRACTED_IDENTITY =
  'feminine-presenting woman, late 30s, lean build, warm brown skin, black hair, close-cropped tight curls, oval face, four-centimetre scar on the left jaw below the ear'
const EXTRACTED_WARDROBE =
  'weathered navy wool coat, pressed grey cotton trousers, scuffed brown leather boots, worn condition'

describe('CharacterSheetService', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projectId: string
  let logger: Logger
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let adapter: FakeFalQueueAdapter
  let service: CharacterSheetService
  let ideogramInputs: Array<Record<string, unknown>>
  let echoedSeeds: number[]
  let judgeBriefs: string[]
  let rubricKinds: JudgeRubricKind[]
  let events: CharacterSheetEvent[]

  beforeEach(async () => {
    configureFfmpeg({ isPackaged: false, resourcesPath: '' })
    root = await mkdtemp(join(tmpdir(), 'falmm-character-sheet-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'character-sheet-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    pathAuthorizer.addRoot(resolve(repoRoot, 'tests/fixtures/identity'))
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Character sheets').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    entities = new EntityService({ session, media, logger })

    ideogramInputs = []
    echoedSeeds = []
    const seedByRequest = new Map<string, number>()
    adapter = createFakeAdapter({
      fixtureFor: () => faceA,
      pollsToComplete: 1,
      visionOutputFor: () => PASS_VERDICT
    })
    const submit = adapter.submit.bind(adapter)
    adapter.submit = async (endpointId, input) => {
      const submitted = await submit(
        endpointId,
        endpointId === 'fal-ai/nano-banana-pro' ? { ...input, media_kind: 'image' } : input
      )
      if (endpointId === 'fal-ai/ideogram/character') {
        ideogramInputs.push(input)
        seedByRequest.set(submitted.requestId, input['seed'] as number)
      }
      return submitted
    }
    const getResult = adapter.result.bind(adapter)
    adapter.result = async (endpointId, requestId) => {
      const result = await getResult(endpointId, requestId)
      if (endpointId !== 'fal-ai/ideogram/character') return result
      const seed = seedByRequest.get(requestId)
      if (seed === undefined) throw new Error(`Missing submitted seed for ${requestId}`)
      echoedSeeds.push(seed)
      return { ...(result as Record<string, unknown>), seed }
    }

    const imageJudge = new ImageJudgeService({
      session,
      media,
      adapter,
      logger,
      emit: () => undefined
    })
    rubricKinds = []
    judgeBriefs = []
    const judgeImage = imageJudge.judgeImage.bind(imageJudge)
    imageJudge.judgeImage = async (judgeProjectId, input) => {
      rubricKinds.push(input.rubricKind)
      judgeBriefs.push(input.brief)
      return judgeImage(judgeProjectId, input)
    }
    const identityQc = new IdentityQcService({
      session,
      media,
      logger,
      emit: () => undefined,
      modelsDir: resolve(repoRoot, 'resources/models/identity')
    })
    events = []
    service = new CharacterSheetService({
      session,
      entities,
      media,
      adapter,
      operations: new ProductionOperationsService(session),
      imageJudge,
      judgedRunner: new JudgedGenerationRunner({ judge: imageJudge, logger }),
      identityQc,
      llm: {
        submitJsonWithRetry: async () => ({
          data: { identity: EXTRACTED_IDENTITY, wardrobe: EXTRACTED_WARDROBE }
        })
      },
      logger,
      emit: (event) => events.push(event)
    })
  })

  afterEach(async () => {
    session.close()
    globalDb.close()
    await rm(root, { recursive: true, force: true })
  })

  it('persists accepted generation identity before polling and raw output before a failed download', async () => {
    const character = entities.create(
      projectId,
      'character',
      'Durable pilot',
      'A harbor pilot in a navy coat.'
    )
    await entities.uploadViewImage(projectId, character.views[0]!.id, faceA)
    const operations = new ProductionOperationsService(session)
    const status = adapter.status.bind(adapter)
    let acceptedId: string | undefined
    adapter.status = async (endpointId, requestId) => {
      if (endpointId === 'fal-ai/ideogram/character') {
        acceptedId = requestId
        const operation = operations
          .list(projectId)
          .find((entry) => entry.kind === 'character-sheet')!
        expect(operation.jobIds).toContain(requestId)
        expect(operation.result['providerRequests']).toEqual([
          expect.objectContaining({
            phase: 'image-generation',
            endpointId,
            requestId,
            attemptIndex: 0,
            providerInput: expect.objectContaining({
              rendering_speed: 'QUALITY',
              seed: expect.any(Number)
            })
          })
        ])
      }
      return status(endpointId, requestId)
    }
    vi.spyOn(adapter, 'download').mockImplementation(async () => {
      const operation = operations
        .list(projectId)
        .find((entry) => entry.kind === 'character-sheet')!
      expect(operation.result['providerRequests']).toEqual([
        expect.objectContaining({
          requestId: acceptedId,
          rawOutput: expect.objectContaining({ images: [{ url: expect.any(String) }] }),
          completedAt: expect.any(String)
        })
      ])
      throw new Error('Disk download failed')
    })
    await expect(service.buildSheet(projectId, { entityId: character.entity.id })).rejects.toThrow(
      'Disk download failed'
    )
    const operation = operations.list(projectId).find((entry) => entry.kind === 'character-sheet')!
    expect(operation.status).toBe('failed')
    expect(operation.jobIds).toEqual([acceptedId])
    expect(operation.result['providerRequests']).toHaveLength(1)
  })

  it(
    'preserves every accepted attempt and raw result through judging and final completion',
    { timeout: 120_000 },
    async () => {
      const character = entities.create(
        projectId,
        'character',
        'Retry pilot',
        'A harbor pilot in a navy coat.'
      )
      await entities.uploadViewImage(projectId, character.views[0]!.id, faceA)
      const submit = adapter.submit.bind(adapter)
      adapter.submit = (endpointId, input) =>
        submit(
          endpointId,
          endpointId === 'fal-ai/nano-banana-pro/edit' ? { ...input, media_kind: 'image' } : input
        )
      const result = adapter.result.bind(adapter)
      let judgements = 0
      adapter.result = async (endpointId, requestId) =>
        endpointId === 'openrouter/router/vision' && judgements++ === 0
          ? {
              output: JSON.stringify({
                pass: false,
                score: 3,
                issues: ['Fix wardrobe'],
                fix_instructions: 'Preserve the approved coat'
              })
            }
          : result(endpointId, requestId)
      const built = await service.buildSheet(projectId, { entityId: character.entity.id })
      const operation = new ProductionOperationsService(session)
        .list(projectId)
        .find((entry) => entry.kind === 'character-sheet')!
      expect(operation.status).toBe('completed')
      expect(operation.result['revisionId']).toBe(built.revisionId)
      const requests = operation.result['providerRequests'] as Array<{
        requestId: string
        endpointId: string
        attemptIndex: number
        rawOutput: unknown
      }>
      expect(requests.map((request) => request.endpointId)).toEqual([
        'fal-ai/ideogram/character',
        'fal-ai/nano-banana-pro/edit'
      ])
      expect(requests.map((request) => request.attemptIndex)).toEqual([0, 1])
      expect(operation.jobIds).toEqual(requests.map((request) => request.requestId))
      for (const request of requests)
        expect(request.rawOutput).toMatchObject({ images: [{ url: expect.any(String) }] })
    }
  )

  it('builds from description without a portrait and keeps the design pending until explicit approval', async () => {
    const character = entities.create(
      projectId,
      'character',
      'New design',
      'A harbor pilot wearing a navy wool coat.'
    )
    const submit = vi.spyOn(adapter, 'submit')
    const result = await service.buildSheet(projectId, {
      entityId: character.entity.id,
      mode: 'description'
    })
    expect(judgeBriefs[0]).toContain(EXTRACTED_IDENTITY)
    expect(judgeBriefs[0]).toContain(EXTRACTED_WARDROBE)
    expect(result).toMatchObject({
      mode: 'description',
      identityAnchored: false,
      identityCheck: null,
      requiresHumanReview: true,
      endpoint: 'fal-ai/nano-banana-pro'
    })
    const request = submit.mock.calls.find(
      ([endpoint]) => endpoint === 'fal-ai/nano-banana-pro'
    )![1]
    expect(request).toMatchObject({
      resolution: '4K',
      output_format: 'png',
      system_prompt: expect.stringMatching(/^Avoid:/)
    })
    expect(request).not.toHaveProperty('image_urls')
    expect(request).not.toHaveProperty('reference_image_urls')
    expect(
      entities.list(projectId, 'character')[0]!.views.find((view) => view.id === result.viewId)
        ?.activeRevisionId
    ).toBeNull()
    const operation = new ProductionOperationsService(session).list(projectId)[0]!
    expect(operation.input).toMatchObject({
      mode: 'description',
      description: character.entity.description
    })
    expect(operation.result).toMatchObject({
      revisionId: result.revisionId,
      identityAnchored: false
    })
    const saved = projectDb
      .prepare('SELECT provenance FROM asset_revisions WHERE id=?')
      .get<{ provenance: string }>(result.revisionId)!
    expect(JSON.parse(saved.provenance)).toMatchObject({
      mode: 'description',
      identityAnchored: false,
      description: character.entity.description
    })
    await service.reviewSheet(projectId, {
      entityId: character.entity.id,
      revisionId: result.revisionId,
      verdict: 'judge'
    })
    await service.reviewSheet(projectId, {
      entityId: character.entity.id,
      revisionId: result.revisionId,
      verdict: 'approve'
    })
    expect(
      entities.list(projectId, 'character')[0]!.views.find((view) => view.id === result.viewId)
        ?.activeRevisionId
    ).toBe(result.revisionId)
  })

  it(
    'submits the exact Ideogram contract, reuses the sheet view, judges, and checks identity',
    { timeout: 120_000 },
    async () => {
      const character = entities.create(
        projectId,
        'character',
        'Mara',
        'A weathered harbor pilot with close-cropped black hair and a scar on her left jaw, wearing a navy wool coat.'
      )
      const portrait = await entities.uploadViewImage(projectId, character.views[0]!.id, faceA)

      const first = await service.buildSheet(projectId, { entityId: character.entity.id })

      expect(ideogramInputs).toHaveLength(1)
      expect(ideogramInputs[0]).toMatchObject({
        expand_prompt: false,
        rendering_speed: 'QUALITY',
        style: 'REALISTIC',
        image_size: 'landscape_16_9',
        seed: first.seed
      })
      expect(ideogramInputs[0]!['negative_prompt']).toEqual(expect.any(String))
      expect(String(ideogramInputs[0]!['negative_prompt']).length).toBeGreaterThan(0)
      expect(ideogramInputs[0]!['reference_image_urls']).toEqual([expect.any(String)])
      expect(ideogramInputs[0]!['prompt']).toContain(EXTRACTED_IDENTITY)
      expect(ideogramInputs[0]!['prompt']).toContain(EXTRACTED_WARDROBE)
      expect(first.promptFallback).toBe(false)
      const operation = new ProductionOperationsService(session).list(projectId)[0]!
      expect(operation.status).toBe('completed')
      expect(operation.input['portraitRevisionId']).toBe(portrait.revision.id)
      expect(operation.result['revisionId']).toBe(first.revisionId)
      expect(echoedSeeds).toEqual([first.seed])
      expect(rubricKinds).toEqual(['character-turnaround'])
      expect(first.judgementScore).toBe(8)
      expect(first.identityCheck).toEqual({
        facesDetected: 1,
        minCosine: expect.any(Number),
        meanCosine: expect.any(Number)
      })

      const reviewed = await service.reviewSheet(projectId, {
        entityId: character.entity.id,
        revisionId: first.revisionId,
        verdict: 'judge'
      })
      expect(reviewed.score).toBe(8)
      // Rejudging the adopted copy recovers the exact frozen layout, without
      // reintroducing a textual identity that may conflict with its portrait.
      expect(judgeBriefs).toHaveLength(2)
      expect(judgeBriefs[1]).toBe(judgeBriefs[0])
      expect(judgeBriefs[1]).toContain('thin vertical dividers')
      expect(judgeBriefs[1]).toContain('sole visual authority')
      expect(judgeBriefs[1]).not.toContain(EXTRACTED_IDENTITY)
      expect(judgeBriefs[1]).not.toContain(EXTRACTED_WARDROBE)
      expect(judgeBriefs[1]).not.toContain(character.entity.description)
      const human = await service.reviewSheet(projectId, {
        entityId: character.entity.id,
        revisionId: first.revisionId,
        verdict: 'approve'
      })
      expect(human.approved).toBe(true)
      const history = new ProductionOperationsService(session).list(projectId)
      expect(
        history.some(
          (item) =>
            item.kind === 'character-sheet-review' &&
            item.result['approved'] === true &&
            item.result['revisionId'] === first.revisionId
        )
      ).toBe(true)
      await expect(
        service.reviewSheet(projectId, {
          entityId: character.entity.id,
          revisionId: portrait.revision.id,
          verdict: 'approve'
        })
      ).rejects.toThrow(/does not belong/)

      const afterFirst = entities.list(projectId, 'character')[0]!
      const firstSheetViews = afterFirst.views.filter(({ label }) => label === 'Character sheet')
      expect(firstSheetViews).toHaveLength(1)
      expect(firstSheetViews[0]!.id).toBe(first.viewId)
      const firstActiveRevisionId = firstSheetViews[0]!.activeRevisionId
      expect(firstActiveRevisionId).toEqual(expect.any(String))

      const second = await service.buildSheet(projectId, {
        entityId: character.entity.id,
        sheetType: 'turnaround-expressions',
        stylePreset: 'anime',
        portraitRevisionId: portrait.revision.id
      })
      const afterSecond = entities.list(projectId, 'character')[0]!
      const secondSheetViews = afterSecond.views.filter(({ label }) => label === 'Character sheet')
      expect(secondSheetViews).toHaveLength(1)
      expect(second.viewId).toBe(first.viewId)
      expect(secondSheetViews[0]!.activeRevisionId).not.toBe(firstActiveRevisionId)
      expect(ideogramInputs[1]).toMatchObject({
        expand_prompt: false,
        style: 'AUTO',
        image_size: 'portrait_4_3',
        seed: second.seed
      })
      expect(echoedSeeds).toEqual([first.seed, second.seed])
      expect(rubricKinds).toEqual([
        'character-turnaround',
        'character-turnaround',
        'character-turnaround'
      ])
      expect(events).toEqual([
        { projectId, entityId: character.entity.id, viewId: first.viewId },
        { projectId, entityId: character.entity.id, viewId: first.viewId },
        { projectId, entityId: character.entity.id, viewId: first.viewId },
        { projectId, entityId: character.entity.id, viewId: first.viewId }
      ])

      projectDb
        .prepare(
          `INSERT INTO image_judgements
             (id, candidate_revision_id, rubric_kind, status, verdict, score,
              issues_json, reference_revision_ids_json, brief, judge_model,
              prompt_version, created_at)
           VALUES (?, ?, 'character-turnaround', 'judged', 'pass', 9, '[]', '[]',
                   'migration check', 'migration-test-model', 'v1', ?)`
        )
        .run(crypto.randomUUID(), portrait.revision.id, new Date().toISOString())
      expect(
        projectDb
          .prepare(
            `SELECT rubric_kind FROM image_judgements
             WHERE candidate_revision_id = ? AND judge_model = 'migration-test-model'`
          )
          .get(portrait.revision.id)
      ).toEqual({ rubric_kind: 'character-turnaround' })
    }
  )

  it(
    'recovers deletion of the sheet view at adoption and promotion',
    { timeout: 120_000 },
    async () => {
      const character = entities.create(
        projectId,
        'character',
        'Mara',
        'A pilot in a navy wool coat.'
      )
      await entities.uploadViewImage(projectId, character.views[0]!.id, faceA)
      const adopt = entities.adoptViewImageFromMedia.bind(entities)
      let deletedAtAdoption = false
      vi.spyOn(entities, 'adoptViewImageFromMedia').mockImplementation(
        async (pid, viewId, revisionId) => {
          if (!deletedAtAdoption) {
            deletedAtAdoption = true
            entities.deleteView(pid, viewId)
          }
          return adopt(pid, viewId, revisionId)
        }
      )
      const activate = entities.setViewActiveRevision.bind(entities)
      let deletedAtPromotion = false
      vi.spyOn(entities, 'setViewActiveRevision').mockImplementation((pid, viewId, revisionId) => {
        if (!deletedAtPromotion) {
          deletedAtPromotion = true
          entities.deleteView(pid, viewId)
        }
        return activate(pid, viewId, revisionId)
      })
      const result = await service.buildSheet(projectId, { entityId: character.entity.id })
      expect(deletedAtAdoption).toBe(true)
      expect(deletedAtPromotion).toBe(true)
      const sheet = entities
        .list(projectId, 'character')[0]!
        .views.find((view) => view.label === 'Character sheet')!
      expect(sheet.id).toBe(result.viewId)
      expect(sheet.activeRevisionId).toBe(result.revisionId)
      expect(
        new ProductionOperationsService(session).list(projectId)[0]!.result['revisionId']
      ).toBe(result.revisionId)
    }
  )

  it('requires an approved portrait when no revision is supplied', async () => {
    const character = entities.create(
      projectId,
      'character',
      'Ivo',
      'A tall mechanic in an oil-stained canvas jacket.'
    )

    await expect(service.buildSheet(projectId, { entityId: character.entity.id })).rejects.toEqual(
      expect.objectContaining<Partial<AppError>>({
        code: 'INVALID_INPUT',
        message: 'Approve a portrait for this character before building a sheet'
      })
    )
    expect(ideogramInputs).toHaveLength(0)
  })
})
