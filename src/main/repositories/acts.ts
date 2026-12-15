import type { Database } from '../db/driver'

export interface ActRow {
  id: string
  project_id: string
  name: string
  order_key: string
  prompt_document: string
  default_settings: string
  created_at: string
  updated_at: string
}

export class ActsRepository {
  constructor(private readonly db: Database) {}

  list(): ActRow[] {
    return this.db.prepare('SELECT * FROM acts ORDER BY order_key, id').all<ActRow>()
  }
}
