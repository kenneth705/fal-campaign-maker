import { randomUUID } from 'node:crypto'
import type { Migration } from '../migrations'

export const namedEditorTimelinesMigration: Migration = {
  version: 14,
  name: 'named-editor-timelines',
  destructive: false,
  up(db) {
    db.exec(`
      DROP INDEX idx_editor_documents_project_kind;
      CREATE UNIQUE INDEX idx_editor_documents_v1_kind
        ON editor_documents(project_id, kind) WHERE kind = 'editor-model';
      CREATE UNIQUE INDEX idx_editor_documents_v2_name
        ON editor_documents(project_id, name) WHERE kind = 'editor-model-v2';
    `)

    const existing = db
      .prepare("SELECT id, body FROM editor_documents WHERE kind = 'editor-model-v2'")
      .get<{ id: string; body: string | null }>()
    if (existing) {
      const documentId = randomUUID()
      db.prepare(
        "UPDATE editor_documents SET id = ?, name = 'Timeline 1' WHERE id = 'editor-model-v2'"
      ).run(documentId)
      // Re-point only the bindings whose timeline items actually live in the v2
      // document. A project that used the LEGACY editor after v2 has binding
      // rows describing v1 items — blanket re-pointing those would strip the
      // legacy editor of its bindings AND hand v2 references to items it does
      // not contain. Ambiguous rows (ids in neither document) go to v2, the
      // live editor, whose stale-heal re-inserts them on the next assemble.
      const v2ClipIds = new Set<string>()
      try {
        const parsed = JSON.parse(existing.body ?? '') as {
          timeline?: { clips?: Array<{ id?: unknown }> }
        }
        for (const clip of parsed.timeline?.clips ?? []) {
          if (typeof clip.id === 'string') v2ClipIds.add(clip.id)
        }
      } catch {
        // Unparseable body: fall through with an empty set — every binding is
        // then "ambiguous" and lands on the v2 document, the pre-review plan.
      }
      const bindings = db
        .prepare('SELECT id, timeline_item_ids FROM assembly_bindings')
        .all<{ id: string; timeline_item_ids: string }>()
      const repoint = db.prepare('UPDATE assembly_bindings SET editor_document_id = ? WHERE id = ?')
      for (const binding of bindings) {
        let itemIds: string[] = []
        try {
          const parsed = JSON.parse(binding.timeline_item_ids) as unknown
          if (Array.isArray(parsed)) itemIds = parsed.filter((id): id is string => typeof id === 'string')
        } catch {
          // Malformed member list: treat as ambiguous (v2).
        }
        // v2 members → v2; no members / no discriminator → v2 (live editor
        // heals). Real member ids that match nothing in the v2 document are v1
        // items — those rows stay on the legacy assembly row.
        const inV2 = itemIds.some((id) => v2ClipIds.has(id))
        if (inV2 || itemIds.length === 0 || v2ClipIds.size === 0) {
          repoint.run(documentId, binding.id)
        }
      }
    }

    db.exec(`
      DROP INDEX idx_assembly_bindings_slot;
      CREATE UNIQUE INDEX idx_assembly_bindings_doc_slot
        ON assembly_bindings(editor_document_id, clip_slot_id);
    `)
  }
}
