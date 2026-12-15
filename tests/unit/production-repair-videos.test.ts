// @vitest-environment node
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { AppServices } from '../../src/main/services/bootstrap'
import { planVideoRepairs, runVideoRepairs } from '../../tools/production/repair-videos'
import { planVideoSlots, hashFile } from '../../tools/production/video-requests'
import { appliedSlotPromptDocument } from '../../src/shared/domain/storyboard'
vi.mock('../../tools/production/video-requests', async (original) => ({
  ...(await original<typeof import('../../tools/production/video-requests')>()),
  planVideoSlots: vi.fn()
}))
const projectId = '11111111-1111-4111-8111-111111111111'
const slotId = '22222222-2222-4222-8222-222222222222'
const clipId = '33333333-3333-4333-8333-333333333333'
const revision = '44444444-4444-4444-8444-444444444444'
const voice = '55555555-5555-4555-8555-555555555555'
const first = '66666666-6666-4666-8666-666666666666'
const dialogue = '<d>[English] The picking window is closing.</d>'
const originalPrompt = `Zoe close-up. Zoe: ${dialogue}`
const replacement = `Only Zoe visible, continuous close-up. Latoya stays offcamera. Zoe: ${dialogue}`
let directory: string,
  uploadRoot: string,
  app: AppServices,
  currentRevision: string,
  pending: boolean,
  uncertain: number
let clip: {
  id: string
  appliedSlotId: string
  title: string
  videoPrompt: string
  videoPromptDocument: { version: 1; nodes: Array<{ type: 'text'; text: string }> }
  entityTags: []
  dialogue: string
}
let operations: Array<{
  id: string
  kind: string
  targetId: string
  input: Record<string, unknown>
}>
let jobs: Array<{ id: string; owner_id: string }>,
  cost: number | null,
  plannedCalls: number,
  postEditDrift: boolean
