// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppServices } from '../../src/main/services/bootstrap'
import { repairImages } from '../../tools/production/repair-images'

const projectId = '11111111-1111-4111-8111-111111111111'
const clipId = '22222222-2222-4222-8222-222222222222'
const revisionId = '33333333-3333-4333-8333-333333333333'
const secondId = '44444444-4444-4444-8444-444444444444'
const mention = {
  type: 'mention',
  entityId: projectId,
  entityType: 'character',
  viewId: revisionId
}
let root: string, app: AppServices, manifest: string
let rows: Array<{ id: string; owner_id: string; state: string; error_message: string | null }>
let stale: Set<string>, uncertain: number, oldOperations: unknown[]
let hooks: { report: ReturnType<typeof vi.fn>; waitForJobs: ReturnType<typeof vi.fn> }
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'repair-images-test-'))
  manifest = join(root, 'review.json')
  writeFileSync(join(root, 'prior.png'), 'original bytes')
  writeFileSync(
    manifest,
    JSON.stringify({
      projectId,
      items: [{ clipId, revisionId, imagePrompt: 'Clarified geography' }]
    })
  )
  rows = []
  stale = new Set()
  uncertain = 0
  oldOperations = []
  const clips = [clipId, secondId].map((id) => ({
    id,
    appliedSlotId: id,
    imageJobId: null,
    imagePrompt: 'Original prompt',
    imagePromptDocument: {
      version: 1,
      nodes: [{ type: 'text', text: 'Original prompt' }, mention]
    },
    entityTags: [{ entityId: projectId }]
  }))
  app = {
    catalog: { listFamilies: () => [{ id: 'family', enabled: true }] },
    projectSession: {
      getOpenProjectContext: () => ({
        projectPath: root,
        db: {
          transaction: (fn: () => unknown) => fn(),
          prepare: (sql: string) => ({
            all: () => rows,
            get: (id: string) =>
              sql.includes('COALESCE')
                ? { revisionId: stale.has(id) ? 'newer' : revisionId }
                : { relative_path: 'prior.png', mime_type: 'image/png' }
          })
        }
      })
    },
    budget: {
      context: () => ({ campaignId: 'campaign' }),
      getSnapshot: () => ({ uncertainCount: uncertain })
    },
    storyboard: {
      getDraft: () => ({ status: 'applied', acts: [{ scenes: [{ clips }] }] }),
      storyboardCommand: vi.fn(),
      generateImages: vi.fn((_project: string, ids: string[]) => {
        rows = ids.map((id) => ({
          id: `job-${id}`,
          owner_id: id,
          state: 'queued',
          error_message: null
        }))
        return rows.map((row) => ({ id: row.id, ownerId: row.owner_id }))
      })
    },
    operations: {
      list: () => oldOperations,
      start: vi.fn(() => ({ id: 'operation' })),
      update: vi.fn()
    }
  } as unknown as AppServices
  hooks = { report: vi.fn(), waitForJobs: vi.fn(async () => {}) }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const options = () => ({ execute: true, familyId: 'family', reviewManifest: manifest })
