import type { Database } from '../../db/driver'
import type { Act, ClipSlot, Scene } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'

export function appendKey(
  db: Database,
  table: string,
  parentColumn: string,
  parentId: string
): string {
  const last = db
    .prepare(
      `SELECT order_key FROM ${table} WHERE ${parentColumn} = ? ORDER BY order_key DESC, id DESC LIMIT 1`
    )
    .get<{ order_key: string }>(parentId)
  return keyBetween(last?.order_key ?? null, null)
}

export function requireRow(db: Database, table: string, id: string, label: string): void {
  if (!db.prepare(`SELECT 1 AS present FROM ${table} WHERE id = ?`).get(id)) {
    throw new AppError('NOT_FOUND', `${label} ${id} was not found`)
  }
}

export function updateRequired(changes: number, label: string, id: string): void {
  if (changes === 0) throw new AppError('NOT_FOUND', `${label} ${id} was not found`)
}

export function assertIdsAvailable(db: Database, ids: string[]): void {
  if (new Set(ids).size !== ids.length) {
    throw new AppError('CONFLICT', 'Restore snapshot contains duplicate ids')
  }
  for (const id of ids) {
    for (const table of ['acts', 'scenes', 'clip_slots']) {
      if (db.prepare(`SELECT 1 AS present FROM ${table} WHERE id = ?`).get(id)) {
        throw new AppError('CONFLICT', `Cannot insert ${id}; the id already exists`)
      }
    }
  }
}

export function assertDialogueIdsAvailable(db: Database, ids: string[]): void {
  if (new Set(ids).size !== ids.length) {
    throw new AppError('CONFLICT', 'Dialogue restore snapshot contains duplicate ids')
  }
  for (const id of ids) {
    for (const table of ['dialogue_scripts', 'dialogue_lines']) {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) {
        throw new AppError('CONFLICT', `Cannot insert ${id}; the id already exists`)
      }
    }
  }
}

export function insertAct(db: Database, act: Act): void {
  db.prepare(
    `INSERT INTO acts
       (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    act.id,
    act.projectId,
    act.name,
    act.orderKey,
    JSON.stringify(act.promptDocument),
    JSON.stringify(act.defaultSettings),
    act.createdAt,
    act.updatedAt
  )
}

export function insertScene(db: Database, scene: Scene): void {
  db.prepare(
    `INSERT INTO scenes
       (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    scene.id,
    scene.actId,
    scene.name,
    scene.orderKey,
    JSON.stringify(scene.promptDocument),
    JSON.stringify(scene.defaultSettings),
    scene.createdAt,
    scene.updatedAt
  )
}

export function insertSlot(db: Database, slot: ClipSlot): void {
  db.prepare(
    `INSERT INTO clip_slots
       (id, scene_id, name, order_key, prompt_document, settings_override,
        active_asset_revision_id, active_video_take_id, confirmed_video_take_id,
        audio_preference, replacement_audio_asset_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    slot.id,
    slot.sceneId,
    slot.name,
    slot.orderKey,
    JSON.stringify(slot.promptDocument),
    JSON.stringify(slot.defaultSettings),
    slot.activeAssetRevisionId,
    slot.activeVideoTakeId,
    slot.confirmedVideoTakeId,
    slot.audioPreference,
    slot.replacementAudioAssetId,
    slot.createdAt,
    slot.updatedAt
  )
}
