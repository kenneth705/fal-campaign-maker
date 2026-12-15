import type { AudioPlacementTarget } from '@shared/domain/audio'
import type { Database } from '../db/driver'

export interface AudioPlacementRow {
  id: string
  project_id: string
  target_kind: AudioPlacementTarget['kind']
  clip_slot_id: string | null
  start_clip_slot_id: string | null
  end_clip_slot_id: string | null
  scene_id: string | null
  asset_id: string
  trim_start_seconds: number
  trim_end_seconds: number | null
  loop: number
  volume: number
  fade_in_seconds: number
  fade_out_seconds: number
  order_key: string
  created_at: string
  updated_at: string
}

export class AudioRepository {
  constructor(private readonly db: Database) {}

  listPlacements(): AudioPlacementRow[] {
    return this.db
      .prepare('SELECT * FROM audio_placements ORDER BY order_key, id')
      .all<AudioPlacementRow>()
  }
}
