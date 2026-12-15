import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { Dialog } from './Dialog'
import { Popover } from './Popover'
import { hasOpenOverlay, overlayCount } from './overlay'

afterEach(cleanup)

describe('overlay stack accessors', () => {
  it('reports nothing open before any overlay mounts', () => {
    expect(overlayCount()).toBe(0)
    expect(hasOpenOverlay()).toBe(false)
  })

  it('counts every open layer and drains on unmount', () => {
    const { unmount } = render(
      <>
        <Dialog title="Outer" onClose={() => {}}>
          <p>outer</p>
        </Dialog>
        <Dialog title="Inner" onClose={() => {}}>
          <p>inner</p>
        </Dialog>
      </>
    )
    expect(overlayCount()).toBe(2)
    expect(hasOpenOverlay()).toBe(true)

    unmount()
    expect(overlayCount()).toBe(0)
    expect(hasOpenOverlay()).toBe(false)
  })

  it('counts a non-dismissable layer too (it still owns the keyboard)', () => {
    render(
      <Dialog title="Busy" onClose={() => {}} dismissable={false}>
        <p>working</p>
      </Dialog>
    )
    expect(hasOpenOverlay()).toBe(true)
  })
})

describe('mounted-but-closed layers (the dead-keyboard regression)', () => {
  // A Popover kept mounted with a null anchor must be INERT: an entry on the
  // stack silences every editor shortcut via hasOpenOverlay() — the
  // 2026-08-26 field bug (the editor's always-mounted Captions menu).
  it('Popover with a null anchor occupies no stack entry and renders nothing', () => {
    const { container, rerender } = render(
      <Popover anchorEl={null} onClose={() => {}}>
        <p>menu</p>
      </Popover>
    )
    expect(overlayCount()).toBe(0)
    expect(hasOpenOverlay()).toBe(false)
    expect(container.innerHTML).toBe('')
    expect(document.body.textContent).not.toContain('menu')

    const anchor = document.createElement('button')
    document.body.appendChild(anchor)
    rerender(
      <Popover anchorEl={anchor} onClose={() => {}}>
        <p>menu</p>
      </Popover>
    )
    expect(overlayCount()).toBe(1)
    expect(document.body.textContent).toContain('menu')

    rerender(
      <Popover anchorEl={null} onClose={() => {}}>
        <p>menu</p>
      </Popover>
    )
    expect(overlayCount()).toBe(0)
    expect(hasOpenOverlay()).toBe(false)
    anchor.remove()
  })
})
