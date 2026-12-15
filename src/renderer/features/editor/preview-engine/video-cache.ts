/**
 * Decoder sink cache (RF-EDIT W4).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/services/video-cache/service.ts,
 * pinned cf5e79e9 — adapted: keyed by asset REVISION id over `falmm-media://`
 * UrlSource (W0 gate D) instead of File/BlobSource, and an instance per engine
 * instead of a module singleton. See THIRD_PARTY_NOTICES.md.
 *
 * The load-bearing heuristic (W0 gate E: 60fps vs 10fps): while playback
 * advances, frames come from ONE sequential `canvases()` iterator per sink;
 * a hard seek only happens when the requested time leaves the iterator's
 * 2-second forward window. Do not "simplify" this into per-frame getCanvas().
 */
import { ALL_FORMATS, CanvasSink, Input, UrlSource, type WrappedCanvas } from 'mediabunny'

interface VideoSinkData {
  input: Input
  sink: CanvasSink
  iterator: AsyncGenerator<WrappedCanvas, void, unknown> | null
  currentFrame: WrappedCanvas | null
  nextFrame: WrappedCanvas | null
  lastTime: number
  prefetching: boolean
  prefetchPromise: Promise<void> | null
  /** Monotonic use stamp for LRU eviction. */
  lastUsedStamp: number
}

/** Decoder + frame-buffer memory per sink is substantial; a long film scrubbed
 *  end-to-end would otherwise accumulate one per revision (W6 parity item). */
const MAX_SINKS = 12

export class VideoCache {
  private sinks = new Map<string, VideoSinkData>()
  private initPromises = new Map<string, Promise<void>>()
  private frameChain = new Map<string, Promise<unknown>>()
  private seekGenerations = new Map<string, number>()
  private lifecycleGeneration = 0
  private useCounter = 0

  constructor(private readonly urlFor: (revisionId: string) => string) {}

  async getFrameAt({
    revisionId,
    time
  }: {
    revisionId: string
    time: number
  }): Promise<WrappedCanvas | null> {
    await this.ensureSink(revisionId)
    const sinkData = this.sinks.get(revisionId)
    if (!sinkData) return null
    sinkData.lastUsedStamp = ++this.useCounter

    // Generation counter: when requests pile up, intermediate ones resolve to
    // the latest decoded frame instead of each forcing its own decode.
    const generation = (this.seekGenerations.get(revisionId) ?? 0) + 1
    this.seekGenerations.set(revisionId, generation)

    const previous = this.frameChain.get(revisionId) ?? Promise.resolve()
    const current = previous.then(() => {
      if (this.seekGenerations.get(revisionId) !== generation) {
        return sinkData.currentFrame ?? null
      }
      return this.resolveFrame({ sinkData, time })
    })
    this.frameChain.set(
      revisionId,
      current.catch(() => {})
    )
    return current
  }

  private async resolveFrame({
    sinkData,
    time
  }: {
    sinkData: VideoSinkData
    time: number
  }): Promise<WrappedCanvas | null> {
    if (sinkData.nextFrame && sinkData.nextFrame.timestamp <= time) {
      sinkData.currentFrame = sinkData.nextFrame
      sinkData.nextFrame = null
      this.startPrefetch({ sinkData })
    }

    if (sinkData.currentFrame && this.isFrameValid({ frame: sinkData.currentFrame, time })) {
      if (!sinkData.nextFrame && !sinkData.prefetching) {
        this.startPrefetch({ sinkData })
      }
      return sinkData.currentFrame
    }

    if (
      sinkData.iterator &&
      sinkData.currentFrame &&
      time >= sinkData.lastTime &&
      time < sinkData.lastTime + 2.0
    ) {
      const frame = await this.iterateToTime({ sinkData, targetTime: time })
      if (frame) {
        if (!sinkData.nextFrame && !sinkData.prefetching) {
          this.startPrefetch({ sinkData })
        }
        return frame
      }
    }

    const frame = await this.seekToTime({ sinkData, time })
    if (frame && !sinkData.nextFrame && !sinkData.prefetching) {
      this.startPrefetch({ sinkData })
    }
    return frame
  }

  private isFrameValid({ frame, time }: { frame: WrappedCanvas; time: number }): boolean {
    return time >= frame.timestamp && time < frame.timestamp + frame.duration
  }

  private async iterateToTime({
    sinkData,
    targetTime
  }: {
    sinkData: VideoSinkData
    targetTime: number
  }): Promise<WrappedCanvas | null> {
    if (!sinkData.iterator) return null
    try {
      while (true) {
        if (sinkData.prefetching && sinkData.prefetchPromise) {
          await sinkData.prefetchPromise
        }
        if (sinkData.nextFrame && sinkData.nextFrame.timestamp <= targetTime + 0.05) {
          sinkData.currentFrame = sinkData.nextFrame
          sinkData.nextFrame = null
        } else {
          const { value: frame, done } = await sinkData.iterator.next()
          if (done || !frame) break
          sinkData.currentFrame = frame
        }

        const frame = sinkData.currentFrame
        if (!frame) break
        sinkData.lastTime = frame.timestamp
        if (this.isFrameValid({ frame, time: targetTime })) {
          return frame
        }
        if (frame.timestamp > targetTime + 1.0) break
      }
    } catch (error) {
      console.warn('[preview-engine] frame iterator failed, will restart:', error)
      sinkData.iterator = null
    }
    return null
  }

