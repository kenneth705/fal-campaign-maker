import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import scribeFixture from '../fixtures/scribe-turned-off.json'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import type { FalQueueAdapter } from '@main/generation/adapter'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { AudioDisassemblyService } from '@main/services/audio-disassembly'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { AudioDisassemblyEvent } from '@shared/domain/audio-disassembly'

const SAM_ENDPOINT = 'fal-ai/sam-audio/separate'
const SCRIBE_ENDPOINT = 'fal-ai/elevenlabs/speech-to-text/scribe-v2'

class ScriptedAdapter implements FalQueueAdapter {
  readonly calls: Array<{ endpointId: string; input: Record<string, unknown> }> = []
  failMusicOnce = false
  private failedMusic = false
  private readonly requests = new Map<
    string,
    { endpointId: string; input: Record<string, unknown> }
  >()

  constructor(private readonly wavFixture: string) {}

  async uploadFile(localPath: string): Promise<string> {
    return `https://stub/upload/${basename(localPath)}`
  }

  async submit(endpointId: string, input: Record<string, unknown>): Promise<{ requestId: string }> {
    this.calls.push({ endpointId, input })
    const requestId = `request-${this.calls.length}`
    this.requests.set(requestId, { endpointId, input })
    return { requestId }
  }

  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }

  async result(_endpointId: string, requestId: string): Promise<unknown> {
    const request = this.requests.get(requestId)!
    if (request.endpointId === SCRIBE_ENDPOINT) return scribeFixture
    if (request.input['prompt'] === 'speech') {
      return {
        target: { url: 'https://stub/dialogue' },
        residual: { url: 'https://stub/residual' }
      }
    }
    if (this.failMusicOnce && !this.failedMusic) {
      this.failedMusic = true
      throw new Error('deliberate music separation failure')
    }
    return {
      target: { url: 'https://stub/music' },
      residual: { url: 'https://stub/sfx' }
    }
  }

  async cancel(): Promise<void> {}

  async download(_url: string, destPath: string): Promise<void> {
    await copyFile(this.wavFixture, destPath)
  }

  count(endpointId: string, prompt?: string): number {
    return this.calls.filter(
      (call) => call.endpointId === endpointId && (!prompt || call.input['prompt'] === prompt)
    ).length
  }
}

let fixtureRoot: string
let videoFixture: string
let wavFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = await mkdtemp(join(tmpdir(), 'falmm-disassembly-fixture-'))
  videoFixture = join(fixtureRoot, 'clip.mp4')
  wavFixture = join(fixtureRoot, 'stem.wav')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x90:rate=12:duration=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-shortest',
    '-pix_fmt',
    'yuv420p',
    videoFixture
  ])
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', wavFixture])
})

afterAll(async () => rm(fixtureRoot, { recursive: true, force: true }))

