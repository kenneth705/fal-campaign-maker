import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { projectMigrations } from '@main/db/project'
import { runMigrations } from '@main/db/migrations'
import {
  createFakeAdapter,
  type FalQueueAdapter,
  type FakeFalQueueAdapter
} from '@main/generation/adapter'
import { GenerationQueue } from '@main/generation/queue'
import { PathAuthorizer } from '@main/ipc/path-authorization'
import { SettingsRepository } from '@main/repositories/settings'
import { CatalogService } from '@main/services/catalog'
import { SecureCredentialService } from '@main/services/credentials'
import { EntityService } from '@main/services/entities'
import { createLogger, type Logger } from '@main/services/logger'
import { MediaService } from '@main/services/media'
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { StoryboardService } from '@main/services/storyboard'
import { ProductionOperationsService } from '@main/services/production-operations'
import { ProjectWorkService } from '@main/services/project-work'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import {
  SCREENWRITING_GUIDANCE_SETTING,
  type LlmBreakdown,
  type StoryboardDraft
} from '@shared/domain/storyboard'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'

class BreakdownAdapter implements FalQueueAdapter {
  readonly submitted: Array<Record<string, unknown>> = []
  private resultIndex = 0

  constructor(
    private readonly outputs: string[],
    private readonly completionTokens = 34
  ) {}

  async uploadFile(): Promise<string> {
    throw new Error('not used')
  }

  async submit(
    _endpointId: string,
    input: Record<string, unknown>
  ): Promise<{ requestId: string }> {
    this.submitted.push(input)
    return { requestId: `request-${this.submitted.length}` }
  }

  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }

  async result(): Promise<unknown> {
    return {
      data: {
        output: this.outputs[this.resultIndex++],
        usage: { prompt_tokens: 12, completion_tokens: this.completionTokens }
      }
    }
  }

  async cancel(): Promise<void> {}

  async download(): Promise<void> {
    throw new Error('not used')
  }
}

async function until<T>(read: () => T, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const value = read()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for storyboard state')
}

const golden: LlmBreakdown = {
  acts: [
    {
      title: 'Arrival',
      summary: 'Mara reaches the harbor.',
      scenes: [
        {
          title: 'Storm dock',
          description: 'Rain lashes the quay.',
          clips: [
            {
              title: 'Mara arrives',
              videoPrompt: 'Mara crosses Old Harbor in driving rain, wide tracking shot.',
              imagePrompt: 'Mara at Old Harbor under hard blue rain light.',
              imageRole: 'first-frame',
              dialogue: "MARA: We're late.",
              monologue: 'MARA: The harbor never forgives.',
              characters: ['mArA', 'Unknown Sailor'],
              locations: ['OLD HARBOR'],
              durationSeconds: 6
            }
          ]
        }
      ]
    }
  ]
}

