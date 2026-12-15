/**
 * WebAudio lookahead playback (RF-EDIT W4).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/core/managers/audio-manager.ts,
 * pinned cf5e79e9 — adapted to our document model: clips carry
 * sourceIn/speed/volume/fadeIn/fadeOut, fades become gain automation
 * (linear ramps — matches the render's afade), and sessions are driven
 * explicitly by the playback engine instead of store subscriptions. Their
 * prepared-buffer concept lives in retime.ts (W10f): a pitchPreserve clip at
 * speed ≠ 1 plays ONE pre-stretched timeline-domain buffer at rate 1 instead
 * of the sink-iterator pipe. See THIRD_PARTY_NOTICES.md.
 *
 * Scheduling model: a 2s lookahead window scanned every 500ms; each active
 * clip runs one AudioBufferSink iterator whose buffers are scheduled at exact
 * AudioContext timestamps (gapless), with late-start salvage and a bounded
 * latency-compensation resync when the pipe falls behind.
 */
import { ALL_FORMATS, AudioBufferSink, Input, UrlSource } from 'mediabunny'
import type { EditorDocument } from '@shared/editor/document'
import { clipDuration } from '@shared/editor/query'
import { RetimedBufferCache, asPreparedPlan, needsPitchPreserveRetime } from './retime'
import { audioEnvelopeGain } from './timing'

export interface AudioClipPlan {
  clipId: string
  revisionId: string
  timelineStart: number
  duration: number
  sourceIn: number
  speed: number
  volume: number
  fadeIn: number
  fadeOut: number
  pitchPreserve: boolean
}

/** Audible audio clips of the document (pure). */
export function collectAudioClips(document: EditorDocument): AudioClipPlan[] {
  const mutedTracks = new Set(
    document.timeline.tracks.filter((track) => track.muted).map((track) => track.id)
  )
  const clips: AudioClipPlan[] = []
  for (const clip of document.timeline.clips) {
    if (clip.kind !== 'audio' || clip.muted || mutedTracks.has(clip.trackId)) continue
    if (clip.volume <= 0) continue
    clips.push({
      clipId: clip.id,
      revisionId: clip.source.revisionId,
      timelineStart: clip.timelineStart,
      duration: clipDuration(clip),
      sourceIn: clip.sourceIn,
      speed: clip.speed,
      volume: clip.volume,
      fadeIn: clip.fadeIn,
      fadeOut: clip.fadeOut,
      // Optional-in-memory v2 field (W2 discipline): default is true.
      pitchPreserve: clip.pitchPreserve ?? true
    })
  }
  return clips
}

const LOOKAHEAD_SECONDS = 2
const SCHEDULE_INTERVAL_MS = 500
/** Sinks accumulate per revision over a long continuous play — cap w/ LRU
 *  (an evicted revision simply re-opens on its next activation). */
const MAX_AUDIO_SINKS = 16

export class PreviewAudioManager {
  private audioContext: AudioContext | null = null
  private masterGain: GainNode | null = null
  private playbackStartTime = 0
  private playbackStartContextTime = 0
  private scheduleTimer: number | null = null
  private clips: AudioClipPlan[] = []
  private sinks = new Map<string, AudioBufferSink>()
  private inputs = new Map<string, Input>()
  private initPromises = new Map<string, Promise<AudioBufferSink | null>>()
  private lifecycleGeneration = 0
  private sinkUseStamps = new Map<string, number>()
  private sinkUseCounter = 0
  private activeClipIds = new Set<string>()
  private clipIterators = new Map<string, AsyncGenerator<unknown, void, unknown>>()
  private queuedSources = new Set<AudioBufferSourceNode>()
  private sessionId = 0
  private playing = false
  private latencyCompensationSeconds = 0
  /** Prepared pitch-preserve buffers (retime.ts). Keys carry revision +
   *  source span + speed, and revisions are immutable — safe to keep across
   *  invalidate(); cleared only on dispose. */
  private readonly retimeCache = new RetimedBufferCache()

  constructor(private readonly urlFor: (revisionId: string) => string) {}

