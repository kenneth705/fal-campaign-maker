import { beforeEach, expect, it, vi } from 'vitest'
import { narrationPlacementEvidence } from '@shared/editor/narration-placements'
import { audio, doc } from '@shared/editor/test-fixtures'
const mocks = vi.hoisted(() => ({
  listNarrationJobs: vi.fn(),
  getProjectSnapshot: vi.fn(),
  listAssets: vi.fn(),
  occupied: vi.fn(),
  insert: vi.fn()
}))
vi.mock('../../lib/ipc', () => ({ ipc: mocks }))
vi.mock('../../ui/kit', () => ({ toast: vi.fn() }))
vi.mock('../assembly/insertVoiceover', () => ({
  listNarrationPlacements: mocks.occupied,
  insertVoiceoverIntoEditor: mocks.insert
}))
import { useNarrationStore, waitForNarrationRun } from './narrationStore'
import { useQueueStore } from '../generation/queueStore'
it('keeps conflicting completed audio pending and resolves automation without a false placed outcome', async () => {
  mocks.occupied.mockResolvedValue(new Set())
  mocks.listNarrationJobs.mockResolvedValue({
    jobs: [{ jobId: 'collision', actId: 'a', state: 'succeeded', resultAssetId: 'asset' }]
  })
  mocks.insert.mockResolvedValue({
    placed: false,
    reason: 'Narration left pending: overlaps inner voice.'
  })
  expect(await useNarrationStore.getState().placePending('p')).toBe(0)
  expect(await waitForNarrationRun('p', 'a')).toBe('pending')
  expect(useNarrationStore.getState().runs['p:a']).toMatchObject({
    phase: 'pending',
    error: null,
    status: 'Narration left pending: overlaps inner voice.'
  })
})
beforeEach(() => {
  vi.clearAllMocks()
  useNarrationStore.setState({ runs: {} })
  useQueueStore.setState({ jobs: {} })
  mocks.getProjectSnapshot.mockResolvedValue({
    snapshot: {
      acts: [
        { id: 'a', name: 'Act A' },
        { id: 'b', name: 'Act B' }
      ]
    }
  })
  mocks.listAssets.mockResolvedValue({
    assets: [{ asset: { id: 'asset' }, revisions: [{ id: 'r', version: 1, durationSeconds: 3 }] }]
  })
  mocks.insert.mockResolvedValue({ trackName: 'VO', timelineStart: 0 })
})

it('retains the recovery preservation policy while an inflight job finishes after manual editing', async () => {
  mocks.occupied.mockResolvedValue(new Set())
  mocks.listNarrationJobs.mockResolvedValue({
    jobs: [{ jobId: 'inflight', actId: 'a', state: 'running', resultAssetId: null }]
  })
  expect(await useNarrationStore.getState().placePending('p')).toBe(0)
  mocks.insert.mockResolvedValue({ trackName: 'VO', timelineStart: 2, preserved: true })
  useQueueStore.setState({
    jobs: {
      inflight: { id: 'inflight', state: 'succeeded', resultAssetId: 'asset' } as never
    }
  })
  await vi.waitFor(() =>
    expect(mocks.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        actId: 'a',
        preserveExisting: true,
        avoidSpeechOverlap: true
      })
    )
  )
  expect(useNarrationStore.getState().runs['p:a']?.status).toContain(
    'Existing narration was preserved'
  )
})
it('recovers persisted narration without generating or replacing existing edited takes', async () => {
  mocks.occupied.mockResolvedValue(
    narrationPlacementEvidence(
      doc({
        tracks: [
          {
            id: 'vo',
            type: 'audio',
            name: 'VO',
            assemblyManaged: false,
            muted: false,
            locked: false
          }
        ],
        markers: [
          { id: 'a', kind: 'act', refId: 'a', name: 'A', time: 0 },
          { id: 'b', kind: 'act', refId: 'b', name: 'B', time: 10 }
        ],
        clips: [audio({ id: 'manual', trackId: 'vo', timelineStart: 2 })]
      })
    ).occupiedActIds
  )
  mocks.listNarrationJobs.mockResolvedValue({
    jobs: [
      { jobId: 'new-a', actId: 'a', state: 'succeeded', resultAssetId: 'asset' },
      { jobId: 'new-b', actId: 'b', state: 'succeeded', resultAssetId: 'asset' },
      { jobId: 'old-b', actId: 'b', state: 'succeeded', resultAssetId: 'asset' }
    ]
  })
  expect(await useNarrationStore.getState().placePending('p')).toBe(1)
  expect(mocks.insert).toHaveBeenCalledTimes(1)
  expect(mocks.insert).toHaveBeenCalledWith(
    expect.objectContaining({ actId: 'b', revisionId: 'r' })
  )
})
