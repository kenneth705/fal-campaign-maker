import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
import { EntityService } from '@main/services/entities'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { VoiceService } from '@main/services/voices'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { submitGenerationRequestSchema } from '@shared/domain/jobs'
import { AppError } from '@shared/ipc/envelope'

let fixtureRoot: string
let wavFixture: string
let imageFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-voice-fixture-'))
  wavFixture = join(fixtureRoot, 'voice.wav')
  imageFixture = join(fixtureRoot, 'image.png')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=330:duration=0.4',
    '-ar',
    '16000',
    wavFixture
  ])
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=16x16',
    '-frames:v',
    '1',
    imageFixture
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
    await new Promise((accept) => setTimeout(accept, 5))
  }
  throw new Error('Timed out waiting for generation job')
}

describe('Voice Library backend', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let settings: SettingsRepository
  let logger: Logger
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let catalog: CatalogService
  let voices: VoiceService
  let projectId: string
  let queues: GenerationQueue[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-voices-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    settings = new SettingsRepository(globalDb)
    logger = createLogger({ dir: workspace.logsDir, name: 'voices-test' })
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
    projectId = projects.create('Voices').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    entities = new EntityService({ session, media, logger })
    catalog = new CatalogService({
      db: globalDb,
      settings,
      logger,
      credentials: new SecureCredentialService({ settings, safeStorage, logger, env: {} })
    })
    catalog.seedFromFixtures(resolve(process.cwd(), 'resources/catalog-seed'))
    voices = new VoiceService({ session, media, catalog, logger })
    queues = []
  })

  afterEach(async () => {
    for (const queue of queues) queue.dispose()
    await new Promise((accept) => setTimeout(accept, 20))
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const familyFor = (endpointId: string) =>
    catalog
      .listFamilies()
      .find((family) => family.endpoints.some((endpoint) => endpoint.endpointId === endpointId))!

  it('creates, edits, assigns, unassigns, validates characters, and preselects a sample', async () => {
    const profile = voices.create(projectId, '  Narrator  ', 'Initial')
    expect(profile.voice).toMatchObject({ name: 'Narrator', description: 'Initial' })
    expect(profile.revisions).toEqual([])
    voices.rename(projectId, profile.voice.id, 'Guide')
    voices.setDescription(projectId, profile.voice.id, 'Calm and clear')

    const character = entities.create(projectId, 'character', 'Mara').entity
    const location = entities.create(projectId, 'location', 'Harbor').entity
    expect(() => voices.assignCharacter(projectId, profile.voice.id, randomUUID())).toThrowError(
      expect.objectContaining<Partial<AppError>>({ code: 'NOT_FOUND' })
    )
    expect(() => voices.assignCharacter(projectId, profile.voice.id, location.id)).toThrowError(
      expect.objectContaining<Partial<AppError>>({ code: 'NOT_FOUND' })
    )
    voices.assignCharacter(projectId, profile.voice.id, character.id)
    expect(voices.list(projectId)[0]?.voice).toMatchObject({
      name: 'Guide',
      description: 'Calm and clear',
      assignedCharacterIds: [character.id]
    })

    const imported = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    expect(voices.getVoiceSampleRevision(projectId, character.id)).toEqual({
      voiceId: profile.voice.id,
      revisionId: imported.id,
      audioRevisionId: imported.sourceAudioRevisionIds[0]
    })
    voices.unassignCharacter(projectId, profile.voice.id, character.id)
    expect(voices.list(projectId)[0]?.voice.assignedCharacterIds).toEqual([])
    expect(voices.getVoiceSampleRevision(projectId, character.id)).toBeNull()
  })

  it('prepares an explicit stock sample and lands a reusable preset voice revision', async () => {
    const profile = voices.create(projectId, 'Guide')
    const family = familyFor('fal-ai/elevenlabs/tts/eleven-v3')
    catalog.setFamilyEnabled(family.id, true)
    const request = voices.preparePresetJob(projectId, profile.voice.id, family.id, 'Rachel')
    expect(submitGenerationRequestSchema.parse(request)).toMatchObject({
      ownerType: 'voice',
      capability: 'text-to-speech',
      ownerId: profile.voice.id
    })
    expect(voices.list(projectId)[0]!.revisions).toHaveLength(0)
    expect(() =>
      voices.preparePresetJob(projectId, profile.voice.id, family.id, 'Unavailable')
    ).toThrow(/available stock voice/)
    const imported = (await media.importFiles(projectId, [wavFixture]))[0]!
    expect(imported.ok).toBe(true)
    voices.onVoiceResult({
      projectId,
      voiceId: profile.voice.id,
      jobId: randomUUID(),
      capability: 'text-to-speech',
      familyId: family.id,
      sourceAudioRevisionIds: [],
      previewAssetId: imported.asset!.id,
      providerOutputMetadata: {},
      normalizedSettings: { presetVoice: 'Rachel' }
    })
    expect(voices.list(projectId)[0]!.revisions[0]).toMatchObject({
      source: 'preset',
      providerVoiceId: 'Rachel',
      previewAssetId: imported.asset!.id
    })
    expect(voices.getVoiceSampleForVoice(projectId, profile.voice.id)).toBeTruthy()
  })

  it('ingests imported and recorded revisions with real bytes and switches the active revision', async () => {
    const profile = voices.create(projectId, 'Performer')
    const imported = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    const bytes = readFileSync(wavFixture)
    const recorded = await voices.addRecordedRevision(
      projectId,
      profile.voice.id,
      bytes,
      'audio/wav'
    )
    expect(recorded).toMatchObject({ source: 'recorded', version: 2 })
    const recordedFile = media.getRevisionFile(projectId, recorded.sourceAudioRevisionIds[0]!)
    expect(existsSync(recordedFile.absolutePath)).toBe(true)
    expect(readFileSync(recordedFile.absolutePath)).toEqual(bytes)
    expect(
      projectDb.prepare('SELECT origin FROM assets WHERE id = ?').get(recorded.previewAssetId!)
    ).toEqual({ origin: 'recorded' })

    voices.setActiveRevision(projectId, profile.voice.id, imported.id)
    expect(voices.list(projectId)[0]?.voice.activeRevisionId).toBe(imported.id)
    voices.setActiveRevision(projectId, profile.voice.id, recorded.id)
    expect(voices.list(projectId)[0]?.voice.activeRevisionId).toBe(recorded.id)
  })

  it('creates voice revisions from project audio on independent lineages, with optional spans', async () => {
    const sourceImport = (await media.importFiles(projectId, [wavFixture]))[0]
    expect(sourceImport?.ok).toBe(true)
    const sourceAsset = sourceImport!.asset!
    const profile = voices.create(projectId, 'Stem voice')

    const whole = await voices.addRevisionFromProjectMedia(projectId, profile.voice.id, {
      revisionId: sourceAsset.activeRevisionId
    })
    const wholeSourceRevisionId = whole.sourceAudioRevisionIds[0]!
    const wholeLineage = projectDb
      .prepare('SELECT asset_id, duration_seconds FROM asset_revisions WHERE id = ?')
      .get<{ asset_id: string; duration_seconds: number | null }>(wholeSourceRevisionId)
    expect(whole).toMatchObject({ source: 'imported', version: 1 })
    expect(wholeLineage?.asset_id).not.toBe(sourceAsset.id)
    expect(whole.previewAssetId).toBe(wholeLineage?.asset_id)
    expect(wholeLineage?.duration_seconds).toBeGreaterThan(0.35)

    const cut = await voices.addRevisionFromProjectMedia(projectId, profile.voice.id, {
      revisionId: sourceAsset.activeRevisionId,
      spanStart: 0.1,
      spanEnd: 0.3
    })
    const cutLineage = projectDb
      .prepare('SELECT asset_id, duration_seconds FROM asset_revisions WHERE id = ?')
      .get<{ asset_id: string; duration_seconds: number | null }>(cut.sourceAudioRevisionIds[0]!)
    expect(cut).toMatchObject({ source: 'imported', version: 2 })
    expect(cutLineage?.asset_id).not.toBe(sourceAsset.id)
    expect(cutLineage?.asset_id).not.toBe(wholeLineage?.asset_id)
    expect(cutLineage?.duration_seconds).toBeGreaterThanOrEqual(0.19)
    expect(cutLineage?.duration_seconds).toBeLessThanOrEqual(0.21)
  })

  it('rejects non-audio, missing, malformed, and near-empty project-media samples', async () => {
    const profile = voices.create(projectId, 'Validated voice')
    const imageImport = (await media.importFiles(projectId, [imageFixture]))[0]
    expect(imageImport?.ok).toBe(true)

    await expect(
      voices.addRevisionFromProjectMedia(projectId, profile.voice.id, {
        revisionId: imageImport!.asset!.activeRevisionId
      })
    ).rejects.toMatchObject<Partial<AppError>>({ code: 'INVALID_INPUT' })
    await expect(
      voices.addRevisionFromProjectMedia(projectId, profile.voice.id, {
        revisionId: randomUUID()
      })
    ).rejects.toMatchObject<Partial<AppError>>({ code: 'NOT_FOUND' })

    const sourceImport = (await media.importFiles(projectId, [wavFixture]))[0]
    await expect(
      voices.addRevisionFromProjectMedia(projectId, profile.voice.id, {
        revisionId: sourceImport!.asset!.activeRevisionId,
        spanStart: 0.1
      })
    ).rejects.toMatchObject<Partial<AppError>>({ code: 'INVALID_INPUT' })
    await expect(
      voices.addRevisionFromProjectMedia(projectId, profile.voice.id, {
        revisionId: sourceImport!.asset!.activeRevisionId,
        spanStart: 0,
        spanEnd: 0.001
      })
    ).rejects.toMatchObject<Partial<AppError>>({
      code: 'INVALID_INPUT',
      details: { durationSeconds: expect.any(Number) }
    })
  })

  it('resolves character voice samples for video reference audio, with real durations', async () => {
    const character = entities.create(projectId, 'character', 'Rob').entity
    const profile = voices.create(projectId, 'Rob')
    // No sample yet: an assigned voice with no audio must not be offered.
    voices.assignCharacter(projectId, profile.voice.id, character.id)
    expect(await voices.listCharacterVoiceSamples(projectId)).toEqual([])

    const imported = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    const [sample] = await voices.listCharacterVoiceSamples(projectId)
    expect(sample).toMatchObject({
      characterId: character.id,
      voiceId: profile.voice.id,
      voiceName: 'Rob'
    })
    // Resolved through the preview asset, which for an imported voice is the
    // ingested audio itself. (A designed/cloned voice has no source audio at
    // all — only the preview — which is why this path is not the dialogue
    // service's source-audio lookup.)
    expect(sample!.revisionId).toBe(imported.sourceAudioRevisionIds[0])
    // Duration comes from the ingest probe — selectVoiceReferences enforces the
    // 2-15s window with it, so it must actually be populated.
    expect(sample!.durationSeconds).toBeGreaterThan(0)
    expect(media.getRevisionFile(projectId, sample!.revisionId).absolutePath).toBeTruthy()

    // Unassigning removes the character from the reference-audio pool.
    voices.unassignCharacter(projectId, profile.voice.id, character.id)
    expect(await voices.listCharacterVoiceSamples(projectId)).toEqual([])
  })

  it('probes and persists a missing character voice sample duration', async () => {
    const character = entities.create(projectId, 'character', 'Rob').entity
    const profile = voices.create(projectId, 'Rob')
    voices.assignCharacter(projectId, profile.voice.id, character.id)
    const imported = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    const revisionId = imported.sourceAudioRevisionIds[0]!
    projectDb
      .prepare('UPDATE asset_revisions SET duration_seconds = NULL WHERE id = ?')
      .run(revisionId)

    const [sample] = await voices.listCharacterVoiceSamples(projectId)
    expect(sample?.durationSeconds).toBeGreaterThan(0)
    expect(
      projectDb
        .prepare('SELECT duration_seconds FROM asset_revisions WHERE id = ?')
        .get<{ duration_seconds: number | null }>(revisionId)?.duration_seconds
    ).toBe(sample?.durationSeconds)
  })

  it('prepares real mapped jobs, creates a queue result revision, and guards referenced deletion', async () => {
    const profile = voices.create(projectId, 'Synthetic')
    const imported = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    const sourceAudioRevisionId = imported.sourceAudioRevisionIds[0]!
    const cloneFamily = familyFor('fal-ai/minimax/voice-clone')
    const clone = voices.prepareCloneJob(
      projectId,
      profile.voice.id,
      cloneFamily.id,
      sourceAudioRevisionId
    )
    expect(submitGenerationRequestSchema.safeParse(clone).success).toBe(true)
    const cloneMapping = catalog.getEndpointMapping(clone.endpointId)
    expect(clone.uploads).toEqual([
      {
        payloadPath: cloneMapping.controls.find(({ control }) => control === 'sourceAudio')!.path,
        revisionId: sourceAudioRevisionId
      }
    ])

    // The clone preview IS the reference clip attached to video generation,
    // so it speaks the sample line rather than the provider's stock preview.
    const clonePath = cloneMapping.controls.find(({ control }) => control === 'text')!.path
    expect(clone.providerInput[clonePath]).toBe('This is a voice sample of Synthetic.')

    const designFamily = familyFor('fal-ai/minimax/voice-design')
    const design = voices.prepareDesignJob(
      projectId,
      profile.voice.id,
      designFamily.id,
      'Warm, weathered contralto'
    )
    expect(submitGenerationRequestSchema.safeParse(design).success).toBe(true)
    const designMapping = catalog.getEndpointMapping(design.endpointId)
    const designPath = designMapping.controls.find(({ control }) => control === 'prompt')!.path
    expect(design.providerInput[designPath]).toBe('Warm, weathered contralto')
    // preview_text is REQUIRED by minimax voice-design. Sending the job without
    // it was a 422 at fal — the reason the Design button never worked.
    const previewControl = designMapping.controls.find(({ control }) => control === 'previewText')!
    expect(previewControl.required).toBe(true)
    expect(design.providerInput[previewControl.path]).toBe('This is a voice sample of Synthetic.')
    expect(
      voices.prepareDesignJob(
        projectId,
        profile.voice.id,
        designFamily.id,
        'Warm, weathered contralto',
        'Custom line.'
      ).providerInput[previewControl.path]
    ).toBe('Custom line.')

    const baseAdapter = createFakeAdapter({ fixtureFor: () => wavFixture })
    const adapter = {
      ...baseAdapter,
      result: async () => ({
        audio: { url: 'fake://result/audio/voice-job' },
        custom_voice_id: 'minimax-provider-voice'
      })
    }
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
    queue.registerCompletionHandler('voice', (event) => voices.onGenerationCompletion(event))
    queues.push(queue)
    const submitted = queue.submit(design)
    const completed = await until(
      () => queue.get(projectId, submitted.id),
      (job) => ['succeeded', 'failed'].includes(job.state)
    )
    expect(completed.state).toBe('succeeded')
    const generated = voices
      .list(projectId)[0]!
      .revisions.find(({ source }) => source === 'designed')!
    expect(generated).toMatchObject({
      modelFamilyId: designFamily.id,
      previewAssetId: completed.resultAssetId,
      providerVoiceId: 'minimax-provider-voice',
      designPrompt: 'Warm, weathered contralto'
    })
    expect(voices.list(projectId)[0]?.voice.activeRevisionId).toBe(generated.id)

    const actId = randomUUID()
    const sceneId = randomUUID()
    const slotId = randomUUID()
    session.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    session.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Scene' })
    session.execute(projectId, { type: 'slot.create', slotId, sceneId, name: 'Speech' })
    projectDb
      .prepare('UPDATE clip_slots SET replacement_audio_asset_id = ? WHERE id = ?')
      .run(generated.previewAssetId, slotId)
    expect(() => voices.delete(projectId, profile.voice.id)).toThrowError(
      expect.objectContaining<Partial<AppError>>({ code: 'CONFLICT' })
    )
    projectDb
      .prepare('UPDATE clip_slots SET replacement_audio_asset_id = NULL WHERE id = ?')
      .run(slotId)
    const retainedAssetIds = voices
      .list(projectId)[0]!
      .revisions.map(({ previewAssetId }) => previewAssetId)
      .filter((assetId): assetId is string => Boolean(assetId))
    voices.delete(projectId, profile.voice.id)
    expect(voices.list(projectId)).toEqual([])
    for (const assetId of retainedAssetIds) {
      expect(projectDb.prepare('SELECT 1 FROM assets WHERE id = ?').get(assetId)).toBeTruthy()
    }
  })
})
