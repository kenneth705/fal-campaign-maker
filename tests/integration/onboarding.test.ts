import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import type { FalQueueAdapter } from '@main/generation/adapter'
import type { GenerationQueue } from '@main/generation/queue'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import { EntityService } from '@main/services/entities'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { OnboardingService } from '@main/services/onboarding/service'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { StoryboardService } from '@main/services/storyboard'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { AppError } from '@shared/ipc/envelope'
import type { LlmFilmBible, OnboardingSession } from '@shared/domain/onboarding'
import type { LlmBreakdown, StoryboardDraft } from '@shared/domain/storyboard'

class OnboardingAdapter implements FalQueueAdapter {
  readonly submitted: Array<Record<string, unknown>> = []
  private resultIndex = 0

  constructor(
    private readonly outputs: string[],
    private readonly failSubmitAt: number[] = []
  ) {}

  async uploadFile(): Promise<string> {
    throw new Error('not used')
  }

  async submit(
    _endpointId: string,
    input: Record<string, unknown>
  ): Promise<{ requestId: string }> {
    this.submitted.push(input)
    if (this.failSubmitAt.includes(this.submitted.length)) throw new Error('canned LLM failure')
    return { requestId: `request-${this.submitted.length}` }
  }

  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }

  async result(): Promise<unknown> {
    return {
      data: {
        output: this.outputs[this.resultIndex++],
        usage: { prompt_tokens: 12, completion_tokens: 34 }
      }
    }
  }

  async cancel(): Promise<void> {}

  async download(): Promise<void> {
    throw new Error('not used')
  }
}

class RecordingStoryboard implements Pick<StoryboardService, 'startBreakdown'> {
  readonly calls: Array<{
    projectId: string
    story: string
    modelId: string
    opts: {
      planningSessionId?: string
      imageFamilyId?: string
      videoFamilyId?: string
      targetFilmDurationSeconds?: number
    }
  }> = []
  failNext = false

  startBreakdown(
    projectId: string,
    story: string,
    modelId: string,
    opts: {
      planningSessionId?: string
      imageFamilyId?: string
      videoFamilyId?: string
      targetFilmDurationSeconds?: number
    } = {}
  ): { draftId: string } {
    this.calls.push({ projectId, story, modelId, opts })
    if (this.failNext) {
      this.failNext = false
      throw new Error('canned breakdown start failure')
    }
    return { draftId: randomUUID() }
  }
}

const bible = (patch: Partial<LlmFilmBible> = {}): LlmFilmBible => ({
  genre: 'Science fiction',
  audience: 'Adults',
  tone: 'Tense and humane',
  visualStyle: 'Lived-in analog futurism',
  themes: ['memory', 'belonging'],
  styleKeywords: ['tungsten', 'grain', 'weathered metal'],
  aspectRatio: '2.39:1',
  targetDurationSeconds: 180,
  suggestedVideoModel: null,
  suggestedImageModel: null,
  significantObjects: [],
  notes: '',
  ...patch
})

const golden: LlmBreakdown = {
  acts: [
    {
      title: 'Signal',
      summary: 'A pilot follows the transmission.',
      scenes: [
        {
          title: 'Lighthouse approach',
          description: 'The signal leads through a storm.',
          clips: [
            {
              title: 'Beacon in the rain',
              videoPrompt: 'A pilot approaches a lighthouse through driving rain.',
              imagePrompt: 'A lighthouse beacon cuts through rain above a lone pilot.',
              imageRole: 'first-frame',
              characters: ['Mara'],
              locations: ['Signal Lighthouse'],
              durationSeconds: 10
            }
          ]
        }
      ]
    }
  ]
}

