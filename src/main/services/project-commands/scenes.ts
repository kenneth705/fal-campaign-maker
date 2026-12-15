import { documentFromPromptText, type SceneRestore } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import {
  appendKey,
  assertIdsAvailable,
  insertScene,
  insertSlot,
  requireRow,
  updateRequired
} from './helpers'
import type { CommandHandlerMap, HandlerContext } from './types'

function restoreScene(ctx: HandlerContext, snapshot: SceneRestore): void {
  const { db } = ctx
  requireRow(db, 'acts', snapshot.scene.actId, 'Act')
  assertIdsAvailable(db, [snapshot.scene.id, ...snapshot.slots.map(({ id }) => id)])
  insertScene(db, snapshot.scene)
  for (const slot of snapshot.slots) {
    if (slot.sceneId !== snapshot.scene.id) {
      throw new AppError('INVALID_INPUT', 'Restored clip slot does not belong to its scene')
    }
    insertSlot(db, slot)
  }
}

export const sceneHandlers = {
  'scene.create': (ctx, command) => {
    const { db, timestamp } = ctx
    requireRow(db, 'acts', command.actId, 'Act')
    assertIdsAvailable(db, [command.sceneId])
    const name = ctx.validName(command.name, 'Scene')
    const orderKey = command.orderKey ?? appendKey(db, 'scenes', 'act_id', command.actId)
    db.prepare(
      `INSERT INTO scenes
         (id, act_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', ?, ?)`
    ).run(
      command.sceneId,
      command.actId,
      name,
      orderKey,
      documentFromPromptText(''),
      timestamp,
      timestamp
    )
  },
  'scene.rename': (ctx, command) => {
    updateRequired(
      ctx.db
        .prepare('UPDATE scenes SET name = ?, updated_at = ? WHERE id = ?')
        .run(ctx.validName(command.name, 'Scene'), ctx.timestamp, command.sceneId).changes,
      'Scene',
      command.sceneId
    )
  },
  'scene.move': (ctx, command) => {
    requireRow(ctx.db, 'acts', command.actId, 'Act')
    updateRequired(
      ctx.db
        .prepare('UPDATE scenes SET act_id = ?, order_key = ?, updated_at = ? WHERE id = ?')
        .run(command.actId, command.orderKey, ctx.timestamp, command.sceneId).changes,
      'Scene',
      command.sceneId
    )
  },
  'scene.delete': (ctx, command) => {
    updateRequired(
      ctx.db.prepare('DELETE FROM scenes WHERE id = ?').run(command.sceneId).changes,
      'Scene',
      command.sceneId
    )
  },
  'scene.restore': (ctx, command) => restoreScene(ctx, command.snapshot)
} satisfies Partial<CommandHandlerMap>
