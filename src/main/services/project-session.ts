import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AudioPlacement, AudioPlacementTarget } from '@shared/domain/audio'
import type { DialogueLine, DialogueScript } from '@shared/domain/dialogue'
import {
  generationDefaultsSchema,
  projectCommandSchema,
  promptTextFromDocument,
  type Act,
  type ClipSlot,
  type GenerationDefaults,
  type ProjectCommand,
  type ProjectSnapshot,
  type Scene
} from '@shared/domain/hierarchy'
import {
  EMPTY_DOCUMENT,
  mentionDocumentSchema,
  type MentionDocument
} from '@shared/domain/mention-document'
import type { ReferenceBinding } from '@shared/domain/references'
import { AppError } from '@shared/ipc/envelope'
import { openDatabase, type Database } from '../db/driver'
import { runMigrations } from '../db/migrations'
import { projectMigrations } from '../db/project'
import { ActsRepository, type ActRow } from '../repositories/acts'
import { AssemblyRepository } from '../repositories/assembly'
import { AudioRepository, type AudioPlacementRow } from '../repositories/audio'
import { ClipTakesRepository } from '../repositories/clip-takes'
import {
  DialogueRepository,
  type DialogueLineRow,
  type DialogueScriptRow
} from '../repositories/dialogue'
import { EditorDocumentsRepository } from '../repositories/editor-documents'
import { ProjectMetaRepository } from '../repositories/project-meta'
import { ReferencesRepository, type ReferenceBindingRow } from '../repositories/references'
import { ScenesRepository, type SceneRow } from '../repositories/scenes'
import { SlotsRepository, type SlotRow } from '../repositories/slots'
import type { Logger } from './logger'
import { commandRegistry } from './project-commands'
import type { ProjectService } from './projects'

export interface ProjectSessionServiceOptions {
  projects: ProjectService
  logger: Logger
}

export interface EditorDocumentSummary {
  id: string
  name: string
  scopeType: 'film' | 'act' | 'custom'
  scopeId: string | null
  revision: number
  createdAt: string
  updatedAt: string
}

export interface ClipTake {
  id: string
  clipSlotId: string
  assetRevisionId: string
  generationJobId: string | null
  orderKey: string
  createdAt: string
  isActive: boolean
  durationSeconds?: number
  width?: number
  height?: number
  fps?: number
  hasAudio?: boolean
}

export class ProjectSessionService {
  private db: Database | null = null
  private projectId: string | null = null

  constructor(private readonly options: ProjectSessionServiceOptions) {}

  open(projectId: string): ProjectSnapshot {
    this.close()
    const databasePath = join(this.options.projects.getPath(projectId), 'project.sqlite')
    let db: Database | undefined
    try {
      db = openDatabase(databasePath)
      runMigrations(db, projectMigrations)
      const meta = db.prepare('SELECT id FROM project_meta').get<{ id: string }>()
      if (!meta || meta.id !== projectId) {
        throw new AppError('CONFLICT', `Project database identity does not match ${projectId}`, {
          projectId,
          databaseProjectId: meta?.id,
          path: databasePath
        })
      }
      this.db = db
      this.projectId = projectId
      db = undefined
      const snapshot = this.loadSnapshot(this.db)
      this.options.logger.info('Project domain session opened', { projectId, path: databasePath })
      return snapshot
    } catch (error) {
      db?.close()
      this.db = null
      this.projectId = null
      throw error
    }
  }

  getSnapshot(projectId: string): ProjectSnapshot {
    return this.loadSnapshot(this.requireSession(projectId))
  }

  /** The single open session's project id, or null. The queue derives all
   *  per-project scheduling from this — there is no parallel bookkeeping. */
  openProjectId(): string | null {
    return this.projectId
  }

  /** Reuses the one open project connection for project-scoped services. */
  getOpenProjectContext(projectId: string): { db: Database; projectPath: string } {
    return {
      db: this.requireSession(projectId),
      projectPath: this.options.projects.getPath(projectId)
    }
  }

