import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CompletionEvent } from '../../generation/queue'
import { SceneCardCoverage } from './scene-cards'

describe('SceneCardCoverage generation guards', () => {
  let db: Database.Database
  let emit: ReturnType<typeof vi.fn>
  let service: SceneCardCoverage
  let submitCount: number

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE storyboard_drafts (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, model_id TEXT, image_family_id TEXT);
      CREATE TABLE storyboard_acts (id TEXT PRIMARY KEY, draft_id TEXT);
      CREATE TABLE storyboard_scenes (id TEXT PRIMARY KEY, act_id TEXT, title TEXT, description TEXT);
      CREATE TABLE storyboard_clips (id TEXT PRIMARY KEY, scene_id TEXT, title TEXT, video_prompt TEXT, dialogue TEXT, monologue TEXT, duration_seconds REAL, entity_tags TEXT, order_key TEXT, applied_slot_id TEXT);
      CREATE TABLE reference_bindings (owner_type TEXT, owner_id TEXT, role TEXT);
      CREATE TABLE scene_cards (id TEXT PRIMARY KEY, scene_id TEXT, status TEXT);
      CREATE TABLE scene_setups (
        id TEXT PRIMARY KEY, card_id TEXT, code TEXT, name TEXT, kind TEXT, framing TEXT,
        eyeline TEXT, crop_rect TEXT, still_prompt TEXT, still_status TEXT, still_job_id TEXT,
        still_asset_revision_id TEXT, approved_revision_id TEXT, stale INTEGER, error TEXT,
        order_key TEXT, created_at TEXT, updated_at TEXT
      );
      CREATE TABLE generation_jobs (id TEXT PRIMARY KEY, state TEXT);
      INSERT INTO storyboard_drafts VALUES ('draft-1', 'project-1', 'ready', 'model-1', 'family-1');
      INSERT INTO storyboard_acts VALUES ('act-1', 'draft-1');
      INSERT INTO storyboard_scenes VALUES ('scene-1', 'act-1', 'Room', 'A room');
      INSERT INTO scene_cards VALUES ('card-1', 'scene-1', 'approved');
      INSERT INTO scene_setups VALUES (
        'setup-1', 'card-1', 'S1', 'Master', 'master', 'wide', 'inward', NULL,
        'A wide room', 'none', NULL, NULL, NULL, 0, NULL, 'U', 'now', 'now'
      );
    `)
    emit = vi.fn()
    submitCount = 0
    const options = {
      session: {
        getOpenProjectContext: () => ({ db }),
        getSnapshot: () => ({ project: { defaultSettings: {}, promptText: '' } })
      },
      entities: { list: () => [] },
      catalog: {
        listFamilies: () => [
          { id: 'family-1', displayName: 'Image', enabled: true, loraConfig: null }
        ],
        resolveEndpointForRequest: () => ({ endpointId: 'endpoint-1', capability: 'text-to-image' }),
        getEndpointMapping: () => ({
          controls: [{ control: 'prompt', path: 'prompt', schemaType: 'string' }]
        })
      },
      generation: {
        submit: () => {
          submitCount += 1
          const id = `job-${submitCount}`
          db.prepare('INSERT INTO generation_jobs VALUES (?, ?)').run(id, 'queued')
          return { id }
        }
      },
      imageJudge: { judgeImage: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      emit
    }
    service = new SceneCardCoverage(
      options as never,
      {} as never,
      {} as never,
      () => [],
      () => ({ videoModel: undefined, imageModel: undefined, screenwritingGuidance: '' })
    )
  })

  it('rejects a second still generation while the first job is active', () => {
    expect(() => service.generateSetupStill('project-1', 'setup-1')).not.toThrow()
    expect(() => service.generateSetupStill('project-1', 'setup-1')).toThrowError(
      expect.objectContaining({ code: 'CONFLICT' })
    )
    expect(submitCount).toBe(1)
  })

  it('lands completion-processing errors, clears the job, and emits an update', async () => {
    db.prepare("UPDATE scene_setups SET still_job_id = 'job-a', still_status = 'queued' WHERE id = 'setup-1'").run()
    const completion: CompletionEvent = {
      projectId: 'project-1', ownerType: 'scene-setup', ownerId: 'setup-1', jobId: 'job-a',
      batchId: null, state: 'succeeded', capability: 'text-to-image', familyId: 'family-1',
      provenance: {}, providerOutputMetadata: {}, resultAssetId: null
    }

    await expect(service.onGenerationCompletion(completion)).resolves.toBeUndefined()

    expect(db.prepare('SELECT still_status, still_job_id, error FROM scene_setups').get()).toEqual({
      still_status: 'failed',
      still_job_id: null,
      error: 'Setup job job-a has no result asset'
    })
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ phase: 'setup-still-updated' }))
  })
})
