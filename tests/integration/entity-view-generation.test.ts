import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { createFakeAdapter } from '@main/generation/adapter'
import { GenerationQueue, type CompletionEvent } from '@main/generation/queue'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import { EntityViewGenerationService } from '@main/services/entity-view-generation'
import { EntityService } from '@main/services/entities'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { GenerationEvent, GenerationJob } from '@shared/domain/jobs'
import { AppError } from '@shared/ipc/envelope'

let fixtureRoot: string
let blueImage: string
let redImage: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-entity-view-generation-fixtures-'))
  blueImage = join(fixtureRoot, 'blue.png')
  redImage = join(fixtureRoot, 'red.png')
  await makeImage(blueImage, 'blue')
  await makeImage(redImage, 'red')
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

describe('entity view generation', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let logger: Logger
  let settings: SettingsRepository
  let catalog: CatalogService
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let generation: GenerationQueue
  let service: EntityViewGenerationService
  let projectId: string
  let familyId: string
  let noEditFamilyId: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-entity-view-generation-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'entity-view-generation-test' })
    settings = new SettingsRepository(globalDb)
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    pathAuthorizer.addRoot(fixtureRoot)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Entity view generation').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    projectDb
      .prepare('UPDATE project_meta SET prompt_document = ? WHERE id = ?')
      .run(
        JSON.stringify({ version: 1, nodes: [{ type: 'text', text: 'Painterly storybook style.' }] }),
        projectId
      )
    media = new MediaService({ session, pathAuthorizer, logger })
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
    familyId = seedImageFamily(globalDb, 'Full image family', ['text-to-image', 'image-edit'])
    noEditFamilyId = seedImageFamily(globalDb, 'Text only family', ['text-to-image'])
    generation = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter: createFakeAdapter({ fixtureFor: () => blueImage }),
      logger,
      emit: () => undefined
    })
    // Keep submitted jobs in durable draft state so tests can drive terminal
    // events explicitly and inspect the exact queued request.
    generation.dispose()
    service = new EntityViewGenerationService({
      session,
      entities,
      catalog,
      media,
      generation,
      logger
    })
  })

  afterEach(() => {
    generation.dispose()
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('routes zero-reference prompts to text-to-image with description, metadata, and style', () => {
    const character = entities.create(projectId, 'character', 'Mara', 'A weathered harbor pilot.')
    const view = character.views[0]!
    entities.setViewMetadata(projectId, view.id, { angle: 'three-quarter', pose: 'standing' })

    const job = service.generateViewImage(projectId, { viewId: view.id, familyId })
    const request = queuedRequest(projectDb, job.id)

    expect(job).toMatchObject({ capability: 'text-to-image', endpointId: `${familyId}/t2i` })
    expect(request.providerInput['prompt']).toContain('A weathered harbor pilot.')
    expect(request.providerInput['prompt']).toContain('Angle: three-quarter')
    expect(request.providerInput['prompt']).toContain('Painterly storybook style.')
    expect(request.uploads).toEqual([])
  })

  it('routes a labeled reference to image-edit and rejects a family without that capability', async () => {
    const character = entities.create(projectId, 'character', 'Mara', 'A harbor pilot.')
    const view = character.views[0]!
    const [master] = await media.importFiles(projectId, [blueImage])
    const masterRevisionId = master!.asset!.activeRevisionId

    const job = service.generateViewImage(projectId, {
      viewId: view.id,
      familyId,
      referenceRevisionId: masterRevisionId,
      critique: 'Turn the shoulders slightly toward camera.'
    })
    const request = queuedRequest(projectDb, job.id)
    expect(job).toMatchObject({ capability: 'image-edit', endpointId: `${familyId}/edit` })
    expect(request.providerInput['prompt']).toContain(
      'Image 1 shows Mara. Preserve identity, wardrobe, and rendering style from Image 1.'
    )
    expect(request.providerInput['prompt']).toMatch(/style\.\n\nTurn the shoulders slightly toward camera\.$/)
    expect(request.uploads).toEqual([
      expect.objectContaining({ payloadPath: 'reference_images[]' })
    ])

    const other = entities.create(projectId, 'character', 'Ivo')
    expect(() =>
      service.generateViewImage(projectId, {
        viewId: other.views[0]!.id,
        familyId: noEditFamilyId,
        referenceRevisionId: masterRevisionId
      })
    ).toThrowError(
      expect.objectContaining<Partial<AppError>>({
        code: 'NOT_FOUND',
        message: expect.stringContaining('no image-edit endpoint') as unknown as string
      })
    )
  })

  it('refuses a second active job with a conflict', () => {
    const view = entities.create(projectId, 'location', 'Old Harbor').views[0]!
    service.generateViewImage(projectId, { viewId: view.id, familyId })

    expect(() =>
      service.generateViewImage(projectId, { viewId: view.id, familyId })
    ).toThrowError(expect.objectContaining<Partial<AppError>>({ code: 'CONFLICT' }))
  })

  it('adopts successful results into the view lineage, clears CAS, and makes replay a no-op', async () => {
    const view = entities.create(projectId, 'location', 'Old Harbor').views[0]!
    const job = service.generateViewImage(projectId, { viewId: view.id, familyId })
    const resultAsset = (await media.importFiles(projectId, [blueImage]))[0]!.asset!
    const event = completionEvent(job, resultAsset.id)

    await service.onGenerationCompletion(event)
    const completedView = entities.list(projectId, 'location')[0]!.views[0]!
    expect(completedView.activeRevisionId).not.toBeNull()
    expect(pendingJobId(projectDb, view.id)).toBeNull()
    const lineage = projectDb
      .prepare('SELECT asset_id FROM asset_revisions WHERE id = ?')
      .get<{ asset_id: string }>(completedView.activeRevisionId!)!
    expect(revisionCount(projectDb, lineage.asset_id)).toBe(1)

    await service.onGenerationCompletion(event)
    expect(revisionCount(projectDb, lineage.asset_id)).toBe(1)
    expect(entities.list(projectId, 'location')[0]!.views[0]!.activeRevisionId).toBe(
      completedView.activeRevisionId
    )
  })

  it('clears a failed pending job without changing the active view image', async () => {
    const view = entities.create(projectId, 'location', 'Old Harbor').views[0]!
    const existing = await entities.uploadViewImage(projectId, view.id, blueImage)
    const job = service.generateViewImage(projectId, { viewId: view.id, familyId })

    service.onGenerationEvent(generationEvent(job, 'failed'))

    expect(pendingJobId(projectDb, view.id)).toBeNull()
    expect(entities.list(projectId, 'location')[0]!.views[0]!.activeRevisionId).toBe(
      existing.revision.id
    )
  })

  it('retains both completed attempts and can restore the first active revision', async () => {
    const view = entities.create(projectId, 'character', 'Mara').views[0]!
    const firstJob = service.generateViewImage(projectId, { viewId: view.id, familyId })
    const firstResult = (await media.importFiles(projectId, [blueImage]))[0]!.asset!
    await service.onGenerationCompletion(completionEvent(firstJob, firstResult.id))
    const firstRevisionId = entities.list(projectId, 'character')[0]!.views[0]!.activeRevisionId!

    const secondJob = service.generateViewImage(projectId, {
      viewId: view.id,
      familyId,
      critique: 'Use warmer light.'
    })
    const secondResult = (await media.importFiles(projectId, [redImage]))[0]!.asset!
    await service.onGenerationCompletion(completionEvent(secondJob, secondResult.id))
    const secondRevisionId = entities.list(projectId, 'character')[0]!.views[0]!.activeRevisionId!
    expect(secondRevisionId).not.toBe(firstRevisionId)

    entities.setViewActiveRevision(projectId, view.id, firstRevisionId)
    expect(entities.list(projectId, 'character')[0]!.views[0]!.activeRevisionId).toBe(
      firstRevisionId
    )
  })
})

