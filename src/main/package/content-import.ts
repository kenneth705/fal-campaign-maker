import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { openPromise, type Entry, type ZipFile } from 'yauzl'
import {
  CONTENT_PACKAGE_VERSION,
  contentPackageManifestSchema,
  type ContentImportSummary
} from '@shared/content-package/manifest'
import {
  planContentImport,
  type ContentImportPlan,
  type TargetIndex
} from '@shared/content-package/import-plan'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'
import type { Logger } from '../services/logger'
import {
  isSymlink,
  parseJson,
  precheckDiskSpace,
  readEntryBuffer,
  validateEntryPath,
  type StatfsFunction
} from './import'

// Imports a .falmmact/.falmmlib content package into the OPEN project. Files
// are copied first (fresh unique names, so a failure only ever leaves files
// that the cleanup pass removes); rows land in ONE transaction.

export interface ContentImportDependencies {
  db: Database
  projectPath: string
  projectId: string
  workspaceRoot: string
  logger: Logger
  uuid?: () => string
  now?: () => Date
  statfs?: StatfsFunction
}

function allowedContentEntry(fileName: string): boolean {
  const path = fileName.replaceAll('\\', '/')
  return (
    path === 'manifest.json' ||
    /^media\/[^/]+$/.test(path) ||
    /^thumbnails\/[^/]+$/.test(path) ||
    path === 'media/' ||
    path === 'thumbnails/'
  )
}

function buildTargetIndex(db: Database, projectId: string): TargetIndex {
  const revisionsByChecksum = new Map<string, { assetId: string; revisionId: string }>()
  for (const row of db
    .prepare('SELECT id, asset_id, checksum, byte_size FROM asset_revisions')
    .all<{ id: string; asset_id: string; checksum: string; byte_size: number }>()) {
    // First-wins keeps the match deterministic when duplicates already exist.
    const key = `${row.checksum}:${row.byte_size}`
    if (!revisionsByChecksum.has(key)) {
      revisionsByChecksum.set(key, { assetId: row.asset_id, revisionId: row.id })
    }
  }

  const entitiesByKey = new Map<
    string,
    { entityId: string; viewsByLabel: Map<string, string>; lastViewOrderKey: string | null }
  >()
  for (const entity of db
    .prepare('SELECT id, type, name FROM entities ORDER BY created_at, id')
    .all<{ id: string; type: string; name: string }>()) {
    const views = db
      .prepare('SELECT id, label, order_key FROM entity_views WHERE entity_id = ? ORDER BY order_key, id')
      .all<{ id: string; label: string; order_key: string }>(entity.id)
    const viewsByLabel = new Map<string, string>()
    for (const view of views) {
      const key = view.label.trim().toLowerCase()
      if (!viewsByLabel.has(key)) viewsByLabel.set(key, view.id)
    }
    const key = `${entity.type}:${entity.name.trim().toLowerCase()}`
    if (!entitiesByKey.has(key)) {
      entitiesByKey.set(key, {
        entityId: entity.id,
        viewsByLabel,
        lastViewOrderKey: views.at(-1)?.order_key ?? null
      })
    }
  }

  const voicesByKey = new Map<
    string,
    { voiceId: string; revisionsByVersion: Map<number, string>; activeRevisionId: string | null }
  >()
  for (const voice of db
    .prepare('SELECT id, name, active_revision_id FROM voice_profiles ORDER BY created_at, id')
    .all<{ id: string; name: string; active_revision_id: string | null }>()) {
    const revisionsByVersion = new Map<number, string>()
    for (const revision of db
      .prepare('SELECT id, version FROM voice_revisions WHERE voice_id = ?')
      .all<{ id: string; version: number }>(voice.id)) {
      revisionsByVersion.set(revision.version, revision.id)
    }
    const key = voice.name.trim().toLowerCase()
    if (!voicesByKey.has(key)) {
      voicesByKey.set(key, {
        voiceId: voice.id,
        revisionsByVersion,
        activeRevisionId: voice.active_revision_id
      })
    }
  }

  const draft = db
    .prepare("SELECT id, status FROM storyboard_drafts WHERE status != 'archived'")
    .get<{ id: string; status: string }>()

  const lastActOrderKey =
    db
      .prepare('SELECT order_key FROM acts WHERE project_id = ? ORDER BY order_key DESC, id DESC LIMIT 1')
      .get<{ order_key: string }>(projectId)?.order_key ?? null
  const lastStoryboardActOrderKey = draft
    ? (db
        .prepare(
          'SELECT order_key FROM storyboard_acts WHERE draft_id = ? ORDER BY order_key DESC, id DESC LIMIT 1'
        )
        .get<{ order_key: string }>(draft.id)?.order_key ?? null)
    : null

  return {
    projectId,
    revisionsByChecksum,
    entitiesByKey,
    voicesByKey,
    draft: draft ?? null,
    lastActOrderKey,
    lastStoryboardActOrderKey
  }
}