describe('storyboard backend', () => {
  let root: string
  let globalDb: Database
  let logger: Logger
  let session: ProjectSessionService
  let entities: EntityService
  let media: MediaService
  let settings: SettingsRepository
  let catalog: CatalogService
  let queues: GenerationQueue[]
  let projectId: string
  let projectDb: Database

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-storyboard-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'storyboard-test' })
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
    projectId = projects.create('Storyboard').id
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
    queues = []
  })

  afterEach(async () => {
    for (const queue of queues) queue.dispose()
    await new Promise((resolve) => setTimeout(resolve, 20))
    session.close()
    globalDb.close()
    rmSync(root, { recursive: true, force: true })
  })

  const serviceWith = (adapter: FalQueueAdapter, work?: ProjectWorkService): StoryboardService =>
    new StoryboardService({
      session,
      entities,
      catalog,
      media,
      generation: {} as GenerationQueue,
      work,
      operations: new ProductionOperationsService(session),
      imageJudge: { judgeImage: vi.fn() } as never,
      adapter,
      settings,
      logger,
      emit: () => undefined
    })

  it('recoverProject spares a breakdown that is still running (opening a project must not cancel it)', async () => {
    // openProject calls recoverProject on EVERY open, so a user clicking into a
    // project used to mark its in-flight breakdown 'failed' — and blame a
    // restart that never happened.
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    class SlowAdapter extends BreakdownAdapter {
      override async status(): Promise<{ phase: 'completed' }> {
        await gate
        return { phase: 'completed' }
      }
    }
    const adapter = new SlowAdapter([`\`\`\`json\n${JSON.stringify(golden)}\n\`\`\``])
    const service = serviceWith(adapter)

    const { draftId } = service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
    expect(service.getDraft(projectId)?.status).toBe('generating')

    service.recoverProject(projectId)
    expect(service.getDraft(projectId)?.status).toBe('generating')

    release?.()
    const draft = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )
    expect(draft.id).toBe(draftId)

    // A draft left behind by a real restart is still swept.
    session
      .getOpenProjectContext(projectId)
      .db.prepare(`UPDATE storyboard_drafts SET status = 'generating' WHERE id = ?`)
      .run(draftId)
    service.recoverProject(projectId)
    expect(service.getDraft(projectId)?.status).toBe('failed')
  })

  it('persists fenced output, deterministic keys, case-insensitive entity matches, and unmatched tags', async () => {
    const mara = entities.create(projectId, 'character', 'Mara', 'Courier').entity
    const harbor = entities.create(projectId, 'location', 'Old Harbor', 'Port').entity
    const key = entities.create(projectId, 'prop', 'Brass Key', 'A salt-worn key').entity
    const output = structuredClone(golden)
    output.acts[0]!.scenes[0]!.clips[0]!.props = ['BRASS KEY']
    const adapter = new BreakdownAdapter([`\`\`\`json\n${JSON.stringify(output)}\n\`\`\``])
    const service = serviceWith(adapter)

    service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
    const draft = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )

    expect(draft.acts[0]?.orderKey).toMatch(/^[0-9A-Za-z]+$/)
    expect(draft.acts[0]?.scenes[0]?.clips[0]?.dialogue).toBe("MARA: We're late.")
    expect(draft.acts[0]?.scenes[0]?.clips[0]?.monologue).toBe('MARA: The harbor never forgives.')
    expect(draft.acts[0]?.scenes[0]?.clips[0]?.entityTags).toEqual([
      { name: 'mArA', entityType: 'character', entityId: mara.id },
      { name: 'Unknown Sailor', entityType: 'character', entityId: null },
      { name: 'OLD HARBOR', entityType: 'location', entityId: harbor.id },
      { name: 'BRASS KEY', entityType: 'prop', entityId: key.id }
    ])
    expect(draft.usage).toEqual({ inputTokens: 12, outputTokens: 34 })
  })

  it('retries invalid output once and stores both failed attempts when validation never succeeds', async () => {
    const validAdapter = new BreakdownAdapter(['not json', JSON.stringify(golden)])
    const validService = serviceWith(validAdapter)
    validService.startBreakdown(projectId, 'Retry me.', 'test/model')
    await until(
      () => validService.getDraft(projectId),
      (draft) => draft?.status === 'ready'
    )
    expect(validAdapter.submitted).toHaveLength(2)
    expect(validAdapter.submitted[1]?.['prompt']).toContain(
      'Your previous response failed validation:'
    )

    const failedAdapter = new BreakdownAdapter(['bad one', '{"acts":[]}'])
    const failedService = serviceWith(failedAdapter)
    failedService.startBreakdown(projectId, 'Fail me.', 'test/model')
    const failed = await until(
      () => failedService.getDraft(projectId),
      (draft) => draft?.status === 'failed'
    )
    expect(failed?.error).toContain('acts')
    const raw = projectDb
      .prepare('SELECT llm_raw_output FROM storyboard_drafts WHERE id = ?')
      .get<{ llm_raw_output: string }>(failed?.id)?.llm_raw_output
    expect(raw).toContain('bad one')
    expect(raw).toContain('--- RETRY ATTEMPT ---')
    expect(raw).toContain('{"acts":[]}')
  })

  it('hands the planning session back when a first breakdown fails, with the transcript intact', async () => {
    const adapter = new BreakdownAdapter([
      'I plan two acts. Question: is the sailor Mara?',
      'bad json',
      '{"acts":[]}'
    ])
    const service = serviceWith(adapter)
    const started = await service.startPlanning(projectId, 'A courier arrives.', 'test/model')

    service.startBreakdown(projectId, started.story, started.modelId, {
      planningSessionId: started.id
    })
    expect(service.getPlanning(projectId)).toBeNull() // consumed while generating
    await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'failed'
    )

    const restored = service.getPlanning(projectId)
    expect(restored?.id).toBe(started.id)
    expect(restored?.status).toBe('active')
    expect(restored?.transcript).toEqual(started.transcript)
    // The restored session works end-to-end: a new breakdown can consume it again.
    expect(() =>
      service.startBreakdown(projectId, started.story, started.modelId, {
        planningSessionId: started.id
      })
    ).not.toThrow()
  })

  it('keeps the planning session consumed when a revision fails (the board still exists)', async () => {
    const adapter = new BreakdownAdapter([
      'Plan reply.',
      JSON.stringify(golden),
      'bad json',
      '{"acts":[]}'
    ])
    const service = serviceWith(adapter)
    const started = await service.startPlanning(projectId, 'A courier arrives.', 'test/model')
    service.startBreakdown(projectId, started.story, started.modelId, {
      planningSessionId: started.id
    })
    const ready = await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'ready'
    )
    service.revise(projectId, ready!.id, 'Rename act 1.')
    await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'failed'
    )
    expect(service.getPlanning(projectId)).toBeNull()
  })

  it('keeps its predecessor active through a failed revision, and decline returns it', async () => {
    const adapter = new BreakdownAdapter([JSON.stringify(golden), 'bad json', '{"acts":[]}'])
    const service = serviceWith(adapter)
    service.startBreakdown(projectId, 'Original story', 'test/model')
    const original = (await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'ready'
    ))!
    service.apply(projectId, original.id)
    const revised = service.revise(projectId, original.id, 'Try another version')
    expect(
      projectDb
        .prepare('SELECT status FROM storyboard_drafts WHERE id = ?')
        .get<{ status: string }>(original.id)?.status
    ).toBe('applied')
    expect(() => service.revise(projectId, original.id, 'Concurrent revision')).toThrow(
      'already running'
    )
    await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'failed'
    )
    expect(
      projectDb
        .prepare('SELECT status FROM storyboard_drafts WHERE id = ?')
        .get<{ status: string }>(original.id)?.status
    ).toBe('applied')
    service.discard(projectId, revised.draftId)
    expect(service.getDraft(projectId)?.id).toBe(original.id)
    const operations = new ProductionOperationsService(session).list(projectId)
    const failed = operations.find((operation) => operation.targetId === revised.draftId)!
    expect(failed.status).toBe('failed')
    expect(failed.input).toMatchObject({ modelId: 'test/model', story: 'Original story' })
    expect(failed.result.rawOutputs).toEqual(['bad json', '{"acts":[]}'])
  })

  it('drains detached breakdowns and preserves raw output before a later retry fails', async () => {
    const work = new ProjectWorkService()
    const base = new BreakdownAdapter(['bad json'])
    let rejectRetry!: (reason: Error) => void
    const retryPending = new Promise<{ requestId: string }>((_resolve, reject) => {
      rejectRetry = reject
    })
    let submissions = 0
    const adapter: FalQueueAdapter = {
      uploadFile: base.uploadFile.bind(base),
      status: base.status.bind(base),
      result: base.result.bind(base),
      cancel: base.cancel.bind(base),
      download: base.download.bind(base),
      submit: (endpoint, input) =>
        ++submissions === 1 ? base.submit(endpoint, input) : retryPending
    }
    const service = serviceWith(adapter, work)
    const { draftId } = service.startBreakdown(projectId, 'Raw evidence', 'test/model')
    await until(
      () => submissions,
      (value) => value === 2
    )
    expect(
      projectDb
        .prepare('SELECT llm_raw_output FROM storyboard_drafts WHERE id = ?')
        .get<{ llm_raw_output: string }>(draftId)?.llm_raw_output
    ).toBe('bad json')
    let drained = false
    const draining = work.suspendAndDrain(projectId).then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(drained).toBe(false)
    rejectRetry(new Error('Network unavailable'))
    await draining
    expect(service.getDraft(projectId)?.status).toBe('failed')
    expect(new ProductionOperationsService(session).list(projectId)[0]?.result.rawOutputs).toEqual([
      'bad json'
    ])
  })

  it('fails fast without a retry when the output was truncated at the completion cap', async () => {
    // Truncated JSON + completion_tokens at the cap ⇒ a retry would truncate
    // identically, so exactly ONE submit and an actionable error.
    const truncated = JSON.stringify(golden).slice(0, 200)
    const adapter = new BreakdownAdapter([truncated, truncated], 64_000)
    const service = serviceWith(adapter)
    service.startBreakdown(projectId, 'A story too big for one pass.', 'test/model')
    const failed = await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'failed'
    )
    expect(failed?.error).toContain('too large for one pass')
    expect(failed?.error).toContain('Split the story')
    expect(adapter.submitted).toHaveLength(1)
  })

  it('runs a planning conversation and binds its transcript to the breakdown prompt', async () => {
    // Seed a video family with a shipped default guide: planning must receive
    // it (with the planning framing) so it can confirm the model and write an
    // example prompt.
    const videoFamilyId = randomUUID()
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, 'seedance-2-0', 'Seedance 2.0', 'video', 1)`
      )
      .run(videoFamilyId)
    const adapter = new BreakdownAdapter([
      'I plan two acts. Question: is the sailor Mara?',
      'Understood — the sailor is Mara. Ready to break it down.',
      JSON.stringify(golden)
    ])
    const service = serviceWith(adapter)

    const started = await service.startPlanning(projectId, 'A courier arrives.', 'test/model', {
      videoFamilyId
    })
    expect(started.status).toBe('active')
    expect(started.videoFamilyId).toBe(videoFamilyId)
    expect(started.transcript).toHaveLength(1)
    expect(started.transcript[0]).toMatchObject({ role: 'assistant' })
    const planningPrompt = adapter.submitted[0]?.['prompt'] as string
    expect(planningPrompt).toContain('## Video model prompting guide (Seedance 2.0)')
    expect(planningPrompt).toContain("The project's clips will render on Seedance 2.0")
    expect(adapter.submitted[0]?.['system_prompt'] as string).toContain(
      'Confirm the production target'
    )

    const replied = await service.sendPlanningMessage(
      projectId,
      started.id,
      'Yes, the sailor is Mara.'
    )
    expect(replied.transcript.map(({ role }) => role)).toEqual(['assistant', 'user', 'assistant'])

    service.startBreakdown(projectId, started.story, started.modelId, {
      planningSessionId: started.id
    })
    const draft = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready'
    )
    expect(draft?.planningSessionId).toBe(started.id)
    expect(service.getPlanning(projectId)).toBeNull() // consumed
    const breakdownPrompt = adapter.submitted[2]?.['prompt'] as string
    expect(breakdownPrompt).toContain('## Planning conversation')
    expect(breakdownPrompt).toContain('Yes, the sailor is Mara.')

    // A consumed session cannot be reused.
    expect(() =>
      service.startBreakdown(projectId, started.story, started.modelId, {
        planningSessionId: started.id
      })
    ).toThrowError(AppError)
  })

  it('revises a ready draft: prompt carries current tree + feedback, unchanged clips keep images', async () => {
    const revised: LlmBreakdown = JSON.parse(JSON.stringify(golden))
    revised.acts[0]!.scenes[0]!.clips.push({
      title: 'New chase',
      videoPrompt: 'A chase through the fish market.',
      imagePrompt: 'Fish market chase still.',
      imageRole: 'reference',
      characters: [],
      locations: []
    })
    const adapter = new BreakdownAdapter([JSON.stringify(golden), JSON.stringify(revised)])
    const service = serviceWith(adapter)

    service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
    const first = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready'
    )

    // Give the existing clip a "generated" image via a minimal real revision row.
    const assetId = randomUUID()
    const revisionId = randomUUID()
    const now = new Date().toISOString()
    projectDb
      .prepare(
        `INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at)
         VALUES (?, ?, 'image', 'sb', 'generated', ?, ?)`
      )
      .run(assetId, projectId, now, now)
    projectDb
      .prepare(
        `INSERT INTO asset_revisions (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
         VALUES (?, ?, 1, 'media/sb.png', 'image/png', 'x', 1, ?)`
      )
      .run(revisionId, assetId, now)
    projectDb
      .prepare(
        `UPDATE storyboard_clips SET image_status = 'ready', image_asset_revision_id = ? WHERE id = ?`
      )
      .run(revisionId, first!.acts[0]!.scenes[0]!.clips[0]!.id)

    service.revise(projectId, first!.id, 'Add a chase clip in the storm dock scene.')
    const second = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready' && value.id !== first!.id
    )

    const revisePrompt = adapter.submitted[1]?.['prompt'] as string
    expect(revisePrompt).toContain('## Current breakdown')
    expect(revisePrompt).toContain('## Requested changes')
    expect(revisePrompt).toContain('Add a chase clip in the storm dock scene.')

    expect(second?.revisionFeedback).toBe('Add a chase clip in the storm dock scene.')
    const clips = second!.acts[0]!.scenes[0]!.clips
    expect(clips).toHaveLength(2)
    // Unchanged clip carried its image (script fields do not break the
    // title+imagePrompt carry-over key) and kept both; the new clip has neither.
    expect(clips[0]).toMatchObject({
      imageStatus: 'ready',
      imageAssetRevisionId: revisionId,
      dialogue: "MARA: We're late.",
      monologue: 'MARA: The harbor never forgives.'
    })
    expect(clips[1]).toMatchObject({
      imageStatus: 'none',
      imageAssetRevisionId: null,
      dialogue: null,
      monologue: null
    })
    // The revision prompt's current-tree JSON carries dialogue for reproduce-exactly.
    expect(revisePrompt).toContain('"dialogue":"MARA: We\'re late."')
    expect(revisePrompt).toContain('"monologue":"MARA: The harbor never forgives."')
    // The old draft is archived, not deleted.
    expect(
      projectDb
        .prepare('SELECT status FROM storyboard_drafts WHERE id = ?')
        .get<{ status: string }>(first!.id)?.status
    ).toBe('archived')
  })

  it('revises one act and preserves other acts, media, mentions and applied identities', async () => {
    const initial: LlmBreakdown = JSON.parse(JSON.stringify(golden))
    const other = JSON.parse(JSON.stringify(golden.acts[0])) as LlmBreakdown['acts'][number]
    other.title = 'Untouched act'
    other.scenes[0]!.title = 'Untouched scene'
    other.scenes[0]!.clips[0]!.videoPrompt = 'Untouched prose'
    initial.acts.push(other)
    const replacement: LlmBreakdown = JSON.parse(JSON.stringify(golden))
    replacement.acts[0]!.scenes[0]!.clips[0]!.videoPrompt = 'Changed target act'
    const adapter = new BreakdownAdapter([JSON.stringify(initial), JSON.stringify(replacement)])
    const service = serviceWith(adapter)
    service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
    const first = (await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'ready'
    ))!
    const untouched = first.acts[1]!.scenes[0]!.clips[0]!
    const assetId = randomUUID(),
      revisionId = randomUUID(),
      now = new Date().toISOString()
    projectDb
      .prepare(
        "INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at) VALUES (?, ?, 'image', 'unchanged', 'generated', ?, ?)"
      )
      .run(assetId, projectId, now, now)
    projectDb
      .prepare(
        "INSERT INTO asset_revisions (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at) VALUES (?, ?, 1, 'media/unchanged.png', 'image/png', 'x', 1, ?)"
      )
      .run(revisionId, assetId, now)
    projectDb
      .prepare(
        "UPDATE storyboard_clips SET image_status = 'ready', image_asset_revision_id = ?, confirmed_image_revision_id = NULL, edited = 1 WHERE id = ?"
      )
      .run(revisionId, untouched.id)
    service.apply(projectId, first.id)
    const before = service.getDraft(projectId)!
    const originalOther = before.acts[1]!
    const originalSceneId = originalOther.scenes[0]!.id
    const cardId = randomUUID(),
      setupId = randomUUID()
    const floorPlan = JSON.stringify({
      version: 1,
      items: [
        {
          id: randomUUID(),
          kind: 'camera',
          label: 'Master',
          x: 0.2,
          y: 0.3,
          x2: 0.2,
          y2: 0.3,
          angle: 90
        }
      ]
    })
    projectDb
      .prepare(
        `INSERT INTO scene_cards (id,scene_id,status,floor_plan,floor_plan_json,line_of_action,fixed_notes,state_axis_label,model_id,created_at,updated_at)
      VALUES (?,?,'generating','A room',?,'East-west','Keep lamp','Time','test/model',?,?)`
      )
      .run(cardId, originalSceneId, floorPlan, now, now)
    expect(() =>
      service.revise(projectId, first.id, 'Change the motion', before.acts[0]!.id)
    ).toThrow(/coverage work running/)
    expect(adapter.submitted).toHaveLength(1)
    projectDb.prepare("UPDATE scene_cards SET status = 'approved' WHERE id = ?").run(cardId)
    projectDb
      .prepare(
        `INSERT INTO scene_setups (id,card_id,code,name,kind,framing,eyeline,still_prompt,still_status,still_asset_revision_id,approved_revision_id,order_key,created_at,updated_at)
      VALUES (?,?,'S1','Master','master','Wide','East','The room','approved',?,?,'a',?,?)`
      )
      .run(setupId, cardId, revisionId, revisionId, now, now)
    projectDb
      .prepare(
        `INSERT INTO scene_setup_attempts (id,setup_id,asset_revision_id,note,created_at) VALUES (?,?,?,'Kept',?)`
      )
      .run(randomUUID(), setupId, revisionId, now)
    projectDb
      .prepare(
        `INSERT INTO scene_ledger_rows (id,card_id,clip_id,setup_id,state_axis,delta_prompt,original_video_prompt,original_clip_json,stamped_clip_json,created_at,updated_at)
      VALUES (?,?,?,?,'Night','Turns left','Original','{"video_prompt":"Original"}','{"video_prompt":"Stamped"}',?,?)`
      )
      .run(randomUUID(), cardId, untouched.id, setupId, now, now)
    service.revise(projectId, first.id, 'Change the motion', before.acts[0]!.id)
    // The existing act's image state changes while the model is in flight.
    const pendingJobId = randomUUID()
    projectDb
      .prepare(
        "UPDATE storyboard_clips SET image_status = 'generating', image_job_id = ? WHERE id = ?"
      )
      .run(pendingJobId, untouched.id)
    const revised = (await until(
      () => service.getDraft(projectId),
      (draft) => draft?.status === 'ready' && draft.id !== first.id
    ))!
    expect(adapter.submitted[1]?.prompt).not.toContain('Untouched act')
    expect(revised.acts).toHaveLength(2)
    expect(revised.acts[0]!.scenes[0]!.clips[0]!.videoPrompt).toBe('Changed target act')
    const untouchedAfter = revised.acts[1]!.scenes[0]!.clips[0]!
    expect(untouchedAfter).toMatchObject({
      title: untouched.title,
      videoPrompt: 'Untouched prose',
      imageStatus: 'generating',
      imageJobId: pendingJobId,
      imageAssetRevisionId: revisionId,
      confirmedImageRevisionId: null,
      edited: true,
      dialogue: untouched.dialogue,
      monologue: untouched.monologue,
      videoPromptDocument: originalOther.scenes[0]!.clips[0]!.videoPromptDocument,
      imagePromptDocument: untouched.imagePromptDocument
    })
    const copiedCard = service.getSceneCard(projectId, revised.acts[1]!.scenes[0]!.id)!
    expect(copiedCard.id).not.toBe(cardId)
    expect(copiedCard).toMatchObject({
      status: 'approved',
      floorPlan: 'A room',
      fixedNotes: 'Keep lamp'
    })
    const copiedFloorPlan = projectDb
      .prepare('SELECT floor_plan_json FROM scene_cards WHERE id = ?')
      .get<{ floor_plan_json: string }>(copiedCard.id)
    expect(copiedFloorPlan?.floor_plan_json).toBe(floorPlan)
    const copiedSetup = projectDb
      .prepare('SELECT id,approved_revision_id FROM scene_setups WHERE card_id = ?')
      .get<{ id: string; approved_revision_id: string }>(copiedCard.id)!
    expect(copiedSetup.id).not.toBe(setupId)
    expect(copiedSetup.approved_revision_id).toBe(revisionId)
    expect(
      projectDb
        .prepare('SELECT COUNT(*) n FROM scene_setup_attempts WHERE setup_id = ?')
        .get<{ n: number }>(copiedSetup.id)?.n
    ).toBe(1)
    expect(
      projectDb
        .prepare(
          'SELECT clip_id, setup_id, original_clip_json, stamped_clip_json FROM scene_ledger_rows WHERE card_id = ?'
        )
        .get(copiedCard.id)
    ).toEqual({
      clip_id: untouchedAfter.id,
      setup_id: copiedSetup.id,
      original_clip_json: '{"video_prompt":"Original"}',
      stamped_clip_json: '{"video_prompt":"Stamped"}'
    })
    expect(service.getSceneCard(projectId, originalSceneId)?.id).toBe(cardId)
    projectDb
      .prepare('UPDATE assets SET active_revision_id = ? WHERE id = ?')
      .run(revisionId, assetId)
    service.onGenerationEvent({
      projectId,
      job: {
        id: pendingJobId,
        ownerType: 'storyboard-clip',
        ownerId: untouched.id,
        state: 'succeeded',
        resultAssetId: assetId
      }
    } as never)
    expect(service.getDraft(projectId)!.acts[1]!.scenes[0]!.clips[0]).toMatchObject({
      imageStatus: 'ready',
      imageAssetRevisionId: revisionId
    })
    service.apply(projectId, revised.id)
    const after = service.getDraft(projectId)!.acts[1]!
    expect(session.getSnapshot(projectId).acts.map((act) => act.name)).toEqual(
      initial.acts.map((act) => act.title)
    )
    expect(after.appliedActId).toBe(originalOther.appliedActId)
    expect(after.scenes[0]!.appliedSceneId).toBe(originalOther.scenes[0]!.appliedSceneId)
    expect(after.scenes[0]!.clips[0]!.appliedSlotId).toBe(
      originalOther.scenes[0]!.clips[0]!.appliedSlotId
    )
  })

  describe('expandBreakdownTowardTarget', () => {
    it('starts a numeric revision when the planned runtime is under budget', async () => {
      const adapter = new BreakdownAdapter([JSON.stringify(golden), JSON.stringify(golden)])
      const service = serviceWith(adapter)
      service.startBreakdown(projectId, 'A courier arrives.', 'test/model', {
        targetFilmDurationSeconds: 120
      })
      const first = await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )
      expect(first.targetFilmDurationSeconds).toBe(120)

      const expanded = service.expandBreakdownTowardTarget(projectId)
      const row = projectDb
        .prepare(
          `SELECT status, revision_feedback, target_film_duration_seconds
           FROM storyboard_drafts WHERE id = ?`
        )
        .get<{
          status: string
          revision_feedback: string
          target_film_duration_seconds: number
        }>(expanded.draftId)!

      expect(row.status).toBe('generating')
      expect(row.target_film_duration_seconds).toBe(120)
      expect(row.revision_feedback).toContain('Arrival: 1 clip, 0m6s')
      expect(row.revision_feedback).toContain('Total 0m6s of a 2m0s target')
      expect(row.revision_feedback).toContain('add ~114s')
    })

    it('saves each expanded act and resumes after interruption without regenerating completed acts', async () => {
      const initial: LlmBreakdown = JSON.parse(JSON.stringify(golden))
      const second = JSON.parse(JSON.stringify(golden.acts[0])) as LlmBreakdown['acts'][number]
      second.title = 'Act two'
      second.scenes[0]!.title = 'Second scene'
      initial.acts.push(second)
      const firstExpanded: LlmBreakdown = JSON.parse(JSON.stringify(golden))
      firstExpanded.acts[0]!.scenes[0]!.clips[0]!.durationSeconds = 30
      const secondExpanded: LlmBreakdown = { acts: [JSON.parse(JSON.stringify(second))] }
      secondExpanded.acts[0]!.scenes[0]!.clips[0]!.durationSeconds = 30
      const adapter = new BreakdownAdapter([
        JSON.stringify(initial),
        JSON.stringify(firstExpanded),
        'invalid second act',
        '{"acts":[]}'
      ])
      const service = serviceWith(adapter)
      service.startBreakdown(projectId, 'Two acts', 'test/model', {
        targetFilmDurationSeconds: 60
      })
      const original = (await until(
        () => service.getDraft(projectId),
        (draft) => draft?.status === 'ready'
      ))!
      const expansion = service.expandBreakdownTowardTarget(projectId)
      await until(
        () => service.getDraft(projectId),
        (draft) => draft?.status === 'failed'
      )
      const operations = new ProductionOperationsService(session)
      const partial = operations
        .list(projectId)
        .find((operation) => operation.targetId === expansion.draftId)!
      expect(partial.result.completedActIndexes).toEqual([0])
      expect(partial.jobIds).toHaveLength(3)
      // Model a process ending before its final failure update reached disk.
      projectDb
        .prepare("UPDATE storyboard_drafts SET status = 'generating' WHERE id = ?")
        .run(expansion.draftId)
      operations.update(projectId, partial.id, { status: 'running' })
      operations.recover(projectId)
      const resumeAdapter = new BreakdownAdapter([JSON.stringify(secondExpanded)])
      const restarted = serviceWith(resumeAdapter)
      restarted.recoverProject(projectId)
      expect(
        projectDb
          .prepare('SELECT status FROM storyboard_drafts WHERE id = ?')
          .get<{ status: string }>(original.id)?.status
      ).toBe('ready')
      restarted.expandBreakdownTowardTarget(projectId)
      const finished = (await until(
        () => restarted.getDraft(projectId),
        (draft) => draft?.status === 'ready' && draft.id !== original.id
      ))!
      expect(resumeAdapter.submitted).toHaveLength(1)
      expect(finished.acts.map((act) => act.scenes[0]!.clips[0]!.durationSeconds)).toEqual([30, 30])
      expect(finished.acts.map((act) => act.title)).toEqual(initial.acts.map((act) => act.title))
    })

    it('refuses when the active draft has no runtime target', async () => {
      const service = serviceWith(new BreakdownAdapter([JSON.stringify(golden)]))
      service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
      await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )

      let thrown: unknown
      try {
        service.expandBreakdownTowardTarget(projectId)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(AppError)
      expect(thrown).toMatchObject({ code: 'INVALID_INPUT' })
    })

    it('adopts a targetless draft when the caller supplies an override', async () => {
      const adapter = new BreakdownAdapter([JSON.stringify(golden), JSON.stringify(golden)])
      const service = serviceWith(adapter)
      // Old-style draft: no target column value (predates migration 0032).
      service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
      const first = await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )
      expect(first.targetFilmDurationSeconds).toBeNull()

      const expanded = service.expandBreakdownTowardTarget(projectId, 120)
      const source = projectDb
        .prepare(`SELECT target_film_duration_seconds FROM storyboard_drafts WHERE id = ?`)
        .get<{ target_film_duration_seconds: number | null }>(first.id)!
      expect(source.target_film_duration_seconds).toBe(120)

      const row = projectDb
        .prepare(
          `SELECT status, revision_feedback, target_film_duration_seconds
           FROM storyboard_drafts WHERE id = ?`
        )
        .get<{
          status: string
          revision_feedback: string
          target_film_duration_seconds: number
        }>(expanded.draftId)!
      expect(row.status).toBe('generating')
      expect(row.target_film_duration_seconds).toBe(120)
      expect(row.revision_feedback).toContain('Total 0m6s of a 2m0s target')
      expect(row.revision_feedback).toContain('add ~114s')
    })

    it('refuses an override that the plan already satisfies within ten percent', async () => {
      const withinBudget: LlmBreakdown = JSON.parse(JSON.stringify(golden))
      withinBudget.acts[0]!.scenes[0]!.clips[0]!.durationSeconds = 9
      const service = serviceWith(new BreakdownAdapter([JSON.stringify(withinBudget)]))
      service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
      const first = await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )

      let thrown: unknown
      try {
        service.expandBreakdownTowardTarget(projectId, 10)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(AppError)
      expect(thrown).toMatchObject({ code: 'INVALID_INPUT' })
      // The override is applied BEFORE the within-10% check, so it persists.
      const source = projectDb
        .prepare(`SELECT target_film_duration_seconds FROM storyboard_drafts WHERE id = ?`)
        .get<{ target_film_duration_seconds: number | null }>(first.id)!
      expect(source.target_film_duration_seconds).toBe(10)
    })

    it('refuses when the active draft is already within ten percent of target', async () => {
      const withinBudget: LlmBreakdown = JSON.parse(JSON.stringify(golden))
      withinBudget.acts[0]!.scenes[0]!.clips[0]!.durationSeconds = 9
      const service = serviceWith(new BreakdownAdapter([JSON.stringify(withinBudget)]))
      service.startBreakdown(projectId, 'A courier arrives.', 'test/model', {
        targetFilmDurationSeconds: 10
      })
      await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )

      let thrown: unknown
      try {
        service.expandBreakdownTowardTarget(projectId)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(AppError)
      expect(thrown).toMatchObject({ code: 'INVALID_INPUT' })
    })
  })

  it('reconciles an accepted revision onto the live board: kept clips keep their slots, removed slots die, decline restores', async () => {
    // Predecessor: one act, one scene, three clips. Revision: clip 1 unchanged
    // (carry-over key match), clip 2 keeps its title but rewrites both prompts
    // (unique-title match), clip 3 removed, clip 4 new.
    const three: LlmBreakdown = JSON.parse(JSON.stringify(golden))
    three.acts[0]!.scenes[0]!.clips.push(
      {
        title: 'Rewritten later',
        videoPrompt: 'Original video prompt.',
        imagePrompt: 'Original image prompt.',
        imageRole: 'reference',
        characters: [],
        locations: []
      },
      {
        title: 'Dropped in revision',
        videoPrompt: 'Doomed.',
        imagePrompt: 'Doomed still.',
        imageRole: 'reference',
        characters: [],
        locations: []
      }
    )
    const revised: LlmBreakdown = JSON.parse(JSON.stringify(golden))
    revised.acts[0]!.title = 'Arrival, revised'
    revised.acts[0]!.scenes[0]!.clips.push(
      {
        title: 'Rewritten later',
        videoPrompt: 'A completely new video prompt.',
        imagePrompt: 'A completely new image prompt.',
        imageRole: 'reference',
        characters: [],
        locations: []
      },
      {
        title: 'Brand new clip',
        videoPrompt: 'Fresh.',
        imagePrompt: 'Fresh still.',
        imageRole: 'reference',
        characters: [],
        locations: []
      }
    )
    const adapter = new BreakdownAdapter([
      JSON.stringify(three),
      JSON.stringify(revised),
      JSON.stringify(revised)
    ])
    const service = serviceWith(adapter)

    service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
    const first = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready'
    )
    service.apply(projectId, first!.id)
    const applied = service.getDraft(projectId)!
    const clipsBySlotTitle = new Map(
      applied.acts[0]!.scenes[0]!.clips.map((c) => [c.title, c.appliedSlotId])
    )
    const keptSlotId = clipsBySlotTitle.get('Mara arrives')!
    const rewrittenSlotId = clipsBySlotTitle.get('Rewritten later')!
    const droppedSlotId = clipsBySlotTitle.get('Dropped in revision')!
    const oldActId = session.getSnapshot(projectId).acts[0]!.id

    // Revise runs directly on the APPLIED board (always-live).
    service.revise(projectId, applied.id, 'Rework it.')
    const revision = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready' && value.id !== applied.id
    )
    expect(revision!.revisedFromDraftId).toBe(applied.id)

    // DECLINE first: the predecessor comes back applied, project untouched.
    service.discard(projectId, revision!.id)
    const restored = service.getDraft(projectId)
    expect(restored?.id).toBe(applied.id)
    expect(restored?.status).toBe('applied')
    expect(session.getSnapshot(projectId).clipSlots).toHaveLength(3)

    // Revise again and ACCEPT this time.
    service.revise(projectId, applied.id, 'Rework it, really.')
    const second = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready' && value.id !== applied.id
    )
    const result = service.apply(projectId, second!.id)
    // Reconciling accepts are not undoable — nothing for the renderer to record.
    expect(result.forward).toHaveLength(0)
    expect(result.inverse).toHaveLength(0)

    const snapshot = session.getSnapshot(projectId)
    // The predecessor's act is gone; exactly the new one remains.
    expect(snapshot.acts.map((a) => a.id)).not.toContain(oldActId)
    expect(snapshot.acts).toHaveLength(1)
    expect(snapshot.acts[0]!.name).toBe('Arrival, revised')
    // Kept + rewritten clips kept their SLOTS; the dropped slot is gone; the
    // new clip got a fresh one.
    const slotIds = new Set(snapshot.clipSlots.map((s) => s.id))
    expect(slotIds.has(keptSlotId)).toBe(true)
    expect(slotIds.has(rewrittenSlotId)).toBe(true)
    expect(slotIds.has(droppedSlotId)).toBe(false)
    expect(snapshot.clipSlots).toHaveLength(3)
    // The rewritten clip's slot carries the NEW prompt.
    const rewrittenSlot = snapshot.clipSlots.find((s) => s.id === rewrittenSlotId)!
    expect(JSON.stringify(rewrittenSlot.promptDocument)).toContain('A completely new video prompt.')
    // Draft rows point at the slots the project actually has.
    const acceptedDraft = service.getDraft(projectId)!
    expect(acceptedDraft.status).toBe('applied')
    for (const clip of acceptedDraft.acts[0]!.scenes[0]!.clips) {
      expect(clip.appliedSlotId && slotIds.has(clip.appliedSlotId)).toBe(true)
    }
  })

  it('restores an accidentally archived board — "start new" is undoable', async () => {
    const service = serviceWith(
      new BreakdownAdapter([JSON.stringify(golden), JSON.stringify(golden)])
    )
    service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
    const ready = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready'
    )
    service.apply(projectId, ready!.id)
    const applied = service.getDraft(projectId)!
    const slotCount = session.getSnapshot(projectId).clipSlots.length

    // "Start new storyboard" archives the applied board — never deletes.
    service.discard(projectId, applied.id)
    expect(service.getDraft(projectId)).toBeNull()
    // The live project hierarchy is untouched by the archive.
    expect(session.getSnapshot(projectId).clipSlots).toHaveLength(slotCount)
    const archived = service.listArchived(projectId)
    const entry = archived.find(({ id }) => id === applied.id)
    expect(entry).toBeDefined()
    expect(entry!.appliedAt).not.toBeNull()
    expect(entry!.clipCount).toBeGreaterThan(0)

    // Restore refuses while another draft is active…
    service.startBreakdown(projectId, 'Another story entirely.', 'test/model')
    await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready'
    )
    expect(() => service.restore(projectId, applied.id)).toThrow('Another storyboard is active')
    // …and brings the board back APPLIED once that draft is archived too.
    service.discard(projectId, service.getDraft(projectId)!.id)
    const restored = service.restore(projectId, applied.id)
    expect(restored.id).toBe(applied.id)
    expect(restored.status).toBe('applied')
    expect(service.getDraft(projectId)?.id).toBe(applied.id)
    // Only archived drafts restore.
    expect(() => service.restore(projectId, applied.id)).toThrow('Only archived storyboards')
  })

  it('injects model prompting guides + screenwriting guidance, and revise reuses both families', async () => {
    // Project-default video family: key with a SHIPPED default guide. Explicit
    // picks: custom guides — the explicit video pick must WIN over the default.
    const defaultVideoFamilyId = randomUUID()
    const videoFamilyId = randomUUID()
    const imageFamilyId = randomUUID()
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, 'seedance-2-0', 'Seedance 2.0', 'video', 1)`
      )
      .run(defaultVideoFamilyId)
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, 'test-video', 'Test Video', 'video', 1)`
      )
      .run(videoFamilyId)
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, 'test-image', 'Test Image', 'image', 1)`
      )
      .run(imageFamilyId)
    catalog.setFamilyPromptGuide(videoFamilyId, 'Custom video guide: one continuous move.')
    catalog.setFamilyPromptGuide(imageFamilyId, 'Custom image guide: quote exact signage text.')
    settings.set(SCREENWRITING_GUIDANCE_SETTING, 'Enter late, leave early.')
    session.execute(projectId, {
      type: 'layer.setDefaults',
      ownerType: 'project',
      ownerId: projectId,
      defaults: { videoModelFamilyId: defaultVideoFamilyId }
    })

    const adapter = new BreakdownAdapter([JSON.stringify(golden), JSON.stringify(golden)])
    const service = serviceWith(adapter)
    service.startBreakdown(projectId, 'A courier arrives.', 'test/model', {
      imageFamilyId,
      videoFamilyId
    })
    const first = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )

    const prompt = adapter.submitted[0]?.['prompt'] as string
    expect(prompt).toContain('## Screenwriting guidance')
    expect(prompt).toContain('Enter late, leave early.')
    // The explicit pick wins over the project default.
    expect(prompt).toContain('## Video model prompting guide (Test Video)')
    expect(prompt).toContain('Custom video guide: one continuous move.')
    expect(prompt).not.toContain('## Video model prompting guide (Seedance 2.0)')
    expect(prompt).toContain('## Image model prompting guide (Test Image)')
    expect(prompt).toContain('Custom image guide: quote exact signage text.')
    expect(adapter.submitted[0]?.['system_prompt'] as string).toContain(
      'never reproduce guide text verbatim'
    )

    // Revise: the stored image/video family ids keep the guides identical.
    service.revise(projectId, first!.id, 'Rename act 1.')
    await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready' && value.id !== first!.id
    )
    const revisePrompt = adapter.submitted[1]?.['prompt'] as string
    expect(revisePrompt).toContain('## Image model prompting guide (Test Image)')
    expect(revisePrompt).toContain('## Video model prompting guide (Test Video)')
  })

  it('apply writes the confirmed video family as act-level defaults (tri-state override)', async () => {
    const videoFamilyId = randomUUID()
    const service = serviceWith(
      new BreakdownAdapter([JSON.stringify(golden), JSON.stringify(golden)])
    )
    service.startBreakdown(projectId, 'Apply with video family.', 'test/model', { videoFamilyId })
    const draft = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )
    const { snapshot } = service.apply(projectId, draft.id)
    expect(snapshot.acts[0]?.defaultSettings.videoModelFamilyId).toBe(videoFamilyId)

    // Explicit null forces "project default": no act-level video family, and
    // the override persists back onto the draft row.
    service.startBreakdown(projectId, 'Apply forcing project default.', 'test/model', {
      videoFamilyId
    })
    const second = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready' && value.id !== draft.id
    )
    const forced = service.apply(projectId, second.id, null)
    const createdAct = forced.snapshot.acts.find((a) => a.id === forced.createdActIds[0])
    expect(createdAct?.defaultSettings.videoModelFamilyId ?? null).toBeNull()
    expect(
      projectDb
        .prepare('SELECT video_family_id FROM storyboard_drafts WHERE id = ?')
        .get<{ video_family_id: string | null }>(second.id)?.video_family_id
    ).toBeNull()
  })

  it('executes batches atomically and never runs within after a command failure', () => {
    let withinRan = false
    expect(() =>
      session.executeBatch(
        projectId,
        [
          { type: 'act.create', actId: randomUUID(), name: 'Rolled back' },
          { type: 'scene.create', sceneId: randomUUID(), actId: randomUUID(), name: 'Invalid' }
        ],
        () => {
          withinRan = true
        }
      )
    ).toThrow(AppError)
    expect(session.getSnapshot(projectId).acts).toEqual([])
    expect(withinRan).toBe(false)
  })

  it('stores prompt documents: @mentions derive @Name text, survive apply, and skip duplicate tag mentions', async () => {
    const mara = entities.create(projectId, 'character', 'Mara', 'Courier').entity
    const adapter = new BreakdownAdapter([JSON.stringify(golden)])
    const service = serviceWith(adapter)
    service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
    const draft = await until(
      () => service.getDraft(projectId),
      (value) => value?.status === 'ready'
    )
    const clip = draft!.acts[0]!.scenes[0]!.clips[0]!
    // Plain LLM prompt reads back as a single-text-node document.
    expect(clip.videoPromptDocument.nodes).toEqual([{ type: 'text', text: clip.videoPrompt }])

    const updated = service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId: clip.id,
      patch: {
        videoPromptDocument: {
          version: 1,
          nodes: [
            { type: 'text', text: 'Close on ' },
            { type: 'mention', entityType: 'character', entityId: mara.id },
            { type: 'text', text: ' at the rail.' }
          ]
        }
      }
    })
    const editedClip = updated.acts[0]!.scenes[0]!.clips[0]!
    expect(editedClip.videoPrompt).toBe('Close on @Mara at the rail.')
    expect(editedClip.videoPromptDocument.nodes[1]).toMatchObject({
      type: 'mention',
      entityId: mara.id
    })

    // Tag Mara too — apply must not duplicate the mention.
    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId: clip.id,
      patch: {
        entityTags: [{ name: 'Mara', entityType: 'character', entityId: mara.id }]
      }
    })
    const { snapshot } = service.apply(projectId, draft!.id)
    const slot = snapshot.clipSlots.at(-1)!
    const mentionNodes = slot.promptDocument.nodes.filter((n) => n.type === 'mention')
    expect(mentionNodes).toHaveLength(1)
    expect(mentionNodes[0]).toMatchObject({ entityId: mara.id })
  })

  it('applies after existing acts, writes mentions and references, stamps rows, and rejects re-apply', async () => {
    const mara = entities.create(projectId, 'character', 'Mara', 'Courier').entity
    entities.create(projectId, 'location', 'Old Harbor', 'Port')
    const service = serviceWith(new BreakdownAdapter([JSON.stringify(golden)]))
    service.startBreakdown(projectId, 'Apply me.', 'test/model')
    const draft = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )
    const existingActId = randomUUID()
    const before = session.execute(projectId, {
      type: 'act.create',
      actId: existingActId,
      name: 'Existing'
    })
    const revisionId = randomUUID()
    const assetId = randomUUID()
    const timestamp = new Date().toISOString()
    projectDb
      .prepare(
        `INSERT INTO assets (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
         VALUES (?, ?, 'image', 'Storyboard image', 'generated', NULL, ?, ?)`
      )
      .run(assetId, projectId, timestamp, timestamp)
    projectDb
      .prepare(
        `INSERT INTO asset_revisions
           (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
         VALUES (?, ?, 1, 'media/test.png', 'image/png', 'test', 1, ?)`
      )
      .run(revisionId, assetId, timestamp)
    projectDb
      .prepare('UPDATE assets SET active_revision_id = ? WHERE id = ?')
      .run(revisionId, assetId)
    const clipId = draft.acts[0]?.scenes[0]?.clips[0]?.id as string
    projectDb
      .prepare(
        `UPDATE storyboard_clips SET image_status = 'ready', image_asset_revision_id = ? WHERE id = ?`
      )
      .run(revisionId, clipId)

    const result = service.apply(projectId, draft.id)
    expect(result.snapshot.acts[0]?.id).toBe(existingActId)
    expect(result.snapshot.acts[1]?.orderKey > before.acts[0]!.orderKey).toBe(true)
    expect(result.createdActIds).toHaveLength(1)
    expect(result.inverse).toEqual([
      { type: 'ref.remove', bindingId: expect.any(String) },
      { type: 'act.delete', actId: result.createdActIds[0] }
    ])
    const createdSlot = result.snapshot.clipSlots.at(-1)
    expect(createdSlot?.promptDocument.nodes).toEqual([
      { type: 'text', text: golden.acts[0]!.scenes[0]!.clips[0]!.videoPrompt },
      { type: 'text', text: ' ' },
      { type: 'mention', entityType: 'character', entityId: mara.id },
      { type: 'text', text: ' ' },
      { type: 'mention', entityType: 'location', entityId: expect.any(String) }
    ])
    expect(result.snapshot.referenceBindings[0]).toMatchObject({
      ownerId: createdSlot?.id,
      role: 'first-frame',
      assetRevisionId: revisionId
    })
    const stamped = service.getDraft(projectId)
    expect(stamped).toMatchObject({ status: 'applied', appliedAt: expect.any(String) })
    expect(stamped?.acts[0]).toMatchObject({ appliedActId: result.createdActIds[0] })
    expect(stamped?.acts[0]?.scenes[0]?.clips[0]).toMatchObject({ appliedSlotId: createdSlot?.id })
    expect(() => service.apply(projectId, draft.id)).toThrowError(AppError)
  })

  it('post-apply image swaps keep the applied slot binding in sync; other edits stay rejected', async () => {
    entities.create(projectId, 'character', 'Mara', 'Courier')
    const service = serviceWith(new BreakdownAdapter([JSON.stringify(golden)]))
    service.startBreakdown(projectId, 'Sync me.', 'test/model')
    const draft = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )
    const clipId = draft.acts[0]!.scenes[0]!.clips[0]!.id
    const makeImage = (name: string) => {
      const assetId = randomUUID()
      const revisionId = randomUUID()
      const now = new Date().toISOString()
      projectDb
        .prepare(
          `INSERT INTO assets (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
           VALUES (?, ?, 'image', ?, 'generated', NULL, ?, ?)`
        )
        .run(assetId, projectId, name, now, now)
      projectDb
        .prepare(
          `INSERT INTO asset_revisions
             (id, asset_id, version, relative_path, mime_type, checksum, byte_size, created_at)
           VALUES (?, ?, 1, ?, 'image/png', ?, 1, ?)`
        )
        .run(revisionId, assetId, `media/${name}.png`, name, now)
      projectDb
        .prepare('UPDATE assets SET active_revision_id = ? WHERE id = ?')
        .run(revisionId, assetId)
      return { assetId, revisionId }
    }
    const first = makeImage('first')
    projectDb
      .prepare(
        `UPDATE storyboard_clips SET image_status = 'ready', image_asset_revision_id = ? WHERE id = ?`
      )
      .run(first.revisionId, clipId)
    service.apply(projectId, draft.id)
    const slotId = service.getDraft(projectId)!.acts[0]!.scenes[0]!.clips[0]!.appliedSlotId!
    const bindingFor = () =>
      session.getSnapshot(projectId).referenceBindings.find((b) => b.ownerId === slotId)
    expect(bindingFor()).toMatchObject({ role: 'first-frame', assetRevisionId: first.revisionId })

    // Swap via clip.update (From media / Upload path): the binding follows.
    const second = makeImage('second')
    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId,
      patch: { imageAssetRevisionId: second.revisionId }
    })
    expect(bindingFor()).toMatchObject({ role: 'first-frame', assetRevisionId: second.revisionId })

    // Post-apply clip edits mirror onto the live slot: rename, prompt document
    // (with tag mentions appended), and duration default.
    const mara = entities.create(projectId, 'character', 'Mara Sync', 'Courier').entity
    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId,
      patch: {
        title: 'Renamed after apply',
        videoPromptDocument: {
          version: 1,
          nodes: [{ type: 'text', text: 'A rewritten prompt after apply.' }]
        },
        durationSeconds: 8,
        entityTags: [{ name: 'Mara Sync', entityType: 'character', entityId: mara.id }]
      }
    })
    const syncedSlot = session.getSnapshot(projectId).clipSlots.find((s) => s.id === slotId)!
    expect(syncedSlot.name).toBe('Renamed after apply')
    expect(syncedSlot.promptDocument.nodes).toEqual([
      { type: 'text', text: 'A rewritten prompt after apply.' },
      { type: 'text', text: ' ' },
      { type: 'mention', entityType: 'character', entityId: mara.id }
    ])
    expect(syncedSlot.defaultSettings.durationSeconds).toBe(8)

    // All clip commands are live on an applied board; scene/act row edits stay
    // draft-only (they have no live mirror to keep in step).
    expect(() =>
      service.storyboardCommand(projectId, {
        type: 'scene.update',
        sceneId: draft.acts[0]!.scenes[0]!.id,
        patch: { title: 'Renamed' }
      })
    ).toThrowError(AppError)

    // Remove clears the binding (the asset itself stays in Media).
    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId,
      patch: { imageAssetRevisionId: null }
    })
    expect(bindingFor()).toBeUndefined()

    // A regeneration completing post-apply (emit hook) re-points the binding.
    const third = makeImage('third')
    const jobId = randomUUID()
    projectDb
      .prepare(
        `UPDATE storyboard_clips SET image_status = 'generating', image_job_id = ? WHERE id = ?`
      )
      .run(jobId, clipId)
    service.onGenerationEvent({
      projectId,
      job: {
        id: jobId,
        ownerType: 'storyboard-clip',
        ownerId: clipId,
        state: 'succeeded',
        resultAssetId: third.assetId,
        errorMessage: null
      }
    } as never)
    expect(bindingFor()).toMatchObject({ role: 'first-frame', assetRevisionId: third.revisionId })
    expect(service.getDraft(projectId)!.acts[0]!.scenes[0]!.clips[0]!.imageAssetRevisionId).toBe(
      third.revisionId
    )

    // clip.remove is live too: the draft row AND the materialized slot go in
    // one transaction (takes cascade; the media assets stay in the library).
    service.storyboardCommand(projectId, { type: 'clip.remove', clipId })
    expect(
      service
        .getDraft(projectId)!
        .acts.flatMap((a) => a.scenes)
        .flatMap((s) => s.clips)
        .some((c) => c.id === clipId)
    ).toBe(false)
    expect(session.getSnapshot(projectId).clipSlots.some((s) => s.id === slotId)).toBe(false)
  })

  it('runs storyboard image jobs through the real queue and records success, failure, and missing-family errors', async () => {
    const familyId = randomUUID()
    const endpointId = 'test/storyboard-image'
    globalDb
      .prepare(
        `INSERT INTO model_families (id, key, display_name, media_type, enabled)
         VALUES (?, 'storyboard-image', 'Storyboard image', 'image', 1)`
      )
      .run(familyId)
    globalDb
      .prepare(
        `INSERT INTO model_endpoints
           (endpoint_id, family_id, capability, status, schema_json, schema_fingerprint,
            fetched_at, input_mapping, output_mapping, manual_overrides)
         VALUES (?, ?, 'text-to-image', 'active', '{}', 'storyboard-fp', ?, ?, ?, '{}')`
      )
      .run(
        endpointId,
        familyId,
        new Date(0).toISOString(),
        JSON.stringify({
          controls: [
            {
              control: 'prompt',
              path: 'prompt',
              schemaType: 'string',
              required: true
            }
          ],
          unmappedRequired: []
        }),
        JSON.stringify({ outputs: [{ kind: 'image', path: 'images' }] })
      )
    const breakdownService = serviceWith(new BreakdownAdapter([JSON.stringify(golden)]))
    breakdownService.startBreakdown(projectId, 'Generate an image.', 'test/model')
    const draft = await until(
      () => breakdownService.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )
    const clipId = draft.acts[0]!.scenes[0]!.clips[0]!.id

    const serviceHook: { current?: StoryboardService } = {}
    const adapter: FakeFalQueueAdapter = createFakeAdapter({
      pollsToComplete: 1,
      fixtureFor: () => join(process.cwd(), 'docs/examples/png/Project_space.png')
    })
    const queue = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter,
      logger,
      emit: (event) => serviceHook.current?.onGenerationEvent(event),
      pollIntervalMs: 5,
      slowPollIntervalMs: 5
    })
    queues.push(queue)
    const service = new StoryboardService({
      session,
      entities,
      catalog,
      media,
      generation: queue,
      imageJudge: { judgeImage: vi.fn() } as never,
      adapter,
      settings,
      logger,
      emit: () => undefined
    })
    serviceHook.current = service

    expect(() => service!.generateImages(projectId, [clipId])).toThrowError(
      'No image model: pick one in the storyboard toolbar (or set a project image default in Overview)'
    )
    const jobs = service.generateImages(projectId, [clipId], familyId)
    expect(jobs).toHaveLength(1)
    expect(service.getDraft(projectId)?.acts[0]?.scenes[0]?.clips[0]?.imageStatus).toBe('queued')
    const ready = await until(
      () => service!.getDraft(projectId)?.acts[0]?.scenes[0]?.clips[0],
      (clip) => clip?.imageStatus === 'ready'
    )
    expect(ready?.imageAssetRevisionId).toMatch(/^[0-9a-f-]{36}$/)

    queue.dispose()
    const failingAdapter = createFakeAdapter({
      behavior: 'fail-remote',
      pollsToComplete: 1,
      fixtureFor: () => join(process.cwd(), 'docs/examples/png/Project_space.png')
    })
    const failingServiceHook: { current?: StoryboardService } = {}
    const failingQueue = new GenerationQueue({
      session,
      media,
      catalog,
      settings,
      adapter: failingAdapter,
      logger,
      emit: (event) => failingServiceHook.current?.onGenerationEvent(event),
      pollIntervalMs: 5,
      slowPollIntervalMs: 5
    })
    queues.push(failingQueue)
    const failingService = new StoryboardService({
      session,
      entities,
      catalog,
      media,
      generation: failingQueue,
      imageJudge: { judgeImage: vi.fn() } as never,
      adapter: failingAdapter,
      settings,
      logger,
      emit: () => undefined
    })
    failingServiceHook.current = failingService
    failingService.generateImages(projectId, [clipId], familyId)
    const failed = await until(
      () => failingService!.getDraft(projectId)?.acts[0]?.scenes[0]?.clips[0],
      (clip) => clip?.imageStatus === 'failed'
    )
    expect(failed?.imageError).toContain('Fake remote generation failed')
  })

  // Reordering and inserting on an APPLIED board. The whole risk here is silent
  // divergence: draft order keys and slot order keys are independent sequences,
  // so a draft-only write leaves the project (and the assembled timeline) in the
  // old order with no error at all.
  describe('structural commands on an applied board', () => {
    const multiClip: LlmBreakdown = {
      acts: [
        {
          title: 'Arrival',
          summary: 'Mara reaches the harbor.',
          scenes: [
            {
              title: 'Storm dock',
              description: 'Rain lashes the quay.',
              clips: ['One', 'Two', 'Three', 'Four'].map((title) => ({
                title,
                videoPrompt: `${title} happens on the quay.`,
                imagePrompt: `${title} still.`,
                imageRole: 'reference' as const,
                durationSeconds: 6
              }))
            }
          ]
        }
      ]
    }

    /** Apply a 4-clip board and return the draft plus a live-order reader. */
    const appliedBoard = async () => {
      const service = serviceWith(new BreakdownAdapter([JSON.stringify(multiClip)]))
      service.startBreakdown(projectId, 'Four clips on a quay.', 'test/model')
      const ready = await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )
      service.apply(projectId, ready!.id, undefined)
      const draft = service.getDraft(projectId)!
      return { service, draft }
    }

    /** Live slot names for a scene, ordered the way the project orders them. */
    const liveSlotNames = (liveSceneId: string) =>
      projectDb
        .prepare('SELECT name FROM clip_slots WHERE scene_id = ? ORDER BY order_key, id')
        .all<{ name: string }>(liveSceneId)
        .map((row) => row.name)

    const boardTitles = (draft: StoryboardDraft) =>
      draft.acts[0]!.scenes[0]!.clips.map((clip) => clip.title)

    /** The invariant this feature lives or dies by. */
    const expectLockstep = (draft: StoryboardDraft) => {
      const liveSceneId = draft.acts[0]!.scenes[0]!.appliedSceneId!
      expect(liveSlotNames(liveSceneId)).toEqual(boardTitles(draft))
    }

    it('moves a clip and keeps the project in lockstep with the board', async () => {
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const clips = scene.clips
      expectLockstep(draft)

      // Put "Three" at the front.
      const moved = service.storyboardCommand(projectId, {
        type: 'clip.move',
        clipId: clips[2]!.id,
        sceneId: scene.id,
        orderKey: keyBetween(null, clips[0]!.orderKey)
      })

      expect(boardTitles(moved)).toEqual(['Three', 'One', 'Two', 'Four'])
      expectLockstep(moved)
    })

    it('preserves every other clip’s slot, takes and media across a move', async () => {
      // The user's hard requirement, encoded: reordering must not disturb a
      // single thing that was already generated.
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const before = projectDb
        .prepare(
          `SELECT id, active_asset_revision_id, active_video_take_id FROM clip_slots
           WHERE scene_id = ? ORDER BY id`
        )
        .all<{
          id: string
          active_asset_revision_id: string | null
          active_video_take_id: string | null
        }>(scene.appliedSceneId!)

      service.storyboardCommand(projectId, {
        type: 'clip.move',
        clipId: scene.clips[3]!.id,
        sceneId: scene.id,
        orderKey: keyBetween(null, scene.clips[0]!.orderKey)
      })

      const after = projectDb
        .prepare(
          `SELECT id, active_asset_revision_id, active_video_take_id FROM clip_slots
           WHERE scene_id = ? ORDER BY id`
        )
        .all<{
          id: string
          active_asset_revision_id: string | null
          active_video_take_id: string | null
        }>(scene.appliedSceneId!)
      // Same slot ids, same active media — only order_key may differ.
      expect(after).toEqual(before)
    })

    it('re-keys as few slots as possible', async () => {
      // One dragged card should be one slot.move, not a renumbered scene.
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const keysBefore = new Map(
        projectDb
          .prepare('SELECT id, order_key FROM clip_slots WHERE scene_id = ?')
          .all<{ id: string; order_key: string }>(scene.appliedSceneId!)
          .map((row) => [row.id, row.order_key])
      )

      service.storyboardCommand(projectId, {
        type: 'clip.move',
        clipId: scene.clips[2]!.id,
        sceneId: scene.id,
        orderKey: keyBetween(null, scene.clips[0]!.orderKey)
      })

      const changed = projectDb
        .prepare('SELECT id, order_key FROM clip_slots WHERE scene_id = ?')
        .all<{ id: string; order_key: string }>(scene.appliedSceneId!)
        .filter((row) => keysBefore.get(row.id) !== row.order_key)
      expect(changed).toHaveLength(1)
    })

    it('inserts a clip mid-scene and materializes a real slot for it', async () => {
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const clipId = randomUUID()

      const updated = service.storyboardCommand(projectId, {
        type: 'clip.add',
        clipId,
        sceneId: scene.id,
        orderKey: keyBetween(scene.clips[0]!.orderKey, scene.clips[1]!.orderKey)
      })

      const inserted = updated.acts[0]!.scenes[0]!.clips.find((c) => c.id === clipId)!
      expect(boardTitles(updated)).toEqual(['One', 'New clip', 'Two', 'Three', 'Four'])
      expect(inserted.appliedSlotId).toBeTruthy()
      expectLockstep(updated)
      // Arrives empty — the user writes it; nothing generates on its own.
      expect(inserted.videoPrompt).toBe('')
      expect(inserted.imageStatus).toBe('none')
      expect(inserted.durationSeconds).toBeNull()
    })

    it('an inserted clip is apply-shaped, so later edits mirror through', async () => {
      // Proves the insert reuses the same materialization apply does, rather
      // than a near-miss that generates subtly differently.
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const clipId = randomUUID()
      const inserted = service.storyboardCommand(projectId, {
        type: 'clip.add',
        clipId,
        sceneId: scene.id,
        orderKey: keyBetween(scene.clips[0]!.orderKey, scene.clips[1]!.orderKey)
      })
      const slotId = inserted.acts[0]!.scenes[0]!.clips.find((c) => c.id === clipId)!.appliedSlotId!

      service.storyboardCommand(projectId, {
        type: 'clip.update',
        clipId,
        patch: { title: 'Written later', videoPrompt: 'A slow push in.', durationSeconds: 8 }
      })

      const slot = session.getSnapshot(projectId).clipSlots.find((s) => s.id === slotId)!
      expect(slot.name).toBe('Written later')
      expect(slot.promptDocument.nodes).toEqual([{ type: 'text', text: 'A slow push in.' }])
      expect(slot.defaultSettings.durationSeconds).toBe(8)
    })

    it('repairs a scene whose slot order already diverged', async () => {
      // Gen Space can reorder slots directly on an applied board, so board and
      // project can already disagree. The mirror converges the whole scene.
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const liveSceneId = scene.appliedSceneId!
      const slots = projectDb
        .prepare('SELECT id, order_key FROM clip_slots WHERE scene_id = ? ORDER BY order_key, id')
        .all<{ id: string; order_key: string }>(liveSceneId)
      // Shove the last slot to the front behind the board's back.
      session.execute(projectId, {
        type: 'slot.move',
        slotId: slots[3]!.id,
        sceneId: liveSceneId,
        orderKey: keyBetween(null, slots[0]!.order_key)
      })
      expect(liveSlotNames(liveSceneId)).not.toEqual(boardTitles(draft))

      // One ordinary board move, and the whole scene comes back into line.
      const moved = service.storyboardCommand(projectId, {
        type: 'clip.move',
        clipId: scene.clips[1]!.id,
        sceneId: scene.id,
        orderKey: keyBetween(scene.clips[2]!.orderKey, scene.clips[3]!.orderKey)
      })
      expectLockstep(moved)
    })

    it('leaves no orphan slot when the draft write fails after the mirror ran', async () => {
      // Atomicity, in the direction that matters here: the project commands run
      // FIRST (slot.create), then the draft insert throws on its primary key. If
      // a future refactor re-splits the two writes, the project would keep a slot
      // the board knows nothing about — a clip that exists only in the timeline.
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const slotsBefore = projectDb
        .prepare('SELECT COUNT(*) AS n FROM clip_slots')
        .get<{ n: number }>()!.n

      expect(() =>
        service.storyboardCommand(projectId, {
          type: 'clip.add',
          // A clip id that already exists: the INSERT fails inside the batch's
          // `within`, after slot.create has already been applied.
          clipId: scene.clips[0]!.id,
          sceneId: scene.id
        })
      ).toThrow()

      expect(
        projectDb.prepare('SELECT COUNT(*) AS n FROM clip_slots').get<{ n: number }>()!.n
      ).toBe(slotsBefore)
      expect(boardTitles(service.getDraft(projectId)!)).toEqual(['One', 'Two', 'Three', 'Four'])
      expectLockstep(service.getDraft(projectId)!)
    })

    it('refuses a structural edit when the apply was undone, leaving the draft alone', async () => {
      const { service, draft } = await appliedBoard()
      const scene = draft.acts[0]!.scenes[0]!
      const before = boardTitles(draft)
      // Undo the apply the hard way: the live act (and its scenes) go away.
      session.execute(projectId, { type: 'act.delete', actId: draft.acts[0]!.appliedActId! })

      expect(() =>
        service.storyboardCommand(projectId, {
          type: 'clip.add',
          clipId: randomUUID(),
          sceneId: scene.id
        })
      ).toThrowError(/Re-open the storyboard/)
      expect(boardTitles(service.getDraft(projectId)!)).toEqual(before)
    })

    it('inserts at a position on an UNAPPLIED board without touching the project', async () => {
      const service = serviceWith(new BreakdownAdapter([JSON.stringify(multiClip)]))
      service.startBreakdown(projectId, 'Four clips on a quay.', 'test/model')
      const ready = await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )
      const scene = ready!.acts[0]!.scenes[0]!

      const updated = service.storyboardCommand(projectId, {
        type: 'clip.add',
        clipId: randomUUID(),
        sceneId: scene.id,
        orderKey: keyBetween(scene.clips[0]!.orderKey, scene.clips[1]!.orderKey)
      })

      expect(boardTitles(updated)).toEqual(['One', 'New clip', 'Two', 'Three', 'Four'])
      expect(
        projectDb.prepare('SELECT COUNT(*) AS n FROM clip_slots').get<{ n: number }>()?.n
      ).toBe(0)
    })
  })

  describe('enhanceVideoPrompt', () => {
    /** A video family whose prompt guide the rewrite must be written against. */
    const seedFamily = () => {
      const videoFamilyId = randomUUID()
      globalDb
        .prepare(
          `INSERT INTO model_families (id, key, display_name, media_type, enabled)
           VALUES (?, 'test-video', 'Test Video', 'video', 1)`
        )
        .run(videoFamilyId)
      catalog.setFamilyPromptGuide(videoFamilyId, 'Custom video guide: one continuous move.')
      return videoFamilyId
    }

    it('sends the family guide and the note, wrapped, at tighter sampling', async () => {
      const videoFamilyId = seedFamily()
      const adapter = new BreakdownAdapter(['A slow, locked push in on her wrist.'])
      const service = serviceWith(adapter)

      const result = await service.enhanceVideoPrompt(
        projectId,
        "zoom into Mrs. Glass's pulse",
        videoFamilyId
      )

      expect(result.text).toBe('A slow, locked push in on her wrist.')
      const call = adapter.submitted[0]!
      expect(call['system_prompt'] as string).toContain('Custom video guide: one continuous move.')
      expect(call['system_prompt'] as string).toContain('NO new or changed location')
      expect(call['prompt'] as string).toContain(
        "<shot_note>\nzoom into Mrs. Glass's pulse\n</shot_note>"
      )
      // Enhance's own sampling, not the breakdown's.
      expect(call['temperature']).toBe(0.2)
      expect(call['max_tokens']).toBe(1_000)
    })

    it('leaves the breakdown’s sampling alone', async () => {
      // submitAndWait is shared, so the override has to be per-call. This is the
      // regression guard for that.
      const videoFamilyId = seedFamily()
      const adapter = new BreakdownAdapter(['Polished.', JSON.stringify(golden)])
      const service = serviceWith(adapter)

      await service.enhanceVideoPrompt(projectId, 'a rough note', videoFamilyId)
      service.startBreakdown(projectId, 'A courier arrives.', 'test/model')
      await until(
        () => service.getDraft(projectId),
        (value): value is StoryboardDraft => value?.status === 'ready'
      )

      expect(adapter.submitted[0]?.['temperature']).toBe(0.2)
      expect(adapter.submitted[0]?.['max_tokens']).toBe(1_000)
      expect(adapter.submitted[1]?.['temperature']).toBe(0.4)
      expect(adapter.submitted[1]?.['max_tokens']).toBe(64_000)
    })

    it('fails loudly when the rewrite is cut off at the token cap', async () => {
      // Half a shot description is not a shot description; persisting it would
      // hand the user a truncated prompt that looks finished.
      const videoFamilyId = seedFamily()
      // completionTokens at the 1,000-token enhance cap = the model was cut off.
      const service = serviceWith(
        new BreakdownAdapter(['A slow push in on her wrist as the light'], 1_000)
      )

      await expect(
        service.enhanceVideoPrompt(projectId, 'a rough note', videoFamilyId)
      ).rejects.toThrow(/unfinished/i)
    })

    it('refuses an empty note and a note past the input cap', async () => {
      const videoFamilyId = seedFamily()
      const service = serviceWith(new BreakdownAdapter(['unused']))

      await expect(service.enhanceVideoPrompt(projectId, '   ', videoFamilyId)).rejects.toThrow(
        /Write something to enhance/
      )
      await expect(
        service.enhanceVideoPrompt(projectId, 'x'.repeat(8_001), videoFamilyId)
      ).rejects.toThrow(/8,000 characters/)
    })

    it('refuses when no video model resolves, before submitting anything', async () => {
      const adapter = new BreakdownAdapter(['unused'])
      const service = serviceWith(adapter)

      await expect(service.enhanceVideoPrompt(projectId, 'a rough note')).rejects.toThrow(
        /No video model is selected/
      )
      expect(adapter.submitted).toHaveLength(0)
    })
  })
})