  listEditorDocuments(projectId: string): EditorDocumentSummary[] {
    const db = this.requireSession(projectId)
    return new EditorDocumentsRepository(db).list(projectId).map((row) => ({
      id: row.id,
      name: row.name,
      scopeType: row.scope_type ?? 'custom',
      scopeId: row.scope_id,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }))
  }

  createEditorDocument(
    projectId: string,
    name: string,
    body: string,
    scope: { type: 'film' | 'custom' }
  ): { documentId: string; revision: number } {
    const db = this.requireSession(projectId)
    const timelineName = this.validName(name, 'Timeline')
    if (
      scope.type === 'film' &&
      db
        .prepare(
          "SELECT 1 AS present FROM editor_documents WHERE project_id = ? AND scope_type = 'film'"
        )
        .get(projectId)
    ) {
      throw new AppError('CONFLICT', 'This project already has a Film timeline')
    }
    if (
      db
        .prepare(
          "SELECT 1 AS present FROM editor_documents WHERE project_id = ? AND kind = 'editor-model-v2' AND name = ?"
        )
        .get(projectId, timelineName)
    ) {
      throw new AppError('CONFLICT', `A timeline named "${timelineName}" already exists`)
    }
    const documentId = randomUUID()
    const timestamp = new Date().toISOString()
    db.prepare(
      `INSERT INTO editor_documents
         (id, project_id, name, is_assembly, created_at, updated_at,
          kind, body, revision, scope_type, scope_id)
       VALUES (?, ?, ?, 0, ?, ?, 'editor-model-v2', ?, 1, ?, NULL)`
    ).run(documentId, projectId, timelineName, timestamp, timestamp, body, scope.type)
    return { documentId, revision: 1 }
  }

  renameEditorDocument(projectId: string, documentId: string, name: string): EditorDocumentSummary {
    const db = this.requireSession(projectId)
    const timelineName = this.validName(name, 'Timeline')
    const current = new EditorDocumentsRepository(db).getSummary(projectId, documentId)
    if (!current) throw new AppError('NOT_FOUND', `Editor timeline ${documentId} was not found`)
    if (
      db
        .prepare(
          `SELECT 1 AS present FROM editor_documents
           WHERE project_id = ? AND kind = 'editor-model-v2' AND name = ? AND id <> ?`
        )
        .get(projectId, timelineName, documentId)
    ) {
      throw new AppError('CONFLICT', `A timeline named "${timelineName}" already exists`)
    }
    const updatedAt = new Date().toISOString()
    db.prepare(
      `UPDATE editor_documents SET name = ?, updated_at = ?
       WHERE project_id = ? AND id = ? AND kind = 'editor-model-v2'`
    ).run(timelineName, updatedAt, projectId, documentId)
    return {
      id: current.id,
      name: timelineName,
      scopeType: current.scope_type ?? 'custom',
      scopeId: current.scope_id,
      revision: current.revision,
      createdAt: current.created_at,
      updatedAt
    }
  }

  deleteEditorDocument(projectId: string, documentId: string): void {
    const db = this.requireSession(projectId)
    db.transaction(() => {
      const exists = db
        .prepare(
          "SELECT 1 AS present FROM editor_documents WHERE project_id = ? AND id = ? AND kind = 'editor-model-v2'"
        )
        .get(projectId, documentId)
      if (!exists) throw new AppError('NOT_FOUND', `Editor timeline ${documentId} was not found`)
      db.prepare('DELETE FROM assembly_bindings WHERE editor_document_id = ?').run(documentId)
      db.prepare(
        "DELETE FROM editor_documents WHERE project_id = ? AND id = ? AND kind = 'editor-model-v2'"
      ).run(projectId, documentId)
    })
  }

  getEditorDocumentById(projectId: string, documentId: string): { body: string; revision: number } {
    const db = this.requireSession(projectId)
    const row = new EditorDocumentsRepository(db).get(projectId, documentId)
    if (!row) throw new AppError('NOT_FOUND', `Editor timeline ${documentId} was not found`)
    return { ...row, body: restampProjectId(row.body, projectId) }
  }

