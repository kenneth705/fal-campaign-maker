import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  type ReadStream,
  type WriteStream
} from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { finished } from 'node:stream/promises'
import { ZipFile } from 'yazl'
import {
  CONTENT_PACKAGE_FORMAT,
  CONTENT_PACKAGE_VERSION,
  type ContentPackageManifest,
  type PackagedAct,
  type PackagedAsset,
  type PackagedEntity,
  type PackagedVoice
} from '@shared/content-package/manifest'
import type { ReferenceEntityType } from '@shared/domain/entities'
import {
  EMPTY_DOCUMENT,
  documentMentions,
  mentionDocumentSchema,
  type MentionDocument
} from '@shared/domain/mention-document'
import { generationDefaultsSchema } from '@shared/domain/hierarchy'
import { storyboardEntityTagSchema } from '@shared/domain/storyboard'
import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'
import type { Logger } from '../services/logger'

// Collects an act (or the whole library) from the OPEN project's database
// into a self-contained .falmmact/.falmmlib zip. Ids travel verbatim in the
// manifest — the importer re-mints every one of them; media files are keyed
// by their source revision id.

export interface ContentExportDependencies {
  db: Database
  projectPath: string
  projectId: string
  projectName: string
  appVersion: string
  logger: Logger
  now?: () => Date
  fileSystem?: {
    createReadStream?: (path: string) => ReadStream
    createWriteStream?: (path: string, options: { flags: 'wx' }) => WriteStream
  }
}

interface AssetRow {
  id: string
  kind: 'video' | 'image' | 'audio'
  display_name: string
  origin: 'imported' | 'generated' | 'recorded' | 'rendered'
  active_revision_id: string | null
}

interface RevisionRow {
  id: string
  asset_id: string
  version: number
  relative_path: string
  mime_type: string
  checksum: string
  byte_size: number
  width: number | null
  height: number | null
  duration_seconds: number | null
  fps: number | null
  has_audio: number | null
  thumbnail_relative_path: string | null
  provenance: string | null
}

function parseDocument(serialized: string | null, logger: Logger, context: string): MentionDocument {
  if (!serialized) return { ...EMPTY_DOCUMENT, nodes: [] }
  try {
    return mentionDocumentSchema.parse(JSON.parse(serialized))
  } catch {
    logger.warn('Content export: invalid prompt document exported as empty', { context })
    return { ...EMPTY_DOCUMENT, nodes: [] }
  }
}

function parseDefaults(
  serialized: string | null,
  logger: Logger,
  context: string
): Record<string, unknown> {
  if (!serialized) return {}
  try {
    return generationDefaultsSchema.parse(JSON.parse(serialized))
  } catch {
    logger.warn('Content export: invalid generation defaults exported as empty', { context })
    return {}
  }
}

function resolveProjectMediaPath(
  projectPath: string,
  storedPath: string,
  revisionId: string
): string {
  const absolutePath = resolve(projectPath, storedPath)
  const relativeToProject = relative(projectPath, absolutePath)
  if (
    relativeToProject === '..' ||
    relativeToProject.startsWith(`..${sep}`) ||
    isAbsolute(relativeToProject)
  ) {
    // Keep this guard aligned with MediaService.getRevisionFile.
    throw new AppError(
      'UNAUTHORIZED_PATH',
      `Media path for revision ${revisionId} escapes the project directory`
    )
  }
  return absolutePath
}

