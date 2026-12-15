import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __resetPendingEdits,
  flushPendingEdits,
  registerPendingEdit,
  trackOrphanCommit
} from './pendingEdits'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('pendingEdits', () => {
  beforeEach(() => {
    __resetPendingEdits()
  })

  it('flushes nothing when no editor is registered', async () => {
    await expect(flushPendingEdits()).resolves.toEqual({ committedOwnerIds: [] })
  })

  it('runs flushers sequentially in registration order', async () => {
    const order: string[] = []
    const slow = async (name: string) => {
      order.push(`${name}:start`)
      await tick()
      order.push(`${name}:end`)
      return false
    }
    registerPendingEdit(() => slow('a'))
    registerPendingEdit(() => slow('b'))

    await flushPendingEdits()

    // Interleaved starts would mean concurrent storyboardCommand writes, where
    // an earlier response can clobber a later one.
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('reports only the owners that actually wrote', async () => {
    registerPendingEdit(() => true, 'clip-wrote')
    registerPendingEdit(() => false, 'clip-clean')

    const { committedOwnerIds } = await flushPendingEdits()

    expect(committedOwnerIds).toEqual(['clip-wrote'])
  })

  it('does not reject when a flusher throws, and still flushes the others', async () => {
    const after = vi.fn(() => false)
    registerPendingEdit(() => {
      throw new Error('commit failed')
    }, 'clip-bad')
    registerPendingEdit(after, 'clip-good')

    const { committedOwnerIds } = await flushPendingEdits()

    expect(after).toHaveBeenCalled()
    expect(committedOwnerIds).not.toContain('clip-bad')
  })

  it('calls a throwing flusher once, not once per pass', async () => {
    const boom = vi.fn(() => {
      throw new Error('nope')
    })
    registerPendingEdit(boom)

    await flushPendingEdits()

    expect(boom).toHaveBeenCalledTimes(1)
  })

  it('unregister removes the flusher', async () => {
    const flush = vi.fn(() => false)
    const unregister = registerPendingEdit(flush)
    unregister()

    await flushPendingEdits()

    expect(flush).not.toHaveBeenCalled()
  })

  it('awaits an orphaned commit from an unmounted editor', async () => {
    let landed = false
    trackOrphanCommit(
      (async () => {
        await tick()
        landed = true
      })(),
      'clip-unmounted'
    )

    const { committedOwnerIds } = await flushPendingEdits()

    expect(landed).toBe(true)
    expect(committedOwnerIds).toContain('clip-unmounted')
  })

  it('does not reject when an orphaned commit rejects', async () => {
    trackOrphanCommit(Promise.reject(new Error('write failed')))

    await expect(flushPendingEdits()).resolves.toBeDefined()
  })

  it('terminates when a flusher keeps registering more work', async () => {
    let spawned = 0
    const greedy = () => {
      if (spawned < 10) {
        spawned += 1
        registerPendingEdit(greedy)
      }
      return true
    }
    registerPendingEdit(greedy)

    // The bound is what keeps a pathological editor from hanging a click.
    await expect(flushPendingEdits()).resolves.toBeDefined()
  })

  it('picks up work a settled orphan registered', async () => {
    const late = vi.fn(() => false)
    trackOrphanCommit(
      (async () => {
        await tick()
        registerPendingEdit(late, 'clip-late')
      })()
    )

    await flushPendingEdits()

    expect(late).toHaveBeenCalled()
  })
})
