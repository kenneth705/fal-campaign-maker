import { randomUUID } from 'node:crypto'
import { AppError } from '@shared/ipc/envelope'
import { requireRow, updateRequired } from './helpers'
import type { CommandHandlerMap, HandlerContext } from './types'

function requireAssemblyDocument(ctx: HandlerContext, editorDocumentId: string): string {
  const exists = ctx.db
    .prepare("SELECT 1 AS present FROM editor_documents WHERE id = ? AND kind = 'editor-model-v2'")
    .get(editorDocumentId)
  if (!exists) throw new AppError('NOT_FOUND', `Editor timeline ${editorDocumentId} was not found`)
  return editorDocumentId
}

export const assemblyHandlers = {
  'assembly.bind': (ctx, command) => {
    requireRow(ctx.db, 'clip_slots', command.clipSlotId, 'Clip slot')
    const documentId = requireAssemblyDocument(ctx, command.editorDocumentId)
    ctx.db
      .prepare('DELETE FROM assembly_bindings WHERE editor_document_id = ? AND clip_slot_id = ?')
      .run(documentId, command.clipSlotId)
    ctx.db
      .prepare(
        `INSERT INTO assembly_bindings
           (id, editor_document_id, clip_slot_id, timeline_item_id, fragment_group_id,
            pinned_take_id, timing_json, created_at, updated_at, timeline_item_ids, pinned)
         VALUES (?, ?, ?, ?, ?, NULL, '{}', ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        documentId,
        command.clipSlotId,
        command.timelineItemIds[0],
        command.clipSlotId,
        ctx.timestamp,
        ctx.timestamp,
        JSON.stringify(command.timelineItemIds),
        command.pinned ? 1 : 0
      )
  },
  'assembly.unbind': (ctx, command) => {
    const documentId = requireAssemblyDocument(ctx, command.editorDocumentId)
    updateRequired(
      ctx.db
        .prepare('DELETE FROM assembly_bindings WHERE editor_document_id = ? AND clip_slot_id = ?')
        .run(documentId, command.clipSlotId).changes,
      'Assembly binding',
      command.clipSlotId
    )
  },
  'assembly.setPinned': (ctx, command) => {
    const documentId = requireAssemblyDocument(ctx, command.editorDocumentId)
    updateRequired(
      ctx.db
        .prepare(
          `UPDATE assembly_bindings SET pinned = ?, updated_at = ?
           WHERE editor_document_id = ? AND clip_slot_id = ?`
        )
        .run(command.pinned ? 1 : 0, ctx.timestamp, documentId, command.clipSlotId).changes,
      'Assembly binding',
      command.clipSlotId
    )
  }
} satisfies Partial<CommandHandlerMap>
