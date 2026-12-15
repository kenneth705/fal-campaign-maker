import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import type { FalQueueAdapter } from '@main/generation/adapter'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { AudioRedubService } from '@main/services/audio-redub'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { AudioRedubEvent } from '@shared/domain/audio-redub'
import { redubJobId } from '@shared/domain/audio-redub'

const REDUB_ENDPOINT = 'resemble-ai/chatterboxhd/speech-to-speech'
const CHARACTER_ID = '00000000-0000-4000-8000-00000000c0de'
const DISASSEMBLY_ID = '00000000-0000-4000-8000-0000000000d1'
const SEGMENT_A = '00000000-0000-4000-8000-0000000000a1'
const SEGMENT_B = '00000000-0000-4000-8000-0000000000b1'

class ScriptedAdapter implements FalQueueAdapter {
  readonly calls: Array<{ endpointId: string; input: Record<string, unknown> }> = []
  /** Which wav the "converted" download returns — swap to simulate drift. */
  resultWav: string

  constructor(resultWav: string) {
    this.resultWav = resultWav
  }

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
    return { audio: { url: 'https://stub/redubbed.wav' } }
  }

  async cancel(): Promise<void> {}

  async download(_url: string, destPath: string): Promise<void> {
    await copyFile(this.resultWav, destPath)
  }
}

let fixtureRoot: string
let stemFixture: string
let sampleFixture: string
let goodResultFixture: string
let driftedResultFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = await mkdtemp(join(tmpdir(), 'falmm-redub-fixture-'))
  stemFixture = join(fixtureRoot, 'stem.wav')
  sampleFixture = join(fixtureRoot, 'sample.wav')
  goodResultFixture = join(fixtureRoot, 'good.wav')
  driftedResultFixture = join(fixtureRoot, 'drifted.wav')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', stemFixture])
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=1', sampleFixture])
  // Happy result matches SEGMENT_A's 1.0s span; the drifted one is 2s.
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', goodResultFixture])
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', driftedResultFixture])
})

afterAll(async () => rm(fixtureRoot, { recursive: true, force: true }))

