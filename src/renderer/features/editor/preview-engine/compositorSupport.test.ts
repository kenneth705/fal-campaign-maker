import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  __resetCompositorSupportForTests,
  __setCompositorSupportForTests,
  compositorFailureReason,
  compositorSupportStatus,
  markCompositorFailed,
  markCompositorOk,
  subscribeCompositorSupport
} from './compositorSupport'

/** W6 degraded-GPU support store — the state machine useTransport's engine
 *  selection and PreviewPanel's banner hang off. */
describe('compositorSupport', () => {
  afterEach(() => {
    __resetCompositorSupportForTests()
    vi.unstubAllGlobals()
  })

  it('starts failed when the environment has no navigator.gpu (jsdom)', () => {
    // jsdom has navigator but no gpu — the load-time probe must catch it so a
    // flag-on machine without WebGPU never constructs the compositor engine.
    expect('gpu' in navigator).toBe(false)
    expect(compositorSupportStatus()).toBe('failed')
    expect(compositorFailureReason()).toMatch(/WebGPU/)
  })

  it('markCompositorFailed records the cause and notifies subscribers', () => {
    __setCompositorSupportForTests('untested')
    const listener = vi.fn()
    const unsubscribe = subscribeCompositorSupport(listener)
    markCompositorFailed(new Error('device lost'))
    expect(compositorSupportStatus()).toBe('failed')
    expect(compositorFailureReason()).toBe('device lost')
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('failed is sticky: a second failure does not re-notify', () => {
    __setCompositorSupportForTests('untested')
    const listener = vi.fn()
    subscribeCompositorSupport(listener)
    markCompositorFailed('first')
    markCompositorFailed('second')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(compositorFailureReason()).toBe('first')
  })

  it('markCompositorOk clears the reason and notifies once', () => {
    __setCompositorSupportForTests('untested')
    const listener = vi.fn()
    subscribeCompositorSupport(listener)
    markCompositorOk()
    markCompositorOk()
    expect(compositorSupportStatus()).toBe('ok')
    expect(compositorFailureReason()).toBeNull()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  // The `compositorWanted` escape-hatch case was REMOVED with the hatch itself
  // when W9 shipped (contracted in redesign-editor.md W6/W9 rows) — the one
  // authorized test edit of this phase, mirroring the W2 precedent.

  it('unsubscribed listeners stop receiving updates', () => {
    __setCompositorSupportForTests('untested')
    const listener = vi.fn()
    const unsubscribe = subscribeCompositorSupport(listener)
    unsubscribe()
    markCompositorFailed('gone')
    expect(listener).not.toHaveBeenCalled()
  })
})