  /** (Re)start scheduling from `time` (timeline seconds). */
  start(document: EditorDocument, time: number): void {
    this.stop()
    const audioContext = this.ensureAudioContext()
    if (!audioContext) return
    this.sessionId++
    this.playing = true
    this.latencyCompensationSeconds = 0
    this.clips = collectAudioClips(document)
    if (audioContext.state === 'suspended') void audioContext.resume()
    this.playbackStartTime = time
    this.playbackStartContextTime = audioContext.currentTime
    this.scheduleUpcomingClips()
    this.scheduleTimer = window.setInterval(() => this.scheduleUpcomingClips(), SCHEDULE_INTERVAL_MS)
  }

  stop(): void {
    this.playing = false
    this.sessionId++
    if (this.scheduleTimer !== null) window.clearInterval(this.scheduleTimer)
    this.scheduleTimer = null
    for (const iterator of this.clipIterators.values()) void iterator.return()
    this.clipIterators.clear()
    this.activeClipIds.clear()
    for (const source of this.queuedSources) {
      try {
        source.stop()
      } catch {
        // already stopped
      }
      source.disconnect()
    }
    this.queuedSources.clear()
  }

  dispose(): void {
    this.stop()
    this.disposeSinks()
    this.retimeCache.clear()
    if (this.audioContext) {
      void this.audioContext.close()
      this.audioContext = null
      this.masterGain = null
    }
  }

  /** Timeline edits invalidate open decoder state; next start() re-collects. */
  invalidate(): void {
    const wasPlaying = this.playing
    this.stop()
    this.disposeSinks()
    if (wasPlaying) this.playing = false
  }