function parseProvenance(serialized: string | null): Record<string, unknown> | null {
  if (!serialized) return null
  try {
    const parsed = JSON.parse(serialized) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Accumulates referenced asset revisions; assets ship only what is referenced. */
class AssetCollector {
  private readonly revisionIds = new Set<string>()
  constructor(private readonly db: Database) {}

  addRevision(revisionId: string | null | undefined): void {
    if (revisionId) this.revisionIds.add(revisionId)
  }

  /** Adds the asset's ACTIVE revision. */
  addAssetActive(assetId: string | null | undefined): void {
    if (!assetId) return
    const row = this.db
      .prepare('SELECT active_revision_id FROM assets WHERE id = ?')
      .get<{ active_revision_id: string | null }>(assetId)
    this.addRevision(row?.active_revision_id)
  }

  collect(projectPath: string): { assets: PackagedAsset[]; files: FileEntry[]; notes: string[] } {
    const notes: string[] = []
    const files: FileEntry[] = []
    const byAsset = new Map<string, RevisionRow[]>()
    for (const revisionId of this.revisionIds) {
      const row = this.db
        .prepare('SELECT * FROM asset_revisions WHERE id = ?')
        .get<RevisionRow>(revisionId)
      if (!row) {
        throw new AppError('CONFLICT', `Referenced media revision ${revisionId} was not found`)
      }
      const rows = byAsset.get(row.asset_id) ?? []
      rows.push(row)
      byAsset.set(row.asset_id, rows)
    }
    const assets: PackagedAsset[] = []
    for (const [assetId, rows] of [...byAsset.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const asset = this.db.prepare('SELECT * FROM assets WHERE id = ?').get<AssetRow>(assetId)
      if (!asset) throw new AppError('CONFLICT', `Referenced media asset ${assetId} was not found`)
      rows.sort((a, b) => a.version - b.version)
      assets.push({
        id: asset.id,
        kind: asset.kind,
        displayName: asset.display_name,
        origin: asset.origin,
        activeRevisionId:
          asset.active_revision_id && rows.some((row) => row.id === asset.active_revision_id)
            ? asset.active_revision_id
            : null,
        revisions: rows.map((row) => {
          const fileKey = `${row.id}${extname(row.relative_path)}`
          files.push({
            source: resolveProjectMediaPath(projectPath, row.relative_path, row.id),
            archivePath: `media/${fileKey}`,
            required: true
          })
          let thumbnailKey: string | null = null
          if (row.thumbnail_relative_path) {
            thumbnailKey = `${row.id}.png`
            files.push({
              source: resolveProjectMediaPath(projectPath, row.thumbnail_relative_path, row.id),
              archivePath: `thumbnails/${thumbnailKey}`,
              required: false
            })
          }
          return {
            id: row.id,
            version: row.version,
            fileKey,
            mimeType: row.mime_type,
            checksum: row.checksum,
            byteSize: row.byte_size,
            width: row.width,
            height: row.height,
            durationSeconds: row.duration_seconds,
            fps: row.fps,
            hasAudio: row.has_audio === null ? null : Boolean(row.has_audio),
            thumbnailKey,
            provenance: parseProvenance(row.provenance)
          }
        })
      })
    }
    return { assets, files, notes }
  }
}

interface FileEntry {
  source: string
  archivePath: string
  /** Required files fail the export when missing; thumbnails degrade. */
  required: boolean
}

function collectEntities(
  db: Database,
  collector: AssetCollector,
  entityIds: Set<string> | null,
  logger: Logger
): PackagedEntity[] {
  interface EntityRow {
    id: string
    type: ReferenceEntityType
    name: string
    description: string
    color: string | null
    default_view_id: string | null
  }
  interface ViewRow {
    id: string
    entity_id: string
    label: string
    metadata: string | null
    active_revision_id: string | null
    order_key: string
  }
  const rows = db
    .prepare('SELECT * FROM entities ORDER BY created_at, id')
    .all<EntityRow>()
    .filter((row) => entityIds === null || entityIds.has(row.id))
  if (entityIds) {
    for (const id of entityIds) {
      if (!rows.some((row) => row.id === id)) {
        logger.warn('Content export: a referenced entity no longer exists', { entityId: id })
      }
    }
  }
  return rows.map((row) => {
    const views = db
      .prepare('SELECT * FROM entity_views WHERE entity_id = ? ORDER BY order_key, id')
      .all<ViewRow>(row.id)
    for (const view of views) collector.addRevision(view.active_revision_id)
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      description: row.description,
      color: row.color,
      defaultViewId: row.default_view_id,
      views: views.map((view) => {
        let metadata: Record<string, string> = {}
        try {
          const parsed = view.metadata ? (JSON.parse(view.metadata) as unknown) : {}
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            metadata = Object.fromEntries(
              Object.entries(parsed).filter(([, value]) => typeof value === 'string')
            ) as Record<string, string>
          }
        } catch {
          // Malformed legacy metadata exports as empty.
        }
        return {
          id: view.id,
          label: view.label,
          metadata,
          orderKey: view.order_key,
          activeRevisionId: view.active_revision_id
        }
      })
    }
  })
}

function collectVoices(db: Database, collector: AssetCollector): PackagedVoice[] {
  interface VoiceRow {
    id: string
    name: string
    description: string
    active_revision_id: string | null
  }
  interface VoiceRevisionRow {
    id: string
    voice_id: string
    version: number
    source: 'imported' | 'recorded' | 'designed' | 'cloned'
    source_audio_revision_ids: string
    model_family_id: string | null
    provider_voice_id: string | null
    design_prompt: string | null
  }
  const voices = db.prepare('SELECT * FROM voice_profiles ORDER BY created_at, id').all<VoiceRow>()
  return voices.map((voice) => {
    const revisions = db
      .prepare('SELECT * FROM voice_revisions WHERE voice_id = ? ORDER BY version')
      .all<VoiceRevisionRow>(voice.id)
    const assignments = db
      .prepare('SELECT character_id FROM voice_assignments WHERE voice_id = ? ORDER BY character_id')
      .all<{ character_id: string }>(voice.id)
    return {
      id: voice.id,
      name: voice.name,
      description: voice.description,
      activeRevisionId: voice.active_revision_id,
      revisions: revisions.map((revision) => {
        let sourceIds: string[] = []
        try {
          const parsed = JSON.parse(revision.source_audio_revision_ids) as unknown
          if (Array.isArray(parsed)) sourceIds = parsed.filter((id) => typeof id === 'string')
        } catch {
          // Legacy malformed sample list exports as none.
        }
        for (const id of sourceIds) collector.addRevision(id)
        return {
          id: revision.id,
          version: revision.version,
          source: revision.source,
          sourceAudioRevisionIds: sourceIds,
          modelFamilyId: revision.model_family_id,
          providerVoiceId: revision.provider_voice_id,
          designPrompt: revision.design_prompt
        }
      }),
      assignedCharacterIds: assignments.map((row) => row.character_id)
    }
  })
}

interface ActCollection {
  act: PackagedAct
  entityIds: Set<string>
  title: string
}

function collectAct(
  deps: ContentExportDependencies,
  collector: AssetCollector,
  storyboardActId: string
): ActCollection {
  const { db, logger } = deps
  const draft = db
    .prepare("SELECT id, status FROM storyboard_drafts WHERE status != 'archived'")
    .get<{ id: string; status: string }>()
  if (!draft || draft.status !== 'applied') {
    throw new AppError('CONFLICT', 'Only acts on the applied storyboard can be exported')
  }
  interface StoryboardActRow {
    id: string
    title: string
    summary: string
    applied_act_id: string | null
  }
  const storyboardAct = db
    .prepare('SELECT id, title, summary, applied_act_id FROM storyboard_acts WHERE id = ? AND draft_id = ?')
    .get<StoryboardActRow>(storyboardActId, draft.id)
  if (!storyboardAct) {
    throw new AppError('NOT_FOUND', `Storyboard act ${storyboardActId} was not found on the board`)
  }

  const entityIds = new Set<string>()
  const addMentions = (document: MentionDocument): void => {
    for (const mention of documentMentions(document)) entityIds.add(mention.entityId)
  }

  interface StoryboardSceneRow {
    id: string
    title: string
    description: string
    order_key: string
    applied_scene_id: string | null
  }
  interface StoryboardClipRow {
    id: string
    order_key: string
    title: string
    video_prompt: string
    image_prompt: string
    video_prompt_document: string | null
    image_prompt_document: string | null
    image_role: 'first-frame' | 'reference'
    dialogue: string | null
    monologue: string | null
    duration_seconds: number | null
    entity_tags: string
    edited: number
    image_asset_revision_id: string | null
    applied_slot_id: string | null
  }
  const storyboardScenes = db
    .prepare('SELECT * FROM storyboard_scenes WHERE act_id = ? ORDER BY order_key, id')
    .all<StoryboardSceneRow>(storyboardActId)

  const scenes = storyboardScenes.map((scene) => {
    const clips = db
      .prepare('SELECT * FROM storyboard_clips WHERE scene_id = ? ORDER BY order_key, id')
      .all<StoryboardClipRow>(scene.id)
    return {
      title: scene.title,
      description: scene.description,
      orderKey: scene.order_key,
      appliedSceneId: scene.applied_scene_id,
      clips: clips.map((clip) => {
        const videoPromptDocument = parseDocument(
          clip.video_prompt_document,
          logger,
          `storyboard clip ${clip.id} video`
        )
        const imagePromptDocument = parseDocument(
          clip.image_prompt_document,
          logger,
          `storyboard clip ${clip.id} image`
        )
        addMentions(videoPromptDocument)
        addMentions(imagePromptDocument)
        let entityTags: Array<z.infer<typeof storyboardEntityTagSchema>> = []
        try {
          entityTags = z.array(storyboardEntityTagSchema).parse(JSON.parse(clip.entity_tags))
        } catch {
          // Malformed tags export as none.
        }
        for (const tag of entityTags) if (tag.entityId) entityIds.add(tag.entityId)
        collector.addRevision(clip.image_asset_revision_id)
        return {
          orderKey: clip.order_key,
          title: clip.title,
          videoPrompt: clip.video_prompt,
          imagePrompt: clip.image_prompt,
          videoPromptDocument,
          imagePromptDocument,
          imageRole: clip.image_role,
          dialogue: clip.dialogue,
          monologue: clip.monologue,
          durationSeconds: clip.duration_seconds,
          entityTags,
          edited: Boolean(clip.edited),
          imageAssetRevisionId: clip.image_asset_revision_id,
          appliedSlotId: clip.applied_slot_id
        }
      })
    }
  })

  // ---- the materialized hierarchy ----
  let applied: PackagedAct['applied'] = null
  const referenceBindings: PackagedAct['referenceBindings'] = []
  if (storyboardAct.applied_act_id) {
    interface ActRow {
      id: string
      name: string
      prompt_document: string
      default_settings: string
    }
    interface SceneRow {
      id: string
      name: string
      order_key: string
      prompt_document: string
      default_settings: string
    }
    interface SlotRow {
      id: string
      scene_id: string
      name: string
      order_key: string
      prompt_document: string
      settings_override: string
      active_asset_revision_id: string | null
      active_video_take_id: string | null
      audio_preference: 'model-audio' | 'replacement' | 'mix' | 'muted'
      replacement_audio_asset_id: string | null
    }
    interface TakeRow {
      id: string
      asset_revision_id: string
      order_key: string
      created_at: string
    }
    const actRow = db
      .prepare('SELECT id, name, prompt_document, default_settings FROM acts WHERE id = ?')
      .get<ActRow>(storyboardAct.applied_act_id)
    if (!actRow) {
      throw new AppError('CONFLICT', 'The board act points at an applied act that no longer exists')
    }
    const actDocument = parseDocument(actRow.prompt_document, logger, `act ${actRow.id}`)
    addMentions(actDocument)

    const ownerIds: string[] = [actRow.id]
    const sceneRows = db
      .prepare('SELECT * FROM scenes WHERE act_id = ? ORDER BY order_key, id')
      .all<SceneRow>(actRow.id)
    const appliedScenes = sceneRows.map((scene) => {
      const sceneDocument = parseDocument(scene.prompt_document, logger, `scene ${scene.id}`)
      addMentions(sceneDocument)
      ownerIds.push(scene.id)
      const slotRows = db
        .prepare('SELECT * FROM clip_slots WHERE scene_id = ? ORDER BY order_key, id')
        .all<SlotRow>(scene.id)
      return {
        id: scene.id,
        name: scene.name,
        orderKey: scene.order_key,
        promptDocument: sceneDocument,
        defaultSettings: parseDefaults(scene.default_settings, logger, `scene ${scene.id}`),
        slots: slotRows.map((slot) => {
          const slotDocument = parseDocument(slot.prompt_document, logger, `slot ${slot.id}`)
          addMentions(slotDocument)
          ownerIds.push(slot.id)
          const takes = db
            .prepare(
              'SELECT id, asset_revision_id, order_key, created_at FROM clip_takes WHERE clip_slot_id = ? ORDER BY order_key, id'
            )
            .all<TakeRow>(slot.id)
          for (const take of takes) collector.addRevision(take.asset_revision_id)
          collector.addRevision(slot.active_asset_revision_id)
          collector.addAssetActive(slot.replacement_audio_asset_id)
          return {
            id: slot.id,
            name: slot.name,
            orderKey: slot.order_key,
            promptDocument: slotDocument,
            defaultSettings: parseDefaults(slot.settings_override, logger, `slot ${slot.id}`),
            audioPreference: slot.audio_preference,
            replacementAudioAssetId: slot.replacement_audio_asset_id,
            activeAssetRevisionId: slot.active_asset_revision_id,
            activeVideoTakeId: slot.active_video_take_id,
            takes: takes.map((take) => ({
              id: take.id,
              assetRevisionId: take.asset_revision_id,
              orderKey: take.order_key,
              createdAt: take.created_at
            }))
          }
        })
      }
    })
    applied = {
      act: {
        name: actRow.name,
        promptDocument: actDocument,
        defaultSettings: parseDefaults(actRow.default_settings, logger, `act ${actRow.id}`)
      },
      scenes: appliedScenes
    }

    interface BindingRow {
      owner_type: 'project' | 'act' | 'scene' | 'clip'
      owner_id: string
      role: string
      asset_revision_id: string
      source_entity_type: ReferenceEntityType | 'voice' | null
      source_entity_id: string | null
      source_view_id: string | null
      order_key: string
    }
    const placeholders = ownerIds.map(() => '?').join(', ')
    const bindingRows = db
      .prepare(
        `SELECT owner_type, owner_id, role, asset_revision_id, source_entity_type,
                source_entity_id, source_view_id, order_key
         FROM reference_bindings WHERE owner_id IN (${placeholders}) ORDER BY order_key, id`
      )
      .all<BindingRow>(...ownerIds)
    for (const binding of bindingRows) {
      if (binding.owner_type === 'project') continue
      collector.addRevision(binding.asset_revision_id)
      if (binding.source_entity_id && binding.source_entity_type !== 'voice') {
        entityIds.add(binding.source_entity_id)
      }
      referenceBindings.push({
        ownerType: binding.owner_type,
        ownerId: binding.owner_id,
        role: binding.role as PackagedAct['referenceBindings'][number]['role'],
        assetRevisionId: binding.asset_revision_id,
        sourceEntityType: binding.source_entity_type,
        sourceEntityId: binding.source_entity_id,
        sourceViewId: binding.source_view_id,
        orderKey: binding.order_key
      })
    }
  }

  return {
    act: {
      storyboard: { title: storyboardAct.title, summary: storyboardAct.summary, scenes },
      applied,
      referenceBindings
    },
    entityIds,
    title: storyboardAct.title
  }
}

async function writePackage(
  deps: ContentExportDependencies,
  manifestBody: Omit<ContentPackageManifest, 'assets' | 'notes'>,
  collector: AssetCollector,
  extraNotes: string[],
  outputPath: string,
  extension: '.falmmact' | '.falmmlib'
): Promise<string> {
  const finalPath = outputPath.endsWith(extension) ? outputPath : `${outputPath}${extension}`
  const tempPath = `${finalPath}.${process.pid}.${Date.now()}.part`
  const { assets, files, notes } = collector.collect(deps.projectPath)
  const openReadStream = deps.fileSystem?.createReadStream ?? createReadStream
  const openWriteStream = deps.fileSystem?.createWriteStream ?? createWriteStream

  // Missing MEDIA fails loudly (a package with silent holes is worse than no
  // package); a missing thumbnail merely degrades.
  const shippable: FileEntry[] = []
  for (const file of files) {
    try {
      const info = await stat(file.source)
      if (!info.isFile()) throw new Error('not a file')
      shippable.push(file)
    } catch {
      if (file.required) {
        throw new AppError('IO_ERROR', 'A referenced media file is missing on disk', {
          path: file.source
        })
      }
      notes.push(`A thumbnail was missing on disk and was left out (${file.archivePath})`)
    }
  }

  let zip: ZipFile | undefined
  let zipEnded = false
  let destination: WriteStream | undefined
  let destinationCompletion: Promise<void> | undefined
  const readStreams: ReadStream[] = []
  const hashingStreams: Transform[] = []
  try {
    await mkdir(dirname(finalPath), { recursive: true })
    const activeZip = new ZipFile()
    zip = activeZip
    const activeDestination = openWriteStream(tempPath, { flags: 'wx' })
    destination = activeDestination
    destinationCompletion = finished(activeDestination)
    void destinationCompletion.catch(() => undefined)
    activeZip.outputStream.pipe(activeDestination)
    activeZip.outputStream.once('error', (error) => activeDestination.destroy(error))
    const hashing: Promise<void>[] = []
    const measured = new Map<string, string>()

    for (const file of shippable) {
      const fileStat = await stat(file.source)
      const hash = createHash('sha256')
      const input = openReadStream(file.source)
      readStreams.push(input)
      hashing.push(
        new Promise<void>((resolveHash, rejectHash) => {
          const hashingStream = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              hash.update(chunk)
              callback(null, chunk)
            },
            flush(callback) {
              measured.set(file.archivePath, hash.digest('hex'))
              resolveHash()
              callback()
            }
          })
          hashingStreams.push(hashingStream)
          input.once('error', (error) => hashingStream.destroy(error))
          hashingStream.once('error', rejectHash)
          input.pipe(hashingStream)
          activeZip.addReadStream(hashingStream, file.archivePath, {
            size: fileStat.size,
            mtime: fileStat.mtime
          })
        })
      )
    }
    await Promise.all(hashing)

    // The manifest promises checksums the archive actually contains — measured
    // now, not trusted from rows that may predate on-disk corruption.
    const manifest: ContentPackageManifest = {
      ...manifestBody,
      assets: assets.map((asset) => ({
        ...asset,
        revisions: asset.revisions.map((revision) => ({
          ...revision,
          checksum: measured.get(`media/${revision.fileKey}`) ?? revision.checksum,
          thumbnailKey:
            revision.thumbnailKey && measured.has(`thumbnails/${revision.thumbnailKey}`)
              ? revision.thumbnailKey
              : null
        }))
      })),
      notes: [...extraNotes, ...notes]
    }
    activeZip.addBuffer(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), 'manifest.json')
    activeZip.end()
    zipEnded = true
    await destinationCompletion
    await rename(tempPath, finalPath)
    deps.logger.info('Content package exported', {
      projectId: deps.projectId,
      kind: manifest.kind,
      path: finalPath,
      assets: manifest.assets.length
    })
    return finalPath
  } catch (error) {
    for (const input of readStreams) input.destroy()
    for (const hashingStream of hashingStreams) hashingStream.destroy()
    if (zip && !zipEnded) {
      try {
        zip.end()
      } catch {
        // The output stream is destroyed below even if yazl refuses a second/end-state transition.
      }
    }
    const outputStream = zip?.outputStream as unknown as { destroy?: () => void } | undefined
    outputStream?.destroy?.()
    destination?.destroy()
    if (destinationCompletion) await destinationCompletion.catch(() => undefined)
    await rm(tempPath, { force: true }).catch(() => undefined)
    if (error instanceof AppError) throw error
    throw new AppError('IO_ERROR', 'Failed to export the content package', {
      path: finalPath,
      cause: error instanceof Error ? error.message : String(error)
    })
  }
}

