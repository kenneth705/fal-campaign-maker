import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import { createSharedResource } from './createSharedResource'

// vitest runs without globals, so RTL's auto-cleanup never registers itself
afterEach(cleanup)

describe('createSharedResource', () => {
  it('fetches once for a key and serves later mounts from cache', async () => {
    const fetcher = vi.fn(async (key: string) => `value:${key}`)
    const resource = createSharedResource(fetcher)

    const first = renderHook(() => resource.useResource('p1'))
    await waitFor(() => expect(first.result.current.data).toBe('value:p1'))
    expect(first.result.current.loading).toBe(false)

    const second = renderHook(() => resource.useResource('p1'))
    expect(second.result.current.data).toBe('value:p1')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('keys separately so a project switch never serves the wrong project', async () => {
    const fetcher = vi.fn(async (key: string) => `value:${key}`)
    const resource = createSharedResource(fetcher)

    const { result, rerender } = renderHook(({ key }) => resource.useResource(key), {
      initialProps: { key: 'p1' }
    })
    await waitFor(() => expect(result.current.data).toBe('value:p1'))

    rerender({ key: 'p2' })
    await waitFor(() => expect(result.current.data).toBe('value:p2'))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('refresh() refetches and updates every subscriber of the key', async () => {
    let n = 0
    const resource = createSharedResource(async () => ++n)

    const a = renderHook(() => resource.useResource('k'))
    const b = renderHook(() => resource.useResource('k'))
    await waitFor(() => expect(a.result.current.data).toBe(1))
    expect(b.result.current.data).toBe(1)

    await act(async () => {
      await a.result.current.refresh()
    })
    expect(a.result.current.data).toBe(2)
    expect(b.result.current.data).toBe(2)
  })

  it('keeps the previous data visible while refreshing', async () => {
    let resolveSecond: ((v: string) => void) | undefined
    let call = 0
    const resource = createSharedResource(async () => {
      call += 1
      if (call === 1) return 'first'
      return new Promise<string>((resolve) => {
        resolveSecond = resolve
      })
    })

    const { result } = renderHook(() => resource.useResource('k'))
    await waitFor(() => expect(result.current.data).toBe('first'))

    act(() => {
      void result.current.refresh()
    })
    expect(result.current.loading).toBe(true)
    expect(result.current.data).toBe('first')

    await act(async () => {
      resolveSecond?.('second')
    })
    await waitFor(() => expect(result.current.data).toBe('second'))
  })

  it('surfaces errors without clearing cached data', async () => {
    let call = 0
    const resource = createSharedResource(async () => {
      call += 1
      if (call === 1) return 'ok'
      throw new Error('offline')
    })

    const { result } = renderHook(() => resource.useResource('k'))
    await waitFor(() => expect(result.current.data).toBe('ok'))

    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error?.message).toBe('offline')
    expect(result.current.data).toBe('ok')
    expect(result.current.loading).toBe(false)
  })

  it('invalidate refetches while mounted and forgets the key once nobody is', async () => {
    const fetcher = vi.fn(async (key: string) => `value:${key}`)
    const resource = createSharedResource(fetcher)

    const mounted = renderHook(() => resource.useResource('k'))
    await waitFor(() => expect(mounted.result.current.data).toBe('value:k'))

    await act(async () => {
      resource.invalidate('k')
    })
    expect(fetcher).toHaveBeenCalledTimes(2)

    mounted.unmount()
    resource.invalidate('k')
    expect(resource.peek('k')).toBeUndefined()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('does not fetch for a null key', () => {
    const fetcher = vi.fn(async (key: string) => key)
    const resource = createSharedResource(fetcher)
    const { result } = renderHook(() => resource.useResource(null))
    expect(fetcher).not.toHaveBeenCalled()
    expect(result.current.loading).toBe(false)
    expect(result.current.data).toBeNull()
  })

  it('shares one in-flight fetch between simultaneous mounts', async () => {
    const fetcher = vi.fn(async (key: string) => `value:${key}`)
    const resource = createSharedResource(fetcher)

    function Both() {
      resource.useResource('k')
      resource.useResource('k')
      return null
    }
    render(<Both />)
    await waitFor(() => expect(resource.peek('k')?.data).toBe('value:k'))
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
