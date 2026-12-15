import { initialKeys } from '@shared/util/order-key'
import type { Migration } from '../migrations'

export const generationJobOrderMigration: Migration = {
  version: 24,
  name: 'generation-job-order',
  destructive: false,
  up(db) {
    db.exec('ALTER TABLE generation_jobs ADD COLUMN order_key TEXT')

    const rows = db
      .prepare('SELECT id FROM generation_jobs ORDER BY created_at, rowid')
      .all<{ id: string }>()
    const keys = initialKeys(rows.length)
    const update = db.prepare('UPDATE generation_jobs SET order_key = ? WHERE id = ?')
    for (const [index, row] of rows.entries()) update.run(keys[index], row.id)

    db.exec('CREATE INDEX idx_generation_jobs_order ON generation_jobs (project_id, order_key)')
  }
}
