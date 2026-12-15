import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import {
  createFakeAdapter,
  type FakeFalQueueAdapter,
  type FalQueueAdapter
} from '@main/generation/adapter'
import { GenerationQueue } from '@main/generation/queue'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { configureFfmpeg, runFfmpeg } from '@main/media/ffmpeg'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import {
  EntityViewGenerationService,
  type EntityViewGenerationOutcome
} from '@main/services/entity-view-generation'
import { EntityService } from '@main/services/entities'
import { ImageJudgeService } from '@main/services/image-judge'
import { JudgedGenerationRunner } from '@main/services/judged-generation-runner'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { OnboardingService } from '@main/services/onboarding/service'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import { MAX_JUDGED_ATTEMPTS } from '@shared/domain/image-judgement'
import type { OnboardingEvent } from '@shared/domain/onboarding'

const PASS = JSON.stringify({ pass: true, score: 8, issues: [], fix_instructions: '' })
const FAIL = JSON.stringify({
  pass: false,
  score: 5,
  issues: ['The camera angle is too similar to the master.'],
  fix_instructions: 'Move the camera to the reverse side.'
})

let fixtureRoot: string
let blueImage: string
let redImage: string

beforeAll(async () => {
  configureFfmpeg({ isPackaged: false, resourcesPath: '' })
  fixtureRoot = mkdtempSync(join(tmpdir(), 'falmm-onboarding-proposals-fixtures-'))
  blueImage = join(fixtureRoot, 'blue.png')
  redImage = join(fixtureRoot, 'red.png')
  await makeImage(blueImage, 'blue')
  await makeImage(redImage, 'red')
})

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }))

class RoutedAdapter implements FalQueueAdapter {
  readonly imageInputs: Array<{ endpointId: string; input: Record<string, unknown> }> = []
  readonly llmInputs: Record<string, unknown>[] = []
  llmOutputs: string[] = []
  visionOutputs: string[] = [PASS]
  private llmResultIndex = 0
  private readonly fake: FakeFalQueueAdapter

  constructor() {
    this.fake = createFakeAdapter({
      fixtureFor: () => blueImage,
      pollsToComplete: 1,
      visionOutputFor: () =>
        this.visionOutputs[Math.min(this.fakeVisionCount++, this.visionOutputs.length - 1)]!
    })
  }

  private fakeVisionCount = 0

  async uploadFile(path: string): Promise<string> {
    return this.fake.uploadFile(path)
  }

  async submit(endpointId: string, input: Record<string, unknown>): Promise<{ requestId: string }> {
    if (endpointId === 'openrouter/router') {
      this.llmInputs.push(input)
      return { requestId: `llm-${this.llmInputs.length}` }
    }
    if (endpointId !== 'openrouter/router/vision') this.imageInputs.push({ endpointId, input })
    return this.fake.submit(endpointId, input)
  }

  async status(
    endpointId: string,
    requestId: string
  ): Promise<{ phase: 'queued' | 'running' | 'completed'; message?: string }> {
    if (requestId.startsWith('llm-')) return { phase: 'completed' }
    return this.fake.status(endpointId, requestId)
  }

  async result(endpointId: string, requestId: string): Promise<unknown> {
    if (requestId.startsWith('llm-')) {
      return {
        data: {
          output: this.llmOutputs[this.llmResultIndex++],
          usage: { prompt_tokens: 12, completion_tokens: 34 }
        }
      }
    }
    return this.fake.result(endpointId, requestId)
  }

  async cancel(endpointId: string, requestId: string): Promise<void> {
    if (!requestId.startsWith('llm-')) await this.fake.cancel(endpointId, requestId)
  }

  async download(url: string, path: string): Promise<void> {
    await this.fake.download(url, path)
  }
}