function manifestBase(
  deps: ContentExportDependencies,
  kind: 'act' | 'library'
): Pick<ContentPackageManifest, 'format' | 'formatVersion' | 'kind' | 'appVersion' | 'createdAt' | 'source'> {
  return {
    format: CONTENT_PACKAGE_FORMAT,
    formatVersion: CONTENT_PACKAGE_VERSION,
    kind,
    appVersion: deps.appVersion,
    createdAt: (deps.now ?? (() => new Date()))().toISOString(),
    source: { projectId: deps.projectId, projectName: deps.projectName }
  }
}

export async function exportActPackage(
  deps: ContentExportDependencies,
  storyboardActId: string,
  outputPath: string
): Promise<{ path: string; title: string }> {
  const collector = new AssetCollector(deps.db)
  const { act, entityIds, title } = collectAct(deps, collector, storyboardActId)
  const entities = collectEntities(deps.db, collector, entityIds, deps.logger)
  // Deliberate v1 exclusions, stated where the importer will surface them.
  const notes = [
    'Editor timelines, narration sessions, and generation history do not travel with an act'
  ]
  const path = await writePackage(
    deps,
    {
      ...manifestBase(deps, 'act'),
      entities,
      voices: [],
      dialogueScripts: [],
      act
    },
    collector,
    notes,
    outputPath,
    '.falmmact'
  )
  return { path, title }
}

