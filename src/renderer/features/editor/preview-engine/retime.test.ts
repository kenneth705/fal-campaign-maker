import { describe, expect, it } from 'vitest'
import { audio, doc } from '@shared/editor/test-fixtures'
import { collectAudioClips } from './audio-manager'
import {
  RetimedBufferCache,
  asPreparedPlan,
  needsPitchPreserveRetime,
  retimeCacheKey,
  retimeSourceSeconds,
  retimedFrameCount,
  type RetimePlan
} from './retime'

function plan(partial: Partial<RetimePlan> = {}): RetimePlan {
  return {
    clipId: 'clip-1',
    revisionId: 'rev-1',
    duration: 4,
    sourceIn: 2,
    speed: 0.5,
    pitchPreserve: true,
    ...partial
  }
}

describe('needsPitchPreserveRetime', () => {
  it('requires pitchPreserve AND a non-unit speed', () => {
    expect(needsPitchPreserveRetime(plan())).toBe(true)
    expect(needsPitchPreserveRetime(plan({ speed: 2 }))).toBe(true)
    expect(needsPitchPreserveRetime(plan({ speed: 1 }))).toBe(false)
    expect(needsPitchPreserveRetime(plan({ pitchPreserve: false }))).toBe(false)
  })
})

describe('asPreparedPlan', () => {
  it('zeroes the source mapping and keeps everything else', () => {
    const source = { ...plan(), timelineStart: 7, volume: 0.5, fadeIn: 1, fadeOut: 2 }
    const prepared = asPreparedPlan(source)
    expect(prepared.speed).toBe(1)
    expect(prepared.sourceIn).toBe(0)
    expect(prepared.timelineStart).toBe(7)
    expect(prepared.volume).toBe(0.5)
    expect(prepared.fadeIn).toBe(1)
    expect(prepared.fadeOut).toBe(2)
    expect(prepared.duration).toBe(4)
  })
})

describe('retime math', () => {
  it('source span is duration × speed', () => {
    expect(retimeSourceSeconds(plan())).toBe(2)
    expect(retimeSourceSeconds(plan({ speed: 2 }))).toBe(8)
  })

  it('prepared frame count covers the timeline duration', () => {
    expect(retimedFrameCount(plan(), 48000)).toBe(192000)
    expect(retimedFrameCount(plan({ duration: 0 }), 48000)).toBe(1)
  })
})

describe('retimeCacheKey', () => {
  it('shares work across clips with the same lowering inputs', () => {
    expect(retimeCacheKey(plan({ clipId: 'a' }), 48000)).toBe(retimeCacheKey(plan({ clipId: 'b' }), 48000))
  })

  it('differs on revision, span, speed, and sample rate', () => {
    const base = retimeCacheKey(plan(), 48000)
    expect(retimeCacheKey(plan({ revisionId: 'rev-2' }), 48000)).not.toBe(base)
    expect(retimeCacheKey(plan({ sourceIn: 0 }), 48000)).not.toBe(base)
    expect(retimeCacheKey(plan({ duration: 2 }), 48000)).not.toBe(base)
    expect(retimeCacheKey(plan({ speed: 0.25 }), 48000)).not.toBe(base)
    expect(retimeCacheKey(plan(), 44100)).not.toBe(base)
  })
})