describe('onboarding proposals and judged sheets', () => {
  let root: string
  let globalDb: Database
  let logger: Logger
  let settings: SettingsRepository
  let session: ProjectSessionService
  let media: MediaService
  let entities: EntityService
  let catalog: CatalogService
  let adapter: RoutedAdapter
  let generation: GenerationQueue
  let entityGeneration: EntityViewGenerationService
  let onboarding: OnboardingService
  let projectId: string
  let familyId: string
  let events: OnboardingEvent[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-onboarding-proposals-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'onboarding-proposals-test' })
    settings = new SettingsRepository(globalDb)
    const pathAuthorizer = new PathAuthorizer()
    pathAuthorizer.addRoot(workspace.root)
    pathAuthorizer.addRoot(fixtureRoot)
    const projects = new ProjectService({
      workspace,
      db: globalDb,
      settings,
      logger,
      pathAuthorizer
    })
    session = new ProjectSessionService({ projects, logger })
    projectId = projects.create('Onboarding proposals').id
    projects.open(projectId)
    session.open(projectId)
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
    familyId = seedImageFamily(globalDb)
    session.execute(projectId, {
      type: 'layer.setDefaults',
      ownerType: 'project',
      ownerId: projectId,
      defaults: { imageModelFamilyId: familyId }
    })
    adapter = new RoutedAdapter()
    events = []
    // Assigned after construction so queue callbacks can share the production wiring pattern.
    // eslint-disable-next-line prefer-const
    let entityGenerationBinding: EntityViewGenerationService | undefined
    // eslint-disable-next-line prefer-const
    let onboardingBinding: OnboardingService | undefined
    generation = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter,
      logger,
      emit: (event) => entityGenerationBinding?.onGenerationEvent(event),
      pollIntervalMs: 5,
      slowPollIntervalMs: 10
    })
    entityGeneration = new EntityViewGenerationService({
      session,
      entities,
      catalog,
      media,
      generation,
      logger,
      onOutcome: (outcome: EntityViewGenerationOutcome) =>
        onboardingBinding?.handleViewGenerationOutcome(outcome)
    })
    entityGenerationBinding = entityGeneration
    generation.registerCompletionHandler('entity-view', (event) =>
      entityGeneration.onGenerationCompletion(event)
    )
    const imageJudge = new ImageJudgeService({
      session,
      media,
      adapter,
      logger,
      emit: () => undefined
    })
    const judgedRunner = new JudgedGenerationRunner({ judge: imageJudge, logger })
    onboarding = new OnboardingService({
      session,
      storyboard: { startBreakdown: () => ({ draftId: randomUUID() }) },
      catalog,
      entities,
      settings,
      adapter,
      logger,
      entityViewGeneration: entityGeneration,
      imageJudge,
      judgedRunner,
      emit: (event) => events.push(event)
    })
    onboardingBinding = onboarding
  })

  afterEach(async () => {
    generation.dispose()
    await new Promise((resolve) => setTimeout(resolve, 20))
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('merges, deduplicates, approves, and keeps approved descriptions in sync', async () => {
    adapter.llmOutputs = [
      'Opening question',
      'not json',
      JSON.stringify({
        proposals: [
          { name: 'mARA', description: 'Duplicate library character.', speaks: true },
          { name: 'IVO', description: 'Duplicate proposal.', speaks: false },
          {
            name: 'Nia',
            description:
              'A compact engineer in her thirties wears a sand-colored flight suit with cobalt stitching, cropped black hair, grease-darkened gloves, and a brass diagnostic lens clipped over one eye beneath cool hangar light.',
            speaks: true
          }
        ]
      })
    ]
    entities.create(projectId, 'character', 'Mara', 'Existing library character.')
    const started = await onboarding.start(projectId, { story: 'Nia says: Follow the signal.' })
    const withIvo = onboarding.command(projectId, started.id, {
      type: 'proposal.add',
      kind: 'characters',
      name: 'Ivo',
      description: 'A tall navigator in a charcoal pressure coat.'
    })
    const proposed = await onboarding.proposeEntities(projectId, withIvo.id, 'characters')

    expect(proposed.state.characters.map(({ name }) => name)).toEqual(['Ivo', 'Nia'])
    expect(adapter.llmInputs).toHaveLength(3)
    expect(String(adapter.llmInputs[2]!['prompt'])).toContain('failed validation')
    const systemPrompt = String(adapter.llmInputs[1]!['system_prompt'])
    expect(systemPrompt).toContain('lean back-room tech in his early twenties')
    expect(events.at(-1)?.phase).toBe('proposals-ready')

    const nia = proposed.state.characters.find(({ name }) => name === 'Nia')!
    const approved = onboarding.approveProposal(projectId, proposed.id, 'characters', nia.key)
    const approvedNia = approved.state.characters.find(({ key }) => key === nia.key)!
    expect(approvedNia.entityId).not.toBeNull()
    expect(approvedNia.sheet.viewId).not.toBeNull()
    expect(
      entities.list(projectId, 'character').find(({ entity }) => entity.name === 'Nia')?.entity
    ).toMatchObject({ description: nia.description })

    const changed = onboarding.command(projectId, approved.id, {
      type: 'proposal.update',
      kind: 'characters',
      key: nia.key,
      patch: { description: 'Nia now wears a cobalt repair coat and silver visor.' }
    })
    expect(changed.state.characters.find(({ key }) => key === nia.key)?.description).toContain(
      'cobalt repair coat'
    )
    expect(
      entities.list(projectId, 'character').find(({ entity }) => entity.id === approvedNia.entityId)
        ?.entity.description
    ).toContain('cobalt repair coat')
    expect(
      onboarding.command(projectId, approved.id, {
        type: 'anchor.set',
        revisionId: randomUUID()
      }).state.styleAnchorRevisionId
    ).not.toBeNull()
  })

  it(
    'uses the style anchor, lands and judges attempts, freezes masters, and edits retries',
    { timeout: 30_000 },
    async () => {
      adapter.llmOutputs = ['Opening question']
      const started = await onboarding.start(projectId, { story: 'Mara crosses the salt flats.' })
      const added = onboarding.command(projectId, started.id, {
        type: 'proposal.add',
        kind: 'characters',
        name: 'Mara',
        description: 'A weathered pilot in a rust flight jacket and smoked visor.'
      })
      const proposal = added.state.characters[0]!
      const approved = onboarding.approveProposal(projectId, added.id, 'characters', proposal.key)
      const [anchorAsset] = await media.importFiles(projectId, [redImage])
      const anchorRevisionId = anchorAsset!.asset!.activeRevisionId
      onboarding.command(projectId, approved.id, {
        type: 'anchor.set',
        revisionId: anchorRevisionId
      })

      const queued = onboarding.generateSheet(projectId, approved.id, 'characters', proposal.key)
      const firstJobId = queued.state.characters[0]!.sheet.attempts[0]!.jobId
      const ready = await until(
        () => onboarding.get(projectId)!,
        (value) => value.state.characters[0]?.sheet.attempts[0]?.judgementScore === 8
      )
      const firstAttempt = ready.state.characters[0]!.sheet.attempts[0]!
      expect(firstAttempt.revisionId).not.toBeNull()
      expect(ready.state.characters[0]!.sheet.imageStatus).toBe('ready')
      const firstInput = adapter.imageInputs.find(({ input }) =>
        String(input['prompt']).includes('approved STYLE ANCHOR')
      )!
      expect(firstInput.endpointId).toBe(`${familyId}/edit`)
      expect(String(firstInput.input['prompt'])).toContain(
        'Do NOT copy its subject, props, or setting.'
      )
      expect(String(firstInput.input['prompt'])).not.toContain('Image 1 shows Mara')
      expect(firstInput.input['reference_images']).toEqual([
        expect.stringContaining('fake://upload/')
      ])

      const frozen = await onboarding.reviewSheet(
        projectId,
        approved.id,
        'characters',
        proposal.key,
        {
          verdict: 'approve'
        }
      )
      const frozenRevisionId = frozen.state.characters[0]!.sheet.approvedRevisionId
      expect(frozenRevisionId).toBe(firstAttempt.revisionId)

      const independent = entityGeneration.generateViewImage(projectId, {
        viewId: frozen.state.characters[0]!.sheet.viewId!,
        familyId,
        prompt: 'An independent library regeneration.'
      })
      await terminal(generation, projectId, independent.id)
      expect(onboarding.get(projectId)!.state.characters[0]!.sheet.approvedRevisionId).toBe(
        frozenRevisionId
      )

      const retried = await onboarding.reviewSheet(
        projectId,
        approved.id,
        'characters',
        proposal.key,
        {
          verdict: 'retry',
          critique: 'Restore the rust jacket.',
          mode: 'edit'
        }
      )
      const retryJobId = retried.state.characters[0]!.sheet.attempts.at(-1)!.jobId
      await terminal(generation, projectId, retryJobId)
      const retryInput = adapter.imageInputs.find(({ input }) =>
        String(input['prompt']).includes('Fix: Restore the rust jacket.')
      )!
      expect(retryInput.endpointId).toBe(`${familyId}/edit`)
      expect(retryInput.input['reference_images']).toEqual([
        expect.stringContaining('fake://upload/')
      ])
      expect(firstJobId).not.toBe(retryJobId)
    }
  )

  it(
    'auto-builds a character sheet and preserves concurrent proposal edits',
    { timeout: 30_000 },
    async () => {
      adapter.llmOutputs = ['Opening question']
      const started = await onboarding.start(projectId, { story: 'Mara follows the signal.' })
      const added = onboarding.command(projectId, started.id, {
        type: 'proposal.add',
        kind: 'characters',
        name: 'Mara',
        description: 'A weathered pilot in a rust flight jacket.'
      })
      const mara = added.state.characters[0]!
      const approved = onboarding.approveProposal(projectId, added.id, 'characters', mara.key)
      // approveProposal is what mints the entity — the pre-approval snapshot has no id.
      const maraEntityId = approved.state.characters[0]!.entityId
      onboarding.generateSheet(projectId, approved.id, 'characters', mara.key)
      // Wait for the advisory judge too, not just the landing — otherwise its
      // fire-and-forget tail races test teardown and logs into a deleted dir.
      const ready = await until(
        () => onboarding.get(projectId)!,
        (value) =>
          value.state.characters[0]?.sheet.imageStatus === 'ready' &&
          value.state.characters[0]?.sheet.attempts[0]?.judgementScore === 8
      )
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      onboarding.setCharacterSheetService({
        buildSheet: async (buildProjectId, input) => {
          onboarding.updateCharacterSheetBuild(buildProjectId, input.entityId, {
            status: 'building',
            revisionId: null,
            score: null,
            outcome: null,
            attempts: 0,
            error: null
          })
          await gate
          const view = entities.addView(buildProjectId, input.entityId, 'Character sheet')
          const landed = await entities.adoptViewImageFromMedia(
            buildProjectId,
            view.id,
            input.portraitRevisionId!
          )
          onboarding.updateCharacterSheetBuild(buildProjectId, input.entityId, {
            status: 'succeeded',
            revisionId: landed.revision.id,
            score: 9,
            outcome: 'judged-pass',
            attempts: 1,
            error: null
          })
          return {
            viewId: view.id,
            revisionId: landed.revision.id,
            seed: 1,
            endpoint: 'test',
            judgementScore: 9,
            judgeOutcome: 'judged-pass',
            attemptCount: 1,
            identityCheck: null
          }
        }
      })

      const frozen = await onboarding.reviewSheet(projectId, ready.id, 'characters', mara.key, {
        verdict: 'approve',
        autoBuildSheet: true
      })
      expect(frozen.state.characters[0]?.sheetBuild?.status).toBe('building')
      const withIvo = onboarding.command(projectId, ready.id, {
        type: 'proposal.add',
        kind: 'characters',
        name: 'Ivo',
        description: 'A patient navigator.'
      })
      const ivo = withIvo.state.characters.find(({ name }) => name === 'Ivo')!
      onboarding.command(projectId, ready.id, {
        type: 'proposal.update',
        kind: 'characters',
        key: ivo.key,
        patch: { description: 'A patient navigator with a silver compass.' }
      })
      release()

      const finished = await until(
        () => onboarding.get(projectId)!,
        (value) => value.state.characters[0]?.sheetBuild?.status === 'succeeded'
      )
      expect(finished.state.characters[0]?.sheetBuild).toMatchObject({
        status: 'succeeded',
        score: 9,
        outcome: 'judged-pass',
        attempts: 1
      })
      expect(finished.state.characters.find(({ key }) => key === ivo.key)?.description).toContain(
        'silver compass'
      )
      expect(
        entities
          .list(projectId, 'character')
          .find(({ entity }) => entity.id === maraEntityId)
          ?.views.find(({ label }) => label === 'Character sheet')?.activeRevisionId
      ).toBe(finished.state.characters[0]?.sheetBuild?.revisionId)
    }
  )

  it(
    'approves a prop entity, generates and judges its view, and freezes the image',
    { timeout: 30_000 },
    async () => {
      adapter.llmOutputs = ['Opening question']
      const started = await onboarding.start(projectId, {
        story: 'A courier turns a salt-worn brass key in the relay lock.'
      })
      const added = onboarding.command(projectId, started.id, {
        type: 'proposal.add',
        kind: 'props',
        name: 'Brass Key',
        description: 'A salt-worn palm-sized brass key with a split bow.'
      })
      const proposal = added.state.props[0]!
      const approved = onboarding.approveProposal(projectId, added.id, 'props', proposal.key)
      const approvedProp = approved.state.props[0]!
      const libraryProp = entities.list(projectId, 'prop')[0]!

      expect(libraryProp.entity).toMatchObject({
        id: approvedProp.entityId,
        type: 'prop',
        name: 'Brass Key',
        description: proposal.description
      })
      expect(libraryProp.views).toEqual([
        expect.objectContaining({ id: approvedProp.sheet.viewId, label: 'Main' })
      ])

      onboarding.generateSheet(projectId, approved.id, 'props', proposal.key)
      const ready = await until(
        () => onboarding.get(projectId)!,
        (value) =>
          value.state.props[0]?.sheet.imageStatus === 'ready' &&
          value.state.props[0]?.sheet.attempts[0]?.judgementScore === 8
      )
      const attempt = ready.state.props[0]!.sheet.attempts[0]!
      expect(attempt.revisionId).not.toBeNull()
      expect(
        entities
          .list(projectId, 'prop')[0]!
          .views.find(({ id }) => id === approvedProp.sheet.viewId)?.activeRevisionId
      ).toBe(attempt.revisionId)
      expect(
        session
          .getOpenProjectContext(projectId)
          .db.prepare('SELECT rubric_kind FROM image_judgements WHERE candidate_revision_id = ?')
          .get(attempt.revisionId)
      ).toEqual({ rubric_kind: 'location-master' })

      const buildSheet = vi.fn()
      onboarding.setCharacterSheetService({ buildSheet } as never)
      const frozen = await onboarding.reviewSheet(projectId, ready.id, 'props', proposal.key, {
        verdict: 'approve',
        autoBuildSheet: true
      })
      expect(frozen.state.props[0]!.sheet).toMatchObject({
        imageStatus: 'approved',
        approvedRevisionId: attempt.revisionId
      })
      expect(buildSheet).not.toHaveBeenCalled()
    }
  )

  it('reviews imports after first-generation failure and edits the explicitly selected revision', async () => {
    adapter.llmOutputs = ['Opening question']
    const started = await onboarding.start(projectId, { story: 'A pilot arrives.' })
    const added = onboarding.command(projectId, started.id, {
      type: 'proposal.add',
      kind: 'characters',
      name: 'Pilot',
      description: 'A pilot in a blue coat.'
    })
    const key = added.state.characters[0]!.key
    const approved = onboarding.approveProposal(projectId, started.id, 'characters', key)
    const viewId = approved.state.characters[0]!.sheet.viewId!
    const state = approved.state
    state.characters[0]!.sheet.imageStatus = 'failed'
    session
      .getOpenProjectContext(projectId)
      .db.prepare('UPDATE onboarding_sessions SET state = ? WHERE id = ?')
      .run(JSON.stringify(state), started.id)
    await entities.uploadViewImage(projectId, viewId, redImage)
    const imported = onboarding.get(projectId)!.state.characters[0]!.sheet
    const redRevision = imported.selectedRevisionId!
    expect(imported.imageStatus).toBe('ready')
    expect(imported.attempts.map((item) => item.revisionId)).toContain(redRevision)
    await entities.uploadViewImage(projectId, viewId, blueImage)
    const blueRevision = onboarding.get(projectId)!.state.characters[0]!.sheet.selectedRevisionId!
    expect(blueRevision).not.toBe(redRevision)
    const frozen = await onboarding.reviewSheet(projectId, started.id, 'characters', key, {
      verdict: 'approve',
      revisionId: redRevision
    })
    expect(frozen.state.characters[0]!.sheet.approvedRevisionId).toBe(redRevision)
    const generate = vi
      .spyOn(entityGeneration, 'generateViewImage')
      .mockReturnValue({ id: randomUUID() } as never)
    onboarding.generateSheet(projectId, started.id, 'characters', key, {
      mode: 'edit',
      sourceRevisionId: blueRevision,
      critique: 'Change the coat.'
    })
    expect(generate).toHaveBeenCalledWith(
      projectId,
      expect.objectContaining({ referenceRevisionId: blueRevision })
    )
    generate.mockRestore()
    const judged = await onboarding.judgeImage(
      projectId,
      started.id,
      'characters',
      key,
      redRevision
    )
    expect(
      judged.state.characters[0]!.sheet.attempts.find((item) => item.revisionId === redRevision)
        ?.judgementScore
    ).toBe(8)
    expect(onboarding.get(projectId)!.state.characters[0]!.sheet.approvedRevisionId).toBe(
      redRevision
    )
  })

  it('persists the first coverage job before failure and recovers an orphaned queued view', async () => {
    adapter.llmOutputs = ['Opening question']
    const started = await onboarding.start(projectId, { story: 'A courier enters a room.' })
    const added = onboarding.command(projectId, started.id, {
      type: 'proposal.add',
      kind: 'locations',
      name: 'Room',
      description: 'A concrete room.'
    })
    const key = added.state.locations[0]!.key
    const approved = onboarding.approveProposal(projectId, started.id, 'locations', key)
    await entities.uploadViewImage(projectId, approved.state.locations[0]!.sheet.viewId!, redImage)
    await onboarding.reviewSheet(projectId, started.id, 'locations', key, { verdict: 'approve' })
    const covered = onboarding.addLocationCoverage(projectId, started.id, key, ['Reverse'])
    const viewId = covered.state.locations[0]!.coverageViews[0]!.viewId!
    const jobId = randomUUID()
    const generate = vi.spyOn(entityGeneration, 'generateViewImage').mockImplementation(() => {
      queueMicrotask(() => {
        expect(
          onboarding.get(projectId)!.state.locations[0]!.coverageViews[0]!.attempts[0]!.jobId
        ).toBe(jobId)
        onboarding.handleViewGenerationOutcome({
          projectId,
          viewId,
          jobId,
          outcome: 'failed',
          revisionId: null
        })
      })
      return { id: jobId } as never
    })
    await expect(
      onboarding.generateCoverage(projectId, started.id, key, 'Reverse')
    ).rejects.toThrow(/failed/)
    generate.mockRestore()
    expect(onboarding.get(projectId)!.state.locations[0]!.coverageViews[0]!.imageStatus).toBe(
      'failed'
    )
    const state = onboarding.get(projectId)!.state
    state.locations[0]!.coverageViews[0]!.imageStatus = 'queued'
    state.locations[0]!.coverageViews[0]!.attempts = []
    session
      .getOpenProjectContext(projectId)
      .db.prepare('UPDATE onboarding_sessions SET state = ? WHERE id = ?')
      .run(JSON.stringify(state), started.id)
    expect(onboarding.get(projectId)!.state.locations[0]!.coverageViews[0]!.imageStatus).toBe(
      'failed'
    )
  })

  it.each([
    { name: 'judge pass', outputs: [PASS], expected: 'approved', attempts: 1, loud: false },
    {
      name: 'all attempts fail',
      outputs: [FAIL, FAIL, FAIL],
      expected: 'ready',
      attempts: MAX_JUDGED_ATTEMPTS,
      loud: true
    }
  ])(
    'generates location coverage: $name',
    { timeout: 40_000 },
    async ({ outputs, expected, attempts, loud }) => {
      adapter.llmOutputs = ['Opening question']
      adapter.visionOutputs = outputs
      const started = await onboarding.start(projectId, {
        story: 'A courier enters the relay room.'
      })
      const added = onboarding.command(projectId, started.id, {
        type: 'proposal.add',
        kind: 'locations',
        name: 'Relay Room',
        description: 'A circular relay room of oxidized steel and amber glass.'
      })
      const proposal = added.state.locations[0]!
      const approved = onboarding.approveProposal(projectId, added.id, 'locations', proposal.key)
      const viewId = approved.state.locations[0]!.sheet.viewId!
      await entities.uploadViewImage(projectId, viewId, redImage)
      const frozen = await onboarding.reviewSheet(
        projectId,
        approved.id,
        'locations',
        proposal.key,
        {
          verdict: 'approve'
        }
      )
      const withCoverage = onboarding.addLocationCoverage(projectId, frozen.id, proposal.key, [
        'Wide establishing',
        'Reverse angle'
      ])
      expect(withCoverage.state.locations[0]!.coverageViews).toHaveLength(2)
      expect(entities.list(projectId, 'location')[0]!.views).toHaveLength(3)

      const finished = await onboarding.generateCoverage(
        projectId,
        withCoverage.id,
        proposal.key,
        'Reverse angle'
      )
      const coverage = finished.state.locations[0]!.coverageViews.find(
        ({ label }) => label === 'Reverse angle'
      )!
      expect(coverage.imageStatus).toBe(expected)
      expect(coverage.attempts).toHaveLength(attempts)
      const activeRevisionId = entities
        .list(projectId, 'location')[0]!
        .views.find(({ id }) => id === coverage.viewId)!.activeRevisionId
      const expectedBest = loud
        ? coverage.attempts[0]!.revisionId
        : coverage.attempts.at(-1)!.revisionId
      expect(activeRevisionId).toBe(expectedBest)
      expect(coverage.selectedRevisionId).toBe(expectedBest)
      expect(events.some(({ phase }) => phase === 'coverage-failed-review')).toBe(loud)

      if (loud) {
        // The human override: a never-generated sibling refuses, the landed
        // (judge-failed) view accepts as-is without touching the active image.
        expect(() =>
          onboarding.reviewCoverage(projectId, withCoverage.id, proposal.key, 'Wide establishing', {
            verdict: 'approve'
          })
        ).toThrow(/no image to accept/)
        const accepted = onboarding.reviewCoverage(
          projectId,
          withCoverage.id,
          proposal.key,
          'Reverse angle',
          { verdict: 'approve' }
        )
        const acceptedView = accepted.state.locations[0]!.coverageViews.find(
          ({ label }) => label === 'Reverse angle'
        )!
        expect(acceptedView.imageStatus).toBe('approved')
        expect(
          entities
            .list(projectId, 'location')[0]!
            .views.find(({ id }) => id === acceptedView.viewId)!.activeRevisionId
        ).toBe(expectedBest)
      }
    }
  )
})

