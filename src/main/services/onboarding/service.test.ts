import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { onboardingStateSchema, type OnboardingEvent } from '@shared/domain/onboarding'
import { AppError } from '@shared/ipc/envelope'
import type { FalQueueAdapter } from '../../generation/adapter'
import { OnboardingService } from './service'

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const SESSION_ID = '00000000-0000-4000-8000-000000000002'
const PRIOR_PLANNING_ID = '00000000-0000-4000-8000-000000000003'
const NOW = '2026-08-27T12:00:00.000Z'
const ENTITY_ID = '00000000-0000-4000-8000-000000000004'
const VIEW_ID = '00000000-0000-4000-8000-000000000005'
const REVISION_ID = '00000000-0000-4000-8000-000000000006'

class HookAdapter implements FalQueueAdapter {
  constructor(
    private readonly outputs: string[],
    private readonly onResult?: (index: number) => void
  ) {}
  private index = 0
  async uploadFile(): Promise<string> {
    throw new Error('not used')
  }
  async submit(): Promise<{ requestId: string }> {
    return { requestId: `request-${this.index}` }
  }
  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }
  async result(): Promise<unknown> {
    const index = this.index++
    this.onResult?.(index)
    return { data: { output: this.outputs[index], usage: {} } }
  }
  async cancel(): Promise<void> {}
  async download(): Promise<void> {
    throw new Error('not used')
  }
}

const bible = {
  genre: 'Science fiction',
  audience: 'Adults',
  tone: 'Tense',
  visualStyle: 'Analog',
  themes: ['memory'],
  styleKeywords: ['grain'],
  aspectRatio: '16:9',
  targetDurationSeconds: 90,
  suggestedVideoModel: null,
  suggestedImageModel: null,
  videoFamilyId: null,
  imageFamilyId: null,
  notes: ''
}

