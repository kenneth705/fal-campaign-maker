import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@main/db/driver'
import { createFakeAdapter } from '@main/generation/adapter'
import { GenerationQueue } from '@main/generation/queue'
import { runFfmpeg } from '@main/media/ffmpeg'
import { probeMedia } from '@main/media/probe'
import { bootstrapApp, type AppServices } from '@main/services/bootstrap'
import { DialoguePerformanceService } from '@main/services/dialogue-performance'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { buildGenerationRequest } from '@shared/generation/request-builder'

vi.mock('@main/ipc/register', () => ({ emitIpcEvent: vi.fn() }))

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

describe('Dialogue performance conditioning with real media and project storage', () => {
  let root: string
  let app: AppServices
  let db: Database
  let projectId: string
  let slotId: string
  let clipId: string
  let queue: GenerationQueue | undefined
  let audioPaths: string[]

  beforeEach(async () => {
    vi.stubEnv('FAL_FAKE', '1')
    root = mkdtempSync(join(tmpdir(), 'falmm-dialogue-performance-'))
    ensureWorkspaceDirs(resolveWorkspacePaths({ isPackaged: false, repoRoot: root }))
    app = bootstrapApp({
      isPackaged: false,
      repoRoot: root,
      fixturesDir: resolve(process.cwd(), 'resources/catalog-seed'),
      safeStorage
    })
    projectId = app.projects.create('Ordered dialogue').id
    app.projects.open(projectId)
    app.projectSession.open(projectId)
    await app.generation.suspendAndDrain(projectId)
    db = app.projectSession.getOpenProjectContext(projectId).db
    const actId = randomUUID()
    const sceneId = randomUUID()
    slotId = randomUUID()
    clipId = randomUUID()
    app.projectSession.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    app.projectSession.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Room' })
    app.projectSession.execute(projectId, {
      type: 'slot.create',
      slotId,
      sceneId,
      name: 'Exchange'
    })
    const rob = app.entities.create(projectId, 'character', 'Rob').entity
    const mara = app.entities.create(projectId, 'character', 'Mara').entity
    // Mention/tag order intentionally reverses speaking order: this is the field regression.
    db.prepare('UPDATE clip_slots SET prompt_document=?,settings_override=? WHERE id=?').run(
      JSON.stringify({
        version: 1,
        nodes: [
          { type: 'mention', entityType: 'character', entityId: rob.id },
          { type: 'text', text: ' waits while ' },
          { type: 'mention', entityType: 'character', entityId: mara.id },
          { type: 'text', text: ' opens the door.' }
        ]
      }),
      JSON.stringify({ durationSeconds: 5 }),
      slotId
    )
    const now = new Date().toISOString()
    const draftId = randomUUID()
    const draftActId = randomUUID()
    const draftSceneId = randomUUID()
    db.prepare(
      `INSERT INTO storyboard_drafts
      (id,project_id,status,source_story,model_id,created_at,updated_at)
      VALUES (?,?,'applied','Story','test/model',?,?)`
    ).run(draftId, projectId, now, now)
    db.prepare(
      `INSERT INTO storyboard_acts
      (id,draft_id,title,summary,order_key,applied_act_id) VALUES (?,?,'Act','','U',?)`
    ).run(draftActId, draftId, actId)
    db.prepare(
      `INSERT INTO storyboard_scenes
      (id,act_id,title,description,order_key,applied_scene_id) VALUES (?,?,'Room','','U',?)`
    ).run(draftSceneId, draftActId, sceneId)
    db.prepare(
      `INSERT INTO storyboard_clips
      (id,scene_id,order_key,title,video_prompt,image_prompt,image_role,duration_seconds,
       dialogue,entity_tags,edited,image_status,applied_slot_id,created_at,updated_at)
      VALUES (?,?,'U','Exchange','Rob waits while Mara opens the door.','','reference',5,
       ?,?,0,'none',?,?,?)`
    ).run(
      clipId,
      draftSceneId,
      'MARA: Open the door.\nROB: I will be right there.',
      JSON.stringify(
        [rob, mara].map((entity) => ({
          name: entity.name,
          entityType: 'character',
          entityId: entity.id
        }))
      ),
      slotId,
      now,
      now
    )
    audioPaths = [1.2, 2.3].map((_, index) =>
      join(app.projects.getPath(projectId), 'temp', `speech-${index}.wav`)
    )
    for (const [index, duration] of [1.2, 2.3].entries()) {
      await runFfmpeg([
        '-y',
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=${370 + index * 200}:duration=${duration}`,
        '-ar',
        '16000',
        audioPaths[index]!
      ])
    }
    for (const [index, character] of [mara, rob].entries()) {
      const voice = app.voices.create(projectId, `${character.name} voice`).voice
      await app.voices.addImportedRevision(projectId, voice.id, audioPaths[index]!)
      app.voices.assignCharacter(projectId, voice.id, character.id)
    }
  })

  afterEach(async () => {
    if (queue) {
      await queue.suspendAndDrain(projectId)
      queue.dispose()
      queue = undefined
    }
    if (app) {
      await app.work.drainProject(projectId)
      await app.generation.suspendAndDrain(projectId)
      app.projectSession.close()
      app.db.close()
    }
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('speaks in line order, measures and combines the full performance, then reuses it without TTS', async () => {
    let resultIndex = 0
    const adapter = createFakeAdapter({
      pollsToComplete: 1,
      fixtureFor: () => audioPaths[resultIndex++]!
    })
    queue = new GenerationQueue({
      session: app.projectSession,
      media: app.media,
      catalog: app.catalog,
      settings: app.settings,
      adapter,
      logger: app.logger,
      emit: () => undefined,
      pollIntervalMs: 10,
      slowPollIntervalMs: 10
    })
    const submit = vi.spyOn(queue, 'submit')
    const buildTts = vi.spyOn(app.voiceover, 'buildTtsRequest')
    const service = new DialoguePerformanceService({
      session: app.projectSession,
      media: app.media,
      voices: app.voices,
      voiceover: app.voiceover,
      catalog: app.catalog,
      generation: queue,
      storyboard: app.storyboard,
      logger: app.logger
    })
    const prepared = await service.prepareForClip(projectId, clipId)
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error(JSON.stringify(prepared))
    expect(buildTts.mock.calls.map(([input]) => input.text)).toEqual([
      'Open the door.',
      'I will be right there.'
    ])
    expect(submit.mock.calls.map(([request]) => request.provenance.effectivePrompt)).toEqual([
      'Open the door.',
      'I will be right there.'
    ])
    expect(adapter.submitCount).toBe(2)
    expect(prepared.performance).toMatchObject({
      durationSeconds: 6,
      leadingSeconds: 0.25,
      intervals: [
        { speaker: 'MARA', text: 'Open the door.', startSeconds: 0.25, endSeconds: 1.45 },
        { speaker: 'ROB', text: 'I will be right there.', startSeconds: 2.05, endSeconds: 4.35 }
      ]
    })
    const revision = app.media.getRevision(projectId, prepared.performance.revisionId)
    expect(revision.mimeType).toBe('audio/wav')
    expect(revision.provenance).toMatchObject({
      kind: 'dialogue-performance',
      clipId,
      timing: { durationSeconds: 6, intervals: prepared.performance.intervals },
      sourceRevisionIds: [expect.any(String), expect.any(String)]
    })
    const probe = await probeMedia(join(app.projects.getPath(projectId), revision.relativePath))
    expect(probe.durationSeconds).toBeCloseTo(6, 3)
    const reused = await service.prepareForClip(projectId, clipId)
    expect(reused).toMatchObject({ status: 'ready', performance: prepared.performance })
    expect(adapter.submitCount).toBe(2)
    expect(buildTts).toHaveBeenCalledTimes(2)
    expect(db.prepare('SELECT id FROM generation_jobs').all()).toHaveLength(2)

    const snapshot = app.projectSession.getSnapshot(projectId)
    const family = app.catalog.listFamilies().find((value) => value.key === 'minimax-h3')!
    const endpoint = family.endpoints.find((value) => value.capability === 'reference-to-video')!
    const built = buildGenerationRequest({
      snapshot,
      entities: app.entities.list(projectId, 'character'),
      family,
      endpoint,
      controls: app.catalog.getEndpointMapping(endpoint.endpointId).controls,
      mediaKind: 'video',
      slot: snapshot.clipSlots.find((slot) => slot.id === slotId)!,
      userDocument: null,
      settings: { durationSeconds: 5 },
      projectName: 'Ordered dialogue',
      dialogueText: 'MARA: Open the door.\nROB: I will be right there.',
      dialoguePerformance: prepared.performance,
      voiceSamplesByCharacterId: new Map(
        (await app.voices.listCharacterVoiceSamples(projectId)).map((sample) => [
          sample.characterId,
          sample
        ])
      )
    })
    expect(built.request.uploads).toEqual([
      { revisionId: prepared.performance.revisionId, payloadPath: 'reference_audio_urls[]' }
    ])
    expect(built.request.provenance.effectivePrompt).toContain('fully_copy')
    expect(built.request.provenance.effectivePrompt).toContain('From 0.250 to 1.450 seconds MARA')
    expect(built.request.provenance.effectivePrompt).toContain('From 2.050 to 4.350 seconds ROB')
    expect(built.request.provenance.normalizedSettings['dialoguePerformance']).toEqual({
      revisionId: prepared.performance.revisionId,
      durationSeconds: 6
    })
  })
})
