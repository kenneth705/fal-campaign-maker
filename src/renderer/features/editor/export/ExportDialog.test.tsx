import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { doc } from '@shared/editor/test-fixtures'

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  commit: vi.fn(),
  abort: vi.fn(),
  render: vi.fn(),
  toast: vi.fn(),
  getState: vi.fn()
}))
vi.mock('../../../lib/ipc', () => ({
  ipc: {
    exportFileOpen: mocks.open,
    exportFileCommit: mocks.commit,
    exportFileAbort: mocks.abort,
    exportFileWrite: vi.fn()
  }
}))
vi.mock('../../../ui/kit', () => ({ toast: mocks.toast }))
vi.mock('../preview-engine/export-handle', () => ({
  getExportHandle: () => ({}),
  subscribeExportHandle: () => () => undefined
}))
vi.mock('../preview-engine/scene-exporter', () => ({
  analyzeCompositorExportSupport: () => ({ issues: [] }),
  exportCompositorScene: mocks.render
}))
vi.mock('../preview-engine/prores-exporter', () => ({ exportProResScene: vi.fn() }))
vi.mock('../store/context', () => ({
  useEditor: (selector: (state: unknown) => unknown) => selector(mocks.getState()),
  useEditorStore: () => ({ getState: mocks.getState })
}))

import { ExportDialog } from './ExportDialog'

describe('export finalization', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.getState.mockReturnValue({ doc: doc() })
    mocks.open.mockResolvedValue({ exportId: 'export', outputPath: '/tmp/movie.mp4' })
    mocks.render.mockResolvedValue(undefined)
    mocks.abort.mockResolvedValue({ outcome: 'aborted' })
  })
  afterEach(cleanup)

  it('disables cancellation during commit and reports the final file', async () => {
    let finish!: (value: { outputPath: string }) => void
    mocks.commit.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    render(<ExportDialog onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await screen.findByText('Finalizing…')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mocks.abort).not.toHaveBeenCalled()
    await act(async () => finish({ outputPath: '/tmp/movie.mp4' }))
    expect(await screen.findByText('Exported to /tmp/movie.mp4')).toBeInTheDocument()
  })

  it('does not report cancellation or abort a commit when the editor unmounts', async () => {
    let finish!: (value: { outputPath: string }) => void
    mocks.commit.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const view = render(<ExportDialog onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await waitFor(() => expect(mocks.commit).toHaveBeenCalledOnce())
    view.unmount()
    expect(mocks.abort).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    await act(async () => finish({ outputPath: '/tmp/movie.mp4' }))
  })
})
