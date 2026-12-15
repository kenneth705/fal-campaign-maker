import type { ReferenceBinding } from '@shared/domain/references'
import type { Database } from '../db/driver'

export interface ReferenceBindingRow {
  id: string
  owner_type: ReferenceBinding['ownerType']
  owner_id: string
  role: ReferenceBinding['role']
  asset_revision_id: string
  source_entity_type: ReferenceBinding['sourceEntityType'] | null
  source_entity_id: string | null
  source_view_id: string | null
  order_key: string
}

export class ReferencesRepository {
  constructor(private readonly db: Database) {}

  listBindings(): ReferenceBindingRow[] {
    return this.db
      .prepare('SELECT * FROM reference_bindings ORDER BY owner_id, order_key, id')
      .all<ReferenceBindingRow>()
  }
}
