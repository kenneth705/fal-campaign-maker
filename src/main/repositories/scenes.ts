import type { Database } from '../db/driver'

export interface SceneRow {
  id: string
  act_id: string
  name: string
  order_key: string
  prompt_document: string
  default_settings: string
  created_at: string
  updated_at: string
}

export class ScenesRepository {
  constructor(private readonly db: Database) {}

  list(): SceneRow[] {
    return this.db.prepare('SELECT * FROM scenes ORDER BY order_key, id').all<SceneRow>()
  }
}
