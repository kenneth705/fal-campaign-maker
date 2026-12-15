import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FalQueueAdapter } from '@main/generation/adapter'
import { bootstrapApp, type AppServices } from '@main/services/bootstrap'
import { StoryboardLlm } from '@main/services/storyboard/llm'
import { VoiceCastingService } from '@main/services/voice-casting'
import { onboardingStateSchema } from '@shared/domain/onboarding'

vi.mock('@main/ipc/register', () => ({ emitIpcEvent: vi.fn() }))

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

function cannedLlmAdapter(
  output: unknown,
  submissions: Array<{ endpointId: string; input: Record<string, unknown> }>
): FalQueueAdapter {
  return {
    uploadFile: async () => {
      throw new Error('Unexpected upload')
    },
    submit: async (endpointId, input) => {
      submissions.push({ endpointId, input })
      return { requestId: `llm-${submissions.length}` }
    },
    status: async () => ({ phase: 'completed' }),
    result: async () => ({
      output: JSON.stringify(output),
      usage: { prompt_tokens: 100, completion_tokens: 50 }
    }),
    cancel: async () => undefined,
    download: async () => {
      throw new Error('Unexpected download')
    }
  }
}

function insertLiveDraft(
  services: AppServices,
  projectId: string,
  clips: Array<{ dialogue?: string; monologue?: string }>
): void {
  const { db } = services.projectSession.getOpenProjectContext(projectId)
  const now = new Date().toISOString()
  const draftId = randomUUID()
  const actId = randomUUID()
  const sceneId = randomUUID()
  db.prepare(
    `INSERT INTO storyboard_drafts
       (id, project_id, status, source_story, model_id, created_at, updated_at)
     VALUES (?, ?, 'ready', ?, ?, ?, ?)`
  ).run(
    draftId,
    projectId,
    'A courier and an engineer expose a harbor conspiracy.',
    'test/draft-model',
    now,
    now
  )
  db.prepare(
    `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key)
     VALUES (?, ?, 'Act I', '', 'U')`
  ).run(actId, draftId)
  db.prepare(
    `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key)
     VALUES (?, ?, 'Harbor', '', 'U')`
  ).run(sceneId, actId)
  for (const [index, clip] of clips.entries()) {
    db.prepare(
      `INSERT INTO storyboard_clips
         (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
          duration_seconds, entity_tags, edited, image_status, dialogue, monologue,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, '', '', 'reference', 6, '[]', 0, 'none', ?, ?, ?, ?)`
    ).run(
      randomUUID(),
      sceneId,
      String(index).padStart(4, '0'),
      `Clip ${index + 1}`,
      clip.dialogue ?? null,
      clip.monologue ?? null,
      now,
      now
    )
  }
}

