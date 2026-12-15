import { beforeEach, describe, expect, it, vi } from 'vitest'

const mediabunny = vi.hoisted(() => ({
  inputs: [] as Array<{ dispose: ReturnType<typeof vi.fn> }>,
  sinks: [] as unknown[],
  getPrimaryAudioTrack: vi.fn<() => Promise<unknown>>()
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

    getPrimaryAudioTrack(): Promise<unknown> {
      return mediabunny.getPrimaryAudioTrack()
    }
  },
  AudioBufferSink: class {
    constructor() {
      mediabunny.sinks.push(this)
    }
  }
}))

import { PreviewAudioManager } from './audio-manager'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function getAudioSink(manager: PreviewAudioManager, revisionId: string): Promise<unknown> {
  return (
    manager as unknown as {
      getAudioSink(revisionId: string): Promise<unknown>
    }
  ).getAudioSink(revisionId)
}

describe('PreviewAudioManager sink lifecycle', () => {
  beforeEach(() => {
    mediabunny.inputs.length = 0
    mediabunny.sinks.length = 0
    mediabunny.getPrimaryAudioTrack.mockReset()
  })

  it('shares one in-flight initializer for concurrent requests of a revision', async () => {
    const track = deferred<unknown>()
    mediabunny.getPrimaryAudioTrack.mockReturnValue(track.promise)
    const manager = new PreviewAudioManager((revisionId) => `falmm-media://${revisionId}`)

    const first = getAudioSink(manager, 'revision-1')
    const second = getAudioSink(manager, 'revision-1')

    expect(mediabunny.inputs).toHaveLength(1)
    expect(mediabunny.getPrimaryAudioTrack).toHaveBeenCalledOnce()
    track.resolve({})

    const [firstSink, secondSink] = await Promise.all([first, second])
    expect(firstSink).toBe(secondSink)
    expect(mediabunny.sinks).toHaveLength(1)
  })

  it('disposes an initializer that resolves after sink disposal without caching it', async () => {
    const track = deferred<unknown>()
    mediabunny.getPrimaryAudioTrack.mockReturnValue(track.promise)
    const manager = new PreviewAudioManager((revisionId) => `falmm-media://${revisionId}`)

    const pending = getAudioSink(manager, 'revision-1')
    manager.dispose()
    track.resolve({})

    await expect(pending).resolves.toBeNull()
    expect(mediabunny.inputs[0]?.dispose).toHaveBeenCalledOnce()
    expect(mediabunny.sinks).toHaveLength(0)
    const state = manager as unknown as {
      inputs: Map<string, unknown>
      sinks: Map<string, unknown>
    }
    expect(state.inputs.size).toBe(0)
    expect(state.sinks.size).toBe(0)
  })
})
