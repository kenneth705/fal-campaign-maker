import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { projectMigrations } from '@main/db/project'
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
import { ProjectSessionService } from '@main/services/project-session'
import { ProjectService } from '@main/services/projects'
import { StoryboardService } from '@main/services/storyboard'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { LlmBreakdown, StoryboardDraft } from '@shared/domain/storyboard'
import { keyBetween } from '@shared/util/order-key'

class BreakdownAdapter implements FalQueueAdapter {
  private resultIndex = 0

  constructor(private readonly outputs: string[]) {}

  async uploadFile(): Promise<string> {
    throw new Error('not used')
  }

  async submit(): Promise<{ requestId: string }> {
    return { requestId: `request-${this.resultIndex}` }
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

async function until<T>(read: () => T, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const value = read()
    if (predicate(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('Timed out waiting for storyboard state')
}

const clip = (title: string, imageRole: 'first-frame' | 'reference' = 'reference') => ({
  title,
  videoPrompt: `${title} video prompt.`,
  imagePrompt: `${title} image prompt.`,
  imageRole,
  durationSeconds: 6
})

const twoSceneBoard: LlmBreakdown = {
  acts: [
    {
      title: 'Act',
      summary: 'Summary',
      scenes: [
        {
          title: 'Source',
          description: 'Source scene',
          clips: ['One', 'Two', 'Three'].map((title) => clip(title))
        },
        {
          title: 'Target',
          description: 'Target scene',
          clips: ['Alpha', 'Beta'].map((title) => clip(title))
        }
      ]
    }
  ]
}

describe('storyboard applied-board sync engine', () => {
  let root: string
  let globalDb: Database
  let projectDb: Database
  let logger: Logger
  let session: ProjectSessionService
  let entities: EntityService
  let media: MediaService
  let settings: SettingsRepository
  let catalog: CatalogService
  let projectId: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'falmm-storyboard-sync-'))
    const workspace = resolveWorkspacePaths({ isPackaged: false, repoRoot: root })
    ensureWorkspaceDirs(workspace)
    globalDb = openDatabase(workspace.globalDbPath)
    runMigrations(globalDb, globalMigrations)
    logger = createLogger({ dir: workspace.logsDir, name: 'storyboard-sync-test' })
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
    projectId = projects.create('Storyboard sync').id
    projects.open(projectId)
    session.open(projectId)
    projectDb = session.getOpenProjectContext(projectId).db
    runMigrations(projectDb, projectMigrations)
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

  const serviceWith = (outputs: LlmBreakdown[]): StoryboardService =>
    new StoryboardService({
      session,
      entities,
      catalog,
      media,
      generation: {} as GenerationQueue,
      imageJudge: { judgeImage: vi.fn() } as never,
      adapter: new BreakdownAdapter(outputs.map((output) => JSON.stringify(output))),
      settings,
      logger,
      emit: () => undefined
    })

  const createAppliedBoard = async (service: StoryboardService) => {
    service.startBreakdown(projectId, 'Characterize the sync engine.', 'test/model')
    const ready = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )
    service.apply(projectId, ready.id)
    return service.getDraft(projectId)!
  }

  const liveSlotNames = (sceneId: string) =>
    projectDb
      .prepare('SELECT name FROM clip_slots WHERE scene_id = ? ORDER BY order_key, id')
      .all<{ name: string }>(sceneId)
      .map(({ name }) => name)

  const makeImage = (name: string) => {
    const assetId = randomUUID()
    const revisionId = randomUUID()
    const now = new Date().toISOString()
    projectDb
      .prepare(
        `INSERT INTO assets
           (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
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

  it('mirrors exact slot order for same-scene and cross-scene moves', async () => {
    const service = serviceWith([twoSceneBoard])
    const applied = await createAppliedBoard(service)
    const source = applied.acts[0]!.scenes[0]!
    const target = applied.acts[0]!.scenes[1]!

    const sameScene = service.storyboardCommand(projectId, {
      type: 'clip.move',
      clipId: source.clips[2]!.id,
      sceneId: source.id,
      orderKey: keyBetween(null, source.clips[0]!.orderKey)
    })
    expect(liveSlotNames(source.appliedSceneId!)).toEqual(['Three', 'One', 'Two'])
    expect(liveSlotNames(source.appliedSceneId!)).toEqual(
      sameScene.acts[0]!.scenes[0]!.clips.map(({ title }) => title)
    )

    const movedSource = sameScene.acts[0]!.scenes[0]!
    const movedTarget = sameScene.acts[0]!.scenes[1]!
    const crossScene = service.storyboardCommand(projectId, {
      type: 'clip.move',
      clipId: movedSource.clips[2]!.id,
      sceneId: movedTarget.id,
      orderKey: keyBetween(movedTarget.clips[0]!.orderKey, movedTarget.clips[1]!.orderKey)
    })

    expect(liveSlotNames(source.appliedSceneId!)).toEqual(['Three', 'One'])
    expect(liveSlotNames(target.appliedSceneId!)).toEqual(['Alpha', 'Two', 'Beta'])
    expect(crossScene.acts[0]!.scenes[0]!.clips.map(({ title }) => title)).toEqual(['Three', 'One'])
    expect(crossScene.acts[0]!.scenes[1]!.clips.map(({ title }) => title)).toEqual([
      'Alpha',
      'Two',
      'Beta'
    ])
  })

  it('materializes clip.add at its mid-scene draft position', async () => {
    const service = serviceWith([twoSceneBoard])
    const applied = await createAppliedBoard(service)
    const scene = applied.acts[0]!.scenes[0]!

    const updated = service.storyboardCommand(projectId, {
      type: 'clip.add',
      clipId: randomUUID(),
      sceneId: scene.id,
      orderKey: keyBetween(scene.clips[0]!.orderKey, scene.clips[1]!.orderKey)
    })

    expect(updated.acts[0]!.scenes[0]!.clips.map(({ title }) => title)).toEqual([
      'One',
      'New clip',
      'Two',
      'Three'
    ])
    expect(liveSlotNames(scene.appliedSceneId!)).toEqual(['One', 'New clip', 'Two', 'Three'])
  })

  it('mirrors clip fields while preserving unrelated slot settings', async () => {
    const service = serviceWith([twoSceneBoard])
    const applied = await createAppliedBoard(service)
    const clipToEdit = applied.acts[0]!.scenes[0]!.clips[0]!
    const entity = entities.create(projectId, 'character', 'Mara', 'Courier').entity
    session.execute(projectId, {
      type: 'layer.setDefaults',
      ownerType: 'slot',
      ownerId: clipToEdit.appliedSlotId!,
      defaults: { seedMode: 'fixed', seed: 8675309, durationSeconds: 6 }
    })

    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId: clipToEdit.id,
      patch: {
        title: 'Mirrored title',
        videoPromptDocument: {
          version: 1,
          nodes: [{ type: 'text', text: 'Mirrored prompt.' }]
        },
        durationSeconds: 9,
        entityTags: [{ name: 'Mara', entityType: 'character', entityId: entity.id }]
      }
    })

    const slot = session
      .getSnapshot(projectId)
      .clipSlots.find(({ id }) => id === clipToEdit.appliedSlotId)!
    expect(slot.name).toBe('Mirrored title')
    expect(slot.promptDocument.nodes).toEqual([
      { type: 'text', text: 'Mirrored prompt.' },
      { type: 'text', text: ' ' },
      { type: 'mention', entityType: 'character', entityId: entity.id }
    ])
    expect(
      JSON.parse(
        projectDb
          .prepare('SELECT settings_override FROM clip_slots WHERE id = ?')
          .get<{ settings_override: string }>(clipToEdit.appliedSlotId)!.settings_override
      )
    ).toEqual({ seedMode: 'fixed', seed: 8675309, durationSeconds: 9 })
  })

  it('moves only the storyboard image binding through swap, role change, and clear', async () => {
    const board: LlmBreakdown = {
      acts: [
        {
          title: 'Act',
          summary: 'Summary',
          scenes: [
            {
              title: 'Scene',
              description: 'Description',
              clips: [clip('Bound', 'first-frame')]
            }
          ]
        }
      ]
    }
    const service = serviceWith([board])
    const first = makeImage('first')
    const second = makeImage('second')
    const extra = makeImage('extra')
    service.startBreakdown(projectId, 'Characterize image binding sync.', 'test/model')
    const ready = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready'
    )
    const clipId = ready.acts[0]!.scenes[0]!.clips[0]!.id
    projectDb
      .prepare(
        `UPDATE storyboard_clips SET image_status = 'ready', image_asset_revision_id = ? WHERE id = ?`
      )
      .run(first.revisionId, clipId)
    service.apply(projectId, ready.id)
    const slotId = service.getDraft(projectId)!.acts[0]!.scenes[0]!.clips[0]!.appliedSlotId!
    const extraBindingId = randomUUID()
    session.execute(projectId, {
      type: 'ref.add',
      bindingId: extraBindingId,
      ownerType: 'clip',
      ownerId: slotId,
      role: 'general',
      assetRevisionId: extra.revisionId
    })

    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId,
      patch: { imageAssetRevisionId: second.revisionId }
    })
    expect(
      session.getSnapshot(projectId).referenceBindings.filter(({ ownerId }) => ownerId === slotId)
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'first-frame', assetRevisionId: second.revisionId }),
        expect.objectContaining({
          id: extraBindingId,
          role: 'general',
          assetRevisionId: extra.revisionId
        })
      ])
    )

    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId,
      patch: { imageRole: 'reference' }
    })
    expect(
      session.getSnapshot(projectId).referenceBindings.filter(({ ownerId }) => ownerId === slotId)
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'general', assetRevisionId: second.revisionId }),
        expect.objectContaining({
          id: extraBindingId,
          role: 'general',
          assetRevisionId: extra.revisionId
        })
      ])
    )

    service.storyboardCommand(projectId, {
      type: 'clip.update',
      clipId,
      patch: { imageAssetRevisionId: null }
    })
    expect(
      session.getSnapshot(projectId).referenceBindings.filter(({ ownerId }) => ownerId === slotId)
    ).toEqual([
      expect.objectContaining({
        id: extraBindingId,
        role: 'general',
        assetRevisionId: extra.revisionId
      })
    ])
  })

  it('does not match ambiguous same-title clips when both prompts changed', async () => {
    const predecessor: LlmBreakdown = {
      acts: [
        {
          title: 'Act',
          summary: 'Summary',
          scenes: [
            {
              title: 'Scene',
              description: 'Description',
              clips: [
                { ...clip('Twin'), videoPrompt: 'Old video A.', imagePrompt: 'Old image A.' },
                { ...clip('Twin'), videoPrompt: 'Old video B.', imagePrompt: 'Old image B.' }
              ]
            }
          ]
        }
      ]
    }
    const revision: LlmBreakdown = {
      acts: [
        {
          title: 'Act revised',
          summary: 'Summary',
          scenes: [
            {
              title: 'Scene revised',
              description: 'Description',
              clips: [
                { ...clip('Twin'), videoPrompt: 'New video A.', imagePrompt: 'New image A.' },
                { ...clip('Twin'), videoPrompt: 'New video B.', imagePrompt: 'New image B.' }
              ]
            }
          ]
        }
      ]
    }
    const service = serviceWith([predecessor, revision])
    const applied = await createAppliedBoard(service)
    const oldSlotIds = new Set(
      applied.acts[0]!.scenes[0]!.clips.map(({ appliedSlotId }) => appliedSlotId!)
    )

    service.revise(projectId, applied.id, 'Rewrite both twins.')
    const readyRevision = await until(
      () => service.getDraft(projectId),
      (value): value is StoryboardDraft => value?.status === 'ready' && value.id !== applied.id
    )
    service.apply(projectId, readyRevision.id)

    const newSlotIds = service
      .getDraft(projectId)!
      .acts[0]!.scenes[0]!.clips.map(({ appliedSlotId }) => appliedSlotId!)
    expect(newSlotIds).toHaveLength(2)
    expect(newSlotIds.every((id) => !oldSlotIds.has(id))).toBe(true)
    expect(session.getSnapshot(projectId).clipSlots.map(({ id }) => id)).toEqual(
      expect.arrayContaining(newSlotIds)
    )
    expect(session.getSnapshot(projectId).clipSlots).toHaveLength(2)
  })
})
