import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { GenerationJob } from '@shared/domain/jobs'
import { useAppStore } from '../../app/store'
import { useQueueStore } from '../generation/queueStore'
import { useActivityStore } from './activityStore'
const ipc = vi.hoisted(() => ({
  listGenerationJobs: vi.fn(),
  retryGeneration: vi.fn(),
  cancelGeneration: vi.fn()
}))
vi.mock('../../lib/ipc', () => ({ ipc }))
vi.mock('./ProductionReadinessPanel', () => ({ ProductionReadinessPanel: () => null }))
vi.mock('./ProductionBudgetPanel', () => ({ ProductionBudgetPanel: () => null }))
vi.mock('../character-sheets/SheetOperationsPanel', () => ({ SheetOperationsPanel: () => null }))
import { ActivityList } from './ActivityDrawer'

function job(state: GenerationJob['state']): GenerationJob {
  return {
    id: 'saved-job',
    projectId: 'p1',
    ownerType: 'free',
    ownerId: null,
    batchId: null,
    state,
    mediaKind: 'image',
    displayName: 'Saved portrait',
    familyId: 'family',
    endpointId: 'endpoint',
    capability: 'text-to-image',
    falRequestId: 'already-accepted',
    attempts: 1,
    progressMessage: null,
    errorMessage: state === 'failed' ? 'Download failed' : null,
    orderKey: null,
    createdAt: '2026-09-03T10:00:00Z',
    updatedAt: state === 'failed' ? '2026-09-03T10:00:01Z' : '2026-09-03T10:00:02Z',
    startedAt: null,
    completedAt: null,
    resultAssetId: null
  }
}
beforeEach(() => {
  vi.resetAllMocks()
  useAppStore.setState({ project: { id: 'p1' } as never })
  useQueueStore.setState({ projectId: 'p1', jobs: {} })
  useActivityStore.getState().clear()
})
afterEach(cleanup)

describe('Activity persisted job controls', () => {
  it('loads jobs after restart and retries the existing accepted job through the queue API', async () => {
    const failed = job('failed'),
      queued = job('queued')
    ipc.listGenerationJobs
      .mockResolvedValueOnce({ jobs: [failed] })
      .mockResolvedValue({ jobs: [queued] })
    ipc.retryGeneration.mockResolvedValue({ job: queued })
    render(<ActivityList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(useQueueStore.getState().jobs['saved-job']?.state).toBe('queued'))
    expect(ipc.retryGeneration).toHaveBeenCalledTimes(1)
    expect(ipc.retryGeneration).toHaveBeenCalledWith({ jobId: 'saved-job' })
    expect(useQueueStore.getState().jobs['saved-job']?.falRequestId).toBe('already-accepted')
    expect(await screen.findByRole('button', { name: 'Cancel' })).toBeEnabled()
  })

  it('shows the queue refusal for uncertain submissions and clears busy state', async () => {
    ipc.listGenerationJobs.mockResolvedValue({
      jobs: [{ ...job('failed'), falRequestId: null, errorMessage: 'Submission outcome unknown' }]
    })
    ipc.retryGeneration.mockRejectedValue(
      new Error('Submission outcome unknown — check provider history before submitting again')
    )
    render(<ActivityList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('check provider history')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(ipc.retryGeneration).toHaveBeenCalledTimes(1)
  })

  it('cancels active saved work and reloads the actual queue state', async () => {
    ipc.listGenerationJobs
      .mockResolvedValueOnce({ jobs: [job('running')] })
      .mockResolvedValue({ jobs: [job('cancelled')] })
    ipc.cancelGeneration.mockResolvedValue({})
    render(<ActivityList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.getByText('cancelled')).toBeInTheDocument())
    expect(ipc.cancelGeneration).toHaveBeenCalledWith({ jobId: 'saved-job' })
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('makes a failed hydration visible and reloadable', async () => {
    ipc.listGenerationJobs
      .mockRejectedValueOnce(new Error('Temporary read failure'))
      .mockResolvedValue({ jobs: [job('failed')] })
    render(<ActivityList />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary read failure')
    fireEvent.click(screen.getByRole('button', { name: 'Reload jobs' }))
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
