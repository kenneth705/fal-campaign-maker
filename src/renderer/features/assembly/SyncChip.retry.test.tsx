import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import type { FilmSyncPreview } from './assembleToEditorV2'
import { SyncChip } from './SyncChip'

// vitest runs without globals, so RTL's auto-cleanup never registers itself
afterEach(cleanup)

const PROJECT = '00000000-0000-4000-8000-0000000000a0'

const snapshot = {
  project: { id: PROJECT, name: 'Rabbit', defaultSettings: {} },
  acts: [],
  scenes: [],
  clipSlots: []
} as unknown as ProjectSnapshot

const { store, previewFilmSync } = vi.hoisted(() => ({
  store: { snapshot: null as ProjectSnapshot | null },
  previewFilmSync: vi.fn()
}))

vi.mock('../project/projectStore', () => ({
  useProjectStore: (selector: (s: typeof store) => unknown) => selector(store)
}))

vi.mock('../generation/queueStore', () => ({
  useQueueStore: (selector: (s: { jobs: Record<string, never> }) => unknown) =>
    selector({ jobs: {} })
}))

vi.mock('./assembleToEditorV2', () => ({ previewFilmSync }))

const IN_SYNC: FilmSyncPreview = {
  hasFilmTimeline: true,
  inSync: true,
  inserted: 0,
  replaced: 0,
  placeholders: 0,
  behindActIds: []
}

const chip = (refreshKey: number) => (
  <SyncChip
    projectId={PROJECT}
    acts={[]}
    busy={false}
    refreshKey={refreshKey}
    onSyncAll={() => {}}
    onSyncAct={() => {}}
    onOpenEditor={() => {}}
  />
)

/** Past the chip's debounce, then let the preview promise settle. */
async function settle(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(600)
  })
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  store.snapshot = snapshot
  previewFilmSync.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SyncChip when the dry-run fails', () => {
  it('replaces the verdict with a retry affordance instead of freezing it', async () => {
    previewFilmSync.mockResolvedValueOnce(IN_SYNC)
    const { rerender } = render(chip(0))
    await settle()
    expect(screen.getByRole('button')).toHaveTextContent('Timeline in sync')

    // A post-success failure must not leave "in sync" standing — that verdict
    // hides the only Sync entry point there is.
    previewFilmSync.mockRejectedValueOnce(new Error('preview blew up'))
    rerender(chip(1))
    await settle()
    expect(screen.getByRole('button')).toHaveTextContent('Sync check failed — retry')
    expect(screen.queryByText(/in sync/i)).toBeNull()
  })

  it('re-runs the preview when the retry chip is clicked', async () => {
    previewFilmSync.mockRejectedValueOnce(new Error('preview blew up'))
    render(chip(0))
    await settle()
    expect(screen.getByRole('button')).toHaveTextContent('Sync check failed — retry')

    previewFilmSync.mockResolvedValueOnce(IN_SYNC)
    fireEvent.click(screen.getByRole('button'))
    await settle()
    expect(previewFilmSync).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button')).toHaveTextContent('Timeline in sync')
  })
})
