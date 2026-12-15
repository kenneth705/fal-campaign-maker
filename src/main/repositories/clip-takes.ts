import type { Database } from '../db/driver'

export interface ClipTakeRow {
  id: string
  clip_slot_id: string
  asset_revision_id: string
  generation_job_id: string | null
  order_key: string
  created_at: string
  active_video_take_id: string | null
  duration_seconds: number | null
  width: number | null
  height: number | null
  fps: number | null
  has_audio: number | null
}

export class ClipTakesRepository {
  constructor(private readonly db: Database) {}

  list(projectId: string, clipSlotId: string): ClipTakeRow[] {
    return this.db
      .prepare(
        `SELECT ct.id, ct.clip_slot_id, ct.asset_revision_id, ct.generation_job_id,
                ct.order_key, ct.created_at, cs.active_video_take_id,
                ar.duration_seconds, ar.width, ar.height, ar.fps, ar.has_audio
         FROM clip_slots cs
         JOIN scenes s ON s.id = cs.scene_id
         JOIN acts a ON a.id = s.act_id
         JOIN project_meta pm ON pm.id = a.project_id
         JOIN clip_takes ct ON ct.clip_slot_id = cs.id
         JOIN asset_revisions ar ON ar.id = ct.asset_revision_id
         WHERE pm.id = ? AND cs.id = ?
         ORDER BY ct.order_key ASC`
      )
      .all<ClipTakeRow>(projectId, clipSlotId)
  }
}
