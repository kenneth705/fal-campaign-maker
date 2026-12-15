import type { Database } from '../db/driver'

export interface EditorDocumentRow {
  body: string
  revision: number
}

export interface EditorDocumentSummaryRow {
  id: string
  name: string
  scope_type: 'film' | 'act' | 'custom' | null
  scope_id: string | null
  revision: number
  created_at: string
  updated_at: string
}

export class EditorDocumentsRepository {
  constructor(private readonly db: Database) {}

  list(projectId: string): EditorDocumentSummaryRow[] {
    return this.db
      .prepare(
        `SELECT id, name, scope_type, scope_id, revision, created_at, updated_at
         FROM editor_documents
         WHERE project_id = ? AND kind = 'editor-model-v2'
         ORDER BY created_at, id`
      )
      .all<EditorDocumentSummaryRow>(projectId)
  }

  getSummary(projectId: string, documentId: string): EditorDocumentSummaryRow | undefined {
    return this.db
      .prepare(
        `SELECT id, name, scope_type, scope_id, revision, created_at, updated_at
         FROM editor_documents
         WHERE project_id = ? AND id = ? AND kind = 'editor-model-v2'`
      )
      .get<EditorDocumentSummaryRow>(projectId, documentId)
  }

  get(projectId: string, documentId: string): EditorDocumentRow | undefined {
    return this.db
      .prepare(
        `SELECT body, revision FROM editor_documents
         WHERE project_id = ? AND id = ? AND kind = 'editor-model-v2'`
      )
      .get<EditorDocumentRow>(projectId, documentId)
  }
}