let hooks: { report: ReturnType<typeof vi.fn>; waitForJobs: ReturnType<typeof vi.fn> }
const manifest = () => ({
  projectId,
  items: [{ slotId, priorActiveVideoRevisionId: revision, videoPrompt: replacement }]
})
beforeEach(() => {
  vi.clearAllMocks()
  directory = mkdtempSync(join(tmpdir(), 'repair-video-'))
  uploadRoot = directory
  for (const id of [revision, voice, first]) writeFileSync(join(directory, id), `original-${id}`)
  currentRevision = revision
  pending = false
  uncertain = 0
  operations = []
  jobs = []
  cost = 1.2
  plannedCalls = 0
  postEditDrift = false
  clip = {
    id: clipId,
    appliedSlotId: slotId,
    title: 'Window',
    videoPrompt: originalPrompt,
    videoPromptDocument: { version: 1, nodes: [{ type: 'text', text: originalPrompt }] },
    entityTags: [],
    dialogue: 'ZOE: The picking window is closing.'
  }
  app = {
    budget: {
      context: () => ({ campaignId: 'campaign' }),
      getSnapshot: () => ({ uncertainCount: uncertain })
    },
    projectSession: {
      getSnapshot: () => ({
        project: { id: projectId, name: 'Test' },
        clipSlots: [{ id: slotId, promptDocument: appliedSlotPromptDocument(clip) }]
      }),
      getOpenProjectContext: () => ({
        projectPath: directory,
        db: {
          transaction: (fn: () => unknown) => fn(),
          prepare: (sql: string) => ({
            all: () => jobs,
            get: (id: string) => {
              if (sql.includes('FROM clip_slots s JOIN clip_takes'))
                return {
                  takeId: 'old-take',
                  revisionId: currentRevision,
                  jobId: 'old-job',
                  state: 'succeeded',
                  familyId: 'family',
                  endpointId: 'minimax/h3-max/reference-to-video',
                  providerInput: JSON.stringify({
                    prompt: originalPrompt,
                    duration: 9,
                    reference_image_urls: ['old-image-url'],
                    reference_audio_urls: ['old-voice-url']
                  }),
                  uploads: JSON.stringify([
                    {
                      payloadPath: 'reference_image_urls[]',
                      localPath: join(uploadRoot, first),
                      uploadedUrl: 'old-image-url'
                    },
                    {
                      payloadPath: 'reference_audio_urls[]',
                      localPath: join(uploadRoot, voice),
                      uploadedUrl: 'old-voice-url'
                    }
                  ])
                }
              if (sql.includes('WHERE relative_path')) return { id }
              if (sql.includes('AND owner_id=?')) return pending ? { id: 'unknown' } : undefined
              throw new Error(`Unexpected SQL ${sql}`)
            }
          })
        }
      })
    },
    storyboard: {
      getDraft: () => ({ status: 'applied', acts: [{ scenes: [{ clips: [clip] }] }] }),
      storyboardCommand: vi.fn(
        (
          _project: string,
          command: { patch: { videoPromptDocument: typeof clip.videoPromptDocument } }
        ) => {
          clip.videoPromptDocument = command.patch.videoPromptDocument
          clip.videoPrompt = clip.videoPromptDocument.nodes.map((node) => node.text).join('')
        }
      )
    },
    operations: {
      list: () => operations,
      start: vi.fn((_project: string, op: Omit<(typeof operations)[number], 'id'>) => {
        const record = { id: 'repair-operation', ...op }
        operations.push(record)
        return { id: record.id }
      }),
      update: vi.fn()
    },
    media: {
      getRevisionFile: (_project: string, id: string) => ({ absolutePath: join(directory, id) })
    },
    generation: {
      submitBatch: vi.fn(() => {
        jobs.push({ id: 'new-job', owner_id: slotId })
        return [{ id: 'new-job', ownerId: slotId }]
      })
    }
  } as unknown as AppServices
  vi.mocked(planVideoSlots).mockImplementation(async (_project, _app, _snapshot, slots) => {
    plannedCalls++
    const prompt =
      slots[0]!.promptDocument.nodes
        .map((node) => (node.type === 'text' ? node.text : ''))
        .join('') + (postEditDrift && operations.length ? ' UNEXPECTED DRIFT' : '')
    return {
      projectId,
      requests: [
        {
          projectId,
          ownerType: 'clip',
          ownerId: slotId,
          mediaKind: 'video',
          familyId: 'family',
          endpointId: 'minimax/h3-max/reference-to-video',
          capability: 'reference-to-video',
          attachToSlot: true,
          providerInput: { prompt, duration: 9 },
          uploads: [
            { payloadPath: 'reference_image_urls[]', revisionId: first },
            { payloadPath: 'reference_audio_urls[]', revisionId: voice }
          ],
          provenance: {
            promptLayers: [],
            effectivePrompt: prompt,
            referenceRevisionIds: [first, voice],
            normalizedSettings: {}
          },
          displayName: 'Window'
        }
      ],
      skipped: [],
      missingFiles: [],
      costBounds: [{ slotId, conservativeUsd: cost }],
      referenceFiles: await Promise.all(
        [first, voice].map(async (id) => ({
          revisionId: id,
          sha256: await hashFile(join(directory, id))
        }))
      )
    } as never
  })
  hooks = { report: vi.fn(), waitForJobs: vi.fn(async () => {}) }
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
async function legacyManifest() {
  uploadRoot = `${directory}-original-never-created`
  const records = await Promise.all(
    [first, voice].map(async (id) => ({
      path: id,
      bytes: Buffer.byteLength(`original-${id}`),
      sha256: await hashFile(join(directory, id))
    }))
  )
  const path = join(directory, 'inventory.json')
  const bytes = JSON.stringify({
    projects: [{ projectId, source: uploadRoot, work: directory, files: records }]
  })
  writeFileSync(path, bytes)
  app.media.listAssets = () =>
    [
      {
        asset: { projectId },
        revisions: [first, voice].map((id) => ({ id, relativePath: id }))
      }
    ] as never
  return {
    ...manifest(),
    legacySourceManifest: { path, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
}
it('binds legacy uploads to exact project-owned copy revisions and frozen inventory evidence', async () => {
  const reviewed = await legacyManifest()
  const plan = await planVideoRepairs(app, projectId, reviewed)
  expect(plan.targets[0]!.originalJob.uploads.map((upload) => upload.revisionId)).toEqual([
    first,
    voice
  ])
  expect(plan.targets[0]!.originalJob.uploads[0]).toMatchObject({
    legacyEvidence: {
      relativePath: first,
      sourceManifestSha256: reviewed.legacySourceManifest.sha256
    }
  })
  app.media.listAssets = () => []
  await expect(planVideoRepairs(app, projectId, reviewed)).rejects.toThrow(
    'unique project-owned revision'
  )
  expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
})
it('rejects legacy source paths without explicit inventory and changed copy bytes before execution', async () => {
  const reviewed = await legacyManifest()
  await expect(planVideoRepairs(app, projectId, manifest())).rejects.toThrow(
    'pinned verified source manifest'
  )
  const plan = await planVideoRepairs(app, projectId, reviewed)
  const bytes = JSON.stringify(plan),
    planPath = join(directory, 'legacy-plan.json')
  writeFileSync(planPath, bytes)
  writeFileSync(join(directory, voice), 'changed bytes')
  await expect(
    runVideoRepairs(
      app,
      projectId,
      { planPath, approvedSha256: createHash('sha256').update(bytes).digest('hex'), execute: true },
      hooks
    )
  ).rejects.toThrow('differs from verified')
  expect(app.operations.start).not.toHaveBeenCalled()
})
async function freeze() {
  const plan = await planVideoRepairs(app, projectId, manifest())
  const bytes = JSON.stringify(plan),
    path = join(directory, 'plan.json')
  writeFileSync(path, bytes)
  return {
    planPath: path,
    approvedSha256: createHash('sha256').update(bytes).digest('hex'),
    execute: true
  }
}
it('plans projected corrected requests without edits or queue admission', async () => {
  const plan = await planVideoRepairs(app, projectId, manifest())
  expect(plan.requests[0]?.providerInput.prompt).toBe(replacement)
  expect(plan.targets[0]?.originalVideoPrompt).toBe(originalPrompt)
  expect(plan.targets[0]?.originalDialogue).toBe(clip.dialogue)
  expect(plan.priorVideoFiles).toHaveLength(1)
  expect(app.operations.start).not.toHaveBeenCalled()
  expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('records original durable intent, edits via storyboard command, rebuilds exact inputs and adds a new take through the queue', async () => {
  const approved = await freeze()
  const result = await runVideoRepairs(app, projectId, approved, hooks)
  expect(plannedCalls).toBe(3)
  expect(app.operations.start).toHaveBeenCalledWith(
    projectId,
    expect.objectContaining({
      input: expect.objectContaining({
        originalVideoPrompt: originalPrompt,
        priorActiveVideoRevisionId: revision,
        campaignId: 'campaign'
      })
    })
  )
  expect(vi.mocked(app.operations.start).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(app.storyboard.storyboardCommand).mock.invocationCallOrder[0]!
  )
  expect(app.generation.submitBatch).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({
      attachToSlot: true,
      providerInput: { prompt: replacement, duration: 9 }
    })
  ])
  expect(currentRevision).toBe(revision) // helper never swaps/deletes prior take itself
  expect(result.jobIds).toEqual(['new-job'])
  expect(hooks.waitForJobs).toHaveBeenCalledWith(['new-job'])
})
it('rejects edited dialogue or more than two manifest slots', async () => {
  await expect(
    planVideoRepairs(app, projectId, {
      ...manifest(),
      items: [{ ...manifest().items[0], videoPrompt: 'Different dialogue' }]
    })
  ).rejects.toThrow('inline dialogue')
  await expect(
    planVideoRepairs(app, projectId, { ...manifest(), items: Array(3).fill(manifest().items[0]) })
  ).rejects.toThrow()
  expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
})
it.each(['stale', 'pending', 'budget', 'replay'])(
  'blocks %s state before any edits',
  async (mode) => {
    const approved = await freeze()
    if (mode === 'stale') currentRevision = 'newer'
    if (mode === 'pending') pending = true
    if (mode === 'budget') uncertain = 1
    if (mode === 'replay')
      operations.push({
        id: 'old',
        kind: 'production-video-repair',
        targetId: slotId,
        input: { campaignId: 'campaign' }
      })
    await expect(runVideoRepairs(app, projectId, approved, hooks)).rejects.toThrow()
    expect(app.storyboard.storyboardCommand).not.toHaveBeenCalled()
    expect(app.generation.submitBatch).not.toHaveBeenCalled()
  }
)
it('rejects changed approved file bytes and reference bytes before edits', async () => {
  const approved = await freeze()
  writeFileSync(join(directory, first), 'changed first frame')
  await expect(runVideoRepairs(app, projectId, approved, hooks)).rejects.toThrow('reference bytes')
  writeFileSync(approved.planPath, '{}')
  await expect(runVideoRepairs(app, projectId, approved, hooks)).rejects.toThrow('SHA-256')
  expect(app.operations.start).not.toHaveBeenCalled()
})
it.each([null, 1.51])('rejects missing or excessive cost bound %s', async (bound) => {
  cost = bound
  await expect(planVideoRepairs(app, projectId, manifest())).rejects.toThrow('$1.50')
})
it('leaves durable failed intent and refuses purchase when real post-command requests drift', async () => {
  const approved = await freeze()
  postEditDrift = true
  await expect(runVideoRepairs(app, projectId, approved, hooks)).rejects.toThrow('requests changed')
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
  expect(app.operations.update).toHaveBeenLastCalledWith(
    projectId,
    'repair-operation',
    expect.objectContaining({ status: 'failed', jobIds: [] })
  )
  await expect(planVideoRepairs(app, projectId, manifest())).rejects.toThrow('already has a repair')
})
it('captures partially admitted IDs after submit throws and never retries', async () => {
  const approved = await freeze()
  vi.mocked(app.generation.submitBatch).mockImplementationOnce(() => {
    jobs.push({ id: 'accepted-partial', owner_id: slotId })
    throw new Error('Queue interrupted')
  })
  await expect(runVideoRepairs(app, projectId, approved, hooks)).rejects.toThrow(
    'Queue interrupted'
  )
  expect(app.operations.update).toHaveBeenLastCalledWith(
    projectId,
    'repair-operation',
    expect.objectContaining({ status: 'failed', jobIds: ['accepted-partial'] })
  )
  expect(app.generation.submitBatch).toHaveBeenCalledTimes(1)
})

it.each(['model', 'duration', 'voice', 'settings'])(
  'rejects changed %s while preparing a repair',
  async (kind) => {
    const base = vi.mocked(planVideoSlots).getMockImplementation()!
    vi.mocked(planVideoSlots).mockImplementation(async (...args) => {
      const plan = await base(...args)
      const request = plan.requests[0]!
      if (kind === 'model') request.familyId = 'different-family'
      if (kind === 'duration') request.providerInput.duration = 12
      if (kind === 'voice') request.uploads[1]!.revisionId = first
      if (kind === 'settings') request.providerInput.resolution = '480P'
      return plan
    })
    await expect(planVideoRepairs(app, projectId, manifest())).rejects.toThrow()
    expect(app.operations.start).not.toHaveBeenCalled()
    expect(app.generation.submitBatch).not.toHaveBeenCalled()
  }
)

const silentCharacter = '77777777-7777-4777-8777-777777777777'
const speakingVoice = '88888888-8888-4888-8888-888888888888'
async function omissionFixture() {
  writeFileSync(join(directory, speakingVoice), 'speaking voice')
  const getContext = app.projectSession.getOpenProjectContext.bind(app.projectSession)
  app.projectSession.getOpenProjectContext = ((...args) => {
    const context = getContext(...args)
    const prepare = context.db.prepare.bind(context.db)
    return {
      ...context,
      db: {
        ...context.db,
        prepare: (sql: string) => {
          const statement = prepare(sql)
          if (!sql.includes('FROM clip_slots s JOIN clip_takes')) return statement
          return {
            ...statement,
            get: (...params: unknown[]) => {
              const row = statement.get(...params) as { uploads: string; providerInput: string }
              row.uploads = JSON.stringify([
                ...JSON.parse(row.uploads),
                {
                  payloadPath: 'reference_audio_urls[]',
                  localPath: join(directory, speakingVoice)
                }
              ])
              row.providerInput = JSON.stringify({
                ...JSON.parse(row.providerInput),
                reference_audio_urls: ['old-voice-url', 'speaker-url']
              })
              return row
            }
          }
        }
      }
    }
  }) as typeof app.projectSession.getOpenProjectContext
  const reviewed = {
    ...manifest(),
    items: [
      {
        ...manifest().items[0],
        omitNonSpeakingVoices: [
          {
            characterId: silentCharacter,
            revisionId: voice,
            reason: 'they have no dialogue line in this clip'
          }
        ]
      }
    ]
  }
  app.entities = {
    list: () => [
      { entity: { id: silentCharacter, name: 'Latoya' } },
      { entity: { id: 'zoe', name: 'Zoe' } }
    ]
  } as unknown as typeof app.entities
  app.voices = {
    listCharacterVoiceSamples: async () => [{ characterId: silentCharacter, revisionId: voice }]
  } as unknown as typeof app.voices
  const base = vi.mocked(planVideoSlots).getMockImplementation()!
  vi.mocked(planVideoSlots).mockImplementation(async (...args) => {
    const plan = await base(...args)
    plan.requests[0]!.uploads = plan.requests[0]!.uploads.filter(
      (upload) => upload.revisionId !== voice
    )
    plan.requests[0]!.uploads.push({
      payloadPath: 'reference_audio_urls[]',
      revisionId: speakingVoice
    })
    plan.referenceFiles.push({
      revisionId: speakingVoice,
      sha256: await hashFile(join(directory, speakingVoice))
    })
    plan.voicesDropped = [
      { characterName: 'Latoya', reason: 'they have no dialogue line in this clip' }
    ]
    return plan
  })
  return reviewed
}
it('permits only an explicitly reviewed exact nonspeaker omission verified against the per-slot renderer', async () => {
  const reviewed = await omissionFixture()
  const plan = await planVideoRepairs(app, projectId, reviewed)
  expect(plan.requests[0]!.uploads).toEqual([
    { payloadPath: 'reference_image_urls[]', revisionId: first },
    { payloadPath: 'reference_audio_urls[]', revisionId: speakingVoice }
  ])
  expect(plan.targets[0]!.omitNonSpeakingVoices).toEqual(reviewed.items[0]!.omitNonSpeakingVoices)
  expect(plannedCalls).toBe(2)
  await expect(planVideoRepairs(app, projectId, manifest())).rejects.toThrow(
    'voice references changed'
  )
})
it.each(['speaker', 'sample', 'reason', 'duplicate', 'still-attached'])(
  'rejects a reviewed omission when %s does not match the exact nonspeaker evidence',
  async (mode) => {
    const reviewed = await omissionFixture()
    if (mode === 'speaker') clip.dialogue = 'LATOYA: I speak in this clip.'
    if (mode === 'sample')
      app.voices.listCharacterVoiceSamples = async () =>
        [{ characterId: silentCharacter, revisionId: first }] as never
    if (mode === 'duplicate')
      reviewed.items[0]!.omitNonSpeakingVoices.push({
        ...reviewed.items[0]!.omitNonSpeakingVoices[0]!
      })
    if (mode === 'reason' || mode === 'still-attached') {
      const base = vi.mocked(planVideoSlots).getMockImplementation()!
      vi.mocked(planVideoSlots).mockImplementation(async (...args) => {
        const plan = await base(...args)
        if (mode === 'reason') plan.voicesDropped[0]!.reason = 'unsupported model'
        else
          plan.requests[0]!.uploads.push({
            payloadPath: 'reference_audio_urls[]',
            revisionId: voice
          })
        return plan
      })
    }
    await expect(planVideoRepairs(app, projectId, reviewed)).rejects.toThrow()
    expect(app.generation.submitBatch).not.toHaveBeenCalled()
  }
)