it('rejects a stale later item before editing an earlier valid clip or recording any operation', async () => {
  writeFileSync(
    manifest,
    JSON.stringify({
      projectId,
      items: [clipId, secondId].map((id) => ({ clipId: id, revisionId, imagePrompt: 'Repair' }))
    })
  )
  stale.add(secondId)
  await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow('stale')
  expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
  expect(app.operations.start).not.toHaveBeenCalled()
  expect(app.storyboard.generateImages).not.toHaveBeenCalled()
})
it.each(['submitting', 'unknown'])('rejects %s image work before prompt mutation', async (mode) => {
  rows.push({
    id: 'old',
    owner_id: clipId,
    state: mode === 'unknown' ? 'failed' : 'submitting',
    error_message: mode === 'unknown' ? 'Submission outcome unknown: timeout' : null
  })
  await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow(
    'active or uncertain'
  )
  expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
})
it('retains original prompt/document/tags and existing image while queuing with the requested family', async () => {
  const result = await repairImages(app, projectId, options(), hooks)
  expect(app.operations.start).toHaveBeenCalledWith(
    projectId,
    expect.objectContaining({
      input: expect.objectContaining({
        revisionId,
        originalImagePrompt: 'Original prompt',
        originalImagePromptDocument: expect.objectContaining({
          nodes: expect.arrayContaining([mention])
        }),
        originalEntityTags: [{ entityId: projectId }]
      })
    })
  )
  expect(app.storyboard.storyboardCommand).toHaveBeenCalledWith(projectId, {
    type: 'clip.update',
    clipId,
    patch: {
      imagePromptDocument: {
        version: 1,
        nodes: [
          { type: 'text', text: 'Clarified geography' },
          { type: 'text', text: '\nVisual references: ' },
          mention,
          { type: 'text', text: ' ' }
        ]
      }
    }
  })
  expect(app.storyboard.generateImages).toHaveBeenCalledExactlyOnceWith(
    projectId,
    [clipId],
    'family'
  )
  expect(result.jobIds).toEqual([`job-${clipId}`])
  expect(hooks.waitForJobs).toHaveBeenCalledWith(result.jobIds)
  expect(app.operations.update).toHaveBeenCalledWith(projectId, 'operation', {
    status: 'completed'
  })
})
it('records partially accepted jobs on batch failure and does not retry', async () => {
  vi.mocked(app.storyboard.generateImages).mockImplementationOnce(() => {
    rows.push({ id: 'accepted', owner_id: clipId, state: 'queued', error_message: null })
    throw new Error('Batch interrupted')
  })
  await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow('Batch interrupted')
  expect(app.operations.update).toHaveBeenLastCalledWith(projectId, 'operation', {
    status: 'failed',
    error: 'Batch interrupted',
    jobIds: ['accepted']
  })
  expect(app.storyboard.generateImages).toHaveBeenCalledTimes(1)
})
it('blocks a repeated reviewed revision even after a failed repair operation', async () => {
  oldOperations = [
    { kind: 'production-image-repair', targetId: clipId, status: 'failed', input: { revisionId } }
  ]
  await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow(
    'already has a repair'
  )
  expect(app.operations.start).not.toHaveBeenCalled()
})
it('dry plans without editing, submitting, or creating durable operations', async () => {
  await repairImages(app, projectId, { ...options(), execute: false }, hooks)
  expect(app.operations.start).not.toHaveBeenCalled()
  expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
  expect(app.storyboard.generateImages).not.toHaveBeenCalled()
})
it('rejects missing reviewed files and global uncertain budget before mutation', async () => {
  uncertain = 1
  await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow('ambiguous')
  uncertain = 0
  rmSync(join(root, 'prior.png'))
  await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow()
  expect(app.operations.start).not.toHaveBeenCalled()
})

