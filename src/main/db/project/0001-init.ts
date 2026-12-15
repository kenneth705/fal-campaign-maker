import type { Migration } from '../migrations'

export const initProjectDatabase: Migration = {
  version: 1,
  name: 'project-initial-schema',
  destructive: false,
  up(db) {
    db.exec(`
      CREATE TABLE project_meta (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        prompt_document TEXT NOT NULL,
        default_settings TEXT NOT NULL,
        assembly_timeline_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TRIGGER project_meta_single_row
      BEFORE INSERT ON project_meta
      WHEN (SELECT COUNT(*) FROM project_meta) >= 1
      BEGIN
        SELECT RAISE(ABORT, 'project_meta permits exactly one row');
      END;

      CREATE TABLE acts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        name TEXT NOT NULL,
        order_key TEXT NOT NULL,
        prompt_document TEXT NOT NULL,
        default_settings TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE scenes (
        id TEXT PRIMARY KEY,
        act_id TEXT NOT NULL REFERENCES acts(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        order_key TEXT NOT NULL,
        prompt_document TEXT NOT NULL,
        default_settings TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE assets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        kind TEXT NOT NULL,
        display_name TEXT NOT NULL,
        origin TEXT NOT NULL,
        active_revision_id TEXT NULL REFERENCES asset_revisions(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE asset_revisions (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        checksum TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        width INTEGER NULL,
        height INTEGER NULL,
        duration_seconds REAL NULL,
        fps REAL NULL,
        has_audio INTEGER NULL,
        thumbnail_relative_path TEXT NULL,
        provenance TEXT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (asset_id, version)
      );

      CREATE TABLE clip_slots (
        id TEXT PRIMARY KEY,
        scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        order_key TEXT NOT NULL,
        prompt_document TEXT NOT NULL,
        settings_override TEXT NOT NULL,
        active_asset_revision_id TEXT NULL REFERENCES asset_revisions(id),
        active_video_take_id TEXT NULL REFERENCES clip_takes(id),
        audio_preference TEXT NOT NULL DEFAULT 'model-audio',
        replacement_audio_asset_id TEXT NULL REFERENCES assets(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE reference_bindings (
        id TEXT PRIMARY KEY,
        owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        role TEXT NOT NULL,
        asset_revision_id TEXT NOT NULL REFERENCES asset_revisions(id),
        source_entity_type TEXT NULL,
        source_entity_id TEXT NULL,
        source_view_id TEXT NULL,
        order_key TEXT NOT NULL
      );

      CREATE TABLE clip_takes (
        id TEXT PRIMARY KEY,
        clip_slot_id TEXT NOT NULL REFERENCES clip_slots(id) ON DELETE CASCADE,
        asset_revision_id TEXT NOT NULL REFERENCES asset_revisions(id),
        generation_job_id TEXT NULL REFERENCES generation_jobs(id),
        order_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE entities (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        default_view_id TEXT NULL REFERENCES entity_views(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE entity_views (
        id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        metadata TEXT NULL,
        active_revision_id TEXT NULL REFERENCES asset_revisions(id),
        order_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE voice_profiles (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        active_revision_id TEXT NULL REFERENCES voice_revisions(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE voice_assignments (
        voice_id TEXT NOT NULL REFERENCES voice_profiles(id) ON DELETE CASCADE,
        character_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (voice_id, character_id)
      );

      CREATE TABLE voice_revisions (
        id TEXT PRIMARY KEY,
        voice_id TEXT NOT NULL REFERENCES voice_profiles(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_audio_revision_ids TEXT NOT NULL,
        model_family_id TEXT NULL,
        provider_voice_id TEXT NULL,
        design_prompt TEXT NULL,
        provenance TEXT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (voice_id, version)
      );

      CREATE TABLE dialogue_scripts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE dialogue_lines (
        id TEXT PRIMARY KEY,
        script_id TEXT NOT NULL REFERENCES dialogue_scripts(id) ON DELETE CASCADE,
        order_key TEXT NOT NULL,
        character_id TEXT NULL REFERENCES entities(id),
        voice_revision_id TEXT NOT NULL REFERENCES voice_revisions(id),
        text TEXT NOT NULL,
        direction TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE audio_placements (
        id TEXT PRIMARY KEY,
        asset_revision_id TEXT NOT NULL REFERENCES asset_revisions(id),
        owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        start_seconds REAL NOT NULL DEFAULT 0,
        trim_start_seconds REAL NOT NULL DEFAULT 0,
        trim_end_seconds REAL NULL,
        loop INTEGER NOT NULL DEFAULT 0,
        volume REAL NOT NULL DEFAULT 1,
        fade_in_seconds REAL NOT NULL DEFAULT 0,
        fade_out_seconds REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE generation_jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        state TEXT NOT NULL,
        model_family_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        endpoint_schema_fingerprint TEXT NOT NULL,
        provider_input TEXT NOT NULL,
        fal_request_id TEXT NULL,
        progress REAL NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        error TEXT NULL,
        result_metadata TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT NULL,
        completed_at TEXT NULL
      );

      CREATE TABLE job_events (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES generation_jobs(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        event_type TEXT NOT NULL,
        details TEXT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE editor_documents (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project_meta(id) ON UPDATE CASCADE ON DELETE CASCADE,
        name TEXT NOT NULL,
        document_json TEXT NOT NULL,
        is_assembly INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE assembly_bindings (
        id TEXT PRIMARY KEY,
        editor_document_id TEXT NOT NULL REFERENCES editor_documents(id) ON DELETE CASCADE,
        clip_slot_id TEXT NOT NULL REFERENCES clip_slots(id) ON DELETE CASCADE,
        timeline_item_id TEXT NOT NULL,
        fragment_group_id TEXT NULL,
        pinned_take_id TEXT NULL REFERENCES clip_takes(id),
        timing_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (editor_document_id, timeline_item_id)
      );

      CREATE INDEX idx_acts_project_order ON acts(project_id, order_key);
      CREATE INDEX idx_scenes_act_order ON scenes(act_id, order_key);
      CREATE INDEX idx_clip_slots_scene_order ON clip_slots(scene_id, order_key);
      CREATE INDEX idx_reference_bindings_owner ON reference_bindings(owner_type, owner_id, order_key);
      CREATE INDEX idx_generation_jobs_state ON generation_jobs(state, created_at);
      CREATE INDEX idx_job_events_job_created ON job_events(job_id, created_at);
    `)
  }
}