describe('AudioRedubService', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let projectId: string
  let session: ProjectSessionService
  let media: MediaService
  let adapter: ScriptedAdapter
  let service: AudioRedubService
  let events: AudioRedubEvent[]
  let stemRevisionId: string
  let sampleRevisionId: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'falmm-redub-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    const logger = createLogger({ dir: workspace.logsDir, name: 'audio-redub-test' })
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
    projectId = projects.create('Redub').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    adapter = new ScriptedAdapter(goodResultFixture)
    events = []
    service = new AudioRedubService({
      session,
      media,
      adapter,
      logger,
      emit: (event) => events.push(event)
    })

    const timestamp = '2026-08-21T12:00:00.000Z'
    projectDb
      .prepare(
        `INSERT INTO entities (id, project_id, type, name, description, created_at, updated_at)
         VALUES (?, ?, 'character', 'Rob', '', ?, ?)`
      )
      .run(CHARACTER_ID, projectId, timestamp, timestamp)

    const stem = (await media.importFiles(projectId, [stemFixture]))[0]!
    stemRevisionId = stem.asset.activeRevisionId!
    const sample = (await media.importFiles(projectId, [sampleFixture]))[0]!
    sampleRevisionId = sample.asset.activeRevisionId!

    // A succeeded disassembly whose dialogue stem is the imported wav, with
    // two tagged segments: [0.25, 1.25] and [1.4, 1.9].
    projectDb
      .prepare(
        `INSERT INTO audio_disassemblies
           (id, project_id, source_revision_id, state, step, dialogue_asset_id, created_at, updated_at)
         VALUES (?, ?, ?, 'succeeded', 'done', ?, ?, ?)`
      )
      .run(DISASSEMBLY_ID, projectId, stemRevisionId, stem.asset.id, timestamp, timestamp)
    const insertSegment = projectDb.prepare(
      `INSERT INTO audio_dialogue_segments
         (id, disassembly_id, idx, start_seconds, end_seconds, speaker_key, text, character_id)
       VALUES (?, ?, ?, ?, ?, 'S1', ?, ?)`
    )
    insertSegment.run(SEGMENT_A, DISASSEMBLY_ID, 0, 0.25, 1.25, 'First line', CHARACTER_ID)
    insertSegment.run(SEGMENT_B, DISASSEMBLY_ID, 1, 1.4, 1.9, 'Second line', CHARACTER_ID)
  })

  afterEach(async () => {
    session.close()
    globalDb.close()
    await rm(root, { recursive: true, force: true })
  })

  async function waitForFinalEvent(): Promise<AudioRedubEvent> {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const final = events.find((event) => event.phase === 'succeeded' || event.phase === 'failed')
      if (final) return final
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('Redub batch never finished')
  }

  it('redubs a tagged segment end-to-end and is idempotent per (segment, sample)', async () => {
    const started = service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A]
    })
    expect(started).toMatchObject({ state: 'running', total: 1, alreadyDone: 0 })
    const final = await waitForFinalEvent()
    expect(final.phase).toBe('succeeded')
    expect(final.failed).toBe(0)

    const rows = service.list(projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      segmentId: SEGMENT_A,
      characterId: CHARACTER_ID,
      voiceRevisionId: sampleRevisionId,
      state: 'succeeded',
      placedAt: null,
      segmentStartSeconds: 0.25,
      segmentEndSeconds: 1.25
    })
    expect(rows[0]!.assetId).toBeTruthy()
    expect(rows[0]!.resultRevisionId).toBeTruthy()
    expect(rows[0]!.outputDurationSeconds).toBeCloseTo(1, 1)

    // The endpoint got the target voice sample + HQ flag.
    const call = adapter.calls.find(({ endpointId }) => endpointId === REDUB_ENDPOINT)!
    expect(call.input['target_voice_audio_url']).toContain('https://stub/upload/')
    expect(call.input['high_quality_audio']).toBe(true)

    // Ingest is idempotent by jobId.
    const provenance = projectDb
      .prepare(
        `SELECT r.provenance FROM asset_revisions r WHERE r.id = ?`
      )
      .get<{ provenance: string }>(rows[0]!.resultRevisionId!)!
    expect(JSON.parse(provenance.provenance)).toMatchObject({
      jobId: redubJobId(SEGMENT_A, sampleRevisionId)
    })

    // Re-run with the same sample: nothing to do, no new provider calls.
    const callsBefore = adapter.calls.length
    const rerun = service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A]
    })
    expect(rerun).toMatchObject({ state: 'succeeded', total: 1, alreadyDone: 1 })
    expect(adapter.calls.length).toBe(callsBefore)

    // markPlaced stamps; resetPlacement clears it for an explicit re-place.
    service.markPlaced(projectId, [rows[0]!.id])
    expect(service.list(projectId)[0]!.placedAt).not.toBeNull()
    service.resetPlacement(projectId, [rows[0]!.id])
    expect(service.list(projectId)[0]!.placedAt).toBeNull()
  })

  it('redo re-converts a finished pair from scratch and mints a FRESH asset', async () => {
    service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A]
    })
    await waitForFinalEvent()
    const first = service.list(projectId)[0]!
    expect(first.state).toBe('succeeded')
    service.markPlaced(projectId, [first.id])

    // Without redo the pair is skipped; with redo it converts again.
    events = []
    const callsBefore = adapter.calls.length
    const redone = service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A],
      redo: true
    })
    expect(redone).toMatchObject({ state: 'running', total: 1, alreadyDone: 0 })
    const final = await waitForFinalEvent()
    expect(final.phase).toBe('succeeded')
    expect(adapter.calls.length).toBeGreaterThan(callsBefore)

    const second = service.list(projectId)[0]!
    expect(second.attempt).toBe(2)
    expect(second.state).toBe('succeeded')
    // Fresh asset (attempt-suffixed jobId), and the row is placeable again.
    expect(second.assetId).not.toBe(first.assetId)
    expect(second.placedAt).toBeNull()
    const provenance = projectDb
      .prepare('SELECT provenance FROM asset_revisions WHERE id = ?')
      .get<{ provenance: string }>(second.resultRevisionId!)!
    expect(JSON.parse(provenance.provenance)).toMatchObject({
      jobId: redubJobId(SEGMENT_A, sampleRevisionId, 2)
    })
    // Both takes stay known to placement (replaceable on the timeline).
    const known = service.listKnownResultRevisionIds(projectId)
    expect(known).toContain(second.resultRevisionId)
    expect(known.length).toBeGreaterThanOrEqual(2)
  })

  it('converts through the ElevenLabs voice-changer with a stock voice', async () => {
    const started = service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'elevenlabs',
      elVoice: 'Brian',
      segmentIds: [SEGMENT_A]
    })
    expect(started).toMatchObject({ state: 'running', total: 1, alreadyDone: 0 })
    const final = await waitForFinalEvent()
    expect(final.phase).toBe('succeeded')
    expect(final.engine).toBe('elevenlabs')

    const call = adapter.calls.find(({ endpointId }) =>
      endpointId.includes('elevenlabs/voice-changer')
    )!
    expect(call.input['audio_url']).toContain('https://stub/upload/')
    expect(call.input['voice']).toBe('Brian')
    expect(call.input['output_format']).toBe('mp3_44100_192')
    expect(call.input['target_voice_audio_url']).toBeUndefined()

    const row = service.list(projectId)[0]!
    expect(row).toMatchObject({
      engine: 'elevenlabs',
      elVoice: 'Brian',
      voiceKey: 'el:Brian',
      voiceRevisionId: null,
      state: 'succeeded'
    })
    // The resemble identity for the same segment stays independent.
    events = []
    const resembleRun = service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A]
    })
    expect(resembleRun).toMatchObject({ state: 'running', alreadyDone: 0 })
    await waitForFinalEvent()
  })

  it('refuses an engine without its voice identity', () => {
    expect(() =>
      service.start(projectId, {
        characterId: CHARACTER_ID,
        engine: 'resemble',
        segmentIds: [SEGMENT_A]
      })
    ).toThrow(/voice sample/i)
    expect(() =>
      service.start(projectId, {
        characterId: CHARACTER_ID,
        engine: 'elevenlabs',
        segmentIds: [SEGMENT_A]
      })
    ).toThrow(/stock voice/i)
  })

  it('FAILS a segment loudly when the conversion drifts in duration', async () => {
    adapter.resultWav = driftedResultFixture
    service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A]
    })
    const final = await waitForFinalEvent()
    expect(final.phase).toBe('failed')

    const row = service.list(projectId)[0]!
    expect(row.state).toBe('failed')
    expect(row.errorMessage).toMatch(/drifted/i)
    expect(row.assetId).toBeNull()

    // A retry with a fixed conversion picks the straggler back up.
    adapter.resultWav = goodResultFixture
    events = []
    const retry = service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A]
    })
    expect(retry).toMatchObject({ state: 'running', alreadyDone: 0 })
    const retryFinal = await waitForFinalEvent()
    expect(retryFinal.phase).toBe('succeeded')
    expect(service.list(projectId)[0]!.state).toBe('succeeded')
  })

  it('processes a batch sequentially and reports per-segment progress', async () => {
    service.start(projectId, {
      characterId: CHARACTER_ID,
      engine: 'resemble',
      voiceRevisionId: sampleRevisionId,
      segmentIds: [SEGMENT_A, SEGMENT_B]
    })
    // SEGMENT_B's 0.5s span vs the 1s stub result drifts → partial failure
    // still ends the batch as 'succeeded' with a failed count.
    const final = await waitForFinalEvent()
    expect(final.total).toBe(2)
    expect(events.filter((event) => event.phase === 'segment')).toHaveLength(2)
    const rows = service.list(projectId)
    expect(rows.map(({ segmentId, state }) => ({ segmentId, state }))).toEqual(
      expect.arrayContaining([
        { segmentId: SEGMENT_A, state: 'succeeded' },
        { segmentId: SEGMENT_B, state: 'failed' }
      ])
    )
  })

  it('recoverProject fails rows stranded in running', () => {
    const timestamp = '2026-08-21T12:00:00.000Z'
    projectDb
      .prepare(
        `INSERT INTO audio_redub_segments
           (id, project_id, segment_id, character_id, voice_revision_id, voice_key, state, created_at, updated_at)
         VALUES ('00000000-0000-4000-8000-0000000000e1', ?, ?, ?, ?, ?, 'running', ?, ?)`
      )
      .run(projectId, SEGMENT_A, CHARACTER_ID, sampleRevisionId, sampleRevisionId, timestamp, timestamp)
    service.recoverProject(projectId)
    const row = service.list(projectId)[0]!
    expect(row.state).toBe('failed')
    expect(row.errorMessage).toMatch(/interrupted/i)
  })

  it('refuses unknown segments and samples up front', () => {
    expect(() =>
      service.start(projectId, {
        characterId: CHARACTER_ID,
        engine: 'resemble',
        voiceRevisionId: sampleRevisionId,
        segmentIds: ['00000000-0000-4000-8000-00000000dead']
      })
    ).toThrow(/not found/i)
    expect(() =>
      service.start(projectId, {
        characterId: CHARACTER_ID,
        engine: 'resemble',
        voiceRevisionId: '00000000-0000-4000-8000-00000000beef',
        segmentIds: [SEGMENT_A]
      })
    ).toThrow(/not found/i)
  })
})
