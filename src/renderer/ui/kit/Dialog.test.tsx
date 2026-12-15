import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Dialog } from './Dialog'

afterEach(cleanup)

describe('Dialog', () => {
  it('labels itself from the title and focuses the first control', () => {
    render(
      <Dialog title="Rename timeline" onClose={() => {}}>
        <input aria-label="Name" />
      </Dialog>
    )
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Rename timeline')
    expect(document.activeElement).toBe(screen.getByLabelText('Name'))
  })

  it('closes on Escape and on a press that starts on the scrim', () => {
    const onClose = vi.fn()
    const { container } = render(
      <Dialog title="T" onClose={onClose}>
        <p>body</p>
      </Dialog>
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    const scrim = container.firstElementChild as HTMLElement
    fireEvent.mouseDown(scrim)
    expect(onClose).toHaveBeenCalledTimes(2)

    fireEvent.mouseDown(screen.getByRole('dialog'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('swallows Escape and scrim clicks when not dismissable', () => {
    const onClose = vi.fn()
    const { container } = render(
      <Dialog title="T" onClose={onClose} dismissable={false}>
        <p>body</p>
      </Dialog>
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.mouseDown(container.firstElementChild as HTMLElement)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('routes Escape to the topmost dialog only', () => {
    const outer = vi.fn()
    const inner = vi.fn()
    render(
      <>
        <Dialog title="Outer" onClose={outer}>
          <p>outer</p>
        </Dialog>
        <Dialog title="Inner" onClose={inner}>
          <p>inner</p>
        </Dialog>
      </>
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(inner).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
  })

  it('restores focus to the opener on close', () => {
    function Harness({ open }: { open: boolean }) {
      return (
        <>
          <button type="button">Opener</button>
          {open && (
            <Dialog title="T" onClose={() => {}}>
              <button type="button">Inside</button>
            </Dialog>
          )}
        </>
      )
    }
    const { rerender } = render(<Harness open={false} />)
    const opener = screen.getByRole('button', { name: 'Opener' })
    opener.focus()

    rerender(<Harness open />)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Inside' }))

    rerender(<Harness open={false} />)
    expect(document.activeElement).toBe(opener)
  })

  it('locks body scroll while open and restores it on unmount', () => {
    const { unmount } = render(
      <Dialog title="T" onClose={() => {}}>
        <p>body</p>
      </Dialog>
    )
    expect(document.body.style.overflow).toBe('hidden')
    unmount()
    expect(document.body.style.overflow).toBe('')
  })
})