async function makeImage(path: string, color: string): Promise<void> {
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:size=64x48`,
    '-frames:v',
    '1',
    '-threads',
    '1',
    path
  ])
}

function seedImageFamily(db: Database): string {
  const familyId = randomUUID()
  db.prepare(
    `INSERT INTO model_families (id, key, display_name, media_type, enabled)
     VALUES (?, ?, 'Onboarding image family', 'image', 1)`
  ).run(familyId, `test-${familyId}`)
  for (const capability of ['text-to-image', 'image-edit'] as const) {
    const suffix = capability === 'text-to-image' ? 't2i' : 'edit'
    const controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string', required: true },
      ...(capability === 'image-edit'
        ? [
            {
              control: 'referenceImages',
              path: 'reference_images',
              schemaType: 'array',
              required: true
            }
          ]
        : [])
    ]
    db.prepare(
      `INSERT INTO model_endpoints
         (endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
          fetched_at, input_mapping, output_mapping, manual_overrides)
       VALUES (?, ?, ?, 'active', '{}', ?, ?, ?, ?, '{}')`
    ).run(
      `${familyId}/${suffix}`,
      familyId,
      capability,
      `${familyId}-${suffix}-fingerprint`,
      new Date(0).toISOString(),
      JSON.stringify({ controls, unmappedRequired: [] }),
      JSON.stringify({ outputs: [{ kind: 'image', path: 'images' }] })
    )
  }
  return familyId
}

async function until<T>(read: () => T, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const value = read()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}

function terminal(queue: GenerationQueue, projectId: string, jobId: string) {
  return until(
    () => queue.get(projectId, jobId),
    ({ state }) => ['succeeded', 'failed', 'cancelled'].includes(state)
  )
}