describe('storyboard migration', () => {
  it('applies 0008 to a database at 0007', () => {
    const db = openDatabase(':memory:')
    try {
      runMigrations(db, projectMigrations.slice(0, 7))
      const result = runMigrations(db, projectMigrations)
      expect(result).toMatchObject({
        fromVersion: 7,
        toVersion: 44,
        applied: [
          'storyboard-drafts',
          'storyboard-planning',
          'storyboard-prompt-documents',
          'storyboard-image-family',
          'storyboard-dialogue-video-family',
          'voice-clone-artifacts',
          'named-editor-timelines',
          'drop-editor-document-json',
          'scoped-timelines',
          'narration-sessions',
          'revision-lineage',
          'audio-disassembly',
          'entity-color',
          'audio-redub',
          'audio-redub-engine',
          'clip-confirmations',
          'generation-job-order',
          'audio-denoise',
          'audio-denoise-fk-actions',
          'identity-qc',
          'onboarding',
          'image-judgements',
          'scene-cards',
          'judge-rubric-turnaround',
          'film-target',
          'clip-monologue',
          'onboarding-props-stage',
          'production-operations',
          'storyboard-recovery',
          'production-preferences',
          'floorplan-layout',
          'visual-identity',
          'clip-qc',
          'campaign',
          'campaign-assets',
          'campaign-qc',
          'campaign-asset-removals'
        ]
      })
      const clipColumns = db
        .prepare("SELECT name FROM pragma_table_info('storyboard_clips')")
        .all<{ name: string }>()
        .map((c) => c.name)
      expect(clipColumns).toContain('dialogue')
      expect(clipColumns).toContain('monologue')
      const draftColumns = db
        .prepare("SELECT name FROM pragma_table_info('storyboard_drafts')")
        .all<{ name: string }>()
        .map((c) => c.name)
      expect(draftColumns).toContain('video_family_id')
      const planningColumns = db
        .prepare("SELECT name FROM pragma_table_info('storyboard_planning_sessions')")
        .all<{ name: string }>()
        .map((c) => c.name)
      expect(planningColumns).toEqual(
        expect.arrayContaining(['video_family_id', 'image_family_id'])
      )
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'storyboard_planning_sessions'"
          )
          .get()
      ).toBeTruthy()
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'storyboard_clips'"
          )
          .get()
      ).toBeTruthy()
    } finally {
      db.close()
    }
  })
})
