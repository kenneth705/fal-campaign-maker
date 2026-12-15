import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import type { FalQueueAdapter } from '@main/generation/adapter'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { AudioDenoiseService } from '@main/services/audio-denoise'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { AudioDenoiseEvent } from '@shared/domain/audio-denoise'

const DENOISE_ENDPOINT = 'fal-ai/deepfilternet3'
const DOCUMENT_ID = 'timeline-main'
const CLIP_ID = 'audio-clip-1'
const STUCK_RUN_ID = '00000000-0000-4000-8000-0000000000e1'

class ScriptedAdapter implements FalQueueAdapter {
  readonly calls: Array<{ endpointId: string; input: Record<string, unknown> }> = []

  constructor(public resultWav: string) {}

  async uploadFile(localPath: string): Promise<string> {
    return `https://stub/upload/${basename(localPath)}`
  }

  async submit(endpointId: string, input: Record<string, unknown>): Promise<{ requestId: string }> {
    this.calls.push({ endpointId, input })
    return { requestId: `request-${this.calls.length}` }
  }

  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }

  async result(): Promise<unknown> {
    return { data: { audio_file: { url: 'https://stub/denoised.wav' } } }
  }

  async cancel(): Promise<void> {}

  async download(_url: string, destPath: string): Promise<void> {
    await copyFile(this.resultWav, destPath)
  }
}

let fixtureRoot: string
let sourceFixture: string
let goodResultFixture: string
let driftedResultFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = await mkdtemp(join(tmpdir(), 'falmm-denoise-fixture-'))
  sourceFixture = join(fixtureRoot, 'source.wav')
  goodResultFixture = join(fixtureRoot, 'good.wav')
  driftedResultFixture = join(fixtureRoot, 'drifted.wav')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', sourceFixture])
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', goodResultFixture])
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=330:duration=2',
    driftedResultFixture
  ])
})

afterAll(async () => rm(fixtureRoot, { recursive: true, force: true }))

describe('AudioDenoiseService', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projectId: string
  let session: ProjectSessionService
  let media: MediaService
  let adapter: ScriptedAdapter
  let service: AudioDenoiseService
  let events: AudioDenoiseEvent[]
  let sourceRevisionId: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'falmm-denoise-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'audio-denoise-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    pathAuthorizer.addRoot(fixtureRoot)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings: new SettingsRepository(globalDb),
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Denoise').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    const imported = (await media.importFiles(projectId, [sourceFixture]))[0]!
    sourceRevisionId = imported.asset.activeRevisionId!
    adapter = new ScriptedAdapter(goodResultFixture)
    events = []
    service = new AudioDenoiseService({
      session,
      media,
      adapter,
      logger,
      emit: (event) => events.push(event)
    })
  })

  afterEach(async () => {
    session.close()
    globalDb.close()
    await rm(root, { recursive: true, force: true })
  })

  async function waitForFinalEvent(): Promise<AudioDenoiseEvent> {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const event = events.find(({ phase }) => phase === 'succeeded' || phase === 'failed')
      if (event) return event
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('Audio cleanup never finished')
  }

  it('denoises a clip span, ingests a new asset, and emits its row lifecycle', async () => {
    const started = service.start(projectId, {
      editorDocumentId: DOCUMENT_ID,
      timelineClipId: CLIP_ID,
      revisionId: sourceRevisionId,
      sourceInSeconds: 0.25,
      sourceOutSeconds: 1.25
    })
    expect(started.runId).toMatch(/^[0-9a-f-]{36}$/)
    expect(events[0]).toMatchObject({ phase: 'running', run: { state: 'running' } })

    const final = await waitForFinalEvent()
    expect(final).toMatchObject({ phase: 'succeeded', run: { state: 'succeeded' } })
    const row = service.list(projectId)[0]!
    expect(row).toMatchObject({
      editorDocumentId: DOCUMENT_ID,
      timelineClipId: CLIP_ID,
      sourceRevisionId,
      state: 'succeeded',
      placedAt: null
    })
    expect(row.resultAssetId).toBeTruthy()
    expect(row.resultRevisionId).toBeTruthy()
    expect(row.outputDurationSeconds).toBeCloseTo(1, 1)
    expect(adapter.calls).toEqual([
      expect.objectContaining({
        endpointId: DENOISE_ENDPOINT,
        input: { audio_url: expect.stringContaining('https://stub/upload/') }
      })
    ])

    const provenance = projectDb
      .prepare('SELECT provenance FROM asset_revisions WHERE id = ?')
      .get<{ provenance: string }>(row.resultRevisionId!)!
    expect(JSON.parse(provenance.provenance)).toMatchObject({
      operation: 'denoise',
      sourceRevisionId,
      sourceInSeconds: 0.25,
      sourceOutSeconds: 1.25,
      endpoint: DENOISE_ENDPOINT
    })

    service.markPlaced(projectId, row.id)
    expect(service.list(projectId)[0]!.placedAt).not.toBeNull()
  })

  it('fails loudly when denoising changes the clip duration', async () => {
    adapter.resultWav = driftedResultFixture
    service.start(projectId, {
      editorDocumentId: DOCUMENT_ID,
      timelineClipId: CLIP_ID,
      revisionId: sourceRevisionId,
      sourceInSeconds: 0.25,
      sourceOutSeconds: 1.25
    })
    const final = await waitForFinalEvent()
    expect(final.phase).toBe('failed')
    const row = service.list(projectId)[0]!
    expect(row.state).toBe('failed')
    expect(row.errorMessage).toMatch(/INVALID_OUTPUT|drifted/i)
    expect(row.resultAssetId).toBeNull()
  })

  it('recoverProject fails and emits rows stranded in running', () => {
    const timestamp = '2026-08-23T12:00:00.000Z'
    projectDb
      .prepare(
        `INSERT INTO audio_denoise_runs
           (id, project_id, editor_document_id, timeline_clip_id, source_revision_id,
            source_in_seconds, source_out_seconds, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 1, 'running', ?, ?)`
      )
      .run(STUCK_RUN_ID, projectId, DOCUMENT_ID, CLIP_ID, sourceRevisionId, timestamp, timestamp)

    service.recoverProject(projectId)
    const row = service.list(projectId)[0]!
    expect(row.state).toBe('failed')
    expect(row.errorMessage).toMatch(/interrupted/i)
    expect(events.at(-1)).toMatchObject({ phase: 'failed', run: { id: STUCK_RUN_ID } })
  })
})
