import { AppError } from '@shared/ipc/envelope'
import { updateRequired } from './helpers'
import type { CommandHandlerMap } from './types'

export const audioSegmentHandlers = {
  'audioSegment.setCharacter': (ctx, command) => {
    if (command.characterId !== null) {
      const entity = ctx.db
        .prepare('SELECT type FROM entities WHERE id = ? AND project_id = ?')
        .get<{ type: string }>(command.characterId, ctx.projectId)
      if (!entity) throw new AppError('NOT_FOUND', `Entity ${command.characterId} was not found`)
      if (entity.type !== 'character') {
        throw new AppError('INVALID_INPUT', 'Dialogue segments can only be tagged with characters')
      }
    }
    updateRequired(
      ctx.db
        .prepare(
          `UPDATE audio_dialogue_segments SET character_id = ?
           WHERE id = ? AND disassembly_id IN (
             SELECT id FROM audio_disassemblies WHERE project_id = ?
           )`
        )
        .run(command.characterId, command.segmentId, ctx.projectId).changes,
      'Audio dialogue segment',
      command.segmentId
    )
  }
} satisfies Partial<CommandHandlerMap>
