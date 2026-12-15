import type { ClipSlot } from '@shared/domain/hierarchy'
import type { Database } from '../db/driver'

export interface SlotRow {
  id: string
  scene_id: string
  name: string
  order_key: string
  prompt_document: string
  settings_override: string
  audio_preference: ClipSlot['audioPreference']
  replacement_audio_asset_id: string | null
  active_asset_revision_id: string | null
  active_video_take_id: string | null
  confirmed_video_take_id: string | null
  created_at: string
  updated_at: string
}

export class SlotsRepository {
  constructor(private readonly db: Database) {}

  list(): SlotRow[] {
    return this.db.prepare('SELECT * FROM clip_slots ORDER BY order_key, id').all<SlotRow>()
  }
}
