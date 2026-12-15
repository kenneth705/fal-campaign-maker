import type { Migration } from '../migrations'

export const assemblyBindingsMigration: Migration = {
  version: 6,
  name: 'assembly-binding-groups-and-pinning',
  destructive: false,
  up(db) {
    db.exec(`
      ALTER TABLE assembly_bindings
        ADD COLUMN timeline_item_ids TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE assembly_bindings
        ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
    `)
    const rows = db
      .prepare(
        `SELECT id, clip_slot_id, timeline_item_id, pinned_take_id
       FROM assembly_bindings ORDER BY clip_slot_id, created_at, id`
      )
      .all<{
        id: string
        clip_slot_id: string
        timeline_item_id: string
        pinned_take_id: string | null
      }>()
    const groups = new Map<string, typeof rows>()
    for (const row of rows)
      groups.set(row.clip_slot_id, [...(groups.get(row.clip_slot_id) ?? []), row])
    for (const group of groups.values()) {
      const keeper = group[0]
      if (!keeper) continue
      db.prepare('UPDATE assembly_bindings SET timeline_item_ids = ?, pinned = ? WHERE id = ?').run(
        JSON.stringify(group.map(({ timeline_item_id }) => timeline_item_id)),
        group.some(({ pinned_take_id }) => pinned_take_id !== null) ? 1 : 0,
        keeper.id
      )
      for (const duplicate of group.slice(1)) {
        db.prepare('DELETE FROM assembly_bindings WHERE id = ?').run(duplicate.id)
      }
    }
    db.exec('CREATE UNIQUE INDEX idx_assembly_bindings_slot ON assembly_bindings(clip_slot_id);')
  }
}
