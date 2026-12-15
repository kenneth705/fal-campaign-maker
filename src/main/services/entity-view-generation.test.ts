import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CompletionEvent } from '../generation/queue'
import type { EntityViewGenerationOutcome } from './entity-view-generation'
import { EntityViewGenerationService } from './entity-view-generation'

const event = (assetId: string | null): CompletionEvent => ({
  projectId: 'project-1',
  ownerType: 'entity-view',
  ownerId: 'view-1',
  jobId: 'job-a',
  batchId: null,
  state: 'succeeded',
  capability: 'text-to-image',
  familyId: 'family-1',
  provenance: {},
  providerOutputMetadata: {},
  resultAssetId: assetId
})

describe('EntityViewGenerationService completion guards', () => {
  let db: Database.Database
  let adopt: ReturnType<typeof vi.fn>
  let outcomes: EntityViewGenerationOutcome[]
  let service: EntityViewGenerationService

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE entity_views (id TEXT PRIMARY KEY, pending_generation_job_id TEXT, updated_at TEXT);
      CREATE TABLE assets (id TEXT PRIMARY KEY, project_id TEXT, active_revision_id TEXT);
      INSERT INTO entity_views VALUES ('view-1', 'job-a', 'now');
      INSERT INTO assets VALUES ('asset-1', 'project-1', 'revision-1');
    `)
    adopt = vi.fn().mockResolvedValue({ revision: { id: 'adopted-revision' } })
    outcomes = []
    service = new EntityViewGenerationService({
      session: { getOpenProjectContext: () => ({ db }) },
      entities: { adoptViewImageFromMedia: adopt },
      catalog: {},
      generation: {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      onOutcome: (outcome: EntityViewGenerationOutcome) => outcomes.push(outcome)
    } as never)
  })

  it('does not adopt or report success for a completion superseded by a newer job', async () => {
    db.prepare('UPDATE entity_views SET pending_generation_job_id = ? WHERE id = ?')
      .run('job-b', 'view-1')

    await expect(service.onGenerationCompletion(event('asset-1'))).resolves.toBeUndefined()

    expect(adopt).not.toHaveBeenCalled()
    expect(outcomes).toEqual([])
    expect(db.prepare('SELECT pending_generation_job_id AS id FROM entity_views').get()).toEqual({
      id: 'job-b'
    })
  })

  it('does not report success when the pending job is replaced mid-adoption', async () => {
    adopt.mockImplementation(async () => {
      // Simulate job B superseding job A's pending slot while job A's adoption is in flight
      // (i.e. during the await inside adoptViewImageFromMedia, after the pre-adoption guard passed).
      db.prepare('UPDATE entity_views SET pending_generation_job_id = ? WHERE id = ?')
        .run('job-b', 'view-1')
      return { revision: { id: 'adopted-revision' } }
    })

    await expect(service.onGenerationCompletion(event('asset-1'))).resolves.toBeUndefined()

    expect(adopt).toHaveBeenCalledTimes(1)
    expect(outcomes).toEqual([])
    expect(db.prepare('SELECT pending_generation_job_id AS id FROM entity_views').get()).toEqual({
      id: 'job-b'
    })
  })

  it('lands completion-processing errors as a guarded failed outcome', async () => {
    await expect(service.onGenerationCompletion(event(null))).resolves.toBeUndefined()

    expect(db.prepare('SELECT pending_generation_job_id AS id FROM entity_views').get()).toEqual({
      id: null
    })
    expect(outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-a', viewId: 'view-1', outcome: 'failed' })
    ])
  })

  it('preserves object-specific qualities when composing a referenced prop view', () => {
    const prompt = (
      service as unknown as {
        composePrompt(input: unknown): string
      }
    ).composePrompt({
      entity: {
        id: '00000000-0000-4000-8000-000000000001',
        projectId: '00000000-0000-4000-8000-000000000002',
        type: 'prop',
        name: 'Brass Key',
        description: 'A salt-worn brass key.',
        color: null,
        defaultViewId: null,
        createdAt: 'now',
        updatedAt: 'now'
      },
      view: {
        id: '00000000-0000-4000-8000-000000000003',
        entityId: '00000000-0000-4000-8000-000000000001',
        label: 'In hand',
        metadata: {},
        activeRevisionId: null,
        orderKey: 'a0',
        createdAt: 'now',
        updatedAt: 'now'
      },
      styleText: '',
      referenceRevisionId: '00000000-0000-4000-8000-000000000004'
    })

    expect(prompt).toContain(
      "Image 1 is the approved master view of Brass Key. Preserve from Image 1: the object's shape, material, scale, wear, palette, and rendering style — exactly. Render a different view: In hand. Do not copy Image 1's composition."
    )
  })
})
