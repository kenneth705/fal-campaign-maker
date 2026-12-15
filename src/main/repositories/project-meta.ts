import type { Database } from '../db/driver'

export interface ProjectRow {
  id: string
  name: string
  prompt_document: string
  default_settings: string
}

export class ProjectMetaRepository {
  constructor(private readonly db: Database) {}

  get(): ProjectRow | undefined {
    return this.db
      .prepare('SELECT id, name, prompt_document, default_settings FROM project_meta')
      .get<ProjectRow>()
  }
}
