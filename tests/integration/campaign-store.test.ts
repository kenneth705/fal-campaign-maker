import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'
import { CampaignStore } from '@main/services/campaign/store'
import { CampaignAssetsRepository } from '@main/services/campaign/assets-repo'
import { CampaignService } from '@main/services/campaign/service'
import { MediaPipeline, type PipelineDeps } from '@main/services/campaign/pipeline'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { vi } from 'vitest'
import { headsOf, historyOf } from '@shared/campaign/concept-versions'
import {
  buildComposition, canonicalJson, conceptSchema, contentHash, customPreset, emptyBrief,
  ratioClassOf, type CampaignComposition, type CompositionOp, type CreativeContent,
  type Deliverable, type TargetScope
} from '@shared/campaign'

const timestamp = '2026-09-29T12:00:00.000Z'
const content: CreativeContent = {
  headline: 'Experience the triangle', subhead: 'Fast. Affordable. Beautiful.', cta: 'Try H3 Max',
  palette: { background: '#000', text: '#fff', accent: '#7c5cff', ctaText: '#fff', dust: '#7c5cff', dustSecondary: null },
  fonts: {
    headline: { family: 'Inter', postscriptName: 'Inter-Medium', weight: 500 },
    body: { family: 'Inter', postscriptName: 'Inter-Regular', weight: 400 }
  },
  logo: { assetId: 'logo', revisionId: 'logo-r1', width: 400, height: 120 },
  triangle: true, dust: true, dustSeed: 42
}
const scale: CompositionOp = { op: 'scale', match: { roles: ['logo'] }, factor: 1.1 }
const statics: TargetScope = { kind: 'filter', mediaKind: 'static', expect: 'any' }

function fixture(campaignId: string, id: string, kind: 'static' | 'video', isMaster = false): {
  deliverable: Deliverable; doc: CampaignComposition
} {
  const width = kind === 'static' ? 1200 : 1080
  const height = kind === 'static' ? 1200 : 1920
  const output = { kind, width, height, fps: 30, duration: kind === 'static' ? 0 : 6,
    safeArea: [0.05, 0.05, 0.05, 0.05] as [number, number, number, number] }
  const deliverable: Deliverable = {
    id, campaignId, documentId: `doc-${id}`, label: `Deliverable ${id}`, platform: 'Facebook', placement: 'Feed',
    presetId: null, rules: customPreset({ platform: 'Facebook', placement: 'Feed', kind, width, height }),
    kind, width, height, ratioClass: ratioClassOf(width, height), duration: output.duration,
    creativeVersion: 'A', isMaster, sort: 0
  }
  return { deliverable, doc: buildComposition(content, { compositionId: deliverable.documentId,
    deliverableId: id, ratioClass: deliverable.ratioClass, output }) }
}