  saveEditorDocumentById(
    projectId: string,
    documentId: string,
    body: string,
    expectedRevision: number
  ): { revision: number } {
    const db = this.requireSession(projectId)
    return db.transaction(() =>
      this.saveEditorDocumentWithin(db, projectId, documentId, body, expectedRevision)
    )
  }

  saveEditorDocumentWithProjectCommandBatch(
    projectId: string,
    documentId: string,
    body: string,
    expectedRevision: number,
    commands: ProjectCommand[]
  ): { revision: number; snapshot: ProjectSnapshot } {
    let saved: { revision: number } | undefined
    const snapshot = this.executeBatch(projectId, commands, (db) => {
      saved = this.saveEditorDocumentWithin(db, projectId, documentId, body, expectedRevision)
    })
    if (!saved) throw new AppError('INTERNAL', 'Editor document save did not run')
    return { ...saved, snapshot }
  }

  listClipTakes(projectId: string, clipSlotId: string): ClipTake[] {
    const db = this.requireSession(projectId)
    const rows = new ClipTakesRepository(db).list(projectId, clipSlotId)

    return rows.map((row) => ({
      id: row.id,
      clipSlotId: row.clip_slot_id,
      assetRevisionId: row.asset_revision_id,
      generationJobId: row.generation_job_id,
      orderKey: row.order_key,
      createdAt: row.created_at,
      isActive: row.id === row.active_video_take_id,
      ...(row.duration_seconds === null ? {} : { durationSeconds: row.duration_seconds }),
      ...(row.width === null ? {} : { width: row.width }),
      ...(row.height === null ? {} : { height: row.height }),
      ...(row.fps === null ? {} : { fps: row.fps }),
      ...(row.has_audio === null ? {} : { hasAudio: Boolean(row.has_audio) })
    }))
  }

  /** Attach an existing VIDEO revision to a clip slot as a new, ACTIVE take —
   *  the user-upload twin of the generation queue's take landing (same writes:
   *  insert clip_takes + flip the slot's active revision/take; no job id).
   *  Deliberately NOT a project command: generated takes never enter the undo
   *  stack either, and switching the active take back stays reversible via the
   *  slot.setActiveRevision command. */
  attachVideoTake(projectId: string, clipSlotId: string, revisionId: string): ClipTake {
    const db = this.requireSession(projectId)
    const slot = db
      .prepare(
        `SELECT cs.id FROM clip_slots cs
         JOIN scenes s ON s.id = cs.scene_id
         JOIN acts a ON a.id = s.act_id
         WHERE a.project_id = ? AND cs.id = ?`
      )
      .get<{ id: string }>(projectId, clipSlotId)
    if (!slot) {
      throw new AppError('NOT_FOUND', `Clip slot ${clipSlotId} was not found`)
    }
    const revision = db
      .prepare(
        `SELECT r.id, a.kind FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.project_id = ?`
      )
      .get<{ id: string; kind: string }>(revisionId, projectId)
    if (!revision) {
      throw new AppError('NOT_FOUND', `Asset revision ${revisionId} was not found`)
    }
    if (revision.kind !== 'video') {
      throw new AppError(
        'INVALID_INPUT',
        `A clip take needs a video file — this asset is ${revision.kind}. It stays in Library → Media.`
      )
    }
    const takeId = randomUUID()
    const timestamp = new Date().toISOString()
    db.transaction(() => {
      db.prepare(
        `INSERT INTO clip_takes
           (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
         VALUES (?, ?, ?, NULL, ?, ?)`
      ).run(takeId, clipSlotId, revisionId, `${timestamp}:${takeId}`, timestamp)
      db.prepare(
        `UPDATE clip_slots
         SET active_asset_revision_id = ?, active_video_take_id = ?, updated_at = ?
         WHERE id = ?`
      ).run(revisionId, takeId, timestamp, clipSlotId)
    })
    const take = this.listClipTakes(projectId, clipSlotId).find((item) => item.id === takeId)
    if (!take) {
      throw new AppError('INTERNAL', 'Attached take could not be read back')
    }
    return take
  }

