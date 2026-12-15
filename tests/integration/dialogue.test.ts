import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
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
import { DialogueService } from '@main/services/dialogue'
import { EntityService } from '@main/services/entities'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { VoiceService } from '@main/services/voices'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { DialogueScriptWithLines } from '@shared/domain/dialogue'
import type { ProjectCommand } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'

let fixtureRoot: string
let wavFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-dialogue-fixture-'))
  wavFixture = join(fixtureRoot, 'voice.wav')
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=370:duration=0.3',
    '-ar',
    '16000',
    wavFixture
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
  throw new Error('Timed out waiting for dialogue generation')
}

describe('durable multi-speaker dialogue backend', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let settings: SettingsRepository
  let logger: Logger
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let voices: VoiceService
  let catalog: CatalogService
  let dialogue: DialogueService
  let projectId: string
  let queues: GenerationQueue[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-dialogue-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    settings = new SettingsRepository(globalDb)
    logger = createLogger({ dir: workspace.logsDir, name: 'dialogue-test' })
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
    projectId = projects.create('Dialogue').id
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
    dialogue = new DialogueService({ session, voices, catalog, logger })
    queues = []
  })

  afterEach(async () => {
    for (const queue of queues) queue.dispose()
    await new Promise((accept) => setTimeout(accept, 20))
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const execute = (command: ProjectCommand) => session.execute(projectId, command)
  const familyFor = (endpointId: string) =>
    catalog
      .listFamilies()
      .find((family) => family.endpoints.some((endpoint) => endpoint.endpointId === endpointId))!

  const scriptSnapshot = (scriptId: string): DialogueScriptWithLines => {
    const value = session
      .getSnapshot(projectId)
      .dialogueScripts.find(({ script }) => script.id === scriptId)
    if (!value) throw new Error('Dialogue script fixture not found')
    return value
  }

  it('round-trips script and line CRUD/restores with deterministic snapshot ordering', () => {
    const scriptId = randomUUID()
    const firstId = randomUUID()
    const secondId = randomUUID()
    execute({ type: 'dialogue.createScript', scriptId, name: '  Opening  ' })
    execute({ type: 'dialogue.addLine', lineId: firstId, scriptId, text: 'First' })
    let snapshot = execute({
      type: 'dialogue.addLine',
      lineId: secondId,
      scriptId,
      text: 'Third',
      direction: 'quietly'
    })
    const [first] = snapshot.dialogueScripts[0]!.lines
    snapshot = execute({
      type: 'dialogue.moveLine',
      lineId: secondId,
      orderKey: keyBetween(null, first!.orderKey)
    })
    execute({
      type: 'dialogue.updateLine',
      lineId: secondId,
      patch: { text: 'Second', direction: null }
    })
    execute({ type: 'dialogue.renameScript', scriptId, name: 'Opening scene' })
    expect(scriptSnapshot(scriptId)).toMatchObject({
      script: { name: 'Opening scene' },
      lines: [
        { id: secondId, text: 'Second', direction: null },
        { id: firstId, text: 'First' }
      ]
    })

    const lineRestore = scriptSnapshot(scriptId).lines[0]!
    execute({ type: 'dialogue.removeLine', lineId: lineRestore.id })
    execute({ type: 'dialogue.restoreLine', snapshot: lineRestore })
    expect(scriptSnapshot(scriptId).lines[0]).toEqual(lineRestore)

    const restore = scriptSnapshot(scriptId)
    execute({ type: 'dialogue.deleteScript', scriptId })
    expect(session.getSnapshot(projectId).dialogueScripts).toEqual([])
    execute({ type: 'dialogue.restoreScript', snapshot: restore })
    expect(scriptSnapshot(scriptId)).toEqual(restore)
  })

  it('rejects generation with an actionable list of unassigned lines', () => {
    const scriptId = randomUUID()
    const lineId = randomUUID()
    execute({ type: 'dialogue.createScript', scriptId, name: 'Missing voices' })
    execute({ type: 'dialogue.addLine', lineId, scriptId, text: 'Who am I?' })
    const family = familyFor('resemble-ai/chatterboxhd/text-to-speech')
    try {
      dialogue.prepareDialogueJobs(projectId, scriptId, family.id)
      expect.fail('Expected unassigned dialogue validation')
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect(error).toMatchObject({ code: 'INVALID_INPUT' })
      expect((error as Error).message).toContain(`line 1 (${lineId})`)
    }
  })

  it('prepares per-line requests with a real voice-sample mapping', async () => {
    const scriptId = randomUUID()
    const character = entities.create(projectId, 'character', 'Mara').entity
    const profile = voices.create(projectId, 'Mara voice')
    const revision = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    voices.assignCharacter(projectId, profile.voice.id, character.id)
    execute({ type: 'dialogue.createScript', scriptId, name: 'Fallback' })
    execute({
      type: 'dialogue.addLine',
      lineId: randomUUID(),
      scriptId,
      characterId: character.id,
      text: 'Come with me.',
      direction: 'urgent'
    })
    execute({
      type: 'dialogue.addLine',
      lineId: randomUUID(),
      scriptId,
      voiceRevisionId: revision.id,
      text: 'Now.'
    })

    // chatterboxhd exposes BOTH a stock-voice enum and an uploadable sample;
    // per-line TTS needs the sample. Kokoro/ElevenLabs have only the enum.
    const family = familyFor('resemble-ai/chatterboxhd/text-to-speech')
    const prepared = dialogue.prepareDialogueJobs(projectId, scriptId, family.id)
    const mapping = catalog.getEndpointMapping('resemble-ai/chatterboxhd/text-to-speech')
    const voicePath = mapping.controls.find(({ control }) => control === 'voiceSample')!.path
    const textPath = mapping.controls.find(({ control }) => control === 'text')!.path
    expect(prepared.mode).toBe('per-line')
    expect(prepared.requests).toHaveLength(2)
    expect(prepared.requests[0]).toMatchObject({
      ownerType: 'dialogue',
      ownerId: scriptId,
      providerInput: { [textPath]: '[urgent] Come with me.' },
      uploads: [{ payloadPath: voicePath, revisionId: revision.sourceAudioRevisionIds[0] }]
    })
  })

  it('refuses a preset-only TTS family instead of speaking in the wrong voice', async () => {
    const scriptId = randomUUID()
    const profile = voices.create(projectId, 'Mara voice')
    const revision = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    execute({ type: 'dialogue.createScript', scriptId, name: 'Preset only' })
    execute({
      type: 'dialogue.addLine',
      lineId: randomUUID(),
      scriptId,
      voiceRevisionId: revision.id,
      text: 'Come with me.'
    })

    // Kokoro's `voice` is an enum of ITS OWN voice names, not an upload slot.
    // Sending the sample there used to look fine locally and fail at fal.
    const family = familyFor('fal-ai/kokoro/american-english')
    expect(() => dialogue.prepareDialogueJobs(projectId, scriptId, family.id)).toThrow(
      /only speaks in its own preset voices/
    )
  })

  it('builds the real ElevenLabs inputs array and requires cloned provider voice IDs', async () => {
    const scriptId = randomUUID()
    const first = voices.create(projectId, 'Aria')
    const second = voices.create(projectId, 'Roger')
    const firstRevision = await voices.addImportedRevision(projectId, first.voice.id, wavFixture)
    const secondRevision = await voices.addImportedRevision(projectId, second.voice.id, wavFixture)
    execute({ type: 'dialogue.createScript', scriptId, name: 'Two speakers' })
    execute({
      type: 'dialogue.addLine',
      lineId: randomUUID(),
      scriptId,
      voiceRevisionId: firstRevision.id,
      text: 'Welcome.',
      direction: 'warmly'
    })
    execute({
      type: 'dialogue.addLine',
      lineId: randomUUID(),
      scriptId,
      voiceRevisionId: secondRevision.id,
      text: 'Thank you.'
    })
    const family = familyFor('fal-ai/elevenlabs/text-to-dialogue/eleven-v3')
    expect(() => dialogue.prepareDialogueJobs(projectId, scriptId, family.id)).toThrowError(
      /clone the voice first/
    )
    projectDb
      .prepare('UPDATE voice_revisions SET provider_voice_id = ? WHERE id = ?')
      .run('provider-aria', firstRevision.id)
    projectDb
      .prepare('UPDATE voice_revisions SET provider_voice_id = ? WHERE id = ?')
      .run('provider-roger', secondRevision.id)
    const prepared = dialogue.prepareDialogueJobs(projectId, scriptId, family.id)
    expect(prepared).toMatchObject({
      mode: 'multi-speaker',
      requests: [
        {
          providerInput: {
            inputs: [
              { text: '[warmly] Welcome.', voice: 'provider-aria' },
              { text: 'Thank you.', voice: 'provider-roger' }
            ]
          },
          uploads: [],
          displayName: 'Two speakers (dialogue)'
        }
      ]
    })
  })

  it('records ordered assets only after a per-line batch succeeds and deletion retains them', async () => {
    const scriptId = randomUUID()
    const profile = voices.create(projectId, 'Batch voice')
    const revision = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    execute({ type: 'dialogue.createScript', scriptId, name: 'Generated group' })
    for (const text of ['One.', 'Two.']) {
      execute({
        type: 'dialogue.addLine',
        lineId: randomUUID(),
        scriptId,
        voiceRevisionId: revision.id,
        text
      })
    }
    const family = familyFor('resemble-ai/chatterboxhd/text-to-speech')
    const prepared = dialogue.prepareDialogueJobs(projectId, scriptId, family.id)
    const queue = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter: createFakeAdapter({ fixtureFor: () => wavFixture }),
      logger,
      emit: () => undefined,
      pollIntervalMs: 5,
      slowPollIntervalMs: 10
    })
    queue.registerCompletionHandler('dialogue', (event) => dialogue.onGenerationCompletion(event))
    queues.push(queue)
    const jobs = queue.submitBatch(prepared.requests)
    await until(
      () => jobs.map(({ id }) => queue.get(projectId, id)),
      (current) => current.every(({ state }) => state === 'succeeded' || state === 'failed')
    )
    const completed = jobs.map(({ id }) => queue.get(projectId, id))
    expect(completed.map(({ state }) => state)).toEqual(['succeeded', 'succeeded'])
    const assetIds = completed.map(({ resultAssetId }) => resultAssetId as string)
    expect(
      JSON.parse(
        projectDb
          .prepare('SELECT last_generated_asset_ids FROM dialogue_scripts WHERE id = ?')
          .get<{ last_generated_asset_ids: string }>(scriptId)!.last_generated_asset_ids
      )
    ).toEqual(assetIds)

    execute({ type: 'dialogue.deleteScript', scriptId })
    for (const assetId of assetIds) {
      expect(projectDb.prepare('SELECT 1 FROM assets WHERE id = ?').get(assetId)).toBeTruthy()
    }
  })
})
