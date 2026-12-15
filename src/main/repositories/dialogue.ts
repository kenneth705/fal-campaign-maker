import type { Database } from '../db/driver'

export interface DialogueScriptRow {
  id: string
  project_id: string
  name: string
  created_at: string
  updated_at: string
}

export interface DialogueLineRow {
  id: string
  script_id: string
  order_key: string
  character_id: string | null
  voice_revision_id: string | null
  text: string
  direction: string | null
}

export class DialogueRepository {
  constructor(private readonly db: Database) {}

  listScripts(): DialogueScriptRow[] {
    return this.db
      .prepare('SELECT * FROM dialogue_scripts ORDER BY created_at, id')
      .all<DialogueScriptRow>()
  }

  listLines(): DialogueLineRow[] {
    return this.db
      .prepare('SELECT * FROM dialogue_lines ORDER BY script_id, order_key, id')
      .all<DialogueLineRow>()
  }
}