  execute(projectId: string, input: ProjectCommand): ProjectSnapshot {
    const parsed = projectCommandSchema.safeParse(input)
    if (!parsed.success) {
      throw new AppError('INVALID_INPUT', 'Project command failed validation', parsed.error.issues)
    }
    return this.executeValidated(projectId, [parsed.data])
  }

  executeBatch(
    projectId: string,
    commands: ProjectCommand[],
    within?: (db: Database) => void
  ): ProjectSnapshot {
    const parsed: ProjectCommand[] = []
    for (const [index, command] of commands.entries()) {
      const result = projectCommandSchema.safeParse(command)
      if (!result.success) {
        throw new AppError('INVALID_INPUT', 'Project command failed validation', {
          index,
          issues: result.error.issues
        })
      }
      parsed.push(result.data)
    }
    return this.executeValidated(projectId, parsed, within)
  }

  private executeValidated(
    projectId: string,
    commands: ProjectCommand[],
    within?: (db: Database) => void
  ): ProjectSnapshot {
    const db = this.requireSession(projectId)

    db.transaction(() => {
      const timestamp = new Date().toISOString()
      for (const command of commands) this.applyCommand(db, projectId, command, timestamp)
      within?.(db)
      db.prepare('UPDATE project_meta SET updated_at = ? WHERE id = ?').run(timestamp, projectId)
    })

    this.options.logger.debug('Project commands executed', {
      projectId,
      types: commands.map(({ type }) => type)
    })
    return this.loadSnapshot(db)
  }

  private saveEditorDocumentWithin(
    db: Database,
    projectId: string,
    documentId: string,
    body: string,
    expectedRevision: number
  ): { revision: number } {
    const current = new EditorDocumentsRepository(db).get(projectId, documentId)
    if (!current) throw new AppError('NOT_FOUND', `Editor timeline ${documentId} was not found`)
    if (current.revision !== expectedRevision) {
      throw new AppError('CONFLICT', 'Editor document revision does not match', {
        expectedRevision,
        actualRevision: current.revision
      })
    }
    const revision = current.revision + 1
    const timestamp = new Date().toISOString()
    db.prepare(
      `UPDATE editor_documents
       SET body = ?, revision = ?, updated_at = ?
       WHERE project_id = ? AND id = ? AND kind = 'editor-model-v2'`
    ).run(body, revision, timestamp, projectId, documentId)
    return { revision }
  }

