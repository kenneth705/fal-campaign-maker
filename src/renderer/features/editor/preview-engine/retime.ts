/**
 * Pitch-preserving retime lowering (RF-EDIT W10f) — the ONE place both the
 * realtime scheduler (audio-manager.ts) and the export mixdown
 * (audio-mixdown.ts) get their stretched audio from, mirroring how
 * frame-builder.ts is shared for video.
 *
 * Model: a clip with pitchPreserve and speed ≠ 1 is lowered to a PREPARED
 * BUFFER — the clip's exact source span decoded to PCM, then time-stretched
 * offline through signalsmith-stretch (MIT; wasm AudioWorklet, see
 * THIRD_PARTY_NOTICES.md) into a TIMELINE-domain AudioBuffer whose length is
 * the clip's timeline duration. Consumers schedule that buffer at
 * playbackRate 1 through their existing envelope math using
 * `asPreparedPlan()` (speed 1, sourceIn 0), so the parity-oracle envelope
 * code is untouched. This is upstream OpenCut's prepared-buffer concept.
 *
 * Verified by spike (2026-08-21, Electron OfflineAudioContext): 2s of 440Hz
 * stretched at rate 0.5 → 4.04s at 440.3Hz, ~3ms onset. Gotchas learned
 * there: drive the node with ONE schedule({output: 0, …, active: true}) —
 * a trailing active:false schedule silenced the whole render — and bound the
 * output by the render length instead.
 */
import { ALL_FORMATS, AudioBufferSink, Input, UrlSource } from 'mediabunny'
import SignalsmithStretch from 'signalsmith-stretch'

export interface RetimePlan {
  clipId: string
  revisionId: string
  duration: number
  sourceIn: number
  speed: number
  pitchPreserve: boolean
}

/** True when the clip needs the prepared-buffer path instead of raw playbackRate. */
export function needsPitchPreserveRetime(plan: RetimePlan): boolean {
  return plan.pitchPreserve && plan.speed !== 1
}

/** The scheduling view of a prepared clip: the buffer IS timeline-domain, so
 *  consumers schedule it at speed 1 from source offset 0. Every other field
 *  (fades, volume, timelineStart, duration) is untouched. */
export function asPreparedPlan<T extends RetimePlan>(plan: T): T {
  return { ...plan, speed: 1, sourceIn: 0 }
}

/** Source span of the plan in SOURCE seconds (what gets decoded + stretched). */
export function retimeSourceSeconds(plan: RetimePlan): number {
  return plan.duration * plan.speed
}

/** Frame count of the prepared (timeline-domain) buffer. */
export function retimedFrameCount(plan: RetimePlan, sampleRate: number): number {
  return Math.max(1, Math.ceil(plan.duration * sampleRate))
}

/** Cache identity: everything that changes the prepared PCM. clipId is NOT
 *  part of the key — split clips sharing a span share the work. */
export function retimeCacheKey(plan: RetimePlan, sampleRate: number): string {
  return `${plan.revisionId}:${plan.sourceIn}:${retimeSourceSeconds(plan)}:${plan.speed}:${sampleRate}`
}

/** Decode the plan's exact source span into one stereo PCM buffer at
 *  `sampleRate`. Same packet-alignment handling as the mixdown's realtime
 *  twin: the first decoded buffer can begin before sourceIn — start it at 0
 *  with an offset into the buffer. */
async function decodeSourceSpan(
  plan: RetimePlan,
  url: string,
  sampleRate: number,
  signal?: AbortSignal
): Promise<AudioBuffer> {
  const sourceSeconds = retimeSourceSeconds(plan)
  const length = Math.max(1, Math.ceil(sourceSeconds * sampleRate))
  const context = new OfflineAudioContext(2, length, sampleRate)
  const input = new Input({ source: new UrlSource(url), formats: ALL_FORMATS })
  try {
    const track = await input.getPrimaryAudioTrack()
    if (!track) throw new Error('the media has no audio stream')
    const sink = new AudioBufferSink(track)
    const sourceEnd = plan.sourceIn + sourceSeconds
    for await (const { buffer, timestamp } of sink.buffers(plan.sourceIn, sourceEnd)) {
      if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
      const at = timestamp - plan.sourceIn
      const node = context.createBufferSource()
      node.buffer = buffer
      node.connect(context.destination)
      if (at >= 0) {
        node.start(at)
      } else {
        if (-at >= buffer.duration) continue
        node.start(0, -at)
      }
      node.stop(sourceSeconds)
    }
  } finally {
    input.dispose()
  }
  return context.startRendering()
}