const referenceId = '55555555-5555-4555-8555-555555555555'
const referenceViewId = '66666666-6666-4666-8666-666666666666'
const referenceRevisionId = '77777777-7777-4777-8777-777777777777'
function installReference() {
  writeFileSync(join(root, 'reference.png'), 'reference bytes')
  const entry = {
    entity: {
      id: referenceId,
      projectId,
      name: 'Passenger Deck',
      description: '',
      type: 'location',
      defaultViewId: referenceViewId
    },
    views: [{ id: referenceViewId, entityId: referenceId, activeRevisionId: referenceRevisionId }]
  }
  const asset = {
    asset: { id: referenceId, projectId, kind: 'image' },
    revisions: [{ id: referenceRevisionId, assetId: referenceId, mimeType: 'image/png' }]
  }
  app.catalog.resolveEndpointForRequest = vi.fn(() => ({
    endpointId: 'image-edit',
    capability: 'image-to-image'
  })) as unknown as AppServices['catalog']['resolveEndpointForRequest']
  app.catalog.getEndpointMapping = vi.fn(() => ({
    controls: [{ control: 'referenceImages', schemaType: 'array', maxItems: 10 }]
  })) as unknown as AppServices['catalog']['getEndpointMapping']
  app.entities = {
    list: (id: string, type: string) =>
      id === projectId && type === entry.entity.type ? [entry] : []
  } as unknown as AppServices['entities']
  app.media = {
    listAssets: () => [asset],
    getRevisionFile: () => ({ absolutePath: join(root, 'reference.png'), mimeType: 'image/png' })
  } as unknown as AppServices['media']
  return { entry, asset }
}
function referenceManifest(ids = [referenceId]) {
  writeFileSync(
    manifest,
    JSON.stringify({
      projectId,
      items: [
        { clipId, revisionId, imagePrompt: 'Earlier valid repair' },
        {
          clipId: secondId,
          revisionId,
          imagePrompt: 'Passenger deck with Pushti',
          addReferenceEntityIds: ids
        }
      ]
    })
  )
}
function expectNoAdmission() {
  expect(app.operations.start).not.toHaveBeenCalled()
  expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
  expect(app.storyboard.generateImages).not.toHaveBeenCalled()
}
it('adds named image references with pinned evidence, preserving original tags, mentions and takes', async () => {
  installReference()
  referenceManifest()
  await repairImages(app, projectId, options(), hooks)
  const input = vi.mocked(app.operations.start).mock.calls[1][1].input
  expect(input).toMatchObject({
    revisionId,
    addReferenceEntityIds: [referenceId],
    originalEntityTags: [{ entityId: projectId }],
    addedReferenceEvidence: [
      {
        entityId: referenceId,
        entityType: 'location',
        name: 'Passenger Deck',
        viewId: referenceViewId,
        revisionId: referenceRevisionId,
        relativePath: 'reference.png',
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/)
      }
    ]
  })
  const patch = vi.mocked(app.storyboard.storyboardCommand).mock.calls[1][1]
  expect(patch).toMatchObject({
    type: 'clip.update',
    clipId: secondId,
    patch: {
      entityTags: [
        { entityId: projectId },
        { entityId: referenceId, entityType: 'location', name: 'Passenger Deck' }
      ],
      imagePromptDocument: {
        nodes: expect.arrayContaining([
          mention,
          {
            type: 'mention',
            entityType: 'location',
            entityId: referenceId,
            viewId: referenceViewId
          }
        ])
      }
    }
  })
  expect(Object.keys((patch as { patch: object }).patch).sort()).toEqual([
    'entityTags',
    'imagePromptDocument'
  ])
  expect(readFileSync(join(root, 'prior.png'), 'utf8')).toBe('original bytes')
})
it('does not duplicate or replace an existing tag for a requested entity', async () => {
  installReference()
  referenceManifest()
  const clip = app.storyboard.getDraft(projectId)!.acts[0].scenes[0].clips[1]
  clip.entityTags.push({
    entityId: referenceId,
    entityType: 'location',
    name: 'Retained original tag'
  })
  await repairImages(app, projectId, options(), hooks)
  const input = vi.mocked(app.operations.start).mock.calls[1][1].input
  expect(input.entityTags).toEqual([
    { entityId: projectId },
    { entityId: referenceId, entityType: 'location', name: 'Retained original tag' }
  ])
})
it.each([
  'unknown',
  'missing view',
  'missing revision',
  'wrong media type',
  'missing file',
  'empty file',
  'foreign project'
])('rejects %s added reference before any earlier repair mutation', async (failure) => {
  const { entry, asset } = installReference()
  referenceManifest(failure === 'unknown' ? [secondId] : [referenceId])
  if (failure === 'missing view') entry.entity.defaultViewId = secondId
  if (failure === 'missing revision') asset.revisions = []
  if (failure === 'wrong media type') asset.asset.kind = 'video'
  if (failure === 'missing file') rmSync(join(root, 'reference.png'))
  if (failure === 'empty file') writeFileSync(join(root, 'reference.png'), '')
  if (failure === 'foreign project') entry.entity.projectId = secondId
  await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow()
  expectNoAdmission()
})
it.each([{ ids: [] }, { ids: [referenceId, referenceId] }])(
  'rejects empty or duplicate added reference lists before mutation: %j',
  async ({ ids }) => {
    installReference()
    referenceManifest(ids)
    await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow()
    expectNoAdmission()
  }
)

it('rejects a default reference symlink escaping the work copy before any mutation', async () => {
  installReference()
  referenceManifest()
  const outside = mkdtempSync(join(tmpdir(), 'repair-outside-'))
  try {
    const externalFile = join(outside, 'outside.png')
    writeFileSync(externalFile, 'external bytes')
    rmSync(join(root, 'reference.png'))
    symlinkSync(externalFile, join(root, 'reference.png'))
    await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow('outside project')
    expectNoAdmission()
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

it.each(['missing', 'scalar', 'capacity'])(
  'rejects an endpoint with %s reference support before mutation',
  async (mode) => {
    installReference()
    referenceManifest()
    vi.mocked(app.catalog.getEndpointMapping).mockReturnValue({
      controls:
        mode === 'missing'
          ? []
          : [
              {
                control: 'referenceImages',
                schemaType: mode === 'scalar' ? 'string' : 'array',
                maxItems: 0
              }
            ]
    } as unknown as ReturnType<AppServices['catalog']['getEndpointMapping']>)
    await expect(repairImages(app, projectId, options(), hooks)).rejects.toThrow(
      'cannot preserve all reviewed references'
    )
    expectNoAdmission()
  }
)
