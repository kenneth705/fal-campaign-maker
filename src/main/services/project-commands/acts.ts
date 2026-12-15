import { documentFromPromptText, type ActRestore } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import {
  appendKey,
  assertIdsAvailable,
  insertAct,
  insertScene,
  insertSlot,
  updateRequired
} from './helpers'
import type { CommandHandlerMap } from './types'

function restoreAct(
  ctx: Parameters<CommandHandlerMap['act.restore']>[0],
  snapshot: ActRestore
): void {
  const { db } = ctx
  const ids = [
    snapshot.act.id,
    ...snapshot.scenes.flatMap(({ scene, slots }) => [scene.id, ...slots.map(({ id }) => id)])
  ]
  assertIdsAvailable(db, ids)
  if (snapshot.act.projectId !== ctx.projectId) {
    throw new AppError('CONFLICT', 'Restored act belongs to a different project')
  }
  insertAct(db, snapshot.act)
  for (const sceneSnapshot of snapshot.scenes) {
    if (sceneSnapshot.scene.actId !== snapshot.act.id) {
      throw new AppError('INVALID_INPUT', 'Restored scene does not belong to the restored act')
    }
    insertScene(db, sceneSnapshot.scene)
    for (const slot of sceneSnapshot.slots) {
      if (slot.sceneId !== sceneSnapshot.scene.id) {
        throw new AppError('INVALID_INPUT', 'Restored clip slot does not belong to its scene')
      }
      insertSlot(db, slot)
    }
  }
}

export const actHandlers = {
  'act.create': (ctx, command) => {
    const { db, projectId, timestamp } = ctx
    assertIdsAvailable(db, [command.actId])
    const name = ctx.validName(command.name, 'Act')
    const orderKey = command.orderKey ?? appendKey(db, 'acts', 'project_id', projectId)
    db.prepare(
      `INSERT INTO acts
         (id, project_id, name, order_key, prompt_document, default_settings, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', ?, ?)`
    ).run(
      command.actId,
      projectId,
      name,
      orderKey,
      documentFromPromptText(''),
      timestamp,
      timestamp
    )
  },
  'act.rename': (ctx, command) => {
    updateRequired(
      ctx.db
        .prepare('UPDATE acts SET name = ?, updated_at = ? WHERE id = ?')
        .run(ctx.validName(command.name, 'Act'), ctx.timestamp, command.actId).changes,
      'Act',
      command.actId
    )
  },
  'act.move': (ctx, command) => {
    updateRequired(
      ctx.db
        .prepare('UPDATE acts SET order_key = ?, updated_at = ? WHERE id = ?')
        .run(command.orderKey, ctx.timestamp, command.actId).changes,
      'Act',
      command.actId
    )
  },
  'act.delete': (ctx, command) => {
    updateRequired(
      ctx.db.prepare('DELETE FROM acts WHERE id = ?').run(command.actId).changes,
      'Act',
      command.actId
    )
  },
  'act.restore': (ctx, command) => restoreAct(ctx, command.snapshot)
} satisfies Partial<CommandHandlerMap>
