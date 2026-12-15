import { documentFromPromptText } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { updateRequired } from './helpers'
import type { CommandHandlerMap, HandlerContext } from './types'

function updatePromptDocument(
  ctx: HandlerContext,
  command: { ownerType: 'project' | 'act' | 'scene' | 'slot'; ownerId: string },
  document: string
): void {
  if (command.ownerType === 'project') {
    if (command.ownerId !== ctx.projectId) {
      throw new AppError('NOT_FOUND', `Project ${command.ownerId} is not open`)
    }
    ctx.db
      .prepare('UPDATE project_meta SET prompt_document = ?, updated_at = ? WHERE id = ?')
      .run(document, ctx.timestamp, ctx.projectId)
    return
  }
  const [table, id] =
    command.ownerType === 'act'
      ? ['acts', command.ownerId]
      : command.ownerType === 'scene'
        ? ['scenes', command.ownerId]
        : ['clip_slots', command.ownerId]
  updateRequired(
    ctx.db
      .prepare(`UPDATE ${table} SET prompt_document = ?, updated_at = ? WHERE id = ?`)
      .run(document, ctx.timestamp, id).changes,
    command.ownerType,
    id
  )
}

export const layerHandlers = {
  'layer.setDefaults': (ctx, command) => {
    const serialized = JSON.stringify(command.defaults)
    if (command.ownerType === 'project') {
      if (command.ownerId !== ctx.projectId) {
        throw new AppError('NOT_FOUND', `Project ${command.ownerId} is not open`)
      }
      updateRequired(
        ctx.db
          .prepare('UPDATE project_meta SET default_settings = ?, updated_at = ? WHERE id = ?')
          .run(serialized, ctx.timestamp, ctx.projectId).changes,
        'Project',
        ctx.projectId
      )
      return
    }
    const [table, column, label] =
      command.ownerType === 'act'
        ? ['acts', 'default_settings', 'Act']
        : command.ownerType === 'scene'
          ? ['scenes', 'default_settings', 'Scene']
          : ['clip_slots', 'settings_override', 'Clip slot']
    updateRequired(
      ctx.db
        .prepare(`UPDATE ${table} SET ${column} = ?, updated_at = ? WHERE id = ?`)
        .run(serialized, ctx.timestamp, command.ownerId).changes,
      label,
      command.ownerId
    )
  },
  'layer.setPromptText': (ctx, command) => {
    updatePromptDocument(ctx, command, documentFromPromptText(command.text))
  },
  'layer.setPromptDocument': (ctx, command) => {
    updatePromptDocument(ctx, command, JSON.stringify(command.document))
  }
} satisfies Partial<CommandHandlerMap>