describe('RetimedBufferCache', () => {
  const urlFor = (revisionId: string): string => `falmm-media://take/${revisionId}`
  const fakeBuffer = (): AudioBuffer => ({ duration: 1 }) as AudioBuffer

  it('dedupes concurrent gets for the same lowering', async () => {
    let renders = 0
    const cache = new RetimedBufferCache(async () => {
      renders += 1
      return fakeBuffer()
    })
    const a = cache.get(plan({ clipId: 'a' }), urlFor, 48000)
    const b = cache.get(plan({ clipId: 'b' }), urlFor, 48000)
    await Promise.all([a, b])
    expect(renders).toBe(1)
    expect(cache.size).toBe(1)
  })

  it('evicts least-recently-used beyond the limit', async () => {
    const rendered: string[] = []
    const cache = new RetimedBufferCache(async ({ plan: requested }) => {
      rendered.push(requested.revisionId)
      return fakeBuffer()
    }, 2)
    await cache.get(plan({ revisionId: 'rev-a' }), urlFor, 48000)
    await cache.get(plan({ revisionId: 'rev-b' }), urlFor, 48000)
    // Touch rev-a so rev-b is the LRU entry.
    await cache.get(plan({ revisionId: 'rev-a' }), urlFor, 48000)
    await cache.get(plan({ revisionId: 'rev-c' }), urlFor, 48000)
    await cache.get(plan({ revisionId: 'rev-a' }), urlFor, 48000)
    expect(rendered).toEqual(['rev-a', 'rev-b', 'rev-c'])
    await cache.get(plan({ revisionId: 'rev-b' }), urlFor, 48000)
    expect(rendered).toEqual(['rev-a', 'rev-b', 'rev-c', 'rev-b'])
  })

  it('never evicts in-flight prepares (may briefly exceed the limit)', async () => {
    const resolvers: Array<() => void> = []
    const cache = new RetimedBufferCache(
      () =>
        new Promise<AudioBuffer>((resolve) => {
          resolvers.push(() => resolve(fakeBuffer()))
        }),
      2
    )
    const first = cache.get(plan({ revisionId: 'rev-a' }), urlFor, 48000)
    const second = cache.get(plan({ revisionId: 'rev-b' }), urlFor, 48000)
    const third = cache.get(plan({ revisionId: 'rev-c' }), urlFor, 48000)
    // All three are still rendering — none may be evicted.
    expect(cache.size).toBe(3)
    for (const resolve of resolvers.splice(0)) resolve()
    await Promise.all([first, second, third])
    // Settled entries become evictable again on the next insert.
    const fourth = cache.get(plan({ revisionId: 'rev-d' }), urlFor, 48000)
    expect(cache.size).toBe(2)
    for (const resolve of resolvers.splice(0)) resolve()
    await fourth
  })

  it('a stale failure does not delete a newer entry under the same key', async () => {
    let rejectFirst: (error: Error) => void = () => {}
    let calls = 0
    const cache = new RetimedBufferCache(() => {
      calls += 1
      if (calls === 1) {
        return new Promise<AudioBuffer>((_resolve, reject) => {
          rejectFirst = reject
        })
      }
      return Promise.resolve(fakeBuffer())
    }, 1)
    const first = cache.get(plan({ revisionId: 'rev-a' }), urlFor, 48000)
    first.catch(() => {})
    // Force the first entry out by hand (clear simulates eviction), then
    // re-request the same key — a NEW promise now owns the slot.
    cache.clear()
    const second = cache.get(plan({ revisionId: 'rev-a' }), urlFor, 48000)
    rejectFirst(new Error('stale failure'))
    await expect(second).resolves.toBeDefined()
    // The stale rejection must not have removed the newer entry.
    expect(cache.size).toBe(1)
  })

  it('does not poison the cache on failure', async () => {
    let attempts = 0
    const cache = new RetimedBufferCache(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('decode failed')
      return fakeBuffer()
    })
    await expect(cache.get(plan(), urlFor, 48000)).rejects.toThrow('decode failed')
    await expect(cache.get(plan(), urlFor, 48000)).resolves.toBeDefined()
    expect(attempts).toBe(2)
  })
})

describe('collectAudioClips pitchPreserve', () => {
  it('defaults the optional-in-memory v2 field to true', () => {
    const withField = audio({ id: 'clip-a', pitchPreserve: false, speed: 2 })
    const withoutField = audio({ id: 'clip-b', timelineStart: 10 })
    delete (withoutField as { pitchPreserve?: boolean }).pitchPreserve
    const document = doc({ clips: [withField, withoutField] })
    const plans = collectAudioClips(document)
    expect(plans.find((entry) => entry.clipId === 'clip-a')?.pitchPreserve).toBe(false)
    expect(plans.find((entry) => entry.clipId === 'clip-b')?.pitchPreserve).toBe(true)
  })
})
