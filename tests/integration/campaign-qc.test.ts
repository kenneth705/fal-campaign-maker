import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'
import { CampaignStore } from '@main/services/campaign/store'
import { CampaignService, type CampaignServiceDeps } from '@main/services/campaign/service'
import { createFakeAdapter } from '@main/generation/adapter'
import { buildComposition, customPreset, type CreativeContent, type Deliverable } from '@shared/campaign'

const content: CreativeContent = {
  headline: 'Pick three.',
  subhead: 'Renders faster than real time.',
  cta: 'Experience the triangle',
  palette: { background: '#0B0A10', text: '#FFFFFF', accent: '#8B5CF6', ctaText: '#FFFFFF', dust: '#8B5CF6', dustSecondary: null },
  fonts: {
    headline: { family: 'Focal', postscriptName: 'Focal-Medium', weight: 500 },
    body: { family: 'HAL Timezone', postscriptName: 'HALTimezone-Regular', weight: 400 }
  },
  logo: { assetId: 'logo', revisionId: 'logo-r1', width: 3904, height: 1540 },
  background: { assetId: 'bg', revisionId: 'bg-r1', width: 2048, height: 2048 },
  triangle: true,
  dust: true,
  dustSeed: 1
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

const failing = (strength: number) =>
  JSON.stringify({
    verdict: 'fail',
    score: 4,
    issues: [{ layer: 'headline', problem: 'low-contrast', detail: 'white headline over the bright plate' }],
    fixes: [{ op: 'setScrim', target: 'headline', strength }, { op: 'setText', match: { roles: ['headline'] }, text: 'hijack' }]
  })

describe('campaign QC (migration 0043 + runQc)', () => {
  let root: string
  let db: Database
  let store: CampaignStore
  let campaignId: string
  let vision: (i: number) => string
  let adapter: ReturnType<typeof createFakeAdapter>
  let service: CampaignService
  const deliverable = (): Deliverable => ({
    id: 'sq',
    campaignId,
    documentId: 'doc-sq',
    label: 'LinkedIn image 1:1',
    platform: 'LinkedIn',
    placement: 'Single image',
    presetId: null,
    rules: customPreset({ platform: 'LinkedIn', placement: 'Single image', kind: 'static', width: 1200, height: 1200 }),
    kind: 'static',
    width: 1200,
    height: 1200,
    ratioClass: 'square',
    duration: 0,
    creativeVersion: 'A',
    isMaster: false,
    sort: 0
  })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-qc-'))
    db = openDatabase(join(root, 'project.sqlite'))
    runMigrations(db, projectMigrations)
    store = new CampaignStore(db)
    campaignId = store.createCampaign({ projectId: 'project', name: 'QC' }).id
    const d = deliverable()
    store.addDeliverable(
      d,
      buildComposition(content, { compositionId: d.documentId, deliverableId: d.id, ratioClass: 'square', output: { kind: 'static', width: 1200, height: 1200, fps: 30, duration: 0, safeArea: [0.05, 0.05, 0.05, 0.05] } }, { arrangement: 'edge' })
    )
    vision = () => failing(0.9)
    adapter = createFakeAdapter({ pollsToComplete: 2, fixtureFor: () => '', visionOutputFor: (i) => vision(i) })
    const noop = () => undefined
    const deps = {
      session: { getOpenProjectContext: () => ({ db, projectPath: root }) },
      generation: { registerCompletionHandler: noop },
      adapter,
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      settings: { get: () => undefined, set: noop },
      emit: noop,
      model: 'test-model'
    } as unknown as CampaignServiceDeps
    service = new CampaignService(deps)
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps QC rows append-only', () => {
    store.qc.insert({ campaignId, documentId: 'doc-sq', revision: 1, round: 0, verdict: 'pass', score: 9, issues: [], fixChangeSetId: null, model: 'm', images: [] })
    expect(() => db.prepare("UPDATE campaign_qc_checks SET verdict = 'error'").run()).toThrow(/append-only/)
    expect(() => db.prepare('DELETE FROM campaign_qc_checks').run()).toThrow(/append-only/)
    expect(store.listDeliverableViews(campaignId)[0]!.qc).toMatchObject({ verdict: 'pass', pending: false, revision: 1 })
  })

  it('fixes with one undoable CAS change set per round and stops after two rounds', async () => {
    let n = 0
    vision = () => failing([0.9, 0.95, 1][Math.min(2, n++)]!)
    expect(store.listDeliverableViews(campaignId)[0]!.qc).toMatchObject({ pending: true })

    const r1 = await service.runQc('project', { documentId: 'doc-sq', revision: 1, images: [{ mime: 'image/png', bytes: PNG }] })
    expect(r1.check).toMatchObject({ verdict: 'fixed', round: 0, revision: 1 })
    expect(existsSync(join(root, 'qc', r1.check!.images[0]!))).toBe(true)
    const cs = store.getChangeSet(r1.check!.fixChangeSetId!)!
    expect(cs.request).toBe('Auto legibility fix (QC)')
    // Only the safe subset was applied — the copy is untouched.
    expect(cs.ops.map((o) => o.op)).toEqual(['setScrim'])
    let head = store.getDocument('doc-sq')
    expect(head.revision).toBe(2)
    expect(head.doc.layers.find((l) => l.id === 'headline' && l.kind === 'text' && l.text === 'Pick three.')).toBeDefined()
    expect(store.listDeliverableViews(campaignId)[0]!.qc).toMatchObject({ pending: true, fixedCount: 1 })
    expect(store.listMessages(campaignId)).toHaveLength(0)

    // Idempotent per revision; stale revisions are skipped.
    expect((await service.runQc('project', { documentId: 'doc-sq', revision: 1, images: [{ mime: 'image/png', bytes: PNG }] })).status).toBe('duplicate')
    expect((await service.runQc('project', { documentId: 'doc-sq', revision: 5, images: [{ mime: 'image/png', bytes: PNG }] })).status).toBe('stale')

    const r2 = await service.runQc('project', { documentId: 'doc-sq', revision: 2, images: [{ mime: 'image/png', bytes: PNG }] })
    expect(r2.check).toMatchObject({ verdict: 'fixed', round: 1 })
    head = store.getDocument('doc-sq')
    expect(head.revision).toBe(3)
    expect(store.listMessages(campaignId)).toHaveLength(0)

    const r3 = await service.runQc('project', { documentId: 'doc-sq', revision: 3, images: [{ mime: 'image/png', bytes: PNG }] })
    expect(r3.check).toMatchObject({ verdict: 'needs-attention', round: 2 })
    expect(store.getDocument('doc-sq').revision).toBe(3)
    expect(store.listDeliverableViews(campaignId)[0]!.qc).toMatchObject({ verdict: 'needs-attention', pending: false })
    expect(store.listMessages(campaignId).map((message) => message.text)).toEqual([
      'Legibility check: LinkedIn image 1:1 needs attention — headline: white headline over the bright plate.'
    ])

    // Machine QC never approves.
    expect(store.listApprovals(campaignId)).toHaveLength(0)
    // The fix is an ordinary undoable change set.
    const undo = store.undoChangeSet(r2.check!.fixChangeSetId!, 'undo-qc')
    expect(Object.keys(undo.after)).toEqual(['doc-sq'])
  })

  it('refuses to apply a fix to a revision that moved on (CAS)', async () => {
    vision = () => failing(0.9)
    // runQc checks the head synchronously, then awaits the model…
    const pending = service.runQc('project', { documentId: 'doc-sq', revision: 1, images: [{ mime: 'image/png', bytes: PNG }] })
    // …while a human edit lands on revision 1.
    store.applyChangeSet({ id: 'human', campaignId, request: 'logo bigger', scope: { kind: 'selection', deliverableIds: ['sq'] }, targetIds: ['sq'], ops: [{ op: 'scale', match: { roles: ['logo'] }, factor: 1.1 }] })
    const result = await pending
    expect(result.status).toBe('stale')
    expect(store.getDocument('doc-sq').revision).toBe(2)
    expect(store.getChangeSet('qc-fix-doc-sq-r1')).toBeNull()
  })

  it('records a pass, and an error once without retry loops', async () => {
    vision = () => JSON.stringify({ verdict: 'pass', score: 9, issues: [], fixes: [] })
    const ok = await service.runQc('project', { documentId: 'doc-sq', revision: 1, images: [{ mime: 'image/png', bytes: PNG }] })
    expect(ok.check).toMatchObject({ verdict: 'pass', score: 9 })
    expect(store.listMessages(campaignId)).toHaveLength(0)
    store.applyChangeSet({ id: 'human', campaignId, request: 'logo bigger', scope: { kind: 'selection', deliverableIds: ['sq'] }, targetIds: ['sq'], ops: [{ op: 'scale', match: { roles: ['logo'] }, factor: 1.1 }] })
    vision = () => 'not json at all'
    const before = adapter.submitCount
    const bad = await service.runQc('project', { documentId: 'doc-sq', revision: 2, images: [{ mime: 'image/png', bytes: PNG }] })
    expect(bad.check).toMatchObject({ verdict: 'error' })
    // visionJson's single format re-ask, then stop.
    expect(adapter.submitCount - before).toBe(2)
    expect((await service.runQc('project', { documentId: 'doc-sq', revision: 2, images: [{ mime: 'image/png', bytes: PNG }] })).status).toBe('duplicate')
  })

  it('does not change a document when fixes target unrelated layers', async () => {
    vision = () => JSON.stringify({ verdict: 'fail', score: 4,
      issues: [{ layer: 'headline', problem: 'collision', detail: 'word runs off frame' }],
      fixes: [{ op: 'setScrim', target: 'copy', strength: 0.9 }, { op: 'move', match: { roles: ['cta'] }, dx: 0, dy: -0.03 }]
    })
    const result = await service.runQc('project', { documentId: 'doc-sq', revision: 1, images: [{ mime: 'image/png', bytes: PNG }] })
    expect(result.check).toMatchObject({ verdict: 'needs-attention', fixChangeSetId: null })
    expect(store.getDocument('doc-sq').revision).toBe(1)
    expect(store.getChangeSet('qc-fix-doc-sq-r1')).toBeNull()
    expect(store.listMessages(campaignId)).toHaveLength(1)
  })

  it('leaves motion beat issues for a human even when a matching fix is proposed', async () => {
    const d = { ...deliverable(), id: 'motion', documentId: 'doc-motion', kind: 'video' as const, duration: 10,
      rules: customPreset({ platform: 'LinkedIn', placement: 'Video', kind: 'video', width: 1200, height: 1200 }) }
    const motion = buildComposition(content, { compositionId: d.documentId, deliverableId: d.id, ratioClass: 'square',
      output: { kind: 'video', width: 1200, height: 1200, fps: 30, duration: 10, safeArea: [0.05, 0.05, 0.05, 0.05] } }, { arrangement: 'edge' })
    store.addDeliverable(d, motion)
    vision = () => JSON.stringify({ verdict: 'fail', score: 3,
      issues: [{ layer: 'beat-1', problem: 'collision', detail: 'beat runs off frame' }],
      fixes: [{ op: 'move', match: { roles: ['headline'] }, dx: 0, dy: -0.03 }]
    })
    const result = await service.runQc('project', { documentId: 'doc-motion', revision: 1, images: [{ mime: 'image/png', bytes: PNG }] })
    expect(result.check).toMatchObject({ verdict: 'needs-attention', fixChangeSetId: null })
    expect(store.getDocument('doc-motion').revision).toBe(1)
    expect(store.listMessages(campaignId)).toHaveLength(1)
  })
})
