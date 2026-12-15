import type { Migration } from '../migrations'

/**
 * Persists resumable clip-audio stem separation and its diarized dialogue
 * segments so provider work survives restarts and character tags stay editable.
 */
export const audioDisassemblyMigration: Migration = {
  version: 19,
  name: 'audio-disassembly',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE audio_disassemblies (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        clip_slot_id TEXT NULL REFERENCES clip_slots(id) ON DELETE SET NULL,
        source_revision_id TEXT NOT NULL REFERENCES asset_revisions(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed')),
        step TEXT NOT NULL CHECK (step IN ('extract','separate-speech','separate-music','ingest','transcribe','match','done')),
        extracted_audio_url TEXT NULL,
        dialogue_stem_url TEXT NULL,
        speech_residual_url TEXT NULL,
        music_stem_url TEXT NULL,
        sfx_residual_url TEXT NULL,
        dialogue_asset_id TEXT NULL REFERENCES assets(id) ON DELETE SET NULL,
        music_asset_id TEXT NULL REFERENCES assets(id) ON DELETE SET NULL,
        sfx_asset_id TEXT NULL REFERENCES assets(id) ON DELETE SET NULL,
        transcript_json TEXT NULL,
        error_message TEXT NULL,
        placed_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_audio_disassemblies_source_revision
        ON audio_disassemblies(source_revision_id);
      CREATE TABLE audio_dialogue_segments (
        id TEXT PRIMARY KEY,
        disassembly_id TEXT NOT NULL REFERENCES audio_disassemblies(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        start_seconds REAL NOT NULL,
        end_seconds REAL NOT NULL,
        speaker_key TEXT NOT NULL,
        text TEXT NOT NULL,
        character_id TEXT NULL REFERENCES entities(id) ON DELETE SET NULL,
        UNIQUE (disassembly_id, idx)
      );
    `)
  }
}
