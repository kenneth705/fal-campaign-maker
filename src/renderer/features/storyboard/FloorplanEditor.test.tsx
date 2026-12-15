import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Floorplan } from '@shared/domain/floorplan'
import { FloorplanEditor } from './FloorplanEditor'

afterEach(cleanup)
const empty: Floorplan = { version: 1, items: [] }
const external: Floorplan = {
  version: 1,
  items: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      kind: 'prop',
      label: 'Saved desk',
      x: 0.1,
      y: 0.2,
      x2: 0.1,
      y2: 0.2,
      angle: 0
    }
  ]
}

describe('floorplan durable edits', () => {
  it('commits camera rotation, undo and redo and restores the previous plan after a failed save', async () => {
    const onCommit = vi.fn<(value: Floorplan) => Promise<boolean>>(async () => true)
    render(<FloorplanEditor value={empty} onCommit={onCommit} />)
    fireEvent.click(screen.getByRole('button', { name: '+ camera' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled())
    fireEvent.keyDown(screen.getByRole('application'), { key: 'ArrowRight', altKey: true })
    await waitFor(() => expect(onCommit).toHaveBeenCalledTimes(2))
    expect(onCommit.mock.calls[1]![0].items[0]!.angle).toBe(5)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled())
    expect(onCommit.mock.calls.at(-1)![0].items[0]!.angle).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled())
    onCommit.mockResolvedValueOnce(false)
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Delete' })
    expect(await screen.findByRole('alert')).toHaveTextContent('not saved')
    expect(screen.getByText('camera', { selector: 'text' })).toBeInTheDocument()
  })

  it('cancels an active drag and clears old undo history when an external plan arrives', async () => {
    const onCommit = vi.fn<(value: Floorplan) => Promise<boolean>>(async () => true)
    const view = render(<FloorplanEditor value={empty} onCommit={onCommit} />)
    fireEvent.click(screen.getByRole('button', { name: '+ wall' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled())
    const canvas = screen.getByRole('application') as unknown as SVGSVGElement
    canvas.setPointerCapture = vi.fn()
    fireEvent.pointerDown(view.container.querySelector('circle')!)
    view.rerender(<FloorplanEditor value={external} onCommit={onCommit} />)
    fireEvent.pointerUp(canvas)
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    expect(screen.getByText('Saved desk')).toBeInTheDocument()
  })

  it('recognizes its own saved value without losing undo and does not roll back newer external state', async () => {
    let resolve!: (saved: boolean) => void
    const onCommit = vi.fn<(value: Floorplan) => Promise<boolean>>(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        })
    )
    const view = render(<FloorplanEditor value={empty} onCommit={onCommit} />)
    fireEvent.click(screen.getByRole('button', { name: '+ character' }))
    const proposed = onCommit.mock.calls[0]![0]
    view.rerender(<FloorplanEditor value={proposed} onCommit={onCommit} />)
    await act(async () => resolve(true))
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '+ camera' }))
    view.rerender(<FloorplanEditor value={external} onCommit={onCommit} />)
    await act(async () => resolve(false))
    expect(screen.getByText('Saved desk')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
  })
})
