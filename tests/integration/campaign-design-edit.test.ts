import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'
import { CampaignStore } from '@main/services/campaign/store'
import { CampaignService, type CampaignServiceDeps } from '@main/services/campaign/service'
import { createFakeAdapter } from '@main/generation/adapter'
import { compositionSchema, COMPOSITION_SCHEMA } from '@shared/campaign/composition'
import { DESIGN_FIXTURE } from '@shared/campaign/fixtures/design-fixture'
import { customPreset, type Deliverable } from '@shared/campaign'

/** WYSIWYG editor commits: design ops → change set → immutable revision → undo. */
describe('campaignApplyDesignOps (editor commits)', () => {
  let root: string
  let db: Database
  let store: CampaignStore
  let campaignId: string
  let service: CampaignService
  const documentId = 'doc-master-still'

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-design-edit-'))
    db = openDatabase(join(root, 'project.sqlite'))
    runMigrations(db, projectMigrations)
    store = new CampaignStore(db)
    campaignId = store.createCampaign({ projectId: 'project', name: 'Editor' }).id
    const design = DESIGN_FIXTURE
    const { width, height } = design.base
    const d: Deliverable = {
      id: 'master-still',
      campaignId,
      documentId,
      label: 'Master still',
      platform: 'Master',
      placement: 'Still master',
      presetId: null,
      rules: customPreset({ platform: 'Master', placement: 'Still master', kind: 'static', width, height }),
      kind: 'static',
      width,
      height,
      ratioClass: 'square',
      duration: 0,
      creativeVersion: 'A',
      isMaster: true,
      sort: -2
    }
    store.addDeliverable(
      d,
      compositionSchema.parse({
        schema: COMPOSITION_SCHEMA,
        id: documentId,
        deliverableId: d.id,
        layoutFamily: 'design',
        output: { kind: 'static', width, height, fps: 30, duration: 0 },
        background: design.background.color,
        layers: [],
        design
      })
    )
    const noop = () => undefined
    service = new CampaignService({
      session: { getOpenProjectContext: () => ({ db, projectPath: root }) },
      generation: { registerCompletionHandler: noop },
      adapter: createFakeAdapter({ pollsToComplete: 1, fixtureFor: () => '' }),
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      settings: { get: () => undefined, set: noop },
      emit: noop,
      media: { listAssets: () => [] },
      library: { listAssets: () => [], listFonts: () => [] },
      model: 'test-model'
    } as unknown as CampaignServiceDeps)
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  const headline = () => store.getDocument(documentId).doc.design!.layers.find((l) => l.id === 'headline')!

  it('writes one new revision per commit, is idempotent per change-set id, and undoes', () => {
    const input = {
      changeSetId: 'edit-1',
      documentId,
      expectedRevision: 1,
      request: 'Edited headline text',
      ops: [{ op: 'setText' as const, layerId: 'headline', text: 'Faster than thought.' }]
    }
    service.applyDesignOps('project', input)
    expect(store.getDocument(documentId).revision).toBe(2)
    expect(headline().text).toBe('Faster than thought.')

    // Replay (double click, retried IPC): recorded result, no third revision.
    service.applyDesignOps('project', input)
    expect(store.getDocument(documentId).revision).toBe(2)

    service.applyDesignOps('project', {
      changeSetId: 'edit-2',
      documentId,
      expectedRevision: 2,
      request: 'Moved headline',
      ops: [{ op: 'setBox', layerId: 'headline', box: { x: 10, y: 20 } }]
    })
    expect(headline().box).toMatchObject({ x: 10, y: 20, w: 60, h: 18 })

    const state = service.undo('project', 'edit-2')
    expect(store.getDocument(documentId).revision).toBe(4)
    expect(headline().box).toMatchObject({ x: 6, y: 60 })
    expect(headline().text).toBe('Faster than thought.')
    const undo = state.changeSets.find((c) => c.undoOf === 'edit-2')!
    expect(undo).toBeTruthy()

    // Redo = undo the undo.
    service.undo('project', undo.id)
    expect(headline().box).toMatchObject({ x: 10, y: 20 })
    expect(store.getChangeSet('edit-1')?.summary.join(' ')).toMatch(/headline text/)
  })

  it('rejects a stale expected revision and invalid ops without writing', () => {
    service.applyDesignOps('project', {
      changeSetId: 'a',
      documentId,
      expectedRevision: 1,
      request: 'x',
      ops: [{ op: 'setVisible', layerId: 'logo', visible: false }]
    })
    expect(() =>
      service.applyDesignOps('project', {
        changeSetId: 'b',
        documentId,
        expectedRevision: 1,
        request: 'x',
        ops: [{ op: 'setText', layerId: 'headline', text: 'stale' }]
      })
    ).toThrow(/changed after revision 1/)
    expect(() =>
      service.applyDesignOps('project', {
        changeSetId: 'c',
        documentId,
        expectedRevision: 2,
        request: 'x',
        ops: [{ op: 'setText', layerId: 'nope', text: 'x' }]
      })
    ).toThrow(/could not be applied: unknown layer nope/)
    expect(() =>
      service.applyDesignOps('project', {
        changeSetId: 'd',
        documentId,
        expectedRevision: 2,
        request: 'x',
        ops: [{ op: 'setStyle', layerId: 'headline', style: { color: 'url(x)' } }]
      })
    ).toThrow(/could not be applied/)
    expect(store.getDocument(documentId).revision).toBe(2)
    expect(headline().text).toBe('Video at the speed\nof thought.')
  })
})
