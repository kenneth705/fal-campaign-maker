import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { safeStorage } from 'electron'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { createFakeAdapter } from '@main/generation/adapter'
import { GenerationQueue } from '@main/generation/queue'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import { EntityService } from '@main/services/entities'
import { createLogger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectService } from '@main/services/projects'
import { ProjectSessionService } from '@main/services/project-session'
import { VoiceService } from '@main/services/voices'
import { ProductionOperationsService } from '@main/services/production-operations'
import { VoiceoverService } from '@main/services/voiceover'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'

// actBrief runs raw SQL against the live project schema. It shipped once with
// invented column names (prompt_text / default_settings) and only failed when a
// user clicked the button — the parse tests could not catch it. This exercises
// the real query against real migrated tables.

let fixtureRoot: string
let wavFixture: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-voiceover-fixture-'))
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

describe('VoiceoverService', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let session: ProjectSessionService
  let voiceover: VoiceoverService
  let voices: VoiceService
  let catalog: CatalogService
  let media: MediaService
  let entities: EntityService
  let settings: SettingsRepository
  let logger: ReturnType<typeof createLogger>
  let queues: GenerationQueue[]
  let cloneCalls: Array<{ endpointId: string; input: Record<string, unknown> }>
  let narrationOutputs: string[]
  let narrationOutputIndex: number
  let projectId: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-voiceover-test-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    settings = new SettingsRepository(globalDb)
    logger = createLogger({ dir: workspace.logsDir, name: 'voiceover-test' })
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
    projectId = projects.create('Narrated').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    catalog = new CatalogService({
      db: globalDb,
      settings,
      logger,
      credentials: new SecureCredentialService({ settings, safeStorage, logger, env: {} })
    })
    catalog.seedFromFixtures(resolve(process.cwd(), 'resources/catalog-seed'))
    media = new MediaService({ session, pathAuthorizer, logger })
    entities = new EntityService({ session, media, logger })
    voices = new VoiceService({ session, media, catalog, logger })
    queues = []
    cloneCalls = []
    narrationOutputs = []
    narrationOutputIndex = 0
    const adapter = {
      uploadFile: async (path: string) => `https://fal.example/${path.split('/').pop()}`,
      submit: async (endpointId: string, input: Record<string, unknown>) => {
        cloneCalls.push({ endpointId, input })
        return { requestId: 'req-1' }
      },
      status: async () => ({ phase: 'completed' as const }),
      result: async (endpointId: string) =>
        endpointId === 'openrouter/router'
          ? { data: { output: narrationOutputs[narrationOutputIndex++] } }
          : {
              data: endpointId.includes('minimax')
                ? { custom_voice_id: 'minimax-voice-42' }
                : { speaker_embedding: { url: 'https://fal.example/emb.safetensors' } }
            }
    }
    voiceover = new VoiceoverService({
      operations: new ProductionOperationsService(session),
      session,
      catalog,
      media,
      voices,
      adapter: adapter as never,
      logger
    })
  })

  afterEach(() => {
    for (const queue of queues) queue.dispose()
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const now = '2026-01-01T00:00:00.000Z'
  const seedAct = (): string => {
    projectDb
      .prepare(
        `INSERT INTO acts (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES ('act-1', ?, 'Act I', 'a0', '{"version":1,"nodes":[]}', '{}', ?, ?)`
      )
      .run(projectId, now, now)
    projectDb
      .prepare(
        `INSERT INTO scenes (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES ('scene-1', 'act-1', 'The Message', 'a0', '{"version":1,"nodes":[]}', '{}', ?, ?)`
      )
      .run(now, now)
    return 'act-1'
  }

  const seedSlot = (id: string, name: string, document: string, settings: string) =>
    projectDb
      .prepare(
        `INSERT INTO clip_slots (id, scene_id, name, order_key, prompt_document, settings_override, created_at, updated_at)
         VALUES (?, 'scene-1', ?, ?, ?, ?, ?, ?)`
      )
      .run(id, name, id, document, settings, now, now)

  it('round-trips a narration session transcript and narration', () => {
    const actId = seedAct()
    const transcript = [
      { role: 'user' as const, content: 'Make it intimate.' },
      { role: 'assistant' as const, content: 'Here is a quieter pass.' }
    ]

    voiceover.saveNarrationSession(projectId, actId, transcript, 'I remember the rain.')

    expect(voiceover.getNarrationSession(projectId, actId)).toEqual({
      transcript,
      narration: 'I remember the rain.'
    })
  })

  it('persists a one-shot draft in the session shape loaded by NarrationPanel', async () => {
    const actId = seedAct()
    narrationOutputs.push('Here is the pass.\n\n```narration\nI knew before I opened it.\n```')

    const drafted = await voiceover.draftNarration(projectId, actId)
    const operations = new ProductionOperationsService(session).list(projectId)
    expect(
      operations.some(
        (operation) =>
          operation.kind === 'voiceover-draft' &&
          operation.status === 'ready' &&
          typeof operation.result['rawOutput'] === 'string' &&
          operation.jobIds.length === 1
      )
    ).toBe(true)
    const stored = projectDb
      .prepare('SELECT transcript, narration FROM narration_sessions WHERE act_id = ?')
      .get<{ transcript: string; narration: string }>(actId)!

    expect(drafted.narration).toBe('I knew before I opened it.')
    expect(JSON.parse(stored.transcript)).toEqual([
      expect.objectContaining({ role: 'user' }),
      { role: 'assistant', content: drafted.reply }
    ])
    expect(stored.narration).toBe(drafted.narration)
    // NarrationPanel loads this service result through getNarrationSession IPC.
    expect(voiceover.getNarrationSession(projectId, actId)).toEqual({
      transcript: JSON.parse(stored.transcript),
      narration: drafted.narration
    })
  })

  it('upserts an act narration session without replacing its row id', () => {
    const actId = seedAct()
    voiceover.saveNarrationSession(
      projectId,
      actId,
      [{ role: 'user', content: 'First pass' }],
      'First narration'
    )
    const first = projectDb
      .prepare('SELECT id FROM narration_sessions WHERE act_id = ?')
      .get<{ id: string }>(actId)!

    voiceover.saveNarrationSession(
      projectId,
      actId,
      [{ role: 'assistant', content: 'Second pass' }],
      'Second narration'
    )

    expect(
      projectDb
        .prepare('SELECT id FROM narration_sessions WHERE act_id = ?')
        .get<{ id: string }>(actId)
    ).toEqual(first)
    expect(voiceover.getNarrationSession(projectId, actId)).toEqual({
      transcript: [{ role: 'assistant', content: 'Second pass' }],
      narration: 'Second narration'
    })
  })

  it('rejects saving narration for an unknown act and treats malformed JSON as no session', () => {
    expect(() => voiceover.saveNarrationSession(projectId, 'missing-act', [], '')).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    )

    const actId = seedAct()
    voiceover.saveNarrationSession(projectId, actId, [], '')
    projectDb
      .prepare('UPDATE narration_sessions SET transcript = ? WHERE act_id = ?')
      .run('{broken', actId)
    expect(voiceover.getNarrationSession(projectId, actId)).toBeNull()
  })

  it('reads the live schema and reports runtime from settings_override', () => {
    const actId = seedAct()
    seedSlot(
      'slot-1',
      'Rain on the Window',
      JSON.stringify({ version: 1, nodes: [{ type: 'text', text: 'Rain runs down the glass.' }] }),
      JSON.stringify({ durationSeconds: 6 })
    )
    seedSlot(
      'slot-2',
      'No Sender',
      JSON.stringify({ version: 1, nodes: [{ type: 'text', text: 'The phone lights up.' }] }),
      JSON.stringify({ durationSeconds: 4 })
    )

    const { actName, brief } = voiceover.actBrief(projectId, actId)
    expect(actName).toBe('Act I')
    expect(brief).toContain('SCENE: The Message')
    expect(brief).toContain('Rain on the Window: Rain runs down the glass.')
    expect(brief).toContain('No Sender: The phone lights up.')
    expect(brief).toContain('roughly 10s')
    expect(brief).toContain('about 0 spoken words')
  })

  it.each(['ready', 'applied', 'generating', 'failed', 'archived'])(
    'grounds narration only in a current ready/applied source, never archived fallback (%s)',
    (status) => {
      const actId = seedAct()
      projectDb
        .prepare(
          `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'test', ?, ?)`
        )
        .run(
          'old-story',
          projectId,
          'archived',
          'STALE: fleet sold in April after a fire; nine-day crossing.',
          now,
          now
        )
      const source =
        'CANON: ten bots; four running; two out for repair; heat dome. Crossing takes three days.'
      projectDb
        .prepare(
          `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'test', ?, ?)`
        )
        .run('current-story', projectId, status, source, now, now)
      const context = voiceover.previewNarrationDraft(projectId, actId).providerInput.system_prompt
      expect(context).not.toContain('STALE:')
      if (status === 'ready' || status === 'applied') expect(context).toContain(source)
      else {
        expect(context).not.toContain(source)
        expect(context).toContain('CANONICAL SOURCE STORY UNAVAILABLE')
      }
    }
  )

  it('does not substitute an archived source for an empty current draft', () => {
    const actId = seedAct()
    for (const [id, status, source] of [
      ['old-story', 'archived', 'OLD UNSUPPORTED STORY'],
      ['current-story', 'applied', '   ']
    ]) {
      projectDb
        .prepare(
          `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'test', ?, ?)`
        )
        .run(id, projectId, status, source, now, now)
    }
    const context = voiceover.previewNarrationDraft(projectId, actId).providerInput.system_prompt
    expect(context).not.toContain('OLD UNSUPPORTED STORY')
    expect(context).toContain('CANONICAL SOURCE STORY UNAVAILABLE')
  })

  it('prefers the live draft clip’s prose and counts its dialogue as spoken', () => {
    const actId = seedAct()
    seedSlot('slot-1', 'At the Counter', '{"version":1,"nodes":[]}', '{"durationSeconds":8}')
    projectDb
      .prepare(
        `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at)
         VALUES ('draft-1', ?, 'applied', 'story', 'model', ?, ?)`
      )
      .run(projectId, now, now)
    projectDb
      .prepare(
        `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
         VALUES ('sa-1', 'draft-1', 'Act I', '', 'a0', 'act-1')`
      )
      .run()
    projectDb
      .prepare(
        `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key, applied_scene_id)
         VALUES ('ss-1', 'sa-1', 'The Message', '', 'a0', 'scene-1')`
      )
      .run()
    projectDb
      .prepare(
        `INSERT INTO storyboard_clips
           (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
            applied_slot_id, dialogue, monologue, entity_tags, created_at, updated_at)
         VALUES ('sc-1', 'ss-1', 'a0', 'At the Counter', 'Rob sets his knuckles on the glass.',
                 'still', 'first-frame', 'slot-1', 'ROB: I need a music player.',
                 'ROB: I should have stayed home.',
                 '[{"name":"Rob","entityType":"character","entityId":"00000000-0000-4000-8000-000000000001"}]', ?, ?)`
      )
      .run(now, now)

    const { brief } = voiceover.actBrief(projectId, actId)
    expect(brief).toContain('Rob sets his knuckles on the glass.')
    expect(brief).toContain('SPOKEN: I need a music player.')
    expect(brief).toContain('INNER (Rob): I should have stayed home.')
    // Five dialogue words plus five inner-voice words.
    expect(brief).toContain('about 10 spoken words')
  })

  it('does not duplicate beats when an archived draft also points at the slot', () => {
    const actId = seedAct()
    seedSlot('slot-1', 'At the Counter', '{"version":1,"nodes":[]}', '{"durationSeconds":8}')
    for (const [draftId, status, prose] of [
      ['draft-old', 'archived', 'STALE PROSE'],
      ['draft-live', 'applied', 'LIVE PROSE']
    ] as const) {
      projectDb
        .prepare(
          `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at)
           VALUES (?, ?, ?, 'story', 'model', ?, ?)`
        )
        .run(draftId, projectId, status, now, now)
      projectDb
        .prepare(
          `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
           VALUES (?, ?, 'Act I', '', 'a0', 'act-1')`
        )
        .run(`sa-${draftId}`, draftId)
      projectDb
        .prepare(
          `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key, applied_scene_id)
           VALUES (?, ?, 'The Message', '', 'a0', 'scene-1')`
        )
        .run(`ss-${draftId}`, `sa-${draftId}`)
      projectDb
        .prepare(
          `INSERT INTO storyboard_clips
             (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
              applied_slot_id, created_at, updated_at)
           VALUES (?, ?, 'a0', 'At the Counter', ?, 'still', 'first-frame', 'slot-1', ?, ?)`
        )
        .run(`sc-${draftId}`, `ss-${draftId}`, prose, now, now)
    }

    const { brief } = voiceover.actBrief(projectId, actId)
    expect(brief).toContain('LIVE PROSE')
    expect(brief).not.toContain('STALE PROSE')
    expect(brief.match(/At the Counter/g)).toHaveLength(1)
  })

  const familyFor = (endpointId: string) =>
    catalog
      .listFamilies()
      .find((family) => family.endpoints.some((e) => e.endpointId === endpointId))!

  it('uploads a Library voice sample on a model that accepts one', async () => {
    const actId = seedAct()
    seedSlot('slot-1', 'Beat', '{"version":1,"nodes":[]}', '{"durationSeconds":6}')
    const profile = voices.create(projectId, 'Narrator')
    const revision = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)

    const family = familyFor('resemble-ai/chatterboxhd/text-to-speech')
    const request = await voiceover.prepareJob({
      projectId,
      actId,
      text: 'The message came at three in the morning.',
      familyId: family.id,
      voiceId: profile.voice.id
    })
    expect(request.uploads).toEqual([
      { payloadPath: 'audio_url', revisionId: revision.sourceAudioRevisionIds[0] }
    ])
    expect(request.providerInput).toMatchObject({ text: expect.any(String) })
  })

  it('sends a stock voice NAME on a model that only has its own voices', async () => {
    const actId = seedAct()
    seedSlot('slot-1', 'Beat', '{"version":1,"nodes":[]}', '{"durationSeconds":6}')
    const family = familyFor('fal-ai/elevenlabs/tts/eleven-v3')
    const request = await voiceover.prepareJob({
      projectId,
      actId,
      text: 'The message came at three in the morning.',
      familyId: family.id,
      presetVoice: 'Rachel'
    })
    // The name goes in the payload; nothing is uploaded. Sending a WAV here is
    // what made every model fail before.
    expect(request.uploads).toEqual([])
    expect(request.providerInput).toMatchObject({ voice: 'Rachel' })
  })

  it('refuses a Library voice on a preset-only model instead of ignoring it', async () => {
    const actId = seedAct()
    seedSlot('slot-1', 'Beat', '{"version":1,"nodes":[]}', '{"durationSeconds":6}')
    const profile = voices.create(projectId, 'Narrator')
    await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    const family = familyFor('fal-ai/elevenlabs/tts/eleven-v3')
    await expect(
      voiceover.prepareJob({
        projectId,
        actId,
        text: 'Narration.',
        familyId: family.id,
        voiceId: profile.voice.id
      })
    ).rejects.toThrow(/only speaks in its own stock voices/)
  })

  it('supplies f5-tts’s required model_type alongside gen_text and the sample', async () => {
    const actId = seedAct()
    seedSlot('slot-1', 'Beat', '{"version":1,"nodes":[]}', '{"durationSeconds":6}')
    const profile = voices.create(projectId, 'Narrator')
    const revision = await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)

    const family = familyFor('fal-ai/f5-tts')
    const request = await voiceover.prepareJob({
      projectId,
      actId,
      text: 'The message came at three in the morning.',
      familyId: family.id,
      voiceId: profile.voice.id
    })
    // model_type is REQUIRED with no schema default — omitting it is a 422 at
    // submit, and it is not a normalized control, so it comes from the extras.
    expect(request.providerInput).toMatchObject({
      model_type: 'F5-TTS',
      gen_text: 'The message came at three in the morning.'
    })
    expect(request.uploads).toEqual([
      { payloadPath: 'ref_audio_url', revisionId: revision.sourceAudioRevisionIds[0] }
    ])
  })

  it('clones the voice once, then speaks with the cached artifact', async () => {
    const actId = seedAct()
    seedSlot('slot-1', 'Beat', '{"version":1,"nodes":[]}', '{"durationSeconds":6}')
    const profile = voices.create(projectId, 'Narrator')
    await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    const family = familyFor('fal-ai/qwen-3-tts/text-to-speech/1.7b')

    const first = await voiceover.prepareJob({
      projectId,
      actId,
      text: 'Narration.',
      familyId: family.id,
      voiceId: profile.voice.id
    })
    // Qwen's artifact is a safetensors embedding URL, passed by URL — nothing
    // is uploaded at synthesis time.
    expect(first.providerInput).toMatchObject({
      speaker_voice_embedding_file_url: 'https://fal.example/emb.safetensors'
    })
    expect(first.uploads).toEqual([])
    expect(cloneCalls.map((c) => c.endpointId)).toEqual(['fal-ai/qwen-3-tts/clone-voice/1.7b'])

    const second = await voiceover.prepareJob({
      projectId,
      actId,
      text: 'More narration.',
      familyId: family.id,
      voiceId: profile.voice.id
    })
    expect(second.providerInput).toMatchObject({
      speaker_voice_embedding_file_url: 'https://fal.example/emb.safetensors'
    })
    // Cached: the second line of narration does not pay for another clone.
    expect(cloneCalls).toHaveLength(1)
  })

  it('refuses to clone on MiniMax when the sample is under its 10s minimum', async () => {
    const actId = seedAct()
    seedSlot('slot-1', 'Beat', '{"version":1,"nodes":[]}', '{"durationSeconds":6}')
    const profile = voices.create(projectId, 'Narrator')
    await voices.addImportedRevision(projectId, profile.voice.id, wavFixture)
    const family = familyFor('fal-ai/minimax/speech-2.8-hd')

    // The fixture is 0.3s; fal rejects anything under 10s, so say so up front
    // rather than spending a clone to be told.
    await expect(
      voiceover.prepareJob({
        projectId,
        actId,
        text: 'Narration.',
        familyId: family.id,
        voiceId: profile.voice.id
      })
    ).rejects.toThrow(/at least 10s of audio/)
    expect(cloneCalls).toHaveLength(0)
  })

  it('prepares per-clip inner voices, surfaces skips, and queues provenance', async () => {
    const actId = randomUUID()
    const sceneId = randomUUID()
    const draftId = randomUUID()
    const storyboardActId = randomUUID()
    const storyboardSceneId = randomUUID()
    projectDb
      .prepare(
        `INSERT INTO acts (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES (?, ?, 'Act II', 'b0', '{"version":1,"nodes":[]}', '{}', ?, ?)`
      )
      .run(actId, projectId, now, now)
    projectDb
      .prepare(
        `INSERT INTO scenes (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES (?, ?, 'Hallway', 'a0', '{"version":1,"nodes":[]}', '{}', ?, ?)`
      )
      .run(sceneId, actId, now, now)
    projectDb
      .prepare(
        `INSERT INTO storyboard_drafts (id, project_id, status, source_story, model_id, created_at, updated_at)
         VALUES (?, ?, 'applied', 'story', 'model', ?, ?)`
      )
      .run(draftId, projectId, now, now)
    projectDb
      .prepare(
        `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
         VALUES (?, ?, 'Act II', '', 'a0', ?)`
      )
      .run(storyboardActId, draftId, actId)
    projectDb
      .prepare(
        `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key, applied_scene_id)
         VALUES (?, ?, 'Hallway', '', 'a0', ?)`
      )
      .run(storyboardSceneId, storyboardActId, sceneId)

    const rob = entities.create(projectId, 'character', 'Rob').entity
    const mara = entities.create(projectId, 'character', 'Mara').entity
    const robVoice = voices.create(projectId, 'Rob voice').voice
    const maraVoice = voices.create(projectId, 'Mara voice').voice
    const narratorVoice = voices.create(projectId, 'Narrator').voice
    await voices.addImportedRevision(projectId, robVoice.id, wavFixture)
    await voices.addImportedRevision(projectId, maraVoice.id, wavFixture)
    await voices.addImportedRevision(projectId, narratorVoice.id, wavFixture)
    voices.assignCharacter(projectId, robVoice.id, rob.id)
    voices.assignCharacter(projectId, maraVoice.id, mara.id)

    const clipIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
    const slotIds = clipIds.map(() => randomUUID())
    for (let index = 0; index < slotIds.length; index += 1) {
      projectDb
        .prepare(
          `INSERT INTO clip_slots
             (id, scene_id, name, order_key, prompt_document, settings_override, created_at, updated_at)
           VALUES (?, ?, ?, ?, '{"version":1,"nodes":[]}', '{}', ?, ?)`
        )
        .run(slotIds[index], sceneId, `Beat ${index + 1}`, `a${index}`, now, now)
    }
    const monologues = [
      'MARA (V.O.): I should have left.',
      'He stayed anyway.',
      null,
      `ROB: ${'x'.repeat(5_001)}`
    ]
    for (let index = 0; index < clipIds.length; index += 1) {
      projectDb
        .prepare(
          `INSERT INTO storyboard_clips
             (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
              applied_slot_id, monologue, entity_tags, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', '', 'first-frame', ?, ?, ?, ?, ?)`
        )
        .run(
          clipIds[index],
          storyboardSceneId,
          `a${index}`,
          `Beat ${index + 1}`,
          slotIds[index],
          monologues[index],
          JSON.stringify(
            index === 1
              ? [
                  { name: 'Rob', entityType: 'character', entityId: rob.id },
                  { name: 'Mara', entityType: 'character', entityId: mara.id }
                ]
              : [{ name: 'Rob', entityType: 'character', entityId: rob.id }]
          ),
          now,
          now
        )
    }

    const family = familyFor('resemble-ai/chatterboxhd/text-to-speech')
    const prepared = await voiceover.prepareMonologueJobs({
      projectId,
      actId: storyboardActId,
      familyId: family.id,
      fallbackVoiceId: narratorVoice.id
    })
    expect(prepared.requests).toHaveLength(2)
    expect(prepared.requests[0]?.request.provenance).toMatchObject({
      effectivePrompt: 'I should have left.',
      normalizedSettings: {
        monologueClipId: clipIds[0],
        monologueSlotId: slotIds[0],
        monologueActId: storyboardActId,
        voiceId: maraVoice.id
      }
    })
    expect(prepared.resolutions).toEqual([
      {
        clipId: clipIds[0],
        slotId: slotIds[0],
        speaker: 'Mara',
        voiceId: maraVoice.id,
        usedFallback: false
      },
      {
        clipId: clipIds[1],
        slotId: slotIds[1],
        speaker: null,
        voiceId: narratorVoice.id,
        usedFallback: true
      }
    ])
    expect(prepared.skipped).toEqual([
      { clipId: clipIds[3], reason: 'monologue is limited to 5000 characters' }
    ])

    const queue = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter: createFakeAdapter({ fixtureFor: () => wavFixture }),
      logger,
      emit: () => undefined,
      pollIntervalMs: 50,
      slowPollIntervalMs: 50
    })
    queues.push(queue)
    const jobs = queue.submitBatch(prepared.requests.map(({ request }) => request))
    expect(jobs).toHaveLength(2)
    const queued = projectDb
      .prepare('SELECT provenance_json FROM generation_jobs WHERE id = ?')
      .get<{ provenance_json: string }>(jobs[0]!.id)!
    expect(JSON.parse(queued.provenance_json)).toMatchObject({
      normalizedSettings: { monologueClipId: clipIds[0], monologueSlotId: slotIds[0] }
    })

    const explicit = await voiceover.prepareMonologueJobs({
      projectId,
      clipIds: [clipIds[1]!, clipIds[2]!],
      familyId: family.id,
      fallbackVoiceId: narratorVoice.id
    })
    expect(explicit.requests.map(({ clipId }) => clipId)).toEqual([clipIds[1]])
    expect(explicit.skipped).toEqual([{ clipId: clipIds[2], reason: 'clip has no monologue text' }])

    const noFallback = await voiceover.prepareMonologueJobs({
      projectId,
      clipIds: [clipIds[1]!],
      familyId: family.id
    })
    expect(noFallback.requests).toEqual([])
    expect(noFallback.skipped[0]?.reason).toBe(
      'no voice assigned to unattributed speaker and no fallback voice chosen'
    )

    const stockOnly = familyFor('fal-ai/elevenlabs/tts/eleven-v3')
    const mixed = await voiceover.prepareMonologueJobs({
      projectId,
      clipIds: [clipIds[0]!, clipIds[1]!],
      familyId: stockOnly.id,
      fallbackPresetVoice: 'Rachel'
    })
    expect(mixed.requests.map(({ clipId }) => clipId)).toEqual([clipIds[1]])
    expect(mixed.resolutions).toEqual([
      {
        clipId: clipIds[1],
        slotId: slotIds[1],
        speaker: null,
        voiceId: null,
        usedFallback: true
      }
    ])
    expect(mixed.skipped).toEqual([
      {
        clipId: clipIds[0],
        reason:
          'fal-ai/elevenlabs/tts/eleven-v3 only speaks in its own stock voices — it cannot use a Voice Library voice. Choose a stock voice, or a model that accepts a voice sample.'
      }
    ])
  })
})