export async function exportLibraryPackage(
  deps: ContentExportDependencies,
  outputPath: string
): Promise<{ path: string }> {
  const collector = new AssetCollector(deps.db)
  const entities = collectEntities(deps.db, collector, null, deps.logger)
  const voices = collectVoices(deps.db, collector)

  // The user-facing Media library: what the user brought in themselves.
  // Generated takes belong to acts and travel with them instead.
  const importedAssets = deps.db
    .prepare("SELECT id FROM assets WHERE origin IN ('imported', 'recorded') ORDER BY created_at, id")
    .all<{ id: string }>()
  for (const { id } of importedAssets) collector.addAssetActive(id)

  interface ScriptRow {
    id: string
    name: string
  }
  interface LineRow {
    id: string
    script_id: string
    order_key: string
    character_id: string | null
    voice_revision_id: string | null
    text: string
    direction: string | null
  }
  const scripts = deps.db
    .prepare('SELECT id, name FROM dialogue_scripts ORDER BY created_at, id')
    .all<ScriptRow>()
  const dialogueScripts = scripts.map((script) => ({
    id: script.id,
    name: script.name,
    lines: deps.db
      .prepare('SELECT * FROM dialogue_lines WHERE script_id = ? ORDER BY order_key, id')
      .all<LineRow>(script.id)
      .map((line) => ({
        id: line.id,
        orderKey: line.order_key,
        characterId: line.character_id,
        voiceRevisionId: line.voice_revision_id,
        text: line.text,
        direction: line.direction
      }))
  }))

  const notes = [
    'Voice clones are re-created on first use in the new project (clone artifacts are project-local)'
  ]
  const path = await writePackage(
    deps,
    {
      ...manifestBase(deps, 'library'),
      entities,
      voices,
      dialogueScripts,
      act: null
    },
    collector,
    notes,
    outputPath,
    '.falmmlib'
  )
  return { path }
}