describe('onboarding backend', () => {
  let root: string
  let globalDb: Database
  let logger: Logger
  let session: ProjectSessionService
  let catalog: CatalogService
  let media: MediaService
  let entities: EntityService
  let settings: SettingsRepository
  let projectId: string
  let projectDb: Database

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-onboarding-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'onboarding-test' })
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    settings = new SettingsRepository(globalDb)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Onboarding').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    media = new MediaService({ session, pathAuthorizer, logger })
    entities = new EntityService({ session, media, logger })
    const credentials = new SecureCredentialService({
      settings,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value),
        decryptString: (value) => value.toString()
      },
      logger,
      env: {}
    })
    catalog = new CatalogService({ db: globalDb, settings, logger, credentials })
  })

  afterEach(() => {
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const serviceWith = (
    adapter: FalQueueAdapter,
    storyboard: Pick<StoryboardService, 'startBreakdown'> = new RecordingStoryboard()
  ): OnboardingService =>
    new OnboardingService({
      session,
      storyboard,
      catalog,
      entities,
      settings,
      adapter,
      logger,
      emit: () => undefined
    })

  const startedWithBible = async (service: OnboardingService): Promise<OnboardingSession> => {
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    return service.finishInterview(projectId, started.id)
  }

  it('archives the prior active session and preserves the unique active session invariant', async () => {
    const service = serviceWith(new OnboardingAdapter(['First hello', 'Second hello']))
    const first = await service.start(projectId, { story: 'First story' })
    const second = await service.start(projectId, { story: 'Second story' })

    const rows = projectDb
      .prepare('SELECT id, status FROM onboarding_sessions ORDER BY created_at, id')
      .all<{ id: string; status: string }>()
    expect(rows.find(({ id }) => id === first.id)?.status).toBe('archived')
    expect(rows.find(({ id }) => id === second.id)?.status).toBe('active')
    expect(rows.filter(({ status }) => status === 'active')).toHaveLength(1)
  })

  it('persists the user message before a failed LLM call', async () => {
    const service = serviceWith(new OnboardingAdapter(['Opening'], [2]))
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })

    await expect(service.sendMessage(projectId, started.id, 'Make it intimate.')).rejects.toThrow(
      'canned LLM failure'
    )
    expect(service.get(projectId)?.transcript).toEqual([
      expect.objectContaining({ role: 'assistant', text: 'Opening', stage: 'interview' }),
      expect.objectContaining({ role: 'user', text: 'Make it intimate.', stage: 'interview' })
    ])
  })

  it('appends user and assistant interview messages with stage tags', async () => {
    const service = serviceWith(new OnboardingAdapter(['Opening', 'Follow-up']))
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    const updated = await service.sendMessage(projectId, started.id, 'Adults; live action.')

    expect(updated.transcript.map(({ role, text, stage }) => ({ role, text, stage }))).toEqual([
      { role: 'assistant', text: 'Opening', stage: 'interview' },
      { role: 'user', text: 'Adults; live action.', stage: 'interview' },
      { role: 'assistant', text: 'Follow-up', stage: 'interview' }
    ])
  })

  it('retries invalid film-bible JSON once and persists the valid extraction', async () => {
    const adapter = new OnboardingAdapter(['Opening', 'not json', JSON.stringify(bible())])
    const service = serviceWith(adapter)
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    const finished = await service.finishInterview(projectId, started.id)

    expect(adapter.submitted).toHaveLength(3)
    expect(finished.state.filmBible).toMatchObject({
      genre: 'Science fiction',
      visualStyle: 'Lived-in analog futurism'
    })
  })

  it('resolves catalog model names case-insensitively and leaves non-matches null', async () => {
    const videoFamilyId = randomUUID()
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, 'test-video', 'Test Video', 'video', 1)`
      )
      .run(videoFamilyId)
    const service = serviceWith(
      new OnboardingAdapter([
        'Opening',
        JSON.stringify(
          bible({ suggestedVideoModel: 'tEsT vIdEo', suggestedImageModel: 'Invented Image' })
        )
      ])
    )
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    const finished = await service.finishInterview(projectId, started.id)

    expect(finished.state.filmBible?.videoFamilyId).toBe(videoFamilyId)
    expect(finished.state.filmBible?.imageFamilyId).toBeNull()
  })

  it('applies style and merged defaults atomically, preserving unrelated defaults', async () => {
    const extracted = bible()
    const service = serviceWith(new OnboardingAdapter(['Opening', JSON.stringify(extracted)]))
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    const finished = await service.finishInterview(projectId, started.id)
    session.executeBatch(projectId, [
      {
        type: 'layer.setPromptDocument',
        ownerType: 'project',
        ownerId: projectId,
        document: { version: 1, nodes: [{ type: 'text', text: 'Existing guidance' }] }
      },
      {
        type: 'layer.setDefaults',
        ownerType: 'project',
        ownerId: projectId,
        defaults: { durationSeconds: 9, resolution: '1080p' }
      }
    ])

    await expect(
      service.applyFilmBible(projectId, finished.id, { overwriteStyle: false })
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { currentText: 'Existing guidance' } })

    const applied = await service.applyFilmBible(projectId, finished.id, {
      overwriteStyle: true
    })
    const snapshot = session.getSnapshot(projectId)
    expect(snapshot.project.promptText).toContain('Lived-in analog futurism')
    expect(snapshot.project.promptDocument.nodes).toHaveLength(1)
    expect(snapshot.project.defaultSettings).toMatchObject({
      durationSeconds: 9,
      resolution: '1080p',
      aspectRatio: '2.39:1'
    })
    expect(applied.state.bibleAppliedAt).not.toBeNull()
  })

  it('merges a partial bible update without changing untouched fields', async () => {
    const service = serviceWith(new OnboardingAdapter(['Opening', JSON.stringify(bible())]))
    const sessionWithBible = await startedWithBible(service)
    const updated = service.command(projectId, sessionWithBible.id, {
      type: 'bible.update',
      patch: { tone: 'Hopeful', themes: ['repair'] }
    })

    expect(updated.state.filmBible).toMatchObject({
      genre: 'Science fiction',
      tone: 'Hopeful',
      themes: ['repair'],
      visualStyle: 'Lived-in analog futurism'
    })
  })

  it('preserves edited bible fields across extraction and resumes the archived session intact', async () => {
    const service = serviceWith(
      new OnboardingAdapter([
        'Opening',
        JSON.stringify(bible()),
        JSON.stringify(bible({ tone: 'Bleak', genre: 'Mystery' }))
      ])
    )
    const initial = await startedWithBible(service)
    service.command(projectId, initial.id, { type: 'bible.update', patch: { tone: 'Hopeful' } })
    const extracted = await service.finishInterview(projectId, initial.id)
    expect(extracted.state.filmBible).toMatchObject({ tone: 'Hopeful', genre: 'Mystery' })
    expect(extracted.state.editedBibleKeys).toContain('tone')
    service.discard(projectId, initial.id)
    const resumed = service.command(projectId, initial.id, { type: 'session.resume' })
    expect(resumed.id).toBe(initial.id)
    expect(resumed.transcript).toEqual(initial.transcript)
    expect(resumed.state).toEqual(extracted.state)
    expect(resumed.status).toBe('active')
  })

  it('protects existing bible values when loading a legacy session without edit metadata', async () => {
    const service = serviceWith(
      new OnboardingAdapter([
        'Opening',
        JSON.stringify(bible()),
        JSON.stringify(bible({ tone: 'Changed by extraction' }))
      ])
    )
    const initial = await startedWithBible(service)
    const legacy = { ...initial.state } as Record<string, unknown>
    delete legacy.editedBibleKeys
    projectDb
      .prepare('UPDATE onboarding_sessions SET state = ? WHERE id = ?')
      .run(JSON.stringify(legacy), initial.id)
    const extracted = await service.finishInterview(projectId, initial.id)
    expect(extracted.state.filmBible?.tone).toBe(initial.state.filmBible?.tone)
    expect(extracted.state.editedBibleKeys).toContain('tone')
  })

  it('updates the story in the session and database and rejects an empty story', async () => {
    const service = serviceWith(new OnboardingAdapter(['Opening']))
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    const updated = service.command(projectId, started.id, {
      type: 'story.update',
      story: 'A new story about a lighthouse.'
    })

    expect(updated.story).toBe('A new story about a lighthouse.')
    expect(
      projectDb
        .prepare('SELECT story FROM onboarding_sessions WHERE id = ?')
        .get<{ story: string }>(started.id)?.story
    ).toBe('A new story about a lighthouse.')
    expect(() =>
      service.command(projectId, started.id, { type: 'story.update', story: '   ' })
    ).toThrowError(AppError)
    try {
      service.command(projectId, started.id, { type: 'story.update', story: '\t  ' })
    } catch (error) {
      expect(error).toMatchObject({ code: 'INVALID_INPUT', message: 'Story cannot be empty' })
    }
  })

  it('allows stage moves until breakdown and refuses moving out of breakdown', async () => {
    const service = serviceWith(new OnboardingAdapter(['Opening']))
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    expect(
      service.command(projectId, started.id, { type: 'stage.advance', to: 'locations' }).stage
    ).toBe('locations')
    expect(
      service.command(projectId, started.id, { type: 'stage.advance', to: 'props' }).stage
    ).toBe('props')
    expect(
      service.command(projectId, started.id, { type: 'stage.skip', stage: 'props' }).stage
    ).toBe('props')
    expect(
      service.command(projectId, started.id, { type: 'stage.skip', stage: 'breakdown' }).stage
    ).toBe('breakdown')
    expect(() =>
      service.command(projectId, started.id, { type: 'stage.advance', to: 'interview' })
    ).toThrowError(AppError)
    try {
      service.command(projectId, started.id, { type: 'stage.advance', to: 'interview' })
    } catch (error) {
      expect(error).toMatchObject({
        code: 'CONFLICT',
        message: 'Cannot move out of the breakdown stage'
      })
    }
  })

  it('archives an active session and refuses to discard it twice', async () => {
    const service = serviceWith(new OnboardingAdapter(['Opening']))
    const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })
    service.discard(projectId, started.id)
    expect(service.get(projectId)?.status).toBe('archived')
    expect(() => service.discard(projectId, started.id)).toThrowError(AppError)
    try {
      service.discard(projectId, started.id)
    } catch (error) {
      expect(error).toMatchObject({ code: 'NOT_FOUND' })
    }
  })

  describe('completeOnboarding', () => {
    it('materializes the planning handoff and drives a real storyboard breakdown', async () => {
      const storyboard = new StoryboardService({
        session,
        entities,
        catalog,
        media,
        generation: {} as GenerationQueue,
        imageJudge: { judgeImage: vi.fn() } as never,
        adapter: new OnboardingAdapter([JSON.stringify(golden)]),
        settings,
        logger,
        emit: () => undefined
      })
      const service = serviceWith(
        new OnboardingAdapter(['Opening', JSON.stringify(bible())]),
        storyboard
      )
      let prepared = await startedWithBible(service)
      prepared = service.command(projectId, prepared.id, {
        type: 'proposal.add',
        kind: 'characters',
        name: 'Mara',
        description: 'A storm pilot in a weathered flight coat'
      })
      prepared = service.approveProposal(
        projectId,
        prepared.id,
        'characters',
        prepared.state.characters[0]!.key
      )
      prepared = service.command(projectId, prepared.id, {
        type: 'proposal.add',
        kind: 'locations',
        name: 'Signal Lighthouse',
        description: 'A salt-scoured lighthouse above a black sea'
      })
      prepared = service.approveProposal(
        projectId,
        prepared.id,
        'locations',
        prepared.state.locations[0]!.key
      )

      const completed = await service.completeOnboarding(projectId, prepared.id)
      const draft = await until(
        () => storyboard.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )

      expect(completed.draftId).toBe(draft.id)
      expect(completed.session.state.autoVoiceover).toMatchObject({
        narration: true,
        monologue: true
      })
      expect(completed.session.state.autoVoiceover?.requestedAt).toEqual(expect.any(String))
      const planningSessionId = completed.session.planningSessionId!
      const planningRow = projectDb
        .prepare(`SELECT status, transcript FROM storyboard_planning_sessions WHERE id = ?`)
        .get<{ status: string; transcript: string }>(planningSessionId)!
      const planningTranscript = JSON.parse(planningRow.transcript) as Array<{
        role: string
        text: string
        at: string
      }>
      expect(planningRow.status).toBe('consumed')
      expect(planningTranscript.at(-1)?.text).toContain('Cast:')
      expect(planningTranscript.at(-1)?.text).toContain('Science fiction')
      expect(planningTranscript.at(-1)?.text).toContain('Lived-in analog futurism')
      expect(
        projectDb
          .prepare(
            `SELECT planning_session_id, target_film_duration_seconds
             FROM storyboard_drafts WHERE id = ?`
          )
          .get<{
            planning_session_id: string | null
            target_film_duration_seconds: number | null
          }>(completed.draftId)
      ).toMatchObject({
        planning_session_id: planningSessionId,
        target_film_duration_seconds: 180
      })
      expect(service.get(projectId)).toMatchObject({
        status: 'completed',
        stage: 'breakdown',
        planningSessionId
      })
    })

    it('refuses to complete without a film bible', async () => {
      const service = serviceWith(new OnboardingAdapter(['Opening']))
      const started = await service.start(projectId, { story: 'A pilot follows a ghost signal.' })

      await expect(service.completeOnboarding(projectId, started.id)).rejects.toMatchObject({
        code: 'CONFLICT'
      })
    })

    it('refuses to complete with an empty persisted story', async () => {
      const service = serviceWith(new OnboardingAdapter(['Opening', JSON.stringify(bible())]))
      const prepared = await startedWithBible(service)
      projectDb
        .prepare('UPDATE onboarding_sessions SET story = ? WHERE id = ?')
        .run('', prepared.id)

      await expect(service.completeOnboarding(projectId, prepared.id)).rejects.toMatchObject({
        code: 'INVALID_INPUT'
      })
    })

    it('archives the handoff and restores onboarding when startBreakdown throws', async () => {
      const storyboard = new RecordingStoryboard()
      storyboard.failNext = true
      const service = serviceWith(
        new OnboardingAdapter(['Opening', JSON.stringify(bible())]),
        storyboard
      )
      const prepared = await startedWithBible(service)

      await expect(service.completeOnboarding(projectId, prepared.id)).rejects.toMatchObject({
        code: 'INTERNAL',
        message: 'canned breakdown start failure'
      })
      expect(
        projectDb
          .prepare('SELECT status, planning_session_id FROM onboarding_sessions WHERE id = ?')
          .get<{ status: string; planning_session_id: string | null }>(prepared.id)
      ).toEqual({ status: 'active', planning_session_id: null })
      expect(
        projectDb
          .prepare(
            `SELECT status FROM storyboard_planning_sessions
             WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`
          )
          .get<{ status: string }>(projectId)?.status
      ).toBe('archived')
      expect(service.get(projectId)?.status).toBe('active')
    })
  })
})

async function until<T>(read: () => T, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const value = read()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for onboarding handoff')
}
