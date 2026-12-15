import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { createFakeAdapter } from '@main/generation/adapter'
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
import type { AudioPlacementTarget } from '@shared/domain/audio'
import type { GenerationJob, SubmitGenerationRequest } from '@shared/domain/jobs'
import type { Asset } from '@shared/domain/media'
import type { ProjectCommand, ProjectSnapshot } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'

const AUDIO_FAMILY = '00000000-0000-4000-8000-00000000a001'
const AUDIO_ENDPOINT = 'test/text-to-music'

let fixtureRoot: string
let audioFixture: string
let videoFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-audio-fixture-'))
  audioFixture = join(fixtureRoot, 'music.wav')
  videoFixture = join(fixtureRoot, 'picture.mp4')
  await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=523:duration=0.3', audioFixture])
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=160x90',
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

async function untilTerminal(queue: GenerationQueue, projectId: string, jobId: string) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const job = queue.get(projectId, jobId)
    if (['succeeded', 'failed', 'cancelled'].includes(job.state)) return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for audio generation')
}

function captureAppError(action: () => unknown, code: AppError['code']): AppError {
  try {
    action()
    throw new Error(`Expected ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(AppError)
    expect((error as AppError).code).toBe(code)
    return error as AppError
  }
}

describe('WP4.1 audio data layer and generation', () => {
  let root: string
  let globalDb: Database
  let settings: SettingsRepository
  let logger: Logger
  let session: ProjectSessionService
  let media: MediaService
  let catalog: CatalogService
  let projectId: string
  let sceneId: string
  let otherSceneId: string
  let slotIds: string[]
  let otherSlotId: string
  let audioAsset: Asset
  let videoAsset: Asset
  let queues: GenerationQueue[]

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'falmm-audio-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    settings = new SettingsRepository(globalDb)
    logger = createLogger({ dir: workspace.logsDir, name: 'audio-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(fixtureRoot)
    pathAuthorizer.addRoot(workspace.root)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Audio').id
    projects.open(projectId)
    session.open(projectId)
    media = new MediaService({ session, pathAuthorizer, logger })
    catalog = new CatalogService({
      db: globalDb,
      settings,
      logger,
      credentials: new SecureCredentialService({ settings, safeStorage, logger, env: {} })
    })
    const actId = randomUUID()
    sceneId = randomUUID()
    otherSceneId = randomUUID()
    slotIds = [randomUUID(), randomUUID(), randomUUID()]
    otherSlotId = randomUUID()
    session.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Main scene' })
    session.execute(projectId, {
      type: 'scene.create',
      sceneId: otherSceneId,
      actId,
      name: 'Other scene'
    })
    for (const [index, slotId] of slotIds.entries()) {
      session.execute(projectId, {
        type: 'slot.create',
        slotId,
        sceneId,
        name: `Clip ${index + 1}`
      })
    }
    session.execute(projectId, {
      type: 'slot.create',
      slotId: otherSlotId,
      sceneId: otherSceneId,
      name: 'Other clip'
    })
    const imported = await media.importFiles(projectId, [audioFixture, videoFixture])
    audioAsset = imported[0]!.asset as Asset
    videoAsset = imported[1]!.asset as Asset
    queues = []
  })

  afterEach(async () => {
    for (const queue of queues) queue.dispose()
    await new Promise((resolve) => setTimeout(resolve, 20))
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const execute = (command: ProjectCommand): ProjectSnapshot => session.execute(projectId, command)

  const place = (target: AudioPlacementTarget, placementId = randomUUID()) =>
    execute({
      type: 'audio.place',
      placementId,
      target,
      assetId: audioAsset.id
    }).audioPlacements.find(({ id }) => id === placementId)!

  it('places clip, range, scene, and project music and round-trips edits and restore', () => {
    const clip = place({ kind: 'clip', clipSlotId: slotIds[0]! })
    const range = place({
      kind: 'range',
      startClipSlotId: slotIds[0]!,
      endClipSlotId: slotIds[2]!
    })
    const scene = place({ kind: 'scene', sceneId })
    const project = place({ kind: 'project' })
    expect(
      execute({
        type: 'audio.updatePlacement',
        placementId: range.id,
        patch: {
          trimStartSeconds: 1.25,
          trimEndSeconds: 8.5,
          loop: true,
          volume: 0.4,
          fadeInSeconds: 0.75,
          fadeOutSeconds: 1.5
        }
      }).audioPlacements.find(({ id }) => id === range.id)
    ).toMatchObject({
      trimStartSeconds: 1.25,
      trimEndSeconds: 8.5,
      loop: true,
      volume: 0.4,
      fadeInSeconds: 0.75,
      fadeOutSeconds: 1.5
    })
    const removed = execute({ type: 'audio.remove', placementId: clip.id })
    expect(removed.audioPlacements.map(({ id }) => id)).not.toContain(clip.id)
    const restored = execute({ type: 'audio.restore', snapshot: clip })
    expect(restored.audioPlacements.map(({ id }) => id)).toEqual(
      expect.arrayContaining([clip.id, range.id, scene.id, project.id])
    )
    expect(restored.audioPlacements.find(({ id }) => id === clip.id)).toEqual(clip)
  })

  it('rejects non-audio assets and cross-scene ranges', () => {
    captureAppError(
      () =>
        execute({
          type: 'audio.place',
          placementId: randomUUID(),
          target: { kind: 'clip', clipSlotId: slotIds[0]! },
          assetId: videoAsset.id
        }),
      'INVALID_INPUT'
    )
    captureAppError(
      () =>
        execute({
          type: 'audio.place',
          placementId: randomUUID(),
          target: {
            kind: 'range',
            startClipSlotId: slotIds[0]!,
            endClipSlotId: otherSlotId
          },
          assetId: audioAsset.id
        }),
      'INVALID_INPUT'
    )
  })

  it('keeps range binding on reorder and blocks deleting an endpoint with placement details', () => {
    const placement = place({
      kind: 'range',
      startClipSlotId: slotIds[0]!,
      endClipSlotId: slotIds[2]!
    })
    const reordered = execute({
      type: 'slot.move',
      slotId: slotIds[0]!,
      sceneId,
      orderKey: 'zz'
    })
    expect(reordered.audioPlacements.find(({ id }) => id === placement.id)?.target).toEqual(
      placement.target
    )
    const error = captureAppError(
      () => execute({ type: 'slot.delete', slotId: slotIds[2]! }),
      'CONFLICT'
    )
    expect(error.details).toEqual({
      blockers: [{ id: placement.id, targetKind: 'range' }]
    })
  })

  it('blocks asset deletion with a descriptive music placement reference', async () => {
    const placement = place({ kind: 'scene', sceneId })
    expect(media.listReferences(projectId, audioAsset.id)).toContainEqual({
      kind: 'audio_placement',
      id: placement.id,
      label: 'Music placement (scene "Main scene")'
    })
    try {
      await media.permanentlyDeleteAsset(projectId, audioAsset.id)
      expect.fail('Expected asset deletion to be blocked')
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect(error).toMatchObject({ code: 'CONFLICT' })
      expect((error as AppError).details).toEqual({
        blockers: [
          {
            kind: 'audio_placement',
            id: placement.id,
            label: 'Music placement (scene "Main scene")'
          }
        ]
      })
    }
  })

  it('round-trips audio preference and validates replacement audio', () => {
    expect(session.getSnapshot(projectId).clipSlots[0]).toMatchObject({
      audioPreference: 'model-audio',
      replacementAudioAssetId: null
    })
    let snapshot = execute({
      type: 'slot.setAudioPreference',
      slotId: slotIds[0]!,
      preference: 'replacement',
      replacementAudioAssetId: audioAsset.id
    })
    expect(snapshot.clipSlots.find(({ id }) => id === slotIds[0])).toMatchObject({
      audioPreference: 'replacement',
      replacementAudioAssetId: audioAsset.id
    })
    snapshot = execute({
      type: 'slot.setAudioPreference',
      slotId: slotIds[0]!,
      preference: 'mix',
      replacementAudioAssetId: audioAsset.id
    })
    expect(snapshot.clipSlots.find(({ id }) => id === slotIds[0])?.audioPreference).toBe('mix')
    snapshot = execute({
      type: 'slot.setAudioPreference',
      slotId: slotIds[0]!,
      preference: 'muted',
      replacementAudioAssetId: null
    })
    expect(snapshot.clipSlots.find(({ id }) => id === slotIds[0])).toMatchObject({
      audioPreference: 'muted',
      replacementAudioAssetId: null
    })
    captureAppError(
      () => execute({ type: 'slot.setAudioPreference', slotId: slotIds[1]!, preference: 'mix' }),
      'INVALID_INPUT'
    )
    captureAppError(
      () =>
        execute({
          type: 'slot.setAudioPreference',
          slotId: slotIds[1]!,
          preference: 'replacement',
          replacementAudioAssetId: videoAsset.id
        }),
      'INVALID_INPUT'
    )
  })

  it('resolves audio capabilities by input semantics and explicit fallback priority', () => {
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
                VALUES (?, 'audio-all', 'Audio all', 'audio', 1)`
      )
      .run(AUDIO_FAMILY)
    for (const capability of [
      'text-to-music',
      'text-to-speech',
      'voice-design',
      'audio-to-audio',
      'speech-to-speech',
      'video-to-music'
    ]) {
      globalDb
        .prepare(
          `INSERT INTO model_endpoints (
           endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
           fetched_at, input_mapping, output_mapping, manual_overrides
         ) VALUES (?, ?, ?, 'active', '{}', 'fp', ?, '{}', '{}', '{}')`
        )
        .run(`test/${capability}`, AUDIO_FAMILY, capability, new Date(0).toISOString())
    }
    const base = {
      hasFirstFrame: false,
      hasLastFrame: false,
      referenceImageCount: 0,
      hasReferenceVideo: false,
      hasSourceAudio: false
    }
    expect(catalog.resolveEndpointForRequest(AUDIO_FAMILY, 'audio', base)).toMatchObject({
      capability: 'text-to-music'
    })
    expect(
      catalog.resolveEndpointForRequest(AUDIO_FAMILY, 'audio', {
        ...base,
        hasReferenceVideo: true
      })
    ).toMatchObject({ capability: 'video-to-music' })
    expect(
      catalog.resolveEndpointForRequest(AUDIO_FAMILY, 'audio', {
        ...base,
        hasSourceAudio: true
      })
    ).toMatchObject({ capability: 'audio-to-audio' })
    globalDb
      .prepare("UPDATE model_endpoints SET status = 'unavailable' WHERE capability = ?")
      .run('text-to-music')
    expect(catalog.resolveEndpointForRequest(AUDIO_FAMILY, 'audio', base)).toMatchObject({
      capability: 'text-to-speech'
    })
    globalDb
      .prepare("UPDATE model_endpoints SET status = 'unavailable' WHERE capability = ?")
      .run('text-to-speech')
    expect(catalog.resolveEndpointForRequest(AUDIO_FAMILY, 'audio', base)).toMatchObject({
      capability: 'voice-design'
    })
    globalDb
      .prepare("UPDATE model_endpoints SET status = 'unavailable' WHERE capability = ?")
      .run('audio-to-audio')
    expect(
      catalog.resolveEndpointForRequest(AUDIO_FAMILY, 'audio', {
        ...base,
        hasSourceAudio: true
      })
    ).toMatchObject({ capability: 'speech-to-speech' })
  })

  it('ingests a generated audio asset without touching slots for a free owner', async () => {
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
                VALUES (?, 'audio-queue', 'Audio queue', 'audio', 1)`
      )
      .run(AUDIO_FAMILY)
    globalDb
      .prepare(
        `INSERT INTO model_endpoints (
         endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
         fetched_at, input_mapping, output_mapping, manual_overrides
       ) VALUES (?, ?, 'text-to-music', 'active', '{}', 'audio-fp', ?, '{}', '{}', '{}')`
      )
      .run(AUDIO_ENDPOINT, AUDIO_FAMILY, new Date(0).toISOString())
    const before = session.getSnapshot(projectId).clipSlots
    const queue = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter: createFakeAdapter({ fixtureFor: () => audioFixture }),
      logger,
      emit: () => undefined,
      pollIntervalMs: 5,
      slowPollIntervalMs: 10
    })
    queues.push(queue)
    const request: SubmitGenerationRequest = {
      projectId,
      ownerType: 'free',
      ownerId: null,
      mediaKind: 'audio',
      familyId: AUDIO_FAMILY,
      endpointId: AUDIO_ENDPOINT,
      capability: 'text-to-music',
      providerInput: { prompt: 'Cinematic strings', media_kind: 'audio' },
      uploads: [],
      provenance: {
        promptLayers: [],
        effectivePrompt: 'Cinematic strings',
        referenceRevisionIds: [],
        normalizedSettings: {}
      },
      displayName: 'Generated score',
      attachToSlot: false
    }
    const submitted = queue.submit(request)
    const job: GenerationJob = await untilTerminal(queue, projectId, submitted.id)
    expect(job).toMatchObject({ state: 'succeeded', ownerType: 'free', ownerId: null })
    expect(
      media.listAssets(projectId).find(({ asset }) => asset.id === job.resultAssetId)?.asset
    ).toMatchObject({ kind: 'audio', displayName: 'Generated score', origin: 'generated' })
    expect(session.getSnapshot(projectId).clipSlots).toEqual(before)
  })
})