describe('OnboardingService concurrent merges and rollback', () => {
  let db: Database.Database
  let events: OnboardingEvent[]

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE onboarding_sessions (
        id TEXT PRIMARY KEY, project_id TEXT, status TEXT, stage TEXT, story TEXT, model_id TEXT,
        transcript TEXT, state TEXT, planning_session_id TEXT, created_at TEXT, updated_at TEXT
      );
      CREATE TABLE storyboard_planning_sessions (
        id TEXT PRIMARY KEY, project_id TEXT, status TEXT, story TEXT, model_id TEXT,
        transcript TEXT, video_family_id TEXT, image_family_id TEXT, created_at TEXT, updated_at TEXT
      );
    `)
    events = []
  })

  const seed = (state = onboardingStateSchema.parse({})) => {
    db.prepare(
      `INSERT INTO onboarding_sessions VALUES (?, ?, 'active', 'interview', ?, 'model-1', '[]', ?, NULL, ?, ?)`
    ).run(SESSION_ID, PROJECT_ID, 'A pilot follows a signal.', JSON.stringify(state), NOW, NOW)
  }

  const serviceWith = (
    adapter: FalQueueAdapter,
    startBreakdown: () => { draftId: string } = () => ({ draftId: 'draft-1' }),
    entities: object = { list: () => [] },
    getOpenProjectContext: () => object = () => ({
      db: {
        prepare: db.prepare.bind(db),
        transaction: <T>(fn: () => T): T => db.transaction(fn)()
      }
    }),
    logger: object = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  ) =>
    new OnboardingService({
      session: {
        // Production's driver executes transaction callbacks immediately;
        // better-sqlite3 returns a callable wrapper, so mirror the real driver.
        getOpenProjectContext,
        getSnapshot: () => ({ project: { promptText: '', defaultSettings: {} } })
      },
      storyboard: { startBreakdown },
      catalog: { listFamilies: () => [], getFamilyLite: () => undefined },
      entities,
      settings: { get: () => '' },
      adapter,
      logger,
      entityViewGeneration: {},
      imageJudge: {},
      judgedRunner: {},
      emit: (event: OnboardingEvent) => events.push(event)
    } as never)

  const mutateAnchor = () => {
    const row = db
      .prepare('SELECT state FROM onboarding_sessions WHERE id = ?')
      .get(SESSION_ID) as { state: string }
    const state = onboardingStateSchema.parse(JSON.parse(row.state))
    state.styleAnchorRevisionId = 'concurrent-revision'
    db.prepare('UPDATE onboarding_sessions SET state = ? WHERE id = ?').run(
      JSON.stringify(state),
      SESSION_ID
    )
  }

  const approvedCharacterState = () =>
    onboardingStateSchema.parse({
      characters: [
        {
          key: 'mara',
          name: 'Mara',
          description: 'A harbor pilot.',
          status: 'approved',
          entityId: ENTITY_ID,
          sheet: {
            viewId: VIEW_ID,
            imageStatus: 'ready',
            approvedRevisionId: null,
            attempts: []
          }
        }
      ]
    })

  it('starts an automatic sheet build without awaiting it', async () => {
    seed(approvedCharacterState())
    const never = new Promise<never>(() => undefined)
    const buildSheet = vi.fn(() => never)
    const service = serviceWith(new HookAdapter([]), undefined, {
      list: () => [
        { entity: { id: ENTITY_ID }, views: [{ id: VIEW_ID, activeRevisionId: REVISION_ID }] }
      ]
    })
    service.setCharacterSheetService({ buildSheet } as never)

    const reviewed = await service.reviewSheet(PROJECT_ID, SESSION_ID, 'characters', 'mara', {
      verdict: 'approve',
      autoBuildSheet: true
    })

    expect(reviewed.state.characters[0]?.sheet.approvedRevisionId).toBe(REVISION_ID)
    expect(buildSheet).toHaveBeenCalledWith(PROJECT_ID, {
      entityId: ENTITY_ID,
      sheetType: 'production',
      portraitRevisionId: REVISION_ID
    })
  })

  it('persists an automatic sheet build rejection loudly', async () => {
    seed(approvedCharacterState())
    const service = serviceWith(new HookAdapter([]), undefined, {
      list: () => [
        { entity: { id: ENTITY_ID }, views: [{ id: VIEW_ID, activeRevisionId: REVISION_ID }] }
      ]
    })
    service.setCharacterSheetService({
      buildSheet: () => Promise.reject(new Error('render exploded'))
    } as never)

    await service.reviewSheet(PROJECT_ID, SESSION_ID, 'characters', 'mara', {
      verdict: 'approve',
      autoBuildSheet: true
    })
    await Promise.resolve()

    const current = JSON.parse(
      (
        db.prepare('SELECT state FROM onboarding_sessions WHERE id = ?').get(SESSION_ID) as {
          state: string
        }
      ).state
    ) as unknown
    expect(onboardingStateSchema.parse(current).characters[0]?.sheetBuild).toEqual({
      status: 'failed',
      revisionId: null,
      score: null,
      outcome: null,
      attempts: 0,
      error: 'render exploded'
    })
    expect(events.at(-1)?.phase).toBe('sheet-build-updated')
  })

  it('does not throw when sheet-build status targets a project that is no longer open', () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const service = serviceWith(
      new HookAdapter([]),
      undefined,
      undefined,
      () => {
        throw new AppError('CONFLICT', `Project ${PROJECT_ID} is not the open project session`)
      },
      logger
    )

    expect(() =>
      service.updateCharacterSheetBuild(PROJECT_ID, ENTITY_ID, {
        status: 'failed',
        revisionId: null,
        score: null,
        outcome: null,
        attempts: 0,
        error: 'render exploded'
      })
    ).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(
      'sheet-build status not persisted — project no longer open',
      {
        projectId: PROJECT_ID,
        entityId: ENTITY_ID,
        error: `Project ${PROJECT_ID} is not the open project session`
      }
    )
  })

  it('merges entity proposals onto state changed while the LLM was running', async () => {
    seed()
    const adapter = new HookAdapter(
      [
        JSON.stringify({
          proposals: [
            {
              name: 'Mara',
              description: 'A storm pilot.',
              speaks: true,
              voiceProfile: {
                gender: 'female',
                ageRange: 'middle-aged',
                quality: 'weathered, steady, low'
              }
            }
          ]
        })
      ],
      mutateAnchor
    )

    const result = await serviceWith(adapter).proposeEntities(PROJECT_ID, SESSION_ID, 'characters')

    expect(result.state.styleAnchorRevisionId).toBe('concurrent-revision')
    expect(result.state.characters).toEqual([
      expect.objectContaining({
        name: 'Mara',
        description: 'A storm pilot.',
        voiceProfile: {
          gender: 'female',
          ageRange: 'middle-aged',
          quality: 'weathered, steady, low'
        }
      })
    ])
  })

  it('merges the extracted film bible onto state changed during extraction', async () => {
    seed()
    const adapter = new HookAdapter([JSON.stringify(bible)], mutateAnchor)

    const result = await serviceWith(adapter).finishInterview(PROJECT_ID, SESSION_ID)

    expect(result.state.styleAnchorRevisionId).toBe('concurrent-revision')
    expect(result.state.filmBible).toEqual(expect.objectContaining({ genre: 'Science fiction' }))
  })

  it('never carries an LLM voiceProfile onto location proposals', async () => {
    seed()
    const adapter = new HookAdapter([
      JSON.stringify({
        proposals: [
          {
            name: 'Hangar',
            description: 'A vaulted concrete hangar under cold strip lights.',
            voiceProfile: { gender: 'unknown', ageRange: 'unknown', quality: 'hollow, echoing' }
          }
        ]
      })
    ])

    const result = await serviceWith(adapter).proposeEntities(PROJECT_ID, SESSION_ID, 'locations')

    expect(result.state.locations[0]?.voiceProfile).toBeNull()
  })

  it('persists prop proposal CRUD and approves a real prop entity', () => {
    seed()
    const create = vi.fn(() => ({
      entity: { id: ENTITY_ID, type: 'prop' },
      views: [{ id: VIEW_ID }]
    }))
    const service = serviceWith(new HookAdapter([]), undefined, { list: () => [], create })
    const added = service.command(PROJECT_ID, SESSION_ID, {
      type: 'proposal.add',
      kind: 'props',
      name: 'Brass Key',
      description: 'A worn palm-sized brass key.'
    })
    const key = added.state.props[0]!.key
    const updated = service.command(PROJECT_ID, SESSION_ID, {
      type: 'proposal.update',
      kind: 'props',
      key,
      patch: {
        description: 'A salt-worn palm-sized brass key with a split bow.',
        coverageLabels: ['Detail — hero object', 'In hand'],
        speaks: true,
        voiceProfile: { gender: 'unknown', ageRange: 'unknown', quality: 'not applicable' }
      }
    })

    expect(updated.state.props[0]).toMatchObject({
      description: 'A salt-worn palm-sized brass key with a split bow.',
      speaks: false,
      voiceProfile: null,
      coverageLabels: ['Detail — hero object', 'In hand']
    })
    expect(
      onboardingStateSchema.parse(
        JSON.parse(
          (
            db.prepare('SELECT state FROM onboarding_sessions WHERE id = ?').get(SESSION_ID) as {
              state: string
            }
          ).state
        )
      ).props
    ).toHaveLength(1)
    const approved = service.approveProposal(PROJECT_ID, SESSION_ID, 'props', key)
    expect(create).toHaveBeenCalledWith(
      PROJECT_ID,
      'prop',
      'Brass Key',
      'A salt-worn palm-sized brass key with a split bow.'
    )
    expect(approved.state.props[0]).toMatchObject({
      status: 'approved',
      entityId: ENTITY_ID,
      sheet: { viewId: VIEW_ID }
    })
  })

  it('deduplicates proposals against the prop entity roster', async () => {
    seed()
    const list = vi.fn(() => [])
    const service = serviceWith(
      new HookAdapter([
        JSON.stringify({
          proposals: [
            {
              name: 'Signal Compass',
              description: 'A heavy nickel compass with a scarred glass face.',
              coverageLabels: ['Detail — hero object', 'In hand']
            }
          ]
        })
      ]),
      undefined,
      { list }
    )

    const result = await service.proposeEntities(PROJECT_ID, SESSION_ID, 'props')

    expect(list.mock.calls).toEqual([
      [PROJECT_ID, 'prop'],
      [PROJECT_ID, 'character'],
      [PROJECT_ID, 'location'],
      [PROJECT_ID, 'prop'],
      [PROJECT_ID, 'prop']
    ])
    expect(result.state.props[0]).toMatchObject({
      name: 'Signal Compass',
      speaks: false,
      voiceProfile: null,
      coverageLabels: ['Detail — hero object', 'In hand']
    })
  })

  it('restores the previously active planning session and emits after breakdown rollback', async () => {
    seed(onboardingStateSchema.parse({ filmBible: bible }))
    db.prepare(
      `INSERT INTO storyboard_planning_sessions VALUES (?, ?, 'active', 'Old story', 'model-0', '[]', NULL, NULL, ?, ?)`
    ).run(PRIOR_PLANNING_ID, PROJECT_ID, NOW, NOW)
    const service = serviceWith(new HookAdapter([]), () => {
      throw new Error('breakdown failed')
    })

    await expect(service.completeOnboarding(PROJECT_ID, SESSION_ID)).rejects.toThrow(
      'breakdown failed'
    )

    expect(
      db
        .prepare('SELECT status FROM storyboard_planning_sessions WHERE id = ?')
        .get(PRIOR_PLANNING_ID)
    ).toEqual({ status: 'active' })
    expect(
      db
        .prepare('SELECT status, planning_session_id FROM onboarding_sessions WHERE id = ?')
        .get(SESSION_ID)
    ).toEqual({ status: 'active', planning_session_id: null })
    expect(events.filter(({ phase }) => phase === 'updated')).toHaveLength(2)
  })

  it('atomically returns and clears a completed auto-voiceover intent', () => {
    seed(
      onboardingStateSchema.parse({
        autoVoiceover: { narration: true, monologue: true, requestedAt: NOW }
      })
    )
    db.prepare(
      `UPDATE onboarding_sessions SET status = 'completed', updated_at = ? WHERE id = ?`
    ).run(NOW, SESSION_ID)
    const service = serviceWith(new HookAdapter([]))

    expect(service.consumeAutoVoiceover(PROJECT_ID)).toEqual({ narration: true, monologue: true })
    expect(service.consumeAutoVoiceover(PROJECT_ID)).toEqual({ narration: false, monologue: false })

    const row = db
      .prepare('SELECT state FROM onboarding_sessions WHERE id = ?')
      .get(SESSION_ID) as { state: string }
    expect(onboardingStateSchema.parse(JSON.parse(row.state)).autoVoiceover).toBeNull()
  })
})