  get isRunning(): boolean {
    return this.playing
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.audioContext) return this.audioContext
    if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return null
    this.audioContext = new AudioContext()
    this.masterGain = this.audioContext.createGain()
    this.masterGain.gain.value = 1
    this.masterGain.connect(this.audioContext.destination)
    return this.audioContext
  }

  private getPlaybackTime(): number {
    if (!this.audioContext) return this.playbackStartTime
    return this.playbackStartTime + (this.audioContext.currentTime - this.playbackStartContextTime)
  }

  private scheduleUpcomingClips(): void {
    if (!this.playing) return
    const currentTime = this.getPlaybackTime()
    const windowEnd = currentTime + LOOKAHEAD_SECONDS
    for (const clip of this.clips) {
      if (this.activeClipIds.has(clip.clipId)) continue
      const clipEnd = clip.timelineStart + clip.duration
      if (clipEnd <= currentTime) continue
      if (clip.timelineStart > windowEnd) continue
      this.activeClipIds.add(clip.clipId)
      void this.runClipIterator({ clip, startTime: currentTime, sessionId: this.sessionId })
    }
  }

  private async runClipIterator({
    clip,
    startTime,
    sessionId
  }: {
    clip: AudioClipPlan
    startTime: number
    sessionId: number
  }): Promise<void> {
    const audioContext = this.audioContext
    if (!audioContext) return
    if (needsPitchPreserveRetime(clip)) {
      await this.runRetimedClip({ clip, sessionId })
      return
    }
    const sink = await this.getAudioSink(clip.revisionId)
    if (!sink || !this.playing || sessionId !== this.sessionId) return

    const clipStart = clip.timelineStart
    const clipEnd = clip.timelineStart + clip.duration
    const iteratorStartTime = Math.max(startTime, clipStart, this.getPlaybackTime())
    if (iteratorStartTime >= clipEnd) return
    // Timeline ↔ source mapping: sourceTime = sourceIn + (t - start) * speed.
    const sourceStartTime = clip.sourceIn + (iteratorStartTime - clipStart) * clip.speed

    const iterator = sink.buffers(sourceStartTime)
    this.clipIterators.set(clip.clipId, iterator as AsyncGenerator<unknown, void, unknown>)
    let consecutiveDropped = 0

    for await (const { buffer, timestamp } of iterator) {
      if (!this.playing || sessionId !== this.sessionId) return
      const timelineTime = clipStart + (timestamp - clip.sourceIn) / clip.speed
      if (timelineTime >= clipEnd) break

      const node = audioContext.createBufferSource()
      node.buffer = buffer
      node.playbackRate.value = clip.speed
      const clipGain = audioContext.createGain()
      node.connect(clipGain)
      clipGain.connect(this.masterGain ?? audioContext.destination)

      const startTimestamp =
        this.playbackStartContextTime +
        this.latencyCompensationSeconds +
        (timelineTime - this.playbackStartTime)
      const clipEndTimestamp =
        this.playbackStartContextTime +
        this.latencyCompensationSeconds +
        (clipEnd - this.playbackStartTime)

      if (startTimestamp >= audioContext.currentTime) {
        node.start(startTimestamp)
        consecutiveDropped = 0
      } else {
        const offset = audioContext.currentTime - startTimestamp
        if (offset < buffer.duration) {
          node.start(audioContext.currentTime, offset)
          consecutiveDropped = 0
        } else {
          consecutiveDropped += 1
          if (consecutiveDropped >= 5) {
            // Decoding fell behind the clock: bump compensation (≤250ms) and
            // restart this clip's pipe from "now" instead of dropping forever.
            const next = Math.max(
              this.latencyCompensationSeconds,
              Math.min(0.25, offset + 0.01)
            )
            if (next > this.latencyCompensationSeconds + 0.001) {
              this.latencyCompensationSeconds = next
            }
            const resyncStartTime = this.getPlaybackTime()
            this.clipIterators.delete(clip.clipId)
            void this.runClipIterator({ clip, startTime: resyncStartTime, sessionId })
            return
          }
          continue
        }
      }
      // Fades as gain automation across this buffer's span; hard-stop at the
      // clip's end so the final buffer never overruns the trim.
      this.applyGainEnvelope({ clip, clipGain, node, timelineTime, startTimestamp })
      node.stop(Math.max(clipEndTimestamp, audioContext.currentTime))

      this.queuedSources.add(node)
      node.addEventListener('ended', () => {
        node.disconnect()
        clipGain.disconnect()
        this.queuedSources.delete(node)
      })

      const aheadTime = timelineTime - this.getPlaybackTime()
      if (aheadTime >= 1) {
        await this.waitUntilCaughtUp({ timelineTime, targetAhead: 1 })
        if (sessionId !== this.sessionId) return
      }
    }
    this.clipIterators.delete(clip.clipId)
    // Stays in activeClipIds so the scheduler doesn't restart a finished clip;
    // the set clears on stop().
  }

  /** Pitch-preserve path: the clip plays as ONE prepared timeline-domain
   *  buffer (retime.ts) at rate 1, with the exact envelope math of the
   *  iterator path via the speed-1 prepared view. Prepare failure warns and
   *  plays nothing — same posture as a failed sink; the EXPORT path is the
   *  loud one. */
  private async runRetimedClip({
    clip,
    sessionId
  }: {
    clip: AudioClipPlan
    sessionId: number
  }): Promise<void> {
    const audioContext = this.audioContext
    if (!audioContext) return
    let buffer: AudioBuffer
    try {
      buffer = await this.retimeCache.get(clip, this.urlFor, audioContext.sampleRate)
    } catch (error) {
      console.warn('[preview-engine] pitch-preserve retime failed:', error)
      return
    }
    if (!this.playing || sessionId !== this.sessionId) return

    const prepared = asPreparedPlan(clip)
    const clipStart = clip.timelineStart
    const clipEnd = clip.timelineStart + clip.duration
    // The buffer is timeline-domain: offset into it = offset into the clip.
    const timelineTime = Math.max(clipStart, this.getPlaybackTime())
    if (timelineTime >= clipEnd) return
    const offset = timelineTime - clipStart

    const node = audioContext.createBufferSource()
    node.buffer = buffer
    const clipGain = audioContext.createGain()
    node.connect(clipGain)
    clipGain.connect(this.masterGain ?? audioContext.destination)

    const startTimestamp =
      this.playbackStartContextTime +
      this.latencyCompensationSeconds +
      (timelineTime - this.playbackStartTime)
    const clipEndTimestamp =
      this.playbackStartContextTime +
      this.latencyCompensationSeconds +
      (clipEnd - this.playbackStartTime)

    if (startTimestamp >= audioContext.currentTime) {
      node.start(startTimestamp, offset)
    } else {
      // Prepare outlasted the clock — start late at the matching offset,
      // exactly like the iterator path's salvage.
      const lateOffset = offset + (audioContext.currentTime - startTimestamp)
      if (lateOffset >= buffer.duration) return
      node.start(audioContext.currentTime, lateOffset)
    }
    this.applyGainEnvelope({ clip: prepared, clipGain, node, timelineTime, startTimestamp })
    node.stop(Math.max(clipEndTimestamp, audioContext.currentTime))

    this.queuedSources.add(node)
    node.addEventListener('ended', () => {
      node.disconnect()
      clipGain.disconnect()
      this.queuedSources.delete(node)
    })
  }

  private applyGainEnvelope({
    clip,
    clipGain,
    node,
    timelineTime,
    startTimestamp
  }: {
    clip: AudioClipPlan
    clipGain: GainNode
    node: AudioBufferSourceNode
    timelineTime: number
    startTimestamp: number
  }): void {
    const audioContext = this.audioContext
    if (!audioContext || !node.buffer) return
    const localStart = timelineTime - clip.timelineStart
    // Buffer spans buffer.duration SOURCE seconds = /speed timeline seconds.
    const localEnd = Math.min(localStart + node.buffer.duration / clip.speed, clip.duration)
    const gainAt = (local: number): number =>
      clip.volume * audioEnvelopeGain(clip, local, clip.duration)

    const anchor = Math.max(startTimestamp, audioContext.currentTime)
    clipGain.gain.setValueAtTime(gainAt(localStart), anchor)
    // Ramp targets: every envelope breakpoint inside this buffer's span.
    const breakpoints = [clip.fadeIn, clip.duration - clip.fadeOut, localEnd]
      .filter((local) => local > localStart && local <= localEnd)
      .sort((a, b) => a - b)
    for (const local of breakpoints) {
      const at = startTimestamp + (local - localStart)
      if (at <= anchor) continue
      clipGain.gain.linearRampToValueAtTime(gainAt(local), at)
    }
  }

  private waitUntilCaughtUp({
    timelineTime,
    targetAhead
  }: {
    timelineTime: number
    targetAhead: number
  }): Promise<void> {
    return new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        if (!this.playing) {
          clearInterval(checkInterval)
          resolve()
          return
        }
        if (timelineTime - this.getPlaybackTime() < targetAhead) {
          clearInterval(checkInterval)
          resolve()
        }
      }, 100)
    })
  }

  private disposeSinks(): void {
    this.lifecycleGeneration++
    this.initPromises.clear()
    for (const iterator of this.clipIterators.values()) void iterator.return()
    this.clipIterators.clear()
    this.activeClipIds.clear()
    for (const input of this.inputs.values()) input.dispose()
    this.inputs.clear()
    this.sinks.clear()
    this.sinkUseStamps.clear()
  }

  private async getAudioSink(revisionId: string): Promise<AudioBufferSink | null> {
    const existing = this.sinks.get(revisionId)
    if (existing) {
      this.sinkUseStamps.set(revisionId, ++this.sinkUseCounter)
      return existing
    }
    const pending = this.initPromises.get(revisionId)
    if (pending) return pending
    const initPromise = this.initializeAudioSink(revisionId)
    this.initPromises.set(revisionId, initPromise)
    try {
      return await initPromise
    } finally {
      if (this.initPromises.get(revisionId) === initPromise) {
        this.initPromises.delete(revisionId)
      }
    }
  }

  private async initializeAudioSink(revisionId: string): Promise<AudioBufferSink | null> {
    const lifecycleGeneration = this.lifecycleGeneration
    try {
      const input = new Input({
        source: new UrlSource(this.urlFor(revisionId)),
        formats: ALL_FORMATS
      })
      const audioTrack = await input.getPrimaryAudioTrack()
      if (lifecycleGeneration !== this.lifecycleGeneration) {
        input.dispose()
        return null
      }
      if (!audioTrack) {
        input.dispose()
        return null
      }
      const sink = new AudioBufferSink(audioTrack)
      while (this.sinks.size >= MAX_AUDIO_SINKS) {
        let oldest: string | null = null
        let oldestStamp = Number.POSITIVE_INFINITY
        for (const key of this.sinks.keys()) {
          const stamp = this.sinkUseStamps.get(key) ?? 0
          if (stamp < oldestStamp) {
            oldestStamp = stamp
            oldest = key
          }
        }
        if (!oldest) break
        this.inputs.get(oldest)?.dispose()
        this.inputs.delete(oldest)
        this.sinks.delete(oldest)
        this.sinkUseStamps.delete(oldest)
      }
      this.inputs.set(revisionId, input)
      this.sinks.set(revisionId, sink)
      this.sinkUseStamps.set(revisionId, ++this.sinkUseCounter)
      return sink
    } catch (error) {
      console.warn('[preview-engine] audio sink init failed:', error)
      return null
    }
  }
}
