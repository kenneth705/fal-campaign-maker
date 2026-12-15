import type { Migration } from '../migrations'

// What a "clone → speak" model gives back when it clones a voice sample: a
// provider voice id (MiniMax) or a speaker-embedding URL (Qwen). Cached so a
// voice is cloned once per model rather than on every line of narration.
//
// Keyed by ENDPOINT, not family: Qwen's embeddings are version-locked — an
// embedding made by clone-voice/1.7b is rejected by text-to-speech/0.6b.
export const voiceCloneArtifactsMigration: Migration = {
  version: 13,
  name: 'voice-clone-artifacts',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE voice_clone_artifacts (
        voice_revision_id TEXT NOT NULL REFERENCES voice_revisions(id) ON DELETE CASCADE,
        speech_endpoint_id TEXT NOT NULL,
        artifact TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (voice_revision_id, speech_endpoint_id)
      );
    `)
  }
}