/** Stretch source-domain PCM into a timeline-domain buffer (rate = speed,
 *  semitones = 0). Split out so tests can cover the lowering around it. */
async function stretchToTimeline(
  source: AudioBuffer,
  plan: RetimePlan,
  sampleRate: number
): Promise<AudioBuffer> {
  const context = new OfflineAudioContext(2, retimedFrameCount(plan, sampleRate), sampleRate)
  const stretch = await SignalsmithStretch(context)
  const left = source.getChannelData(0)
  const right = source.numberOfChannels > 1 ? source.getChannelData(1) : left.slice()
  await stretch.addBuffers([left, right])
  stretch.connect(context.destination)
  await stretch.schedule({ output: 0, input: 0, rate: plan.speed, semitones: 0, active: true })
  return context.startRendering()
}

/** Prepare the timeline-domain buffer for a pitch-preserve clip. Throws with
 *  the clipId on ANY failure — the export path propagates (loud, spec §12);
 *  the preview path warns and plays nothing, matching its sink-failure
 *  behavior. `signal` is checked between phases and inside the decode loop
 *  (the OfflineAudioContext renders themselves are not cancellable — bounded
 *  by the clip length). */
export async function renderRetimedBuffer({
  plan,
  urlFor,
  sampleRate,
  signal
}: {
  plan: RetimePlan
  urlFor: (revisionId: string) => string
  sampleRate: number
  signal?: AbortSignal
}): Promise<AudioBuffer> {
  try {
    const source = await decodeSourceSpan(plan, urlFor(plan.revisionId), sampleRate, signal)
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
    return await stretchToTimeline(source, plan, sampleRate)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new Error(
      `Pitch-preserving retime failed for clip ${plan.clipId} (revision ${plan.revisionId}, speed ${plan.speed}): ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
}

const DEFAULT_CACHE_LIMIT = 8

/** Small LRU over prepared buffers with in-flight dedupe, for the realtime
 *  scheduler (a scrub back over the same clip must not re-stretch). Exports
 *  use a fresh per-run map instead — W9 discipline: never share decoder
 *  state with the live preview. */
export class RetimedBufferCache {
  private readonly entries = new Map<string, Promise<AudioBuffer>>()
  /** Keys still rendering — exempt from LRU eviction (evicting an in-flight
   *  prepare abandons nothing and re-requesting it would fork duplicate
   *  OfflineAudioContext work; the cache may briefly exceed the limit
   *  instead). */
  private readonly inFlight = new Set<string>()

  constructor(
    private readonly render: typeof renderRetimedBuffer = renderRetimedBuffer,
    private readonly limit: number = DEFAULT_CACHE_LIMIT
  ) {}

  get(plan: RetimePlan, urlFor: (revisionId: string) => string, sampleRate: number): Promise<AudioBuffer> {
    const key = retimeCacheKey(plan, sampleRate)
    const existing = this.entries.get(key)
    if (existing) {
      // Re-insert = mark most-recently-used.
      this.entries.delete(key)
      this.entries.set(key, existing)
      return existing
    }
    this.inFlight.add(key)
    const promise = this.render({ plan, urlFor, sampleRate }).then(
      (buffer) => {
        this.inFlight.delete(key)
        return buffer
      },
      (error) => {
        this.inFlight.delete(key)
        // A failed prepare must not poison the cache — but only remove OUR
        // entry (an evicted-then-reinserted key may hold a newer promise).
        if (this.entries.get(key) === promise) this.entries.delete(key)
        throw error
      }
    )
    while (this.entries.size >= this.limit) {
      let evicted = false
      for (const candidate of this.entries.keys()) {
        if (this.inFlight.has(candidate)) continue
        this.entries.delete(candidate)
        evicted = true
        break
      }
      if (!evicted) break
    }
    this.entries.set(key, promise)
    return promise
  }

  get size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
    this.inFlight.clear()
  }
}
