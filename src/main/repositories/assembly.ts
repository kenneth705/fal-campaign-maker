import type { Database } from '../db/driver'

export interface AssemblyBindingRow {
  editor_document_id: string
  clip_slot_id: string
  timeline_item_ids: string
  pinned: number
}

export class AssemblyRepository {
  constructor(private readonly db: Database) {}

  listBindings(): AssemblyBindingRow[] {
    return this.db
      .prepare(
        `SELECT binding.editor_document_id, binding.clip_slot_id,
                binding.timeline_item_ids, binding.pinned
         FROM assembly_bindings binding
         INNER JOIN editor_documents document ON document.id = binding.editor_document_id
         WHERE document.kind = 'editor-model-v2'
         ORDER BY binding.editor_document_id, binding.clip_slot_id,
                  binding.created_at, binding.id`
      )
      .all<AssemblyBindingRow>()
  }
}