  private async seekToTime({
    sinkData,
    time
  }: {
    sinkData: VideoSinkData
    time: number
  }): Promise<WrappedCanvas | null> {
    try {
      if (sinkData.prefetching && sinkData.prefetchPromise) {
        await sinkData.prefetchPromise
      }
      if (sinkData.iterator) {
        await sinkData.iterator.return()
        sinkData.iterator = null
      }
      sinkData.nextFrame = null
      sinkData.iterator = sinkData.sink.canvases(time)
      sinkData.lastTime = time

      const { value: frame } = await sinkData.iterator.next()
      if (frame) {
        sinkData.currentFrame = frame
        this.startPrefetch({ sinkData })
        return frame
      }
    } catch (error) {
      console.warn('[preview-engine] video seek failed:', error)
    }
    return null
  }

  private startPrefetch({ sinkData }: { sinkData: VideoSinkData }): void {
    if (sinkData.prefetching || !sinkData.iterator || sinkData.nextFrame) return
    sinkData.prefetching = true
    sinkData.prefetchPromise = this.prefetchNextFrame({ sinkData })
  }

  private async prefetchNextFrame({ sinkData }: { sinkData: VideoSinkData }): Promise<void> {
    if (!sinkData.iterator) {
      sinkData.prefetching = false
      sinkData.prefetchPromise = null
      return
    }
    try {
      const { value: frame, done } = await sinkData.iterator.next()
      if (done || !frame) {
        sinkData.prefetching = false
        sinkData.prefetchPromise = null
        return
      }
      sinkData.nextFrame = frame
      sinkData.prefetching = false
      sinkData.prefetchPromise = null
    } catch (error) {
      console.warn('[preview-engine] frame prefetch failed:', error)
      sinkData.prefetching = false
      sinkData.prefetchPromise = null
      sinkData.iterator = null
    }
  }

  private async ensureSink(revisionId: string): Promise<void> {
    if (this.sinks.has(revisionId)) return
    const pending = this.initPromises.get(revisionId)
    if (pending) {
      await pending
      return
    }
    const initPromise = this.initializeSink(revisionId)
    this.initPromises.set(revisionId, initPromise)
    try {
      await initPromise
    } finally {
      if (this.initPromises.get(revisionId) === initPromise) {
        this.initPromises.delete(revisionId)
      }
    }
  }

  private async initializeSink(revisionId: string): Promise<void> {
    const lifecycleGeneration = this.lifecycleGeneration
    const input = new Input({
      source: new UrlSource(this.urlFor(revisionId)),
      formats: ALL_FORMATS
    })
    try {
      const videoTrack = await input.getPrimaryVideoTrack()
      if (lifecycleGeneration !== this.lifecycleGeneration) {
        input.dispose()
        return
      }
      if (!videoTrack) throw new Error('No video track found')
      const canDecode = await videoTrack.canDecode()
      if (lifecycleGeneration !== this.lifecycleGeneration) {
        input.dispose()
        return
      }
      if (!canDecode) throw new Error('Video codec not supported for decoding')
      const sink = new CanvasSink(videoTrack, { poolSize: 3, fit: 'contain' })
      this.evictLeastRecentlyUsed(MAX_SINKS - 1)
      this.sinks.set(revisionId, {
        input,
        sink,
        iterator: null,
        currentFrame: null,
        nextFrame: null,
        lastTime: -1,
        prefetching: false,
        prefetchPromise: null,
        lastUsedStamp: ++this.useCounter
      })
    } catch (error) {
      input.dispose()
      console.error(`[preview-engine] video sink init failed for ${revisionId}:`, error)
      throw error
    }
  }

  /**
   * Warm a COLD revision's decoder at `time` (upcoming cut). No-op when a sink
   * already exists — an active layer's sequential iterator must never be
   * disturbed by lookahead (shared-revision seek thrash).
   */
  warm(revisionId: string, time: number): void {
    if (this.sinks.has(revisionId) || this.initPromises.has(revisionId)) return
    void this.getFrameAt({ revisionId, time }).catch(() => {})
  }

  /** Evict least-recently-used sinks until at most `keep` remain. Active
   *  layers refresh their stamp every frame, so they never rank last. */
  private evictLeastRecentlyUsed(keep: number): void {
    while (this.sinks.size > keep) {
      let oldest: { revisionId: string; stamp: number } | null = null
      for (const [revisionId, sinkData] of this.sinks) {
        if (!oldest || sinkData.lastUsedStamp < oldest.stamp) {
          oldest = { revisionId, stamp: sinkData.lastUsedStamp }
        }
      }
      if (!oldest) return
      this.clearVideo(oldest.revisionId)
    }
  }

  clearVideo(revisionId: string): void {
    const sinkData = this.sinks.get(revisionId)
    if (sinkData) {
      if (sinkData.iterator) void sinkData.iterator.return()
      sinkData.input.dispose()
      this.sinks.delete(revisionId)
    }
    this.initPromises.delete(revisionId)
    this.frameChain.delete(revisionId)
    this.seekGenerations.delete(revisionId)
  }

  clearAll(): void {
    this.lifecycleGeneration++
    this.initPromises.clear()
    for (const revisionId of [...this.sinks.keys()]) {
      this.clearVideo(revisionId)
    }
  }

  getStats(): { totalSinks: number; activeSinks: number; cachedFrames: number } {
    return {
      totalSinks: this.sinks.size,
      activeSinks: [...this.sinks.values()].filter((s) => s.iterator).length,
      cachedFrames: [...this.sinks.values()].filter((s) => s.currentFrame).length
    }
  }
}