function applyPlan(
  db: Database,
  projectId: string,
  plan: ContentImportPlan,
  timestamp: string
): void {
  for (const asset of plan.assets) {
    db.prepare(
      `INSERT INTO assets (id, project_id, kind, display_name, origin, active_revision_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(asset.id, projectId, asset.kind, asset.displayName, asset.origin, timestamp, timestamp)
  }
  for (const revision of plan.revisions) {
    db.prepare(
      `INSERT INTO asset_revisions (
         id, asset_id, version, relative_path, mime_type, checksum, byte_size,
         width, height, duration_seconds, fps, has_audio, thumbnail_relative_path,
         provenance, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      revision.id,
      revision.assetId,
      revision.version,
      revision.relativePath,
      revision.mimeType,
      revision.checksum,
      revision.byteSize,
      revision.width,
      revision.height,
      revision.durationSeconds,
      revision.fps,
      revision.hasAudio === null ? null : Number(revision.hasAudio),
      revision.thumbnailRelativePath,
      revision.provenance,
      timestamp
    )
  }
  for (const active of plan.assetActives) {
    db.prepare('UPDATE assets SET active_revision_id = ? WHERE id = ?').run(
      active.activeRevisionId,
      active.assetId
    )
  }

  for (const entity of plan.entities) {
    db.prepare(
      `INSERT INTO entities (id, project_id, type, name, description, color, default_view_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(
      entity.id,
      projectId,
      entity.type,
      entity.name,
      entity.description,
      entity.color,
      timestamp,
      timestamp
    )
  }
  for (const view of plan.views) {
    db.prepare(
      `INSERT INTO entity_views (id, entity_id, label, metadata, active_revision_id, order_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      view.id,
      view.entityId,
      view.label,
      view.metadata,
      view.activeRevisionId,
      view.orderKey,
      timestamp,
      timestamp
    )
  }
  for (const item of plan.entityDefaults) {
    db.prepare('UPDATE entities SET default_view_id = ? WHERE id = ?').run(
      item.defaultViewId,
      item.entityId
    )
  }

  for (const voice of plan.voices) {
    db.prepare(
      `INSERT INTO voice_profiles (id, project_id, name, description, active_revision_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`
    ).run(voice.id, projectId, voice.name, voice.description, timestamp, timestamp)
  }
  for (const revision of plan.voiceRevisions) {
    db.prepare(
      `INSERT INTO voice_revisions (
         id, voice_id, version, source, source_audio_revision_ids,
         model_family_id, provider_voice_id, design_prompt, provenance, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    ).run(
      revision.id,
      revision.voiceId,
      revision.version,
      revision.source,
      revision.sourceAudioRevisionIds,
      revision.modelFamilyId,
      revision.providerVoiceId,
      revision.designPrompt,
      timestamp
    )
  }
  for (const active of plan.voiceActives) {
    db.prepare('UPDATE voice_profiles SET active_revision_id = ? WHERE id = ?').run(
      active.activeRevisionId,
      active.voiceId
    )
  }
  for (const assignment of plan.voiceAssignments) {
    db.prepare(
      'INSERT OR IGNORE INTO voice_assignments (voice_id, character_id, created_at) VALUES (?, ?, ?)'
    ).run(assignment.voiceId, assignment.characterId, timestamp)
  }

  if (plan.hierarchy) {
    const h = plan.hierarchy
    db.prepare(
      `INSERT INTO acts (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      h.act.id,
      projectId,
      h.act.name,
      h.act.orderKey,
      h.act.promptDocument,
      h.act.defaultSettings,
      timestamp,
      timestamp
    )
    for (const scene of h.scenes) {
      db.prepare(
        `INSERT INTO scenes (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        scene.id,
        scene.actId,
        scene.name,
        scene.orderKey,
        scene.promptDocument,
        scene.defaultSettings,
        timestamp,
        timestamp
      )
    }
    for (const slot of h.slots) {
      db.prepare(
        `INSERT INTO clip_slots (
           id, scene_id, name, order_key, prompt_document, settings_override,
           active_asset_revision_id, active_video_take_id, audio_preference,
           replacement_audio_asset_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`
      ).run(
        slot.id,
        slot.sceneId,
        slot.name,
        slot.orderKey,
        slot.promptDocument,
        slot.settingsOverride,
        slot.audioPreference,
        slot.replacementAudioAssetId,
        timestamp,
        timestamp
      )
    }
    for (const take of h.takes) {
      db.prepare(
        `INSERT INTO clip_takes (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at)
         VALUES (?, ?, ?, NULL, ?, ?)`
      ).run(take.id, take.clipSlotId, take.assetRevisionId, take.orderKey, timestamp)
    }
    for (const active of h.slotActives) {
      // Imported takes arrive reviewed: confirmed = active, so a fresh import
      // is not a wall of NEW badges.
      db.prepare(
        'UPDATE clip_slots SET active_asset_revision_id = ?, active_video_take_id = ?, confirmed_video_take_id = ? WHERE id = ?'
      ).run(active.activeAssetRevisionId, active.activeVideoTakeId, active.activeVideoTakeId, active.slotId)
    }
    for (const binding of h.referenceBindings) {
      db.prepare(
        `INSERT INTO reference_bindings (
           id, owner_type, owner_id, role, asset_revision_id,
           source_entity_type, source_entity_id, source_view_id, order_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        binding.id,
        binding.ownerType,
        binding.ownerId,
        binding.role,
        binding.assetRevisionId,
        binding.sourceEntityType,
        binding.sourceEntityId,
        binding.sourceViewId,
        binding.orderKey
      )
    }
  }

  if (plan.storyboard) {
    const s = plan.storyboard
    if (s.createDraft) {
      db.prepare(
        `INSERT INTO storyboard_drafts (
           id, project_id, status, source_story, model_id, llm_raw_output, error,
           usage_input_tokens, usage_output_tokens, created_at, updated_at, applied_at
         ) VALUES (?, ?, 'applied', ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`
      ).run(s.createDraft.id, projectId, s.createDraft.sourceStory, s.createDraft.modelId, timestamp, timestamp, timestamp)
    }
    db.prepare(
      `INSERT INTO storyboard_acts (id, draft_id, title, summary, order_key, applied_act_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(s.act.id, s.draftId, s.act.title, s.act.summary, s.act.orderKey, s.act.appliedActId)
    for (const scene of s.scenes) {
      db.prepare(
        `INSERT INTO storyboard_scenes (id, act_id, title, description, order_key, applied_scene_id)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(scene.id, scene.actId, scene.title, scene.description, scene.orderKey, scene.appliedSceneId)
    }
    for (const clip of s.clips) {
      db.prepare(
        `INSERT INTO storyboard_clips (
           id, scene_id, order_key, title, video_prompt, image_prompt,
           video_prompt_document, image_prompt_document, image_role, dialogue, monologue,
           duration_seconds, entity_tags, edited, image_status, image_job_id,
           image_asset_revision_id, confirmed_image_revision_id, image_error,
           applied_slot_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)`
      ).run(
        clip.id,
        clip.sceneId,
        clip.orderKey,
        clip.title,
        clip.videoPrompt,
        clip.imagePrompt,
        clip.videoPromptDocument,
        clip.imagePromptDocument,
        clip.imageRole,
        clip.dialogue,
        clip.monologue,
        clip.durationSeconds,
        clip.entityTags,
        Number(clip.edited),
        clip.imageStatus,
        clip.imageAssetRevisionId,
        // Imported images arrive reviewed: confirmed = current.
        clip.imageAssetRevisionId,
        clip.appliedSlotId,
        timestamp,
        timestamp
      )
    }
  }

  for (const script of plan.dialogue.scripts) {
    db.prepare(
      'INSERT INTO dialogue_scripts (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(script.id, projectId, script.name, timestamp, timestamp)
  }
  for (const line of plan.dialogue.lines) {
    db.prepare(
      `INSERT INTO dialogue_lines (id, script_id, order_key, character_id, voice_revision_id, text, direction, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      line.id,
      line.scriptId,
      line.orderKey,
      line.characterId,
      line.voiceRevisionId,
      line.text,
      line.direction,
      timestamp,
      timestamp
    )
  }

  db.prepare('UPDATE project_meta SET updated_at = ? WHERE id = ?').run(timestamp, projectId)
}

export async function importContentPackage(
  deps: ContentImportDependencies,
  zipPath: string
): Promise<ContentImportSummary> {
  let zip: ZipFile | undefined
  const copied: string[] = []
  try {
    try {
      zip = await openPromise(zipPath, {
        autoClose: false,
        lazyEntries: true,
        decodeStrings: true,
        validateEntrySizes: true,
        strictFileNames: false
      })
    } catch (error) {
      throw new AppError('INVALID_INPUT', 'unsafe package', {
        cause: error instanceof Error ? error.message : String(error)
      })
    }

    const entries = new Map<string, Entry>()
    let uncompressedBytes = 0
    for await (const entry of zip.eachEntry()) {
      validateEntryPath(entry.fileName)
      const normalized = entry.fileName.replaceAll('\\', '/')
      if (isSymlink(entry) || !allowedContentEntry(normalized) || entries.has(normalized)) {
        throw new AppError('INVALID_INPUT', 'unsafe package', { path: entry.fileName })
      }
      entries.set(normalized, entry)
      uncompressedBytes += entry.uncompressedSize
      if (!Number.isSafeInteger(uncompressedBytes)) {
        throw new AppError('INVALID_INPUT', 'unsafe package', { reason: 'archive too large' })
      }
    }

    const manifestEntry = entries.get('manifest.json')
    if (!manifestEntry) {
      throw new AppError('INVALID_INPUT', 'unsafe package', { reason: 'manifest.json is missing' })
    }
    const manifest = parseJson(
      await readEntryBuffer(zip, manifestEntry, 50_000_000),
      'manifest.json',
      contentPackageManifestSchema
    )
    if (manifest.formatVersion > CONTENT_PACKAGE_VERSION) {
      throw new AppError('CONFLICT', 'This package was created by a newer version of the app', {
        formatVersion: manifest.formatVersion,
        supportedVersion: CONTENT_PACKAGE_VERSION
      })
    }

    // Every archive file must be declared by the manifest — an undeclared
    // payload is a smuggling vector, not a tolerable extra.
    const declared = new Set(['manifest.json'])
    for (const asset of manifest.assets) {
      for (const revision of asset.revisions) {
        declared.add(`media/${revision.fileKey}`)
        if (revision.thumbnailKey) declared.add(`thumbnails/${revision.thumbnailKey}`)
      }
    }
    for (const name of entries.keys()) {
      if (name.endsWith('/')) continue
      if (!declared.has(name)) {
        throw new AppError('INVALID_INPUT', 'unsafe package', {
          reason: 'archive contains a file the manifest does not declare',
          path: name
        })
      }
    }

    const target = buildTargetIndex(deps.db, deps.projectId)
    const plan = planContentImport(manifest, target, {
      uuid: deps.uuid ?? randomUUID,
      now: () => (deps.now ?? (() => new Date()))().toISOString()
    })

    await precheckDiskSpace(deps.workspaceRoot, uncompressedBytes, deps.statfs ?? statfs)

    // Files first: every destination name embeds a freshly-minted id, so 'wx'
    // can only collide with debris this very import created.
    for (const copy of plan.fileCopies) {
      const entry = entries.get(copy.sourceKey)
      if (!entry) {
        throw new AppError('INVALID_INPUT', 'unsafe package', {
          reason: 'a manifest file is missing from the archive',
          path: copy.sourceKey
        })
      }
      const destination = join(deps.projectPath, ...copy.destinationRelativePath.split('/'))
      await mkdir(join(destination, '..'), { recursive: true })
      const hash = createHash('sha256')
      const input = await zip.openReadStreamPromise(entry)
      const hashing = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk)
          callback(null, chunk)
        }
      })
      // Registered BEFORE the write: a pipeline that dies mid-stream (ENOSPC,
      // truncated zip) must still get its partial file cleaned up.
      copied.push(destination)
      await pipeline(input, hashing, createWriteStream(destination, { flags: 'wx' }))
      const actual = hash.digest('hex')
      if (copy.checksum && actual !== copy.checksum) {
        throw new AppError('IO_ERROR', 'Package checksum mismatch', {
          path: copy.sourceKey,
          expected: copy.checksum,
          actual
        })
      }
    }

    const timestamp = (deps.now ?? (() => new Date()))().toISOString()
    deps.db.transaction(() => applyPlan(deps.db, deps.projectId, plan, timestamp))

    deps.logger.info('Content package imported', {
      projectId: deps.projectId,
      kind: manifest.kind,
      path: zipPath,
      summary: plan.summary
    })
    return plan.summary
  } catch (error) {
    await Promise.allSettled(copied.map((path) => rm(path, { force: true })))
    if (error instanceof AppError) throw error
    throw new AppError('IO_ERROR', 'Failed to import the content package', {
      path: zipPath,
      cause: error instanceof Error ? error.message : String(error)
    })
  } finally {
    zip?.close()
  }
}