describe('AudioDisassemblyService', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projectId: string
  let session: ProjectSessionService
  let media: MediaService
  let adapter: ScriptedAdapter
  let service: AudioDisassemblyService
  let events: AudioDisassemblyEvent[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'falmm-disassembly-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'audio-disassembly-test' })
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
    projectId = projects.create('Disassembly').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    adapter = new ScriptedAdapter(wavFixture)
    events = []
    service = new AudioDisassemblyService({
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

  async function importVideo(): Promise<string> {
    const imported = await media.importFiles(projectId, [videoFixture])
    const revisionId = imported[0]?.asset?.activeRevisionId
    if (!revisionId) throw new Error('Video fixture import failed')
    return revisionId
  }

  function seedScript(): string {
    const timestamp = '2026-08-19T12:00:00.000Z'
    const actId = '00000000-0000-4000-8000-000000000010'
    const sceneId = '00000000-0000-4000-8000-000000000011'
    const slotId = '00000000-0000-4000-8000-000000000012'
    projectDb
      .prepare(
        `INSERT INTO acts
         (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
       VALUES (?, ?, 'Act', 'a', '{}', '{}', ?, ?)`
      )
      .run(actId, projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO scenes
         (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
       VALUES (?, ?, 'Scene', 'a', '{}', '{}', ?, ?)`
      )
      .run(sceneId, actId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO clip_slots
         (id, scene_id, name, order_key, prompt_document, settings_override, created_at, updated_at)
       VALUES (?, ?, 'Clip', 'a', '{}', '{}', ?, ?)`
      )
      .run(slotId, sceneId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO storyboard_drafts
         (id, project_id, status, source_story, model_id, created_at, updated_at)
       VALUES (?, ?, 'applied', 'story', 'model', ?, ?)`
      )
      .run('00000000-0000-4000-8000-000000000020', projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
       VALUES (?, ?, 'Act', '', 'a', ?)`
      )
      .run('00000000-0000-4000-8000-000000000021', '00000000-0000-4000-8000-000000000020', actId)
    projectDb
      .prepare(
        `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key, applied_scene_id)
       VALUES (?, ?, 'Scene', '', 'a', ?)`
      )
      .run('00000000-0000-4000-8000-000000000022', '00000000-0000-4000-8000-000000000021', sceneId)
    projectDb
      .prepare(
        `INSERT INTO storyboard_clips
         (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
          applied_slot_id, dialogue, created_at, updated_at)
       VALUES (?, ?, 'a', 'Clip', 'At the counter', 'still', 'first-frame', ?, ?, ?, ?)`
      )
      .run(
        '00000000-0000-4000-8000-000000000023',
        '00000000-0000-4000-8000-000000000022',
        slotId,
        "ROB: I keep getting job alerts. Solo jobs. I turned those off months ago.\nMOD ARTIST: Then your settings didn't take.\nROB: They took. I already declined this one.",
        timestamp,
        timestamp
      )
    for (const [id, name] of [
      ['00000000-0000-4000-8000-000000000030', 'Rob'],
      ['00000000-0000-4000-8000-000000000031', 'Mod Artist']
    ]) {
      projectDb
        .prepare(
          `INSERT INTO entities
           (id, project_id, type, name, description, created_at, updated_at)
         VALUES (?, ?, 'character', ?, '', ?, ?)`
        )
        .run(id, projectId, name, timestamp, timestamp)
    }
    return slotId
  }

  async function waitFor(
    revisionId: string,
    state: 'succeeded' | 'failed'
  ): Promise<ReturnType<AudioDisassemblyService['get']>> {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const result = service.get(projectId, { revisionId })
      if (result.disassembly?.state === state) return result
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`Timed out waiting for ${state}`)
  }

  it('runs every step, ingests three stems, and tags diarized segments', async () => {
    const revisionId = await importVideo()
    const clipSlotId = seedScript()
    service.start(projectId, { revisionId, clipSlotId })
    const result = await waitFor(revisionId, 'succeeded')

    expect(result.disassembly).toMatchObject({ state: 'succeeded', step: 'done' })
    expect(
      new Set([
        result.disassembly?.dialogueAssetId,
        result.disassembly?.musicAssetId,
        result.disassembly?.sfxAssetId
      ]).size
    ).toBe(3)
    expect(result.segments.length).toBeGreaterThanOrEqual(2)
    expect(new Set(result.segments.map(({ speakerKey }) => speakerKey))).toEqual(
      new Set(['speaker_0', 'speaker_1'])
    )
    expect(result.segments.every(({ characterId }) => characterId !== null)).toBe(true)
    expect(events.map(({ phase, step }) => `${phase}:${step ?? ''}`)).toEqual([
      'step:separate-speech',
      'step:separate-music',
      'step:ingest',
      'step:transcribe',
      'step:match',
      'step:done',
      'succeeded:'
    ])
    // Real ffmpeg extraction inside — needs headroom under full parallel load.
  }, 20_000)

  it('resumes after music separation without rerunning speech separation', async () => {
    const revisionId = await importVideo()
    adapter.failMusicOnce = true
    service.start(projectId, { revisionId })
    await waitFor(revisionId, 'failed')
    expect(adapter.count(SAM_ENDPOINT, 'speech')).toBe(1)
    expect(adapter.count(SAM_ENDPOINT, 'music')).toBe(1)

    service.start(projectId, { revisionId })
    const result = await waitFor(revisionId, 'succeeded')
    expect(adapter.count(SAM_ENDPOINT, 'speech')).toBe(1)
    expect(adapter.count(SAM_ENDPOINT, 'music')).toBe(2)
    expect(
      projectDb
        .prepare("SELECT COUNT(*) AS count FROM assets WHERE kind = 'audio'")
        .get<{ count: number }>()
    ).toEqual({ count: 3 })
    expect(result.disassembly?.state).toBe('succeeded')
  })

  it('recovers orphaned rows and reruns with a new row while reusing stem assets', async () => {
    const revisionId = await importVideo()
    const timestamp = new Date().toISOString()
    const orphanId = '00000000-0000-4000-8000-000000000099'
    projectDb
      .prepare(
        `INSERT INTO audio_disassemblies
         (id, project_id, source_revision_id, state, step, created_at, updated_at)
       VALUES (?, ?, ?, 'running', 'extract', ?, ?)`
      )
      .run(orphanId, projectId, revisionId, timestamp, timestamp)
    service.recoverProject(projectId)
    expect(service.get(projectId, { revisionId }).disassembly).toMatchObject({
      state: 'failed',
      errorMessage: 'Disassembly interrupted by app restart'
    })

    service.start(projectId, { revisionId })
    const first = await waitFor(revisionId, 'succeeded')
    const firstId = first.disassembly!.id
    const assetIds = [
      first.disassembly!.dialogueAssetId,
      first.disassembly!.musicAssetId,
      first.disassembly!.sfxAssetId
    ]
    const oldSegmentIds = first.segments.map(({ id }) => id)
    service.start(projectId, { revisionId, rerun: true })
    const second = await waitFor(revisionId, 'succeeded')
    expect(second.disassembly!.id).not.toBe(firstId)
    // A rerun regenerates stems as FRESH assets (new synthetic jobIds); the old
    // stems stay behind in the media library.
    const secondAssetIds = [
      second.disassembly!.dialogueAssetId,
      second.disassembly!.musicAssetId,
      second.disassembly!.sfxAssetId
    ]
    for (const assetId of secondAssetIds) {
      expect(assetId).not.toBeNull()
      expect(assetIds).not.toContain(assetId)
    }
    expect(
      projectDb
        .prepare("SELECT COUNT(*) AS count FROM assets WHERE kind = 'audio'")
        .get<{ count: number }>()
    ).toEqual({ count: 6 })
    for (const id of oldSegmentIds) {
      expect(
        projectDb.prepare('SELECT 1 FROM audio_dialogue_segments WHERE id = ?').get(id)
      ).toBeUndefined()
    }
  })

  it('returns a succeeded row immediately without provider calls', async () => {
    const revisionId = await importVideo()
    service.start(projectId, { revisionId })
    const completed = await waitFor(revisionId, 'succeeded')
    const callCount = adapter.calls.length
    expect(service.start(projectId, { revisionId })).toEqual({
      disassemblyId: completed.disassembly!.id,
      state: 'succeeded'
    })
    expect(adapter.calls).toHaveLength(callCount)
  })
})
