import type { AudioPlacement, AudioPlacementTarget } from '@shared/domain/audio'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'
import { requireRow, updateRequired } from './helpers'
import type { CommandHandlerMap, HandlerContext } from './types'

function validateAudioAsset(ctx: HandlerContext, assetId: string): void {
  const asset = ctx.db
    .prepare('SELECT kind FROM assets WHERE id = ? AND project_id = ?')
    .get<{ kind: string }>(assetId, ctx.projectId)
  if (!asset) throw new AppError('NOT_FOUND', `Asset ${assetId} was not found`)
  if (asset.kind !== 'audio') {
    throw new AppError('INVALID_INPUT', `Asset ${assetId} is not an audio asset`)
  }
}

function validateAudioTarget(ctx: HandlerContext, target: AudioPlacementTarget): void {
  if (target.kind === 'project') {
    requireRow(ctx.db, 'project_meta', ctx.projectId, 'Project')
    return
  }
  if (target.kind === 'scene') {
    requireRow(ctx.db, 'scenes', target.sceneId, 'Scene')
    return
  }
  if (target.kind === 'clip') {
    requireRow(ctx.db, 'clip_slots', target.clipSlotId, 'Clip slot')
    return
  }
  const slots = ctx.db
    .prepare('SELECT id, scene_id FROM clip_slots WHERE id IN (?, ?)')
    .all<{ id: string; scene_id: string }>(target.startClipSlotId, target.endClipSlotId)
  if (slots.length !== new Set([target.startClipSlotId, target.endClipSlotId]).size) {
    throw new AppError('NOT_FOUND', 'One or more audio range clip slots were not found')
  }
  // Cross-scene ranges are not part of the placement semantics in spec §9.3.
  if (new Set(slots.map(({ scene_id }) => scene_id)).size !== 1) {
    throw new AppError('INVALID_INPUT', 'Audio range endpoints must be in the same scene')
  }
}

function audioTargetColumns(target: AudioPlacementTarget): {
  clipSlotId: string | null
  startClipSlotId: string | null
  endClipSlotId: string | null
  sceneId: string | null
} {
  return {
    clipSlotId: target.kind === 'clip' ? target.clipSlotId : null,
    startClipSlotId: target.kind === 'range' ? target.startClipSlotId : null,
    endClipSlotId: target.kind === 'range' ? target.endClipSlotId : null,
    sceneId: target.kind === 'scene' ? target.sceneId : null
  }
}

function appendAudioPlacementKey(ctx: HandlerContext): string {
  const last = ctx.db
    .prepare('SELECT order_key FROM audio_placements ORDER BY order_key DESC, id DESC LIMIT 1')
    .get<{ order_key: string }>()
  return keyBetween(last?.order_key ?? null, null)
}

function restoreAudioPlacement(ctx: HandlerContext, placement: AudioPlacement): void {
  if (placement.projectId !== ctx.projectId) {
    throw new AppError('CONFLICT', 'Restored audio placement belongs to a different project')
  }
  if (ctx.db.prepare('SELECT 1 FROM audio_placements WHERE id = ?').get(placement.id)) {
    throw new AppError('CONFLICT', `Audio placement ${placement.id} already exists`)
  }
  validateAudioAsset(ctx, placement.assetId)
  validateAudioTarget(ctx, placement.target)
  const target = audioTargetColumns(placement.target)
  ctx.db
    .prepare(
      `INSERT INTO audio_placements (
         id, project_id, target_kind, clip_slot_id, start_clip_slot_id, end_clip_slot_id,
         scene_id, asset_id, trim_start_seconds, trim_end_seconds, loop, volume,
         fade_in_seconds, fade_out_seconds, order_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      placement.id,
      placement.projectId,
      placement.target.kind,
      target.clipSlotId,
      target.startClipSlotId,
      target.endClipSlotId,
      target.sceneId,
      placement.assetId,
      placement.trimStartSeconds,
      placement.trimEndSeconds,
      Number(placement.loop),
      placement.volume,
      placement.fadeInSeconds,
      placement.fadeOutSeconds,
      placement.orderKey,
      placement.createdAt,
      placement.updatedAt
    )
}

export const audioHandlers = {
  'audio.place': (ctx, command) => {
    if (ctx.db.prepare('SELECT 1 FROM audio_placements WHERE id = ?').get(command.placementId)) {
      throw new AppError('CONFLICT', `Audio placement ${command.placementId} already exists`)
    }
    validateAudioAsset(ctx, command.assetId)
    validateAudioTarget(ctx, command.target)
    const orderKey = command.orderKey ?? appendAudioPlacementKey(ctx)
    const target = audioTargetColumns(command.target)
    ctx.db
      .prepare(
        `INSERT INTO audio_placements (
           id, project_id, target_kind, clip_slot_id, start_clip_slot_id, end_clip_slot_id,
           scene_id, asset_id, trim_start_seconds, trim_end_seconds, loop, volume,
           fade_in_seconds, fade_out_seconds, order_key, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, 1, 0, 0, ?, ?, ?)`
      )
      .run(
        command.placementId,
        ctx.projectId,
        command.target.kind,
        target.clipSlotId,
        target.startClipSlotId,
        target.endClipSlotId,
        target.sceneId,
        command.assetId,
        orderKey,
        ctx.timestamp,
        ctx.timestamp
      )
  },
  'audio.updatePlacement': (ctx, command) => {
    const fields: string[] = []
    const values: unknown[] = []
    const mappings = [
      ['trimStartSeconds', 'trim_start_seconds'],
      ['trimEndSeconds', 'trim_end_seconds'],
      ['loop', 'loop'],
      ['volume', 'volume'],
      ['fadeInSeconds', 'fade_in_seconds'],
      ['fadeOutSeconds', 'fade_out_seconds']
    ] as const
    for (const [property, column] of mappings) {
      if (Object.hasOwn(command.patch, property)) {
        fields.push(`${column} = ?`)
        const value = command.patch[property]
        values.push(typeof value === 'boolean' ? Number(value) : value)
      }
    }
    fields.push('updated_at = ?')
    values.push(ctx.timestamp, command.placementId)
    updateRequired(
      ctx.db.prepare(`UPDATE audio_placements SET ${fields.join(', ')} WHERE id = ?`).run(...values)
        .changes,
      'Audio placement',
      command.placementId
    )
  },
  'audio.remove': (ctx, command) => {
    updateRequired(
      ctx.db.prepare('DELETE FROM audio_placements WHERE id = ?').run(command.placementId).changes,
      'Audio placement',
      command.placementId
    )
  },
  'audio.restore': (ctx, command) => restoreAudioPlacement(ctx, command.snapshot)
} satisfies Partial<CommandHandlerMap>