describe('VoiceCastingService integration', () => {
  let root: string
  let services: AppServices
  let projectId: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-voice-casting-'))
    services = bootstrapApp({
      isPackaged: false,
      repoRoot: root,
      fixturesDir: resolve(process.cwd(), 'resources/catalog-seed'),
      safeStorage
    })
    projectId = services.projects.create('Voice casting').id
    services.projects.open(projectId)
    services.projectSession.open(projectId)
  })

  afterEach(() => {
    services.generation.dispose()
    services.projectSession.close()
    services.db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('atomically applies a designed casting and reuses its durable result after recovery', async () => {
    await services.generation.suspendAndDrain(projectId)
    const character = services.entities.create(projectId, 'character', 'Mara', 'Courier').entity
    const family = services.catalog
      .listFamilies()
      .find((family) =>
        family.endpoints.some((endpoint) => endpoint.endpointId === 'fal-ai/minimax/voice-design')
      )!
    services.catalog.setFamilyEnabled(family.id, true)
    const input = {
      projectId,
      characterId: character.id,
      choice: 'design' as const,
      familyId: family.id,
      designPrompt: 'Low restrained contralto',
      rationale: 'Restraint fits the guarded courier.'
    }
    const first = services.voiceCasting.applyCasting(input)
    expect(first.jobId).toBeTruthy()
    expect(services.voices.list(projectId)).toHaveLength(1)
    expect(services.generation.list(projectId)).toHaveLength(1)
    services.operations.recover(projectId)
    expect(services.voiceCasting.applyCasting(input)).toEqual(first)
    expect(services.voices.list(projectId)).toHaveLength(1)
    expect(services.generation.list(projectId)).toHaveLength(1)
    expect(services.operations.list(projectId)[0]).toMatchObject({
      status: 'ready',
      result: { rationale: input.rationale, jobId: first.jobId }
    })
    const manual = services.voices.create(projectId, 'Manual').voice
    services.voices.unassignCharacter(projectId, first.voiceId, character.id)
    services.voices.assignCharacter(projectId, manual.id, character.id)
    expect(() => services.voiceCasting.applyCasting(input)).toThrow(/already has a voice/)
  })

  it('rolls back the voice and assignment when design preparation fails', () => {
    const character = services.entities.create(projectId, 'character', 'Mara', 'Courier').entity
    const input = {
      projectId,
      characterId: character.id,
      choice: 'design' as const,
      familyId: randomUUID(),
      designPrompt: 'A warm alto',
      rationale: 'Warmth fits the lead.'
    }
    expect(() => services.voiceCasting.applyCasting(input)).toThrow()
    expect(services.voices.list(projectId)).toEqual([])
    expect(services.generation.list(projectId)).toEqual([])
    services.operations.recover(projectId)
    expect(() => services.voiceCasting.applyCasting(input)).toThrow()
    expect(services.voices.list(projectId)).toEqual([])
    expect(
      services.operations.list(projectId).every((operation) => operation.status === 'failed')
    ).toBe(true)
  })

  it('resolves existing and designed voices without onboarding and never recasts assignments', async () => {
    const mara = services.entities.create(
      projectId,
      'character',
      'Mara Voss',
      'A guarded courier.'
    ).entity
    const jules = services.entities.create(
      projectId,
      'character',
      'Jules',
      'An excitable young engineer.'
    ).entity
    const rob = services.entities.create(projectId, 'character', 'Rob', 'A weary detective.').entity
    services.entities.create(projectId, 'character', 'Narrator', 'An editorial voice.')
    const midnight = services.voices.create(
      projectId,
      'Midnight Contralto',
      'Low, restrained, precise.'
    ).voice
    const assigned = services.voices.create(
      projectId,
      'Rob Manual Pick',
      'Weathered baritone.'
    ).voice
    services.voices.assignCharacter(projectId, assigned.id, rob.id)
    insertLiveDraft(services, projectId, [
      { dialogue: 'MARA VOSS (O.S.): The manifest is false.' },
      { monologue: 'JULES: I can crack the transmitter.' },
      { dialogue: 'ROB: Leave this one alone.' },
      { dialogue: 'NARRATOR: The harbor holds its breath.' }
    ])
    const submissions: Array<{ endpointId: string; input: Record<string, unknown> }> = []
    const casting = new VoiceCastingService({
      session: services.projectSession,
      voices: services.voices,
      llm: new StoryboardLlm({
        adapter: cannedLlmAdapter(
          {
            castings: [
              {
                characterName: 'Mara Voss (lead)',
                choice: 'existing',
                voiceName: 'Midnight-Contralto',
                rationale:
                  'The restrained contralto supports the courier hiding dangerous knowledge.'
              },
              {
                characterName: 'Jules',
                choice: 'design',
                designPrompt:
                  'Bright young-adult androgynous tenor, light Midwest accent, quick curious energy',
                rationale: 'The agile youthful sound fits the engineer racing ahead of the danger.'
              }
            ]
          },
          submissions
        ),
        logger: services.logger
      }),
      logger: services.logger,
      application: {
        voices: services.voices,
        generation: services.generation,
        operations: services.operations
      }
    })

    const result = await casting.proposeVoiceCasting(projectId)
    const evidence = services.operations
      .list(projectId)
      .find((operation) => operation.kind === 'voice-casting')!
    expect(evidence.status).toBe('ready')
    expect(evidence.jobIds).toHaveLength(1)
    expect(evidence.input['userPrompt']).toContain('Mara Voss')
    expect(evidence.result['rawOutputs']).toHaveLength(1)

    expect(result.plan).toEqual([
      {
        characterId: mara.id,
        characterName: 'Mara Voss',
        choice: 'existing',
        voiceId: midnight.id,
        voiceName: 'Midnight Contralto',
        rationale: 'The restrained contralto supports the courier hiding dangerous knowledge.'
      },
      {
        characterId: jules.id,
        characterName: 'Jules',
        choice: 'design',
        designPrompt:
          'Bright young-adult androgynous tenor, light Midwest accent, quick curious energy',
        rationale: 'The agile youthful sound fits the engineer racing ahead of the danger.'
      }
    ])
    expect(result.skipped).toEqual([])
    expect(submissions).toHaveLength(1)
    expect(submissions[0]).toMatchObject({
      endpointId: 'openrouter/router',
      input: { model: 'test/draft-model' }
    })
    const submittedPrompt = String(submissions[0]!.input['prompt'])
    expect(submittedPrompt).toContain('"name":"Rob Manual Pick"')
    expect(submittedPrompt).toContain('"assignedTo":["Rob"]')
    expect(submittedPrompt.match(/## Requested characters\n([^\n]+)/)?.[1]).not.toContain('Rob')
    expect(
      services.voices.list(projectId).find(({ voice }) => voice.id === assigned.id)?.voice
        .assignedCharacterIds
    ).toEqual([rob.id])
    expect(
      services.voices.list(projectId).find(({ voice }) => voice.id === midnight.id)?.voice
        .assignedCharacterIds
    ).toEqual([])
  })

  it('uses approved onboarding speakers and hints while reporting an explicit manual pick', async () => {
    const eli = services.entities.create(
      projectId,
      'character',
      'Eli',
      'A retired orbital pilot.'
    ).entity
    const sera = services.entities.create(
      projectId,
      'character',
      'Sera',
      'The station commander.'
    ).entity
    const manual = services.voices.create(projectId, 'Command Voice', 'Controlled alto.').voice
    services.voices.assignCharacter(projectId, manual.id, sera.id)
    const now = new Date().toISOString()
    const state = onboardingStateSchema.parse({
      filmBible: { genre: 'science fiction', tone: 'tense', themes: ['legacy'] },
      characters: [
        {
          key: 'eli',
          name: 'Eli',
          description: eli.description,
          status: 'approved',
          speaks: true,
          voiceProfile: { gender: 'male', ageRange: 'elderly', quality: 'dry and patient' },
          entityId: eli.id,
          sheet: { viewId: null, approvedRevisionId: null, attempts: [] }
        }
      ]
    })
    services.projectSession
      .getOpenProjectContext(projectId)
      .db.prepare(
        `INSERT INTO onboarding_sessions
         (id, project_id, status, stage, story, model_id, transcript, state,
          planning_session_id, created_at, updated_at)
       VALUES (?, ?, 'active', 'voices', ?, ?, '[]', ?, NULL, ?, ?)`
      )
      .run(
        randomUUID(),
        projectId,
        'A pilot returns for one impossible rescue.',
        'test/onboarding-model',
        JSON.stringify(state),
        now,
        now
      )
    const submissions: Array<{ endpointId: string; input: Record<string, unknown> }> = []
    const casting = new VoiceCastingService({
      session: services.projectSession,
      voices: services.voices,
      llm: new StoryboardLlm({
        adapter: cannedLlmAdapter(
          {
            castings: [
              {
                characterName: 'ELI',
                choice: 'design',
                designPrompt:
                  'Elderly masculine bass, dry texture, neutral accent, patient low energy',
                rationale:
                  'The patient bass carries the veteran pilot returning for a final rescue.'
              }
            ]
          },
          submissions
        ),
        logger: services.logger
      }),
      logger: services.logger,
      application: {
        voices: services.voices,
        generation: services.generation,
        operations: services.operations
      }
    })

    const automatic = await casting.proposeVoiceCasting(projectId)
    const explicitAssigned = await casting.proposeVoiceCasting(projectId, [sera.id])

    expect(automatic.plan).toEqual([
      expect.objectContaining({
        characterId: eli.id,
        choice: 'design',
        designPrompt: 'Elderly masculine bass, dry texture, neutral accent, patient low energy'
      })
    ])
    expect(String(submissions[0]!.input['prompt'])).toContain('dry and patient')
    expect(submissions[0]!.input['model']).toBe('test/onboarding-model')
    expect(explicitAssigned).toEqual({
      plan: [],
      skipped: [{ characterName: 'Sera', reason: 'already has a voice' }]
    })
    expect(submissions).toHaveLength(1)
  })
})
