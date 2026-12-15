// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { AppServices } from '../../src/main/services/bootstrap'
import type { SubmitGenerationRequest } from '../../src/shared/domain/jobs'
import { buildVideoRequestsForSlots } from '../../src/renderer/features/storyboard/videoRequests'
import { planMissingVideos, validateFrozenVideoPlan } from '../../tools/production/video-requests'

vi.mock('../../src/renderer/features/storyboard/videoRequests', () => ({
  buildVideoRequestsForSlots: vi.fn()
}))
let directory: string, services: AppServices, request: SubmitGenerationRequest
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'frozen-video-'))
  writeFileSync(join(directory, 'reference.png'), 'reviewed reference bytes')
  request = {
    projectId: 'project',
    ownerType: 'clip',
    ownerId: 'slot',
    mediaKind: 'video',
    familyId: 'family',
    endpointId: 'minimax/h3-max/reference-to-video',
    capability: 'reference-to-video',
    providerInput: { prompt: 'Reviewed scene', duration: 10, prompt_expansion_mode: 'balanced' },
    uploads: [{ revisionId: 'reference', field: 'image_urls', index: 0 }],
    provenance: {
      effectivePrompt: 'Reviewed scene',
      promptLayers: [],
      referenceRevisionIds: ['reference'],
      normalizedSettings: {}
    },
    attachToSlot: true
  } as SubmitGenerationRequest
  vi.mocked(buildVideoRequestsForSlots).mockImplementation(async () => ({
    requests: [request],
    skipped: [],
    omittedReferences: [],
    voicesAttached: [],
    voicesDropped: [],
    supersededLocations: []
  }))
  services = {
    projectSession: {
      getSnapshot: () => ({ project: { name: 'Project' }, clipSlots: [{ id: 'slot' }] }),
      getOpenProjectContext: () => ({
        db: {
          prepare: () => ({
            all: () => [],
            get: () => ({ kind: 'image', width: 1024, height: 1024, duration_seconds: null })
          })
        }
      })
    },
    media: { getRevisionFile: () => ({ absolutePath: join(directory, 'reference.png') }) },
    entities: { list: () => [] },
    catalog: { listFamilies: () => [] }
  } as unknown as AppServices
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
async function freeze() {
  const plan = await planMissingVideos('project', services)
  const bytes = JSON.stringify(plan)
  const file = join(directory, 'plan.json')
  writeFileSync(file, bytes)
  return { file, hash: createHash('sha256').update(bytes).digest('hex') }
}
it('accepts unchanged requests and references, and permits completed requests to disappear', async () => {
  const { file, hash } = await freeze()
  expect((await validateFrozenVideoPlan('project', services, file, hash)).requests).toHaveLength(1)
  vi.mocked(buildVideoRequestsForSlots).mockResolvedValue({
    requests: [],
    skipped: [],
    omittedReferences: [],
    voicesAttached: [],
    voicesDropped: [],
    supersededLocations: []
  })
  expect((await validateFrozenVideoPlan('project', services, file, hash)).requests).toHaveLength(0)
})
it('refuses changed approved plan bytes', async () => {
  const { file, hash } = await freeze()
  writeFileSync(file, '{}')
  await expect(validateFrozenVideoPlan('project', services, file, hash)).rejects.toThrow(
    'file changed'
  )
})
it('refuses changed provider input even when slot IDs are unchanged', async () => {
  const { file, hash } = await freeze()
  request.providerInput.duration = 15
  await expect(validateFrozenVideoPlan('project', services, file, hash)).rejects.toThrow(
    'inputs changed'
  )
})
it('refuses changed local reference bytes even when revision ID is unchanged', async () => {
  const { file, hash } = await freeze()
  writeFileSync(join(directory, 'reference.png'), 'different image bytes')
  await expect(validateFrozenVideoPlan('project', services, file, hash)).rejects.toThrow(
    'Reference bytes changed'
  )
})
it('refuses new slots and unknown pricing models', async () => {
  const { file, hash } = await freeze()
  request.ownerId = 'new-slot'
  await expect(validateFrozenVideoPlan('project', services, file, hash)).rejects.toThrow(
    'inputs changed'
  )
  request.endpointId = 'unreviewed/model'
  const unknown = await freeze()
  await expect(
    validateFrozenVideoPlan('project', services, unknown.file, unknown.hash)
  ).rejects.toThrow('reservation does not cover')
})