describe('CampaignStore', () => {
  let root: string
  let path: string
  let db: Database
  let store: CampaignStore
  let campaignId: string
  let counter = 0

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-store-'))
    path = join(root, 'project.sqlite')
    db = openDatabase(path)
    runMigrations(db, projectMigrations)
    store = new CampaignStore(db, () => timestamp, () => `generated-${++counter}`)
    campaignId = store.createCampaign({ projectId: 'project', name: 'H3 Max' }).id
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  function reopen(): void {
    db.close()
    db = openDatabase(path)
    store = new CampaignStore(db, () => timestamp, () => `generated-${++counter}`)
  }

  function addFour(): void {
    for (const [id, kind] of [['s1', 'static'], ['s2', 'static'], ['v1', 'video'], ['v2', 'video']] as const) {
      const f = fixture(campaignId, id, kind)
      store.addDeliverable(f.deliverable, f.doc)
    }
  }

  function rows(): unknown[] {
    return db.prepare(`SELECT * FROM campaign_document_revisions ORDER BY document_id, revision`).all()
  }

  function rawHead(id: string): unknown {
    return db.prepare(`SELECT r.* FROM campaign_document_revisions r JOIN campaign_documents d
      ON d.id = r.document_id AND d.head_revision = r.revision WHERE d.id = ?`).get(`doc-${id}`)
  }

  function edit(id = 'scale-statics'): ReturnType<CampaignStore['applyChangeSet']> {
    return store.applyChangeSet({ id, campaignId, request: 'Make the logo 10% bigger on all statics',
      scope: statics, targetIds: ['s1', 's2'], ops: [scale] })
  }

  it('0044 keeps removal history, excludes refs, protects current heads, and restores imports', async () => {
    db.prepare(`INSERT INTO project_meta (id, name, slug, schema_version, prompt_document, default_settings, assembly_timeline_id, created_at, updated_at)
      VALUES ('project', 'Test', 'test', 44, '', '{}', 'timeline', ?, ?)`).run(timestamp, timestamp)
    const assets = new CampaignAssetsRepository(db)
    const mediaRows: Array<{ asset: { id: string; kind: 'image' }; activeRevision: { id: string; checksum: string } }> = []
    const importFiles = vi.fn(async (_projectId: string, paths: string[]) => {
      const id = `import-${mediaRows.length + 1}`
      const checksum = createHash('sha256').update(paths[0]).digest('hex')
      db.prepare(`INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at)
        VALUES (?, 'project', 'image', ?, 'import', ?, ?)`).run(id, id, timestamp, timestamp)
      mediaRows.push({ asset: { id, kind: 'image' }, activeRevision: { id: `${id}-r1`, checksum } })
      return [{ ok: true, asset: { id } }]
    })
    const service = Object.create(CampaignService.prototype) as CampaignService
    Reflect.set(service, 'deps', { media: { importFiles, listAssets: () => mediaRows } })
    Reflect.set(service, 'context', () => ({ db, store, campaign: store.getCampaign('project'), assets, projectPath: root }))
    Reflect.set(service, 'notify', vi.fn())
    Reflect.set(service, 'changed', vi.fn())
    Reflect.set(service, 'busy', new Map())
    Reflect.set(service, 'brandFonts', () => [])
    Reflect.set(service, 'pipeline', new MediaPipeline({ media: { listAssets: () => mediaRows }, context: () => ({ store, campaign: store.getCampaign('project'), assets, projectPath: root }) } as unknown as PipelineDeps))
    const first = join(root, 'first.png')
    const second = join(root, 'second.png')
    writeFileSync(first, first)
    writeFileSync(second, second)
    await service.importAssets('project', 'reference', 'campaign', [first, second])
    expect(assets.list(campaignId)).toHaveLength(2)
    const removed = service.removeAssets('project', [{ kind: 'asset', id: 'import-1' }])
    expect(removed.assets.map((a) => a.assetId)).toEqual(['import-2'])
    expect(service['assetLines']('project').some((line: string) => line.includes('— first ('))).toBe(false)
    expect(service['assetLines']('project').some((line: string) => line.startsWith('reference: #second — second (image'))).toBe(true)
    const source = store.addSourceAttachment({ campaignId, sha256: createHash('sha256').update('notes').digest('hex'), originalName: 'notes.pdf', mime: 'application/pdf', relPath: 'sources/notes.pdf', ownerScope: 'campaign', derivedAssetId: null, derivedText: null, libraryAssetId: null })
    expect(service.state('project').sources.map((item) => item.id)).toContain(source.id)
    service.removeAssets('project', [{ kind: 'source', id: source.id }])
    expect(service.state('project').sources).toEqual([])
    expect(service['assetLines']('project')).not.toContain('source file: notes.pdf (application/pdf)')
    expect(() => db.prepare(`UPDATE campaign_asset_removals SET action = 'restore'`).run()).toThrow(/append-only/)
    expect(() => db.prepare(`DELETE FROM campaign_asset_removals`).run()).toThrow(/append-only/)
    db.prepare(`INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at)
      VALUES ('generated', 'project', 'image', 'generated', 'generated', ?, ?)`).run(timestamp, timestamp)
    assets.upsert({ assetId: 'generated', campaignId, role: 'background', slot: null, name: 'generated', source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null })
    const doc = fixture(campaignId, 'protected', 'static')
    store.addDeliverable(doc.deliverable, doc.doc)
    db.prepare(`INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at)
      VALUES ('logo', 'project', 'image', 'logo', 'import', ?, ?)`).run(timestamp, timestamp)
    assets.upsert({ assetId: 'logo', campaignId, role: 'logo', slot: null, name: 'logo.png', source: 'import', libraryAssetId: null, libraryRevisionId: null, jobId: null })
    service.removeAssets('project', [{ kind: 'asset', id: 'generated' }, { kind: 'asset', id: 'logo' }])
    expect(assets.list(campaignId).map((a) => a.assetId)).toContain('generated')
    expect(assets.list(campaignId).map((a) => a.assetId)).toContain('logo')
    await service.importAssets('project', 'reference', 'campaign', [first])
    expect(importFiles).toHaveBeenCalledTimes(2)
    expect(assets.listAll(campaignId).filter((a) => a.role === 'reference')).toHaveLength(2)
    expect(assets.list(campaignId).map((a) => a.assetId)).toContain('import-1')
    expect(db.prepare(`SELECT action FROM campaign_asset_removals WHERE ref_id = 'import-1' ORDER BY rowid`).all()).toEqual([{ action: 'remove' }, { action: 'restore' }])
  })

  it('A07 scales only statics once and preserves canonical bytes across reopen', () => {
    addFour()
    const videos = [rawHead('v1'), rawHead('v2')]
    const change = edit()
    expect(change.scopeLabel).toBe('All statics (2)')
    expect(change.before).toEqual({ 'doc-s1': 1, 'doc-s2': 1 })
    expect(change.after).toEqual({ 'doc-s1': 2, 'doc-s2': 2 })
    expect(edit()).toEqual(change)
    for (const id of ['s1', 's2']) {
      const head = store.getDocument(`doc-${id}`)
      expect(head.revision).toBe(2)
      expect(head.doc.layers.find((l) => l.id === 'logo')!.transform.scale).toBe(1.1)
      expect(store.listDocumentRevisions(`doc-${id}`)).toHaveLength(2)
    }
    expect([rawHead('v1'), rawHead('v2')]).toEqual(videos)
    const saved = rows()
    reopen()
    expect(rows()).toEqual(saved)
    expect(edit()).toEqual(change)
    expect(store.getDocument('doc-s1').doc.layers.find((l) => l.id === 'logo')!.transform.scale).toBe(1.1)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('A08 animates flyInLeft on videos without altering statics', () => {
    addFour()
    const originals = [rawHead('s1'), rawHead('s2')]
    store.applyChangeSet({ id: 'fly', campaignId, request: 'Fly the logo in on videos',
      scope: { kind: 'filter', mediaKind: 'video', expect: 'any' }, targetIds: ['v1', 'v2'],
      ops: [{ op: 'animate', match: { roles: ['logo'] }, preset: 'flyInLeft', start: 0, duration: 0.8, easing: 'easeOut' }] })
    for (const id of ['v1', 'v2']) {
      expect(store.getDocument(`doc-${id}`).revision).toBe(2)
      expect(store.getDocument(`doc-${id}`).doc.layers.find((l) => l.id === 'logo')!.tracks[0]?.source)
        .toContain('preset:flyInLeft')
    }
    expect([rawHead('s1'), rawHead('s2')]).toEqual(originals)
  })

  it('A09 changes a single selection and leaves all other hashes and revisions intact', () => {
    addFour()
    const originals = [rawHead('s2'), rawHead('v1'), rawHead('v2')]
    store.applyChangeSet({ id: 'one', campaignId, request: 'Only this one',
      scope: { kind: 'selection', deliverableIds: ['s1'] }, targetIds: ['s1'], ops: [scale] })
    expect(store.getDocument('doc-s1').revision).toBe(2)
    expect([rawHead('s2'), rawHead('v1'), rawHead('v2')]).toEqual(originals)
  })

  it('undo restores exact original bodies as new revisions atomically and refuses another undo', () => {
    addFour()
    const originals = ['s1', 's2'].map((id) => store.getDocument(`doc-${id}`))
    edit()
    const undo = store.undoChangeSet('scale-statics', 'undo')
    expect(undo.undoOf).toBe('scale-statics')
    expect(undo.after).toEqual({ 'doc-s1': 3, 'doc-s2': 3 })
    for (const original of originals) {
      const restored = store.getDocument(original.doc.id)
      expect(canonicalJson(restored.doc)).toBe(canonicalJson(original.doc))
      expect(restored.contentHash).toBe(original.contentHash)
      expect(store.listDocumentRevisions(original.doc.id)).toHaveLength(3)
    }
    const saved = rows()
    expect(store.undoChangeSet('scale-statics', 'undo')).toEqual(undo)
    expect(() => store.undoChangeSet('scale-statics', 'undo-again')).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    expect(rows()).toEqual(saved)
    expect(store.getChangeSet('scale-statics')?.status).toBe('undone')
    reopen()
    expect(store.getChangeSet('scale-statics')?.status).toBe('undone')
    expect(store.undoChangeSet('scale-statics', 'undo')).toEqual(undo)
  })

  it('supports sequential undo: apply A, apply B, undo B, undo A', () => {
    addFour()
    const original = store.getDocument('doc-s1')
    edit('a')
    store.applyChangeSet({ id: 'b', campaignId, request: 'Hide the logo', scope: statics, targetIds: ['s1', 's2'],
      ops: [{ op: 'setVisible', match: { roles: ['logo'] }, visible: false }] })
    store.undoChangeSet('b', 'undo-b')
    store.undoChangeSet('a', 'undo-a')
    const restored = store.getDocument('doc-s1')
    expect(restored.contentHash).toBe(original.contentHash)
    expect(store.getChangeSet('a')?.status).toBe('undone')
  })

  it('undo detects a later edit on the second target and writes nothing', () => {
    addFour()
    edit()
    const head = store.getDocument('doc-s2')
    store.commitRevision('doc-s2', head.revision, { ...head.doc, background: '#f00' }, null)
    const saved = rows()
    expect(() => store.undoChangeSet('scale-statics', 'blocked')).toThrow(expect.objectContaining({
      code: 'CONFLICT', message: expect.stringContaining('Deliverable s2')
    }))
    expect(rows()).toEqual(saved)
    expect(store.getChangeSet('blocked')).toBeNull()
    expect(store.getChangeSet('scale-statics')?.status).toBe('applied')
  })

  it('rolls back every undo revision when the second insert fails', () => {
    addFour()
    edit()
    const saved = rows()
    db.exec(`CREATE TRIGGER reject_second_undo BEFORE INSERT ON campaign_document_revisions
      WHEN NEW.document_id = 'doc-s2' AND NEW.revision = 3 BEGIN
        SELECT RAISE(ABORT, 'Injected second undo failure');
      END`)
    expect(() => store.undoChangeSet('scale-statics', 'failed-undo')).toThrow(/Injected second undo failure/)
    expect(rows()).toEqual(saved)
    expect(store.getDocument('doc-s1').revision).toBe(2)
    expect(store.getChangeSet('failed-undo')).toBeNull()
    expect(store.getChangeSet('scale-statics')?.status).toBe('applied')
  })

  it('CAS refuses a stale document head and does not insert a revision', () => {
    addFour()
    const original = store.getDocument('doc-s1')
    store.commitRevision('doc-s1', 1, { ...original.doc, background: '#123' }, null)
    expect(() => store.commitRevision('doc-s1', 1, original.doc, null))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    expect(store.listDocumentRevisions('doc-s1')).toHaveLength(2)
    expect(store.getDocument('doc-s1').doc.background).toBe('#123')
  })

  it('approvals stay on the exact revision and later edits are draft', () => {
    addFour()
    const approval = store.approve({ campaignId, subject: 'deliverable', subjectId: 's1', revision: 1, note: 'Ship it' })
    expect(approval.contentHash).toBe(store.getDocument('doc-s1').contentHash)
    expect(store.listDeliverableViews(campaignId).find((d) => d.id === 's1')?.status).toBe('approved')
    edit()
    expect(store.approvedRevision('doc-s1')).toBe(1)
    expect(store.listDeliverableViews(campaignId).find((d) => d.id === 's1')?.status).toBe('draft')
    expect(() => store.approve({ campaignId, subject: 'deliverable', subjectId: 'doc-s1', revision: 99 }))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    reopen()
    expect(store.listApprovals(campaignId)).toEqual([approval])
    expect(store.approvedRevision('doc-s1')).toBe(1)
  })

  function addMasterAndDerivative(): void {
    const master = fixture(campaignId, 'master', 'static', true)
    store.addDeliverable(master.deliverable, master.doc)
    const derivative = fixture(campaignId, 'derived', 'static')
    derivative.doc.dependsOn = { masterDocumentId: 'doc-master', masterRevision: 1 }
    store.addDeliverable(derivative.deliverable, derivative.doc)
  }

  it('stale detection compares master heads and persists after reopening', () => {
    addMasterAndDerivative()
    const master = store.getDocument('doc-master')
    store.commitRevision('doc-master', 1, { ...master.doc, background: '#456' }, null)
    const view = store.listDeliverableViews(campaignId).find((d) => d.id === 'derived')
    expect(view).toMatchObject({ status: 'stale', staleReason: 'Master still changed (r1 → r2)' })
    reopen()
    expect(store.listDeliverableViews(campaignId).find((d) => d.id === 'derived')).toEqual(view)
  })

  it('stale detection uses the master approval until another revision is approved', () => {
    addMasterAndDerivative()
    store.approve({ campaignId, subject: 'master-still', subjectId: 'doc-master', revision: 1 })
    const master = store.getDocument('doc-master')
    store.commitRevision('doc-master', 1, { ...master.doc, background: '#456' }, null)
    expect(store.listDeliverableViews(campaignId).find((d) => d.id === 'derived')?.status).toBe('draft')
    store.approve({ campaignId, subject: 'master-still', subjectId: 'doc-master', revision: 2 })
    expect(store.listDeliverableViews(campaignId).find((d) => d.id === 'derived')?.status).toBe('stale')
  })

  it('rejects crafted invalid operations and records nothing', () => {
    addFour()
    const saved = rows()
    const op = { op: 'setOpacity', match: { roles: ['logo'] }, opacity: 7 } as CompositionOp
    expect(() => store.applyChangeSet({ id: 'invalid', campaignId, request: 'Invalid opacity',
      scope: statics, targetIds: ['s1', 's2'], ops: [op] })).toThrow()
    expect(rows()).toEqual(saved)
    expect(store.listChangeSets(campaignId)).toEqual([])
  })

  it('rolls back an already edited target when a later target fails composition validation', () => {
    addFour()
    const second = store.getDocument('doc-s2')
    second.doc.layers.find((l) => l.id === 'logo')!.transform.scale = Number.MAX_VALUE
    store.commitRevision('doc-s2', 1, second.doc, null)
    const saved = rows()
    expect(() => edit('overflow')).toThrow()
    expect(rows()).toEqual(saved)
    expect(store.getDocument('doc-s1').revision).toBe(1)
    expect(store.getChangeSet('overflow')).toBeNull()
  })

  it('keeps pinned batch exceptions and does not add revisions for no-op edits', () => {
    addFour()
    const second = store.getDocument('doc-s2')
    second.doc.layers.find((l) => l.id === 'logo')!.pinned = true
    store.commitRevision('doc-s2', 1, second.doc, null)
    const pinned = rawHead('s2')
    const change = edit()
    expect(change.after).toEqual({ 'doc-s1': 2 })
    expect(change.skipped).toEqual([expect.stringContaining('pinned')])
    expect(rawHead('s2')).toEqual(pinned)
    const saved = rows()
    const noOp = store.applyChangeSet({ id: 'no-op', campaignId, request: 'No change', scope: statics,
      targetIds: ['s1', 's2'], ops: [{ ...scale, factor: 1 }] })
    expect(noOp.before).toEqual({})
    expect(rows()).toEqual(saved)
    store.applyChangeSet({ id: 'manual', campaignId, request: 'Edit pinned selection',
      scope: { kind: 'selection', deliverableIds: ['s2'] }, targetIds: ['s2'], ops: [scale] })
    expect(store.getDocument('doc-s2').doc.layers.find((l) => l.id === 'logo')!.transform.scale).toBe(1.1)
  })

  it('guards target scope and document identities, including soft-removed deliverables', () => {
    addFour()
    expect(() => store.applyChangeSet({ id: 'wrong-scope', campaignId, request: 'Statics only', scope: statics,
      targetIds: ['s1', 'v1'], ops: [scale] })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
    const f = fixture(campaignId, 'extra', 'static')
    expect(() => store.addDeliverable(f.deliverable, { ...f.doc, id: 'wrong' })).toThrow()
    expect(store.listDeliverables(campaignId)).toHaveLength(4)
    const before = rows()
    store.removeDeliverable('s2')
    expect(store.listDeliverables(campaignId)).toHaveLength(3)
    expect(store.getDocument('doc-s2').revision).toBe(1)
    expect(() => edit()).toThrow()
    expect(rows()).toEqual(before)
  })

  it('preserves briefs, messages, concept selection history and library pins', () => {
    expect(store.updateBrief(campaignId, { ...emptyBrief(), brand: 'fal' }, 0)).toBe(1)
    expect(() => store.updateBrief(campaignId, emptyBrief(), 0)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    store.setStage(campaignId, 'concepts')
    store.setLibraryPins(campaignId, { logo: 'logo-r1' })
    store.setPlacementCatalogVersion(campaignId, 'test-catalog')
    const messages = [store.appendMessage(campaignId, { role: 'user', text: 'A launch campaign' }),
      store.appendMessage(campaignId, { role: 'assistant', text: 'Here are two concepts', meta: { kind: 'interview' } })]
    const concepts = ['one', 'two'].map((id) => conceptSchema.parse({ id, title: id, hook: 'Fast',
      message: 'Make it', compositionIdea: 'Triangle', headline: 'H3', createdAt: timestamp }))
    store.addConcepts(campaignId, concepts)
    const conceptApproval = store.approve({ campaignId, subject: 'concept', subjectId: 'one', revision: 0 })
    expect(conceptApproval.contentHash).toBe(contentHash(concepts[0]))
    store.selectConcept('one')
    store.selectConcept('two')
    expect(store.listConcepts(campaignId).map((c) => c.status)).toEqual(['rejected', 'selected'])
    expect(db.prepare('SELECT body_json FROM campaign_concepts WHERE id = ?').get('one'))
      .toEqual({ body_json: canonicalJson(concepts[0]) })
    reopen()
    expect(store.listMessages(campaignId)).toEqual(messages)
    expect(store.getCampaign('project')).toMatchObject({ revision: 1, stage: 'concepts', brief: { brand: 'fal' },
      libraryPins: { logo: 'logo-r1' }, placementCatalogVersion: 'test-catalog' })
    expect(() => store.createCampaign({ projectId: 'other', name: 'Other' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
  })

  it('revises a selected concept into an immutable head, moves selection, and rejects stale writes', () => {
    const first = conceptSchema.parse({ id: 'v1', title: 'Triangle', hook: 'Fast', message: 'Make it',
      compositionIdea: 'Triangle', headline: 'First', createdAt: timestamp })
    store.addConcepts(campaignId, [first])
    store.selectConcept(first.id)
    const second = store.reviseConcept(campaignId, first.id, { ...first, headline: 'Second', revisionNote: 'New headline' }, 'request-1')
    expect(second).toMatchObject({ lineageId: 'v1', version: 2,
      revisionOf: 'v1', changedFields: ['headline'], status: 'selected' })
    expect(store.listConcepts(campaignId).find((c) => c.id === 'v1')?.status).toBe('rejected')
    expect(headsOf(store.listConcepts(campaignId)).map((c) => c.id)).toEqual([second.id])
    expect(historyOf(second, store.listConcepts(campaignId)).map((c) => c.id)).toEqual([second.id, 'v1'])
    expect(store.reviseConcept(campaignId, first.id, { ...first, headline: 'Second' }, 'request-1').id).toBe(second.id)
    expect(() => store.reviseConcept(campaignId, first.id, { ...first, headline: 'Third' }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    expect(() => store.selectConcept(first.id)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    const third = store.reviseConcept(campaignId, second.id, { ...second, headline: first.headline, revisionNote: 'Undid: New headline' })
    expect(third).toMatchObject({ version: 3, revisionOf: second.id, headline: first.headline, status: 'selected' })
    expect(db.prepare('SELECT body_json FROM campaign_concepts WHERE id = ?').get('v1'))
      .toEqual({ body_json: canonicalJson(first) })
  })

  it('rolls back a concept batch and preserves append-only rows against direct SQL', () => {
    addFour()
    store.appendMessage(campaignId, { role: 'user', text: 'Hello' })
    store.approve({ campaignId, subject: 'deliverable', subjectId: 'doc-s1', revision: 1 })
    for (const table of ['campaign_document_revisions', 'campaign_messages', 'campaign_approvals']) {
      expect(() => db.prepare(`DELETE FROM ${table}`).run()).toThrow(/append-only/)
    }
    expect(() => db.prepare("UPDATE campaign_document_revisions SET body_json = '{}'").run()).toThrow(/append-only/)
    const concept = conceptSchema.parse({ id: 'c', title: 'A', hook: 'B', message: 'C', compositionIdea: 'D', headline: 'E', createdAt: timestamp })
    expect(() => store.addConcepts(campaignId, [concept, concept])).toThrow()
    expect(store.listConcepts(campaignId)).toEqual([])
  })

  it('reports corrupt stored JSON and content hash mismatches clearly', () => {
    db.prepare("UPDATE campaigns SET brief_json = '{bad json' WHERE id = ?").run(campaignId)
    expect(() => store.getCampaign('project')).toThrow(expect.objectContaining({ code: 'IO_ERROR', message: expect.stringContaining('Corrupt campaign data') }))
    db.prepare('UPDATE campaigns SET brief_json = ? WHERE id = ?').run(canonicalJson(emptyBrief()), campaignId)
    addFour()
    db.exec('DROP TRIGGER campaign_document_revisions_no_update')
    db.prepare("UPDATE campaign_document_revisions SET content_hash = 'wrong' WHERE document_id = 'doc-s1'").run()
    expect(() => store.getDocument('doc-s1')).toThrow(/Corrupt campaign data: document doc-s1 revision 1/)
  })

  it('rejects ambiguous approval identities without approving another deliverable', () => {
    const first = fixture(campaignId, 'first', 'static')
    first.deliverable.documentId = 'second'
    first.doc.id = 'second'
    store.addDeliverable(first.deliverable, first.doc)
    const second = fixture(campaignId, 'second', 'static')
    store.addDeliverable(second.deliverable, second.doc)
    expect(() => store.approve({ campaignId, subject: 'deliverable', subjectId: 'second', revision: 1 }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT', message: expect.stringContaining('ambiguous') }))
    expect(store.listApprovals(campaignId)).toEqual([])
    store.approve({ campaignId, subject: 'deliverable', subjectId: 'first', revision: 1 })
    expect(store.approvedRevision('second')).toBe(1)
    expect(store.approvedRevision('doc-second')).toBeNull()
  })

  it('rejects document IDs that the shared canonical serializer cannot preserve as revision-map keys', () => {
    const f = fixture(campaignId, 'reserved', 'static')
    f.doc.id = '__proto__'
    f.deliverable.documentId = '__proto__'
    expect(() => store.addDeliverable(f.deliverable, f.doc)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
    expect(store.listDeliverables(campaignId)).toEqual([])
    expect(rows()).toEqual([])
  })

  it('detects relational JSON corruption before it can redirect a scoped edit', () => {
    addFour()
    const other = store.listDeliverables(campaignId).find((d) => d.id === 'v1')!
    db.prepare('UPDATE campaign_deliverables SET body_json = ? WHERE id = ?')
      .run(canonicalJson({ ...other, id: 's1' }), 's1')
    const saved = rows()
    expect(() => edit()).toThrow(expect.objectContaining({ code: 'IO_ERROR', message: expect.stringContaining('deliverable s1') }))
    expect(rows()).toEqual(saved)
    expect(store.getChangeSet('scale-statics')).toBeNull()
  })

  it('keeps the latest approval by insertion order when timestamps are equal', () => {
    addFour()
    edit()
    store.approve({ campaignId, subject: 'deliverable', subjectId: 'doc-s1', revision: 2 })
    store.approve({ campaignId, subject: 'deliverable', subjectId: 'doc-s1', revision: 1 })
    expect(store.approvedRevision('doc-s1')).toBe(1)
    expect(store.listDeliverableViews(campaignId).find((d) => d.id === 's1')?.status).toBe('draft')
  })

  it('persists export outcomes, source deduplication and queue job links', () => {
    const staged = store.createExport(campaignId)
    const exported = store.finishExport(staged.id, { status: 'complete', manifest: { files: ['ad.png'] }, relPath: 'exports/ad' })
    expect(exported.completedAt).toBe(timestamp)
    expect(() => store.finishExport(staged.id, { status: 'failed', error: 'Too late' })).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    const failed = store.createExport(campaignId)
    store.finishExport(failed.id, { status: 'failed', error: 'Encoder failed' })
    const attachment = { campaignId, sha256: 'a'.repeat(64), originalName: 'brand.pdf', mime: 'application/pdf',
      relPath: 'sources/brand.pdf', ownerScope: 'brand' as const, derivedText: 'Brand guide', libraryAssetId: 'guide' }
    const source = store.addSourceAttachment(attachment)
    expect(store.addSourceAttachment({ ...attachment, originalName: 'duplicate.pdf' })).toEqual(source)
    expect(() => store.addSourceAttachment({ ...attachment, relPath: '../bad' })).toThrow()
    db.prepare(`INSERT INTO project_meta (id, name, slug, schema_version, prompt_document, default_settings,
      assembly_timeline_id, created_at, updated_at) VALUES ('project','Test','test',41,'{}','{}','timeline',?,?)`)
      .run(timestamp, timestamp)
    db.prepare(`INSERT INTO generation_jobs (id, project_id, owner_type, owner_id, state, model_family_id,
      endpoint_id, endpoint_schema_fingerprint, provider_input, created_at, updated_at)
      VALUES ('job','project','campaign',?,'pending','image','endpoint','fingerprint','{}',?,?)`)
      .run(campaignId, timestamp, timestamp)
    const link = store.linkJob({ campaignId, jobId: 'job', purpose: 'hero', target: { conceptId: 'concept' } })
    expect(store.linkJob({ campaignId, jobId: 'job', purpose: 'hero', target: { conceptId: 'concept' } })).toEqual(link)
    expect(() => store.linkJob({ campaignId, jobId: 'job', purpose: 'music', target: {} }))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    expect(() => store.linkJob({ campaignId, jobId: 'missing', purpose: 'hero', target: {} }))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    reopen()
    expect(store.listExports(campaignId)).toHaveLength(2)
    expect(store.listExports(campaignId)[0]).toEqual(exported)
    expect(store.listSourceAttachments(campaignId)).toEqual([source])
    expect(store.listJobLinks(campaignId)).toEqual([link])
  })
})
