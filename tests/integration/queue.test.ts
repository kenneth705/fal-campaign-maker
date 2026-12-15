import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import {
  createFakeAdapter,
  type FakeFalQueueAdapter,
  type FalQueueAdapter
} from '@main/generation/adapter'
import { GenerationQueue } from '@main/generation/queue'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import { sheetPolishUploads } from '../../tools/production/polish-sheets'

const FAMILY_A = '00000000-0000-4000-8000-000000000101'
const FAMILY_B = '00000000-0000-4000-8000-000000000102'
const ENDPOINT_A = 'test/video-a'
const ENDPOINT_B = 'test/video-b'

let fixtureRoot: string
let videoFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-queue-fixture-'))
  videoFixture = join(fixtureRoot, 'result.mp4')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x90:rate=12',
    '-t',
    '0.3',
    '-pix_fmt',
    'yuv420p',
    videoFixture
  ])
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

async function until<T>(
  read: () => T,
  predicate: (value: T) => boolean,
  timeout = 5_000
): Promise<T> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = read()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for queue state')
}

describe('persistent generation queue', () => {
  let root: string
  let globalDb: Database
  let settings: SettingsRepository
  let logger: Logger
  let session: ProjectSessionService
  let media: MediaService
  let catalog: CatalogService
  let projects: ProjectService
  let projectId: string
  let projectPath: string
  let projectDb: Database
  let slotId: string
  let queues: GenerationQueue[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-queue-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    settings = new SettingsRepository(globalDb)
    logger = createLogger({ dir: workspace.logsDir, name: 'queue-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(fixtureRoot)
    pathAuthorizer.addRoot(workspace.root)
    projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Queue').id
    projectPath = projects.getPath(projectId)
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    const credentials = new SecureCredentialService({ settings, safeStorage, logger, env: {} })
    catalog = new CatalogService({ db: globalDb, settings, logger, credentials })
    for (const [id, key, endpoint] of [
      [FAMILY_A, 'test-a', ENDPOINT_A],
      [FAMILY_B, 'test-b', ENDPOINT_B]
    ]) {
      globalDb
        .prepare(
          `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, ?, ?, 'video', 1)`
        )
        .run(id, key, key)
      globalDb
        .prepare(
          `INSERT INTO model_endpoints (
           endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
           fetched_at, input_mapping, output_mapping, manual_overrides
         ) VALUES (?, ?, 'text-to-video', 'active', '{}', ?, ?, '{}', '{}', '{}')`
        )
        .run(endpoint, id, `fingerprint-${key}`, new Date(0).toISOString())
    }
    const actId = randomUUID()
    const sceneId = randomUUID()
    slotId = randomUUID()
    session.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(projectId, { type: 'slot.create', slotId, sceneId, name: 'Shot' })
    queues = []
  })

  afterEach(async () => {
    for (const queue of queues) queue.dispose()
    await new Promise((resolve) => setTimeout(resolve, 20))
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const request = (
    familyId = FAMILY_A,
    endpointId = ENDPOINT_A,
    overrides: Partial<SubmitGenerationRequest> = {}
  ): SubmitGenerationRequest => ({
    projectId,
    ownerType: 'free',
    ownerId: null,
    mediaKind: 'video',
    familyId,
    endpointId,
    capability: 'text-to-video',
    providerInput: { prompt: 'A storm over the sea', media_kind: 'video' },
    uploads: [],
    provenance: {
      promptLayers: [{ ownerType: 'project', ownerId: projectId, renderedText: 'A storm' }],
      effectivePrompt: 'A storm over the sea',
      referenceRevisionIds: [],
      normalizedSettings: { durationSeconds: 1 },
      seed: 42
    },
    displayName: 'Generated storm',
    attachToSlot: false,
    ...overrides
  })

  const makeQueue = (adapter: FalQueueAdapter): GenerationQueue => {
    const queue = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter,
      logger,
      emit: () => undefined,
      pollIntervalMs: 5,
      slowPollIntervalMs: 10
    })
    queues.push(queue)
    return queue
  }

  const fake = (
    options: Parameters<typeof createFakeAdapter>[0] = { fixtureFor: () => videoFixture }
  ) => createFakeAdapter({ fixtureFor: () => videoFixture, ...options })

  const terminal = (queue: GenerationQueue, id: string) =>
    until(
      () => queue.get(projectId, id),
      (job) => ['succeeded', 'failed', 'cancelled'].includes(job.state)
    )

  it('runs two jobs in parallel and starts the third after a global slot frees', async () => {
    settings.set('generation_concurrency', 2)
    const adapter = fake({ fixtureFor: () => videoFixture, pollsToComplete: 8 })
    const queue = makeQueue(adapter)
    const jobs = queue.submitBatch([request(), request(), request()])
    await until(
      () => adapter.submitCount,
      (count) => count === 2
    )
    expect(queue.get(projectId, jobs[2]!.id).state).toBe('draft')
    await Promise.all(jobs.map((job) => terminal(queue, job.id)))
    expect(adapter.submitCount).toBe(3)
  })

  it('runs draft jobs in their reordered queue order', async () => {
    settings.set('generation_concurrency', 1)
    const base = fake({ fixtureFor: () => videoFixture, pollsToComplete: 4 })
    const submittedPrompts: string[] = []
    const adapter = Object.create(base) as FakeFalQueueAdapter
    adapter.submit = async (endpointId, input) => {
      submittedPrompts.push(String(input['prompt']))
      return base.submit(endpointId, input)
    }
    const queue = makeQueue(adapter)
    const jobs = queue.submitBatch([
      request(FAMILY_A, ENDPOINT_A, { providerInput: { prompt: 'first' } }),
      request(FAMILY_A, ENDPOINT_A, { providerInput: { prompt: 'second' } }),
      request(FAMILY_A, ENDPOINT_A, { providerInput: { prompt: 'third' } })
    ])

    expect(queue.reorder(jobs[2]!.id, jobs[0]!.id, 'before')).toEqual({ moved: true })
    await Promise.all(jobs.map((job) => terminal(queue, job.id)))

    expect(submittedPrompts).toEqual(['third', 'first', 'second'])
  })

  it('rejects reordering an in-flight job even when another draft job exists', async () => {
    settings.set('generation_concurrency', 1)
    const adapter = fake({ fixtureFor: () => videoFixture, behavior: 'hang' })
    const queue = makeQueue(adapter)
    const [running, waiting] = queue.submitBatch([request(), request()])
    await until(
      () => queue.get(projectId, running!.id),
      (job) => job.state === 'running'
    )

    try {
      queue.reorder(running!.id, waiting!.id, 'after')
      expect.fail('Expected an in-flight reorder to be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      expect((error as { code?: string }).code).toBe('INVALID_INPUT')
    }
    await queue.cancel(running!.id)
    await queue.cancel(waiting!.id)
  })

  it('keeps the open project queue controllable after switching projects', async () => {
    settings.set('generation_concurrency', 2)
    const adapter = fake({ fixtureFor: () => videoFixture, behavior: 'hang' })
    const queue = makeQueue(adapter)
    const jobA = queue.submit(request())
    await until(
      () => queue.get(projectId, jobA.id),
      (job) => job.state === 'running'
    )

    const projectB = projects.create('Queue B')
    projects.open(projectB.id)
    session.open(projectB.id)
    const jobB = queue.submit(request(FAMILY_A, ENDPOINT_A, { projectId: projectB.id }))
    await until(
      () => queue.get(projectB.id, jobB.id),
      (job) => job.state === 'running'
    )
    await queue.cancel(jobB.id)
    expect(queue.get(projectB.id, jobB.id).state).toBe('cancelled')

    const retried = queue.retry(jobB.id)
    const waiting = queue.submit(request(FAMILY_A, ENDPOINT_A, { projectId: projectB.id }))
    expect(retried.state).toBe('draft')
    expect(queue.reorder(waiting.id, retried.id, 'before')).toEqual({ moved: true })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      queue.setConcurrency(3)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    await queue.cancelAllForOpenProject(projectB.id)
    await expect(queue.cancel(jobA.id)).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('enforces family concurrency while allowing another family to run', async () => {
    settings.set('generation_concurrency', 3)
    globalDb.prepare('UPDATE model_families SET default_concurrency = 1 WHERE id = ?').run(FAMILY_A)
    const adapter = fake({ fixtureFor: () => videoFixture, pollsToComplete: 8 })
    const queue = makeQueue(adapter)
    const [first, second, other] = queue.submitBatch([
      request(),
      request(),
      request(FAMILY_B, ENDPOINT_B)
    ])
    await until(
      () => adapter.submitCount,
      (count) => count === 2
    )
    expect(queue.get(projectId, second!.id).state).toBe('draft')
    expect(['queued', 'running']).toContain(queue.get(projectId, first!.id).state)
    expect(['queued', 'running']).toContain(queue.get(projectId, other!.id).state)
    await Promise.all([first!, second!, other!].map((job) => terminal(queue, job.id)))
  })

  it('persists the full state sequence, media, provenance, slot attachment, and video take', async () => {
    const adapter = fake()
    const queue = makeQueue(adapter)
    const submitted = queue.submit(
      request(FAMILY_A, ENDPOINT_A, {
        ownerType: 'clip',
        ownerId: slotId,
        attachToSlot: true
      })
    )
    const job = await terminal(queue, submitted.id)
    expect(job.state).toBe('succeeded')
    const states = projectDb
      .prepare('SELECT state FROM job_events WHERE job_id = ? ORDER BY rowid')
      .all<{ state: string }>(job.id)
      .map(({ state }) => state)
    expect(states).toEqual([
      'draft',
      'uploading-inputs',
      'submitting',
      'queued',
      'running',
      'downloading-result',
      'ingesting-result',
      'succeeded'
    ])
    const revision = projectDb
      .prepare(
        `SELECT r.* FROM asset_revisions r JOIN assets a ON a.id = r.asset_id
       WHERE a.id = ?`
      )
      .get<{ relative_path: string; checksum: string; provenance: string }>(job.resultAssetId)
    expect(revision).toBeTruthy()
    const mediaPath = join(projectPath, revision!.relative_path)
    expect(existsSync(mediaPath)).toBe(true)
    expect(revision!.checksum).toBe(
      createHash('sha256').update(readFileSync(mediaPath)).digest('hex')
    )
    expect(JSON.parse(revision!.provenance)).toMatchObject({
      jobId: job.id,
      falRequestId: job.falRequestId,
      modelFamilyId: FAMILY_A,
      endpointId: ENDPOINT_A,
      endpointSchemaFingerprint: 'fingerprint-test-a',
      effectivePrompt: 'A storm over the sea',
      referenceRevisionIds: [],
      normalizedSettings: { durationSeconds: 1 },
      providerInput: { prompt: 'A storm over the sea' },
      seed: 42
    })
    const slot = projectDb.prepare('SELECT * FROM clip_slots WHERE id = ?').get<{
      active_asset_revision_id: string
      active_video_take_id: string
    }>(slotId)
    expect(slot?.active_asset_revision_id).toBeTruthy()
    expect(slot?.active_video_take_id).toBeTruthy()
    expect(
      projectDb
        .prepare('SELECT generation_job_id FROM clip_takes WHERE id = ?')
        .get(slot!.active_video_take_id)
    ).toEqual({ generation_job_id: job.id })
  })

  it('isolates a remote failure within a batch and retries it successfully', async () => {
    const adapter = fake({
      fixtureFor: () => videoFixture,
      behavior: (index) => (index === 1 ? 'fail-remote' : 'succeed')
    })
    const queue = makeQueue(adapter)
    const [failed, successful] = queue.submitBatch([request(), request()])
    expect((await terminal(queue, failed!.id)).state).toBe('failed')
    expect((await terminal(queue, successful!.id)).state).toBe('succeeded')
    expect(
      projectDb
        .prepare(
          'SELECT fal_request_id, resume_state, provider_output_metadata FROM generation_jobs WHERE id = ?'
        )
        .get(failed!.id)
    ).toEqual({
      fal_request_id: null,
      resume_state: 'draft',
      provider_output_metadata: null
    })
    expect(queue.retry(failed!.id).state).toBe('draft')
    expect((await terminal(queue, failed!.id)).state).toBe('succeeded')
  })

  it('retains a request id when status fails without a terminal HTTP response', async () => {
    const base = fake()
    const adapter = Object.create(base) as FakeFalQueueAdapter
    adapter.status = async () => {
      throw new TypeError('Network unavailable')
    }
    const queue = makeQueue(adapter)
    const submitted = queue.submit(request())

    expect((await terminal(queue, submitted.id)).state).toBe('failed')
    const failed = projectDb
      .prepare('SELECT fal_request_id, resume_state FROM generation_jobs WHERE id = ?')
      .get<{ fal_request_id: string | null; resume_state: string | null }>(submitted.id)
    expect(failed).toEqual({ fal_request_id: 'fake-request-1', resume_state: 'queued' })

    expect(queue.retry(submitted.id)).toMatchObject({
      state: 'queued',
      falRequestId: 'fake-request-1'
    })
    expect((await terminal(queue, submitted.id)).state).toBe('failed')
    expect(adapter.submitCount).toBe(1)
  })

  it('resubmits when a completed fal request has no supported output URL', async () => {
    const base = fake()
    const adapter = Object.create(base) as FakeFalQueueAdapter
    adapter.result = async () => ({})
    const queue = makeQueue(adapter)
    const submitted = queue.submit(request())

    expect((await terminal(queue, submitted.id)).state).toBe('failed')
    expect(queue.retry(submitted.id).state).toBe('draft')
    expect((await terminal(queue, submitted.id)).state).toBe('failed')
    expect(adapter.submitCount).toBe(2)
  })

  it('accepts a custom-LoRA family delegating to an endpoint owned by a disabled base family', async () => {
    // Bring-your-own-LoRA contract: the custom family owns NO endpoint rows —
    // it delegates via lora_config.endpoints to a row under a hidden DISABLED
    // base family. The submit gate must honor that delegation (field bug
    // 2026-08-26: every custom-LoRA video submit was rejected as "not active
    // in an enabled family").
    const baseId = randomUUID()
    const customId = randomUUID()
    const loraEndpoint = 'test/lora-base/text-to-video/lora'
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, 'test-lora-base', 'LoRA base', 'video', 0)`
      )
      .run(baseId)
    globalDb
      .prepare(
        `INSERT INTO model_endpoints (
           endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
           fetched_at, input_mapping, output_mapping, manual_overrides
         ) VALUES (?, ?, 'text-to-video', 'active', '{}', 'fingerprint-lora', ?, '{}', '{}', '{}')`
      )
      .run(loraEndpoint, baseId, new Date(0).toISOString())
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled, lora_config)
         VALUES (?, 'custom-lora-test', 'My style', 'video', 1, ?)`
      )
      .run(
        customId,
        JSON.stringify({
          path: 'https://example.com/weights.safetensors',
          scale: 1,
          triggerPhrase: 'test style.',
          endpoints: { 'text-to-video': loraEndpoint },
          labelKey: 'test-lora-base'
        })
      )

    const queue = makeQueue(fake({ fixtureFor: () => videoFixture, behavior: 'hang' }))
    const job = queue.submit(request(customId, loraEndpoint))
    expect(job.state).toBe('draft')
    await queue.cancel(job.id)

    // The same endpoint via a family that does NOT delegate to it stays rejected.
    expect(() => queue.submit(request(FAMILY_A, loraEndpoint))).toThrow(
      'Generation endpoint is not active in an enabled family'
    )
  })

  it('cancels a scheduler-queued job without submitting it', async () => {
    settings.set('generation_concurrency', 1)
    const adapter = fake({ fixtureFor: () => videoFixture, behavior: 'hang' })
    const queue = makeQueue(adapter)
    const [running, waiting] = queue.submitBatch([request(), request()])
    await until(
      () => queue.get(projectId, running!.id),
      (job) => job.state === 'running'
    )
    await queue.cancel(waiting!.id)
    expect(queue.get(projectId, waiting!.id)).toMatchObject({
      state: 'cancelled',
      falRequestId: null
    })
    expect(adapter.submitCount).toBe(1)
    await queue.cancel(running!.id)
  })

  it('does not submit when cancellation lands during the last upload', async () => {
    const source = join(fixtureRoot, 'cancel-during-upload.mp4')
    copyFileSync(videoFixture, source)
    const [imported] = await media.importFiles(projectId, [source])
    const asset = imported!.asset!
    const revisionId = media
      .listAssets(projectId)
      .find((candidate) => candidate.asset.id === asset.id)!.activeRevision!.id
    let uploadStarted!: () => void
    let resolveUpload!: () => void
    const started = new Promise<void>((resolve) => {
      uploadStarted = resolve
    })
    const blocked = new Promise<void>((resolve) => {
      resolveUpload = resolve
    })
    const base = fake()
    const adapter = Object.create(base) as FakeFalQueueAdapter
    adapter.uploadFile = async () => {
      uploadStarted()
      await blocked
      return 'fake://upload/blocked'
    }
    const queue = makeQueue(adapter)
    const submitted = queue.submit(
      request(FAMILY_A, ENDPOINT_A, {
        uploads: [{ payloadPath: 'image_url', revisionId }]
      })
    )

    await started
    expect(queue.get(projectId, submitted.id).state).toBe('uploading-inputs')
    await queue.cancel(submitted.id)
    resolveUpload()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(queue.get(projectId, submitted.id)).toMatchObject({
      state: 'cancelled',
      falRequestId: null
    })
    expect(adapter.submitCount).toBe(0)
  })

  it('cancels a running job and never ingests a late result', async () => {
    const base = fake({ fixtureFor: () => videoFixture, pollsToComplete: 8 })
    const adapter = { ...base, cancel: async () => undefined } as FakeFalQueueAdapter
    const queue = makeQueue(adapter)
    const job = queue.submit(request())
    await until(
      () => queue.get(projectId, job.id),
      (value) => value.state === 'running'
    )
    await queue.cancel(job.id)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(queue.get(projectId, job.id).state).toBe('cancelled')
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM assets').get()).toEqual({ count: 0 })
  })

  it('never duplicates submission when re-entering submitting with a durable request id', async () => {
    const adapter = fake({ fixtureFor: () => videoFixture, pollsToComplete: 6 })
    const firstQueue = makeQueue(adapter)
    const job = firstQueue.submit(request())
    await until(
      () => firstQueue.get(projectId, job.id),
      (value) => value.state === 'queued'
    )
    firstQueue.dispose()
    projectDb.prepare("UPDATE generation_jobs SET state = 'submitting' WHERE id = ?").run(job.id)
    const recovered = makeQueue(adapter)
    await recovered.recover(projectId)
    expect((await terminal(recovered, job.id)).state).toBe('succeeded')
    expect(adapter.submitCount).toBe(1)
  })

  it('recovers a queued request in a new queue with one submission and one ingest', async () => {
    const adapter = fake({ fixtureFor: () => videoFixture, pollsToComplete: 10 })
    const firstQueue = makeQueue(adapter)
    const job = firstQueue.submit(request())
    await until(
      () => firstQueue.get(projectId, job.id),
      (value) => value.state === 'queued'
    )
    firstQueue.dispose()
    const recovered = makeQueue(adapter)
    await recovered.recover(projectId)
    expect((await terminal(recovered, job.id)).state).toBe('succeeded')
    expect(adapter.submitCount).toBe(1)
    expect(projectDb.prepare('SELECT COUNT(*) AS count FROM assets').get()).toEqual({ count: 1 })
  })

  it('marks interrupted submissions uncertain and prevents duplicate retries', async () => {
    const adapter = fake()
    const firstQueue = makeQueue(adapter)
    const job = firstQueue.submit(request())
    firstQueue.dispose()
    projectDb
      .prepare(
        "UPDATE generation_jobs SET state = 'submitting', fal_request_id = NULL WHERE id = ?"
      )
      .run(job.id)
    const recovered = makeQueue(adapter)
    await recovered.recover(projectId)
    expect(recovered.get(projectId, job.id)).toMatchObject({
      state: 'failed',
      errorMessage: expect.stringContaining('Submission outcome unknown')
    })
    expect(() => recovered.retry(job.id)).toThrow('Submission outcome unknown')
  })

  it('persists and remotely cancels an accepted submission after Cancel', async () => {
    const base = fake({ fixtureFor: () => videoFixture, behavior: 'hang' })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const adapter: FalQueueAdapter = {
      ...base,
      async submit(endpoint, input) {
        const result = await base.submit(endpoint, input)
        await gate
        return result
      }
    }
    const queue = makeQueue(adapter)
    const job = queue.submit(request())
    await until(
      () => base.submitCount,
      (n) => n === 1
    )
    await queue.cancel(job.id)
    expect(queue.get(projectId, job.id).state).toBe('cancelling')
    release()
    await terminal(queue, job.id)
    expect(queue.get(projectId, job.id)).toMatchObject({
      state: 'cancelled',
      falRequestId: 'fake-request-1',
      resultAssetId: null
    })
    expect(base.cancelledRequestIds).toEqual(['fake-request-1'])
  })

  it('drains accepted submissions before project switch and frees capacity for the next project', async () => {
    const base = fake({ fixtureFor: () => videoFixture, behavior: 'hang' })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const adapter: FalQueueAdapter = {
      ...base,
      async submit(endpoint, input) {
        const result = await base.submit(endpoint, input)
        if (base.submitCount === 1) await gate
        return result
      }
    }
    const queue = makeQueue(adapter)
    queue.setConcurrency(1)
    const first = queue.submit(request())
    await until(
      () => base.submitCount,
      (n) => n === 1
    )
    let drained = false
    const draining = queue.suspendAndDrain(projectId).then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(drained).toBe(false)
    release()
    await draining
    expect(queue.get(projectId, first.id).falRequestId).toBe('fake-request-1')
    const secondProjectId = projects.create('Second').id
    projects.open(secondProjectId)
    session.open(secondProjectId)
    await queue.recover(secondProjectId)
    queue.resume(secondProjectId)
    const second = queue.submit(request(FAMILY_A, ENDPOINT_A, { projectId: secondProjectId }))
    await until(
      () => queue.get(secondProjectId, second.id).falRequestId,
      (id) => id !== null
    )
    expect(base.submitCount).toBe(2)
    await queue.suspendAndDrain(secondProjectId)
    projects.open(projectId)
    session.open(projectId)
    await queue.recover(projectId)
    queue.resume(projectId)
    expect(queue.get(projectId, first.id).falRequestId).toBe('fake-request-1')
    expect(base.submitCount).toBe(2)
    await queue.shutdown()
  })

  it('leaves cancellation failures visible and never ingests their late result', async () => {
    const base = fake({ fixtureFor: () => videoFixture, behavior: 'hang' })
    const queue = makeQueue({
      ...base,
      async cancel() {
        throw new Error('Provider unavailable')
      }
    })
    const job = queue.submit(request())
    await until(
      () => queue.get(projectId, job.id).falRequestId,
      (id) => id !== null
    )
    await queue.cancel(job.id)
    expect(queue.get(projectId, job.id)).toMatchObject({
      state: 'cancelled',
      resultAssetId: null,
      errorMessage: expect.stringContaining('Remote cancellation was not confirmed')
    })
  })

  it('records uncertain submit failures even when draining, blocking duplicate retry', async () => {
    let reject!: (error: Error) => void
    const pending = new Promise<{ requestId: string }>((_resolve, fail) => {
      reject = fail
    })
    const queue = makeQueue({ ...fake(), submit: () => pending })
    const job = queue.submit(request())
    await until(
      () => queue.get(projectId, job.id).state,
      (state) => state === 'submitting'
    )
    const draining = queue.suspendAndDrain(projectId)
    reject(new Error('Connection lost'))
    await draining
    expect(queue.get(projectId, job.id).errorMessage).toContain('Submission outcome unknown')
    expect(() => queue.retry(job.id)).toThrow('Submission outcome unknown')
  })

  it('cancels all workers before closing and trashing the open project', async () => {
    const adapter = fake({ fixtureFor: () => videoFixture, behavior: 'hang' })
    const queue = makeQueue(adapter)
    const submitted = queue.submit(request())
    await until(
      () => queue.get(projectId, submitted.id),
      (job) => job.state === 'running'
    )
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      await queue.cancelAllForOpenProject(projectId)
      expect(queue.get(projectId, submitted.id).state).toBe('cancelled')
      expect(adapter.cancelledRequestIds).toContain('fake-request-1')
      session.close()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    projects.moveToTrash(projectId)
    expect(existsSync(projectPath)).toBe(false)
  })

  it('materializes the polish tool candidate and portrait references in the provider image_urls array', async () => {
    const adapter = fake()
    const submittedInputs: Record<string, unknown>[] = []
    const submit = adapter.submit.bind(adapter)
    adapter.submit = async (endpoint, input) => {
      submittedInputs.push(structuredClone(input))
      return submit(endpoint, input)
    }
    const queue = makeQueue(adapter)
    const [candidate] = await media.importFiles(projectId, [videoFixture])
    const candidateRevision = candidate!.asset!.activeRevisionId
    const portraitPath = join(fixtureRoot, 'portrait-reference.mp4')
    copyFileSync(videoFixture, portraitPath)
    const [portrait] = await media.importFiles(projectId, [portraitPath])
    const portraitRevision = portrait!.asset!.activeRevisionId
    const job = queue.submit(
      request(FAMILY_A, ENDPOINT_A, {
        providerInput: { image_urls: [], prompt: 'Frozen polish contract' },
        uploads: sheetPolishUploads({
          sourceCandidateRevisionId: candidateRevision,
          approvedPortraitRevisionId: portraitRevision
        })
      })
    )
    expect((await terminal(queue, job.id)).state).toBe('succeeded')
    const row = projectDb
      .prepare('SELECT provider_input FROM generation_jobs WHERE id = ?')
      .get<{ provider_input: string }>(job.id)!
    const expectedInput = {
      prompt: 'Frozen polish contract',
      image_urls: [
        `fake://upload/1/${encodeURIComponent(media.getRevisionFile(projectId, candidateRevision).absolutePath)}`,
        `fake://upload/2/${encodeURIComponent(media.getRevisionFile(projectId, portraitRevision).absolutePath)}`
      ]
    }
    expect(JSON.parse(row.provider_input)).toEqual(expectedInput)
    expect(submittedInputs).toEqual([expectedInput])
    expect(adapter.uploadCount).toBe(2)
  })

  it('persists uploaded URLs at dot paths and array append paths after each upload', async () => {
    const adapter = fake()
    const queue = makeQueue(adapter)
    // Uploads are referenced by ingested revision id; the queue resolves the
    // project-local absolute path in main (renderers never supply paths).
    const firstSource = join(fixtureRoot, 'upload-first.mp4')
    const secondSource = join(fixtureRoot, 'upload-second.mp4')
    copyFileSync(videoFixture, firstSource)
    copyFileSync(videoFixture, secondSource)
    const [first, second] = await media.importFiles(projectId, [firstSource, secondSource])
    const revisionIdOf = (result: typeof first) => {
      const asset = result!.asset!
      return media.listAssets(projectId).find((a) => a.asset.id === asset.id)!.activeRevision!.id
    }
    const firstRevision = revisionIdOf(first)
    const secondRevision = revisionIdOf(second)
    const firstPath = media.getRevisionFile(projectId, firstRevision).absolutePath
    const secondPath = media.getRevisionFile(projectId, secondRevision).absolutePath
    const job = queue.submit(
      request(FAMILY_A, ENDPOINT_A, {
        providerInput: { nested: {}, refs: ['existing'] },
        uploads: [
          { payloadPath: 'nested.image', revisionId: firstRevision },
          { payloadPath: 'refs[]', revisionId: secondRevision }
        ]
      })
    )
    expect((await terminal(queue, job.id)).state).toBe('succeeded')
    const row = projectDb
      .prepare('SELECT provider_input FROM generation_jobs WHERE id = ?')
      .get<{ provider_input: string }>(job.id)
    expect(JSON.parse(row!.provider_input)).toEqual({
      nested: { image: `fake://upload/1/${encodeURIComponent(firstPath)}` },
      refs: ['existing', `fake://upload/2/${encodeURIComponent(secondPath)}`]
    })
    expect(adapter.uploadCount).toBe(2)
  })
})
