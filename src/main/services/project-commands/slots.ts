import { documentFromPromptText, type ClipSlot } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { appendKey, assertIdsAvailable, insertSlot, requireRow, updateRequired } from './helpers'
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

function assertSlotHasNoAudioPlacements(ctx: HandlerContext, slotId: string): void {
  const blockers = ctx.db
    .prepare(
      `SELECT id, target_kind AS targetKind FROM audio_placements
       WHERE clip_slot_id = ? OR start_clip_slot_id = ? OR end_clip_slot_id = ?
       ORDER BY order_key, id`
    )
    .all<{ id: string; targetKind: string }>(slotId, slotId, slotId)
  if (blockers.length > 0) {
    throw new AppError('CONFLICT', 'Clip slot is referenced by audio placements', { blockers })
  }
}

function assertRangePlacementMoveAllowed(
  ctx: HandlerContext,
  slotId: string,
  sceneId: string
): void {
  const blockers = ctx.db
    .prepare(
      `SELECT ap.id FROM audio_placements ap
       LEFT JOIN clip_slots start_slot ON start_slot.id = ap.start_clip_slot_id
       LEFT JOIN clip_slots end_slot ON end_slot.id = ap.end_clip_slot_id
       WHERE ap.target_kind = 'range'
         AND ((ap.start_clip_slot_id = ? AND end_slot.scene_id <> ?)
           OR (ap.end_clip_slot_id = ? AND start_slot.scene_id <> ?))`
    )
    .all<{ id: string }>(slotId, sceneId, slotId, sceneId)
  if (blockers.length > 0) {
    throw new AppError('CONFLICT', 'Moving this clip would create a cross-scene audio range', {
      blockers
    })
  }
}

function restoreSlot(ctx: HandlerContext, slot: ClipSlot): void {
  requireRow(ctx.db, 'scenes', slot.sceneId, 'Scene')
  assertIdsAvailable(ctx.db, [slot.id])
  insertSlot(ctx.db, slot)
}

export const slotHandlers = {
  'slot.create': (ctx, command) => {
    const { db, timestamp } = ctx
    requireRow(db, 'scenes', command.sceneId, 'Scene')
    assertIdsAvailable(db, [command.slotId])
    const name = ctx.validName(command.name, 'Clip slot')
    const orderKey = command.orderKey ?? appendKey(db, 'clip_slots', 'scene_id', command.sceneId)
    db.prepare(
      `INSERT INTO clip_slots
         (id, scene_id, name, order_key, prompt_document, settings_override,
          audio_preference, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', 'model-audio', ?, ?)`
    ).run(
      command.slotId,
      command.sceneId,
      name,
      orderKey,
      documentFromPromptText(''),
      timestamp,
      timestamp
    )
  },
  'slot.rename': (ctx, command) => {
    updateRequired(
      ctx.db
        .prepare('UPDATE clip_slots SET name = ?, updated_at = ? WHERE id = ?')
        .run(ctx.validName(command.name, 'Clip slot'), ctx.timestamp, command.slotId).changes,
      'Clip slot',
      command.slotId
    )
  },
  'slot.move': (ctx, command) => {
    requireRow(ctx.db, 'scenes', command.sceneId, 'Scene')
    assertRangePlacementMoveAllowed(ctx, command.slotId, command.sceneId)
    updateRequired(
      ctx.db
        .prepare('UPDATE clip_slots SET scene_id = ?, order_key = ?, updated_at = ? WHERE id = ?')
        .run(command.sceneId, command.orderKey, ctx.timestamp, command.slotId).changes,
      'Clip slot',
      command.slotId
    )
  },
  'slot.delete': (ctx, command) => {
    assertSlotHasNoAudioPlacements(ctx, command.slotId)
    updateRequired(
      ctx.db.prepare('DELETE FROM clip_slots WHERE id = ?').run(command.slotId).changes,
      'Clip slot',
      command.slotId
    )
  },
  'slot.restore': (ctx, command) => restoreSlot(ctx, command.snapshot),
  'slot.setActiveRevision': (ctx, command) => {
    const revision = ctx.db
      .prepare(
        `SELECT r.id FROM asset_revisions r
         JOIN assets a ON a.id = r.asset_id
         WHERE r.id = ? AND a.project_id = ?`
      )
      .get<{ id: string }>(command.revisionId, ctx.projectId)
    if (!revision) {
      throw new AppError('NOT_FOUND', `Asset revision ${command.revisionId} was not found`)
    }
    updateRequired(
      ctx.db
        .prepare(
          `UPDATE clip_slots
           SET active_asset_revision_id = ?,
               active_video_take_id = COALESCE(
                 (SELECT id FROM clip_takes
                  WHERE clip_slot_id = ? AND asset_revision_id = ?
                  ORDER BY order_key, id LIMIT 1),
                 active_video_take_id
               ),
               updated_at = ?
           WHERE id = ?`
        )
        .run(command.revisionId, command.slotId, command.revisionId, ctx.timestamp, command.slotId)
        .changes,
      'Clip slot',
      command.slotId
    )
  },
  'slot.setAudioPreference': (ctx, command) => {
    requireRow(ctx.db, 'clip_slots', command.slotId, 'Clip slot')
    if (command.preference === 'replacement' || command.preference === 'mix') {
      if (!command.replacementAudioAssetId) {
        throw new AppError(
          'INVALID_INPUT',
          `${command.preference} audio preference requires a replacement audio asset`
        )
      }
    }
    if (command.replacementAudioAssetId) validateAudioAsset(ctx, command.replacementAudioAssetId)
    ctx.db
      .prepare(
        `UPDATE clip_slots
         SET audio_preference = ?, replacement_audio_asset_id = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        command.preference,
        command.replacementAudioAssetId ?? null,
        ctx.timestamp,
        command.slotId
      )
  }
} satisfies Partial<CommandHandlerMap>