async function makeImage(path: string, color: string): Promise<void> {
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:size=64x48`,
    '-frames:v',
    '1',
    '-threads',
    '1',
    path
  ])
}

function seedImageFamily(
  db: Database,
  displayName: string,
  capabilities: Array<'text-to-image' | 'image-edit'>
): string {
  const familyId = randomUUID()
  db.prepare(
    `INSERT INTO model_families (id, key, display_name, media_type, enabled)
     VALUES (?, ?, ?, 'image', 1)`
  ).run(familyId, `test-${familyId}`, displayName)
  for (const capability of capabilities) {
    const suffix = capability === 'text-to-image' ? 't2i' : 'edit'
    const controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string', required: true },
      {
        control: 'aspectRatio',
        path: 'aspect_ratio',
        schemaType: 'string',
        required: false
      },
      ...(capability === 'image-edit'
        ? [
            {
              control: 'referenceImages',
              path: 'reference_images',
              schemaType: 'array',
              required: true
            }
          ]
        : [])
    ]
    db.prepare(
      `INSERT INTO model_endpoints
         (endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
          fetched_at, input_mapping, output_mapping, manual_overrides)
       VALUES (?, ?, ?, 'active', '{}', ?, ?, ?, ?, '{}')`
    ).run(
      `${familyId}/${suffix}`,
      familyId,
      capability,
      `${familyId}-${suffix}-fingerprint`,
      new Date(0).toISOString(),
      JSON.stringify({ controls, unmappedRequired: [] }),
      JSON.stringify({ outputs: [{ kind: 'image', path: 'images' }] })
    )
  }
  return familyId
}

function queuedRequest(
  db: Database,
  jobId: string
): { providerInput: Record<string, unknown>; uploads: Array<Record<string, unknown>> } {
  const row = db
    .prepare('SELECT provider_input, uploads_json FROM generation_jobs WHERE id = ?')
    .get<{ provider_input: string; uploads_json: string }>(jobId)!
  return {
    providerInput: JSON.parse(row.provider_input) as Record<string, unknown>,
    uploads: JSON.parse(row.uploads_json) as Array<Record<string, unknown>>
  }
}

function completionEvent(job: GenerationJob, resultAssetId: string): CompletionEvent {
  return {
    projectId: job.projectId,
    ownerType: job.ownerType,
    ownerId: job.ownerId,
    jobId: job.id,
    batchId: job.batchId,
    state: 'succeeded',
    capability: job.capability,
    familyId: job.familyId,
    provenance: {},
    providerOutputMetadata: {},
    resultAssetId
  }
}

function generationEvent(job: GenerationJob, state: 'failed' | 'cancelled'): GenerationEvent {
  return {
    projectId: job.projectId,
    job: { ...job, state, errorMessage: state === 'failed' ? 'provider failed' : null }
  }
}

function pendingJobId(db: Database, viewId: string): string | null {
  return db
    .prepare('SELECT pending_generation_job_id FROM entity_views WHERE id = ?')
    .get<{ pending_generation_job_id: string | null }>(viewId)!.pending_generation_job_id
}

function revisionCount(db: Database, assetId: string): number {
  return db
    .prepare('SELECT COUNT(*) AS count FROM asset_revisions WHERE asset_id = ?')
    .get<{ count: number }>(assetId)!.count
}
