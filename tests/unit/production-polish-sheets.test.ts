// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppServices } from '../../src/main/services/bootstrap'
import type { ProductionOperation } from '../../src/shared/domain/production-operations'
import type { AssetWithRevisions } from '../../src/shared/domain/media'
import type { GenerationJob, SubmitGenerationRequest } from '../../src/shared/domain/jobs'
import { buildSheetPrompt } from '../../src/main/services/character-sheet-prompts'
import {
  planSheetPolish,
  runSheetPolish,
  planSheetPolishCorrection,
  runSheetPolishCorrection,
  recoverSheetPolish,
  judgeSheetPolish,
  adoptSheetPolish
} from '../../tools/production/polish-sheets'

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`
const projectId = uuid(1),
  entityId = uuid(2),
  candidateId = uuid(3),
  portraitId = uuid(4),
  viewId = uuid(5)
const endpoint = 'fal-ai/nano-banana-pro/edit'
const manifest = {
  projectId,
  items: [
    {
      entityId,
      sourceCandidateRevisionId: candidateId,
      approvedPortraitRevisionId: portraitId,
      seed: 321,
      critique:
        'Restore blue fabric pull-on boots in every view. Place the four bodies in one horizontal row with a true side profile.'
    }
  ]
}
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
let directory: string,
  app: AppServices,
  operations: ProductionOperation[],
  assets: AssetWithRevisions[],
  jobs: Map<string, GenerationJob>
let approvedPortrait: string | null | undefined,
  activeSheet: string,
  serial: number,
  uncertain: number
let files: Map<string, string>,
  hooks: { report: ReturnType<typeof vi.fn>; waitForJobs: ReturnType<typeof vi.fn> }
function addAsset(revisionId: string, bytes: string, provenance?: Record<string, unknown>) {
  const file = join(directory, `${revisionId}.png`)
  writeFileSync(file, bytes)
  files.set(revisionId, file)
  const revision = {
    id: revisionId,
    assetId: uuid(++serial),
    version: 1,
    checksum: digest(bytes),
    provenance,
    mimeType: 'image/png',
    relativePath: file,
    byteSize: bytes.length,
    createdAt: '2026-09-04T00:00:00Z'
  }
  const asset = {
    asset: {
      id: revision.assetId,
      projectId,
      kind: 'image',
      activeRevisionId: revisionId,
      displayName: 'Sheet',
      origin: 'generated',
      createdAt: '',
      updatedAt: ''
    },
    activeRevision: revision,
    revisions: [revision]
  } as AssetWithRevisions
  assets.push(asset)
  return asset
}
function copyResult(revisionId: string, activate = true) {
  const source = assets
    .flatMap((asset) => asset.revisions)
    .find((revision) => revision.id === revisionId)!
  const lineage = assets.find((asset) =>
    asset.revisions.some((revision) => revision.id === candidateId)
  )!
  const revision = {
    ...source,
    id: uuid(++serial),
    assetId: lineage.asset.id,
    version: lineage.revisions.length + 1
  }
  lineage.revisions.push(revision)
  files.set(revision.id, files.get(revisionId)!)
  if (activate) activeSheet = revision.id
  return { revision, view: { id: viewId, activeRevisionId: activeSheet } }
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'production-polish-'))
  operations = []
  assets = []
  jobs = new Map()
  files = new Map()
  serial = 100
  uncertain = 0
  approvedPortrait = portraitId
  activeSheet = candidateId
  const golden = buildSheetPrompt({
    identity:
      'adult woman, slim build, warm brown skin, long dark curls, oval face, small left cheek scar',
    wardrobe: 'blue fabric pull-on boots and a weathered grey cotton coat',
    sheetType: 'production',
    stylePreset: 'stylized-3d',
    portraitAnchored: true
  })
  addAsset(candidateId, 'candidate-pixels', {
    kind: 'character-sheet',
    sheetType: 'production',
    stylePreset: 'stylized-3d',
    slots: golden.slots
  })
  addAsset(portraitId, 'approved-portrait')
  app = {
    projectSession: {
      getOpenProjectContext: () => ({ db: { transaction: (work: () => unknown) => work() } })
    },
    entities: {
      list: () => [
        {
          entity: { id: entityId, name: 'Eleanor' },
          views: [{ id: viewId, label: 'Character sheet', activeRevisionId: activeSheet }]
        }
      ],
      adoptViewImageFromMedia: vi.fn(
        async (
          _project: string,
          _view: string,
          revisionId: string,
          options?: { activate?: boolean }
        ) => copyResult(revisionId, options?.activate !== false)
      ),
      setViewActiveRevision: vi.fn((_project: string, _view: string, revisionId: string) => {
        activeSheet = revisionId
      })
    },
    onboarding: { getApprovedPortrait: () => approvedPortrait },
    characterSheet: {
      isBuildActive: () => false,
      reviewSheet: vi.fn(
        async (_project: string, input: { entityId: string; revisionId: string }) => {
          operations.push({
            id: uuid(++serial),
            kind: 'character-sheet-review',
            targetId: input.entityId,
            result: { revisionId: input.revisionId, approved: true }
          } as ProductionOperation)
          return { approved: true }
        }
      )
    },
    media: {
      listAssets: () => assets,
      getRevisionFile: (_project: string, revisionId: string) => ({
        absolutePath: files.get(revisionId)!,
        mimeType: 'image/png'
      })
    },
    catalog: {
      listFamilies: () => [
        {
          id: 'nano',
          enabled: true,
          endpoints: [{ endpointId: endpoint, status: 'active', capability: 'image-edit' }]
        }
      ]
    },
    budget: {
      context: () => ({
        campaignId: 'campaign',
        pricingRules: [
          {
            endpointId: endpoint,
            unit: 'image',
            match: { resolution: '4K' },
            calculation: { kind: 'fixed', units: 1 },
            safetyMultiplier: 1.1,
            minimumUnitPriceUsd: 0.15,
            evidence: 'reviewed'
          }
        ]
      }),
      getSnapshot: () => ({ uncertainCount: uncertain })
    },
    operations: {
      list: () => operations,
      start: (
        _project: string,
        input: { kind: string; targetId: string; input: Record<string, unknown> }
      ) => {
        const op = {
          id: uuid(++serial),
          projectId,
          ...input,
          status: 'queued',
          result: {},
          jobIds: [],
          error: null,
          createdAt: '',
          updatedAt: ''
        } as ProductionOperation
        operations.push(op)
        return { id: op.id }
      },
      update: (_project: string, id: string, patch: Partial<ProductionOperation>) =>
        Object.assign(
          operations.find((op) => op.id === id)!,
          patch
        )
    },
    generation: {
      submit: vi.fn((request: SubmitGenerationRequest) => {
        expect(operations.some((op) => op.id === request.ownerId)).toBe(true)
        const result = addAsset(uuid(++serial), 'polished-pixels', request.provenance)
        const job = {
          id: uuid(++serial),
          state: 'succeeded',
          ownerType: request.ownerType,
          ownerId: request.ownerId,
          resultAssetId: result.asset.id,
          errorMessage: null
        } as GenerationJob
        jobs.set(job.id, job)
        return job
      }),
      get: (_project: string, id: string) => jobs.get(id)!
    },
    imageJudge: { judgeImage: vi.fn(async () => ({ status: 'judged', score: 8 })) }
  } as unknown as AppServices
  hooks = {
    report: vi.fn(),
    waitForJobs: vi.fn(async (ids: string[]) => {
      for (const id of ids) expect(operations.some((op) => op.jobIds.includes(id))).toBe(true)
    })
  }
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
function savePlan() {
  const plan = planSheetPolish(app, projectId, manifest)
  const bytes = JSON.stringify(plan, null, 2) + '\n'
  const planPath = join(directory, 'plan.json')
  writeFileSync(planPath, bytes)
  return { plan, options: { planPath, approvedSha256: digest(bytes), execute: true } }
}
async function generate() {
  const { options } = savePlan()
  await runSheetPolish(app, projectId, options, hooks)
  const operation = operations.find((op) => op.kind === 'production-sheet-polish')!
  return { operation, revisionId: operation.result.revisionId as string }
}
async function rejectedCorrection() {
  const { operation } = await generate()
  operation.status = 'failed'
  operation.error = 'image_urls: At least one image URL is required.'
  operation.result = {}
  const target = operation.input.target as ReturnType<typeof planSheetPolish>['targets'][number]
  target.request.uploads = [
    { payloadPath: 'image_urls[0]', revisionId: candidateId },
    { payloadPath: 'image_urls[1]', revisionId: portraitId }
  ]
  const job = jobs.get(operation.jobIds[0]!)!
  Object.assign(job, {
    state: 'failed',
    errorMessage: operation.error,
    resultAssetId: null,
    endpointId: endpoint,
    falRequestId: null
  })
  const requestId = uuid(800)
  const sent = {
    image_urls: [],
    'image_urls[0]': 'https://candidate',
    'image_urls[1]': 'https://portrait'
  }
  const context = app.projectSession.getOpenProjectContext(projectId)
  app.projectSession.getOpenProjectContext = (() => ({
    ...context,
    db: {
      ...context.db,
      prepare: () => ({ get: () => ({ provider_input: JSON.stringify(sent) }) })
    }
  })) as typeof app.projectSession.getOpenProjectContext
  app.budget.getSnapshot = (() => ({
    uncertainCount: uncertain,
    reservations: [
      {
        requestId,
        projectId,
        endpointId: endpoint
      }
    ]
  })) as typeof app.budget.getSnapshot
  const manifest = {
    projectId,
    items: [{ operationId: operation.id, jobId: job.id, acceptedRequestId: requestId }]
  }
  const plan = planSheetPolishCorrection(app, projectId, manifest)
  const bytes = JSON.stringify(plan)
  const planPath = join(directory, 'correction.json')
  writeFileSync(planPath, bytes)
  return {
    operation,
    job,
    manifest,
    sent,
    plan,
    options: {
      planPath,
      approvedSha256: digest(bytes),
      execute: true
    }
  }
}
describe('bounded sheet polish', () => {
  it('corrects only upload paths in a frozen linked submission and never modifies or retries the rejected job', async () => {
    const { operation, job, manifest, plan, options } = await rejectedCorrection()
    const original = structuredClone(operation)
    const originalJob = structuredClone(job)
    expect(plan.targets[0]!.request.uploads.map((upload) => upload.payloadPath)).toEqual([
      'image_urls[]',
      'image_urls[]'
    ])
    expect(plan.targets[0]!.request.providerInput).toEqual(
      (operation.input.target as (typeof plan.targets)[number]).request.providerInput
    )
    await runSheetPolishCorrection(app, projectId, { ...options, execute: false }, hooks)
    expect(app.generation.submit).toHaveBeenCalledTimes(1)
    await runSheetPolishCorrection(app, projectId, options, hooks)
    expect(app.generation.submit).toHaveBeenCalledTimes(2)
    expect(operation).toEqual(original)
    expect(job).toEqual(originalJob)
    const correction = operations.find((op) => op.input.correctionOf === operation.id)!
    expect(correction.status).toBe('completed')
    expect(correction.input).toMatchObject({
      rejectedJobId: job.id,
      rejectedAcceptedRequestId: manifest.items[0]!.acceptedRequestId,
      rejectedError: original.error
    })
    expect(() => planSheetPolishCorrection(app, projectId, manifest)).toThrow(
      'already has a correction'
    )
    await recoverSheetPolish(app, projectId, correction.id, true, hooks)
    expect(app.generation.submit).toHaveBeenCalledTimes(2)
    expect(activeSheet).toBe(candidateId)
  })
  it.each(['error', 'output', 'running', 'request', 'payload', 'reference', 'uncertain'] as const)(
    'blocks correction with changed or unsafe %s evidence before admission',
    async (change) => {
      const { job, manifest, sent, options } = await rejectedCorrection()
      if (change === 'error') job.errorMessage = 'Network failure'
      if (change === 'output') job.resultAssetId = uuid(900)
      if (change === 'running') job.state = 'running'
      if (change === 'request') manifest.items[0]!.acceptedRequestId = uuid(901)
      if (change === 'payload') sent.image_urls = ['https://already-has-input'] as never[]
      if (change === 'reference') writeFileSync(files.get(portraitId)!, 'changed portrait')
      if (change === 'uncertain') uncertain = 1
      if (change === 'request')
        expect(() => planSheetPolishCorrection(app, projectId, manifest)).toThrow('budget ledger')
      else await expect(runSheetPolishCorrection(app, projectId, options, hooks)).rejects.toThrow()
      expect(app.generation.submit).toHaveBeenCalledTimes(1)
    }
  )
  it('freezes the golden slots, explicit two-reference 4K contract and seed without admission or approval', async () => {
    const { plan, options } = savePlan()
    const target = plan.targets[0]!
    expect(target.basePositiveWords).toBeLessThanOrEqual(280)
    expect(target.request.providerInput).toMatchObject({
      aspect_ratio: '16:9',
      resolution: '4K',
      output_format: 'png',
      num_images: 1,
      seed: 321
    })
    expect(target.request.uploads.map((upload) => upload.revisionId)).toEqual([
      candidateId,
      portraitId
    ])
    expect(target.request.uploads.map((upload) => upload.payloadPath)).toEqual([
      'image_urls[]',
      'image_urls[]'
    ])
    expect(target.request.providerInput.system_prompt).toContain(`Avoid: ${target.slots.negative}`)
    expect(target.request.providerInput.prompt).toContain(
      `REPAIR CRITIQUE:\n${manifest.items[0]!.critique}`
    )
    await runSheetPolish(app, projectId, { ...options, execute: false }, hooks)
    expect(app.generation.submit).not.toHaveBeenCalled()
    expect(operations).toEqual([])
  })
  it('rejects stale SHA, changed reference bytes, wrong current sheet and unapproved portrait before admission', async () => {
    const { options } = savePlan()
    await expect(
      runSheetPolish(app, projectId, { ...options, approvedSha256: '0'.repeat(64) }, hooks)
    ).rejects.toThrow('SHA-256')
    writeFileSync(files.get(portraitId)!, 'changed bytes')
    await expect(runSheetPolish(app, projectId, options, hooks)).rejects.toThrow(
      'changed after review'
    )
    activeSheet = uuid(999)
    expect(() => planSheetPolish(app, projectId, manifest)).toThrow(
      'differs from reviewed candidate'
    )
    activeSheet = candidateId
    approvedPortrait = null
    expect(() => planSheetPolish(app, projectId, manifest)).toThrow('unapproved')
    expect(app.generation.submit).not.toHaveBeenCalled()
  })
  it('keeps output free and unapproved, fences repurchases, and recovers without another job', async () => {
    const { operation, revisionId } = await generate()
    expect(operation.status).toBe('completed')
    expect(operation.result).toMatchObject({
      revisionId,
      requiresHumanReview: true,
      approved: false
    })
    expect(activeSheet).toBe(candidateId)
    expect(app.entities.adoptViewImageFromMedia).not.toHaveBeenCalled()
    expect(app.imageJudge.judgeImage).not.toHaveBeenCalled()
    expect(() => planSheetPolish(app, projectId, manifest)).toThrow('already has a polish intent')
    await recoverSheetPolish(app, projectId, operation.id, true, hooks)
    expect(app.generation.submit).toHaveBeenCalledTimes(1)
  })
  it.each(['bytes', 'checksum', 'asset', 'job'] as const)(
    'refuses changed completed %s evidence without rewriting its baseline',
    async (change) => {
      const { operation, revisionId } = await generate()
      const baseline = structuredClone(operation.result)
      const job = jobs.get(operation.jobIds[0]!)!
      if (change === 'bytes') writeFileSync(files.get(revisionId)!, 'tampered output')
      if (change === 'checksum')
        assets
          .flatMap((asset) => asset.revisions)
          .find((revision) => revision.id === revisionId)!.checksum = 'changed-checksum'
      if (change === 'asset') job.resultAssetId = assets[0]!.asset.id
      if (change === 'job') job.id = uuid(998)
      await expect(recoverSheetPolish(app, projectId, operation.id, true, hooks)).rejects.toThrow(
        'recovery cannot replace it'
      )
      expect(operation.result).toEqual(baseline)
      expect(operation.status).toBe('completed')
      expect(app.generation.submit).toHaveBeenCalledTimes(1)
    }
  )
  it('enforces the campaign cap and retains failed intents as replay fences', () => {
    operations.push(
      {
        id: 'old1',
        kind: 'production-sheet-polish',
        targetId: 'other',
        status: 'failed',
        input: { campaignId: 'campaign' }
      } as ProductionOperation,
      {
        id: 'old2',
        kind: 'production-sheet-polish',
        targetId: 'another',
        status: 'completed',
        input: { campaignId: 'campaign' }
      } as ProductionOperation
    )
    expect(() => planSheetPolish(app, projectId, manifest)).toThrow('At most two')
    operations.splice(0)
    uncertain = 1
    expect(() => planSheetPolish(app, projectId, manifest)).toThrow('uncertain')
  })
  it('only runs a judge on explicit execution and keeps the current sheet unchanged', async () => {
    const { operation, revisionId } = await generate()
    await judgeSheetPolish(app, projectId, operation.id, revisionId, false)
    expect(app.imageJudge.judgeImage).not.toHaveBeenCalled()
    await judgeSheetPolish(app, projectId, operation.id, revisionId, true)
    expect(app.imageJudge.judgeImage).toHaveBeenCalledWith(
      projectId,
      expect.objectContaining({
        candidateRevisionId: revisionId,
        referenceRevisionIds: [portraitId]
      })
    )
    expect(activeSheet).toBe(candidateId)
  })
  it('adopts only the exact visually approved completed result and preserves the old lineage revision', async () => {
    const { operation, revisionId } = await generate()
    await expect(adoptSheetPolish(app, projectId, operation.id, candidateId, true)).rejects.toThrow(
      'exact completed'
    )
    await adoptSheetPolish(app, projectId, operation.id, revisionId, false)
    expect(app.entities.adoptViewImageFromMedia).not.toHaveBeenCalled()
    const adopted = await adoptSheetPolish(app, projectId, operation.id, revisionId, true)
    expect(adopted).toMatchObject({ approved: true })
    expect(activeSheet).not.toBe(candidateId)
    expect(
      assets.flatMap((asset) => asset.revisions).some((revision) => revision.id === candidateId)
    ).toBe(true)
    await adoptSheetPolish(app, projectId, operation.id, revisionId, true)
    expect(app.entities.adoptViewImageFromMedia).toHaveBeenCalledTimes(1)
    expect(app.characterSheet.reviewSheet).toHaveBeenCalledTimes(1)
    expect(app.imageJudge.judgeImage).not.toHaveBeenCalled()
  })
  it('recovers a crash after the lineage copy without adopting or approving twice', async () => {
    const { operation, revisionId } = await generate()
    vi.mocked(app.entities.adoptViewImageFromMedia).mockImplementationOnce(
      async (_project, _view, source) => {
        copyResult(source, false)
        throw new Error('crash after copy')
      }
    )
    await expect(adoptSheetPolish(app, projectId, operation.id, revisionId, true)).rejects.toThrow(
      'crash after copy'
    )
    expect(activeSheet).toBe(candidateId)
    const copiedId = assets[0]!.revisions.at(-1)!.id
    await adoptSheetPolish(app, projectId, operation.id, revisionId, true)
    expect(activeSheet).toBe(copiedId)
    expect(app.entities.adoptViewImageFromMedia).toHaveBeenCalledTimes(1)
    expect(app.characterSheet.reviewSheet).toHaveBeenCalledTimes(1)
  })
  it('refuses adoption after a manual current-sheet change', async () => {
    const { operation, revisionId } = await generate()
    activeSheet = uuid(999)
    await expect(adoptSheetPolish(app, projectId, operation.id, revisionId, true)).rejects.toThrow(
      'Current sheet changed'
    )
    expect(app.entities.adoptViewImageFromMedia).not.toHaveBeenCalled()
  })
  it('leaves a corrupted copy unactivated and unapproved', async () => {
    const { operation, revisionId } = await generate()
    vi.mocked(app.entities.adoptViewImageFromMedia).mockImplementationOnce(
      async (_project, _view, source) => {
        const copied = copyResult(source, false)
        const corruptPath = join(directory, 'corrupt-copy.png')
        writeFileSync(corruptPath, 'corrupted copy')
        files.set(copied.revision.id, corruptPath)
        return copied
      }
    )
    await expect(adoptSheetPolish(app, projectId, operation.id, revisionId, true)).rejects.toThrow(
      'Copied sheet differs'
    )
    expect(activeSheet).toBe(candidateId)
    expect(app.entities.setViewActiveRevision).not.toHaveBeenCalled()
    expect(app.characterSheet.reviewSheet).not.toHaveBeenCalled()
  })
  it.each(['sheet', 'portrait'] as const)(
    'preserves a manual %s change during asynchronous copy without activation or approval',
    async (change) => {
      const { operation, revisionId } = await generate()
      vi.mocked(app.entities.adoptViewImageFromMedia).mockImplementationOnce(
        async (_project, _view, source, options) => {
          expect(options).toEqual({ activate: false })
          const copied = copyResult(source, options?.activate !== false)
          if (change === 'sheet') activeSheet = uuid(999)
          else approvedPortrait = null
          return copied
        }
      )
      await expect(
        adoptSheetPolish(app, projectId, operation.id, revisionId, true)
      ).rejects.toThrow()
      expect(activeSheet).toBe(change === 'sheet' ? uuid(999) : candidateId)
      expect(app.entities.setViewActiveRevision).not.toHaveBeenCalled()
      expect(app.characterSheet.reviewSheet).not.toHaveBeenCalled()
      expect(
        operations.find((op) => op.kind === 'production-sheet-polish-adoption')?.result
      ).toHaveProperty('adoptedRevisionId')
    }
  )
})