  close(): void {
    if (this.db) {
      const projectId = this.projectId
      // Last chance to record what this session built, while its connection is
      // still open — otherwise the project card keeps showing stale counts
      // until the project is opened again.
      if (projectId) {
        try {
          this.options.projects.refreshCounts(projectId, this.db)
        } catch (error) {
          this.options.logger.warn('Project count refresh failed on close', {
            projectId,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
      this.db.close()
      this.db = null
      this.projectId = null
      this.options.logger.info('Project domain session closed', { projectId })
    }
  }

  private requireSession(projectId: string): Database {
    if (!this.db || this.projectId !== projectId) {
      throw new AppError('CONFLICT', `Project ${projectId} is not the open project session`, {
        requestedProjectId: projectId,
        openProjectId: this.projectId
      })
    }
    return this.db
  }

  private loadSnapshot(db: Database): ProjectSnapshot {
    const project = new ProjectMetaRepository(db).get()
    if (!project) throw new AppError('NOT_FOUND', 'The open project has no project metadata')

    const projectDocument = this.parsePromptDocument(project.prompt_document, 'project', project.id)
    const acts = new ActsRepository(db).list()
    const scenes = new ScenesRepository(db).list()
    const clipSlots = new SlotsRepository(db).list()
    const dialogue = new DialogueRepository(db)
    const dialogueLines = dialogue.listLines()
    const dialogueLinesByScript = new Map<string, DialogueLine[]>()
    for (const row of dialogueLines) {
      const lines = dialogueLinesByScript.get(row.script_id) ?? []
      lines.push(this.toDialogueLine(row))
      dialogueLinesByScript.set(row.script_id, lines)
    }

    return {
      project: {
        id: project.id,
        name: project.name,
        promptText: this.promptText(projectDocument),
        promptDocument: projectDocument,
        defaultSettings: this.parseGenerationDefaults(
          project.default_settings,
          'project',
          project.id
        )
      },
      // Duplicate sibling order keys are permitted. The id tiebreaker makes
      // snapshots deterministic without mutating client-supplied order keys.
      acts: acts.map((row) => this.toAct(row)),
      scenes: scenes.map((row) => this.toScene(row)),
      clipSlots: clipSlots.map((row) => this.toSlot(row)),
      assemblyBindings: new AssemblyRepository(db).listBindings().map((row) => ({
        editorDocumentId: row.editor_document_id,
        clipSlotId: row.clip_slot_id,
        timelineItemIds: this.parseTimelineItemIds(row.timeline_item_ids, row.clip_slot_id),
        pinned: Boolean(row.pinned)
      })),
      referenceBindings: new ReferencesRepository(db)
        .listBindings()
        .map((row) => this.toReferenceBinding(row)),
      audioPlacements: new AudioRepository(db)
        .listPlacements()
        .map((row) => this.toAudioPlacement(row)),
      dialogueScripts: dialogue.listScripts().map((row) => ({
        script: this.toDialogueScript(row),
        lines: dialogueLinesByScript.get(row.id) ?? []
      }))
    }
  }

  private applyCommand(
    db: Database,
    projectId: string,
    command: ProjectCommand,
    timestamp: string
  ): void {
    const handler = commandRegistry[command.type]
    if (!handler) throw new AppError('INVALID_INPUT', 'Project command failed validation')
    handler({ db, projectId, timestamp, validName: this.validName.bind(this) }, command as never)
  }

  private parsePromptDocument(
    serializedDocument: string,
    ownerType: 'project' | 'act' | 'scene' | 'slot',
    ownerId: string
  ): MentionDocument {
    try {
      const parsed = mentionDocumentSchema.safeParse(JSON.parse(serializedDocument) as unknown)
      if (parsed.success) return parsed.data
      throw parsed.error
    } catch (error) {
      this.options.logger.warn('Invalid prompt document; using an empty document', {
        ownerType,
        ownerId,
        error: error instanceof Error ? error.message : String(error)
      })
      return { ...EMPTY_DOCUMENT, nodes: [] }
    }
  }

  private parseGenerationDefaults(
    serializedDefaults: string,
    ownerType: 'project' | 'act' | 'scene' | 'slot',
    ownerId: string
  ): GenerationDefaults {
    try {
      const parsed = generationDefaultsSchema.safeParse(JSON.parse(serializedDefaults) as unknown)
      if (parsed.success) return parsed.data
      throw parsed.error
    } catch (error) {
      this.options.logger.warn('Invalid generation defaults; using inherited defaults', {
        ownerType,
        ownerId,
        error: error instanceof Error ? error.message : String(error)
      })
      return {}
    }
  }

  private promptText(document: MentionDocument): string {
    return promptTextFromDocument(JSON.stringify(document))
  }

  private toAct(row: ActRow): Act {
    const promptDocument = this.parsePromptDocument(row.prompt_document, 'act', row.id)
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      orderKey: row.order_key,
      promptText: this.promptText(promptDocument),
      promptDocument,
      defaultSettings: this.parseGenerationDefaults(row.default_settings, 'act', row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private toScene(row: SceneRow): Scene {
    const promptDocument = this.parsePromptDocument(row.prompt_document, 'scene', row.id)
    return {
      id: row.id,
      actId: row.act_id,
      name: row.name,
      orderKey: row.order_key,
      promptText: this.promptText(promptDocument),
      promptDocument,
      defaultSettings: this.parseGenerationDefaults(row.default_settings, 'scene', row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private toSlot(row: SlotRow): ClipSlot {
    const promptDocument = this.parsePromptDocument(row.prompt_document, 'slot', row.id)
    return {
      id: row.id,
      sceneId: row.scene_id,
      name: row.name,
      orderKey: row.order_key,
      promptText: this.promptText(promptDocument),
      promptDocument,
      defaultSettings: this.parseGenerationDefaults(row.settings_override, 'slot', row.id),
      audioPreference: row.audio_preference,
      replacementAudioAssetId: row.replacement_audio_asset_id,
      activeAssetRevisionId: row.active_asset_revision_id,
      activeVideoTakeId: row.active_video_take_id,
      confirmedVideoTakeId: row.confirmed_video_take_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private toReferenceBinding(row: ReferenceBindingRow): ReferenceBinding {
    return {
      id: row.id,
      ownerType: row.owner_type,
      ownerId: row.owner_id,
      role: row.role,
      assetRevisionId: row.asset_revision_id,
      ...(row.source_entity_type ? { sourceEntityType: row.source_entity_type } : {}),
      ...(row.source_entity_id ? { sourceEntityId: row.source_entity_id } : {}),
      ...(row.source_view_id ? { sourceViewId: row.source_view_id } : {}),
      orderKey: row.order_key
    }
  }

  private toAudioPlacement(row: AudioPlacementRow): AudioPlacement {
    let target: AudioPlacementTarget
    switch (row.target_kind) {
      case 'clip':
        target = { kind: 'clip', clipSlotId: row.clip_slot_id as string }
        break
      case 'range':
        target = {
          kind: 'range',
          startClipSlotId: row.start_clip_slot_id as string,
          endClipSlotId: row.end_clip_slot_id as string
        }
        break
      case 'scene':
        target = { kind: 'scene', sceneId: row.scene_id as string }
        break
      case 'project':
        target = { kind: 'project' }
        break
    }
    return {
      id: row.id,
      projectId: row.project_id,
      target,
      assetId: row.asset_id,
      trimStartSeconds: row.trim_start_seconds,
      trimEndSeconds: row.trim_end_seconds,
      loop: Boolean(row.loop),
      volume: row.volume,
      fadeInSeconds: row.fade_in_seconds,
      fadeOutSeconds: row.fade_out_seconds,
      orderKey: row.order_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private toDialogueScript(row: DialogueScriptRow): DialogueScript {
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private toDialogueLine(row: DialogueLineRow): DialogueLine {
    return {
      id: row.id,
      scriptId: row.script_id,
      orderKey: row.order_key,
      characterId: row.character_id,
      voiceRevisionId: row.voice_revision_id,
      text: row.text,
      direction: row.direction
    }
  }

  private parseTimelineItemIds(serialized: string, clipSlotId: string): string[] {
    try {
      const parsed = JSON.parse(serialized) as unknown
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((id) => typeof id === 'string' && id.length > 0)
      ) {
        return parsed
      }
    } catch {
      // The error below includes binding identity without leaking document contents.
    }
    throw new AppError('CONFLICT', `Assembly binding ${clipSlotId} has invalid timeline item ids`)
  }

  private validName(name: string, label: string): string {
    const trimmed = name.trim()
    if (!trimmed) throw new AppError('INVALID_INPUT', `${label} name must not be empty`)
    return trimmed
  }
}

/**
 * Editor documents embed the project id in their JSON, and EVERY v2 editor
 * feature reads it from there — playback URLs, the media browser, export, AI
 * edit. `duplicate()` re-stamps table rows through the ON UPDATE CASCADE on
 * project_meta.id, but nothing rewrites JSON, so a duplicated project opened an
 * editor pointed at the ORIGINAL project: black preview, silent playback, and a
 * media browser stuck loading (every lookup hit "not the open project session").
 *
 * Correct it on read so existing copies heal without re-duplicating; the fix
 * persists on the document's next save.
 */
export function restampProjectId(body: string, projectId: string): string {
  try {
    const parsed = JSON.parse(body) as { projectId?: unknown }
    if (typeof parsed.projectId !== 'string' || parsed.projectId === projectId) return body
    return JSON.stringify({ ...parsed, projectId })
  } catch {
    // Not our JSON to repair — hand it back untouched and let the parser complain.
    return body
  }
}
