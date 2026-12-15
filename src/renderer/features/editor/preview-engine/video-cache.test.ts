import { beforeEach, describe, expect, it, vi } from 'vitest'

const mediabunny = vi.hoisted(() => ({
  inputs: [] as Array<{ dispose: ReturnType<typeof vi.fn> }>,
  canvasSinks: [] as unknown[],
  getPrimaryVideoTrack: vi.fn<() => Promise<unknown>>()
}))

vi.mock('mediabunny', () => ({
  ALL_FORMATS: {},
  UrlSource: class {
    constructor(readonly url: string) {}
  },
  Input: class {
    readonly dispose = vi.fn()

    constructor() {
      mediabunny.inputs.push(this)
    }

    getPrimaryVideoTrack(): Promise<unknown> {
      return mediabunny.getPrimaryVideoTrack()
    }
  },
  CanvasSink: class {
    constructor() {
      mediabunny.canvasSinks.push(this)
    }
  }
}))

import { VideoCache } from './video-cache'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('VideoCache initializer lifecycle', () => {
  beforeEach(() => {
    mediabunny.inputs.length = 0
    mediabunny.canvasSinks.length = 0
    mediabunny.getPrimaryVideoTrack.mockReset()
  })

  it('disposes an input when its track lookup resolves after clearAll', async () => {
    const track = deferred<unknown>()
    const canDecode = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
    mediabunny.getPrimaryVideoTrack.mockReturnValue(track.promise)
    const cache = new VideoCache((revisionId) => `falmm-media://${revisionId}`)

    const pending = cache.getFrameAt({ revisionId: 'revision-1', time: 0 })
    cache.clearAll()
    track.resolve({ canDecode })

    await expect(pending).resolves.toBeNull()
    expect(canDecode).not.toHaveBeenCalled()
    expect(mediabunny.inputs[0]?.dispose).toHaveBeenCalledOnce()
    expect(cache.getStats().totalSinks).toBe(0)
  })

  it('disposes an input when codec detection resolves after clearAll', async () => {
    const canDecodeResult = deferred<boolean>()
    const canDecode = vi.fn(() => canDecodeResult.promise)
    mediabunny.getPrimaryVideoTrack.mockResolvedValue({ canDecode })
    const cache = new VideoCache((revisionId) => `falmm-media://${revisionId}`)

    const pending = cache.getFrameAt({ revisionId: 'revision-1', time: 0 })
    await vi.waitFor(() => expect(canDecode).toHaveBeenCalledOnce())
    cache.clearAll()
    canDecodeResult.resolve(true)

    await expect(pending).resolves.toBeNull()
    expect(mediabunny.inputs[0]?.dispose).toHaveBeenCalledOnce()
    expect(mediabunny.canvasSinks).toHaveLength(0)
    expect(cache.getStats().totalSinks).toBe(0)
  })
})
