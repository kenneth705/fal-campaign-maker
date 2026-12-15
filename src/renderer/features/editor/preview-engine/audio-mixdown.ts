/**
 * Offline audio mixdown for compositor export (RF-EDIT W9).
 *
 * Renders the document's audible clips into ONE stereo AudioBuffer via an
 * OfflineAudioContext, using the exact scheduling + gain-envelope math of the
 * realtime PreviewAudioManager (audio-manager.ts): buffers scheduled at
 * absolute timeline seconds, speed as playbackRate, fades as linear gain
 * ramps over audioEnvelopeGain breakpoints. What you hear in preview is what
 * the export mixes — same clip collection, same envelope, same speed model.
 * Pitch-preserve retime (W10f) shares the SAME lowering as the realtime path:
 * retime.ts prepares a timeline-domain buffer that schedules at rate 1
 * through the identical envelope math.
 *
 * Loud-failure policy (spec §12): a clip whose audio cannot be decoded FAILS
 * the mixdown with its clipId — an unexpectedly silent film is worse than an
 * error. Memory note: 48kHz stereo float32 ≈ 23MB/min of timeline; fine for
 * films, revisit (chunked rendering) if hour-long docs appear.
 *
 * Graph-size discipline: decoded packets are merged into ONE buffer per clip
 * before scheduling (mergeClipChunks). The offline render's cost scales with
 * node count × quanta — per-packet nodes made a full-film mixdown take tens of
 * minutes instead of seconds.
 */
import { ALL_FORMATS, AudioBufferSink, Input, UrlSource } from 'mediabunny'
import type { EditorDocument } from '@shared/editor/document'
import { collectAudioClips, type AudioClipPlan } from './audio-manager'
import { asPreparedPlan, needsPitchPreserveRetime, renderRetimedBuffer, retimeCacheKey } from './retime'
import { audioEnvelopeGain } from './timing'

export const MIXDOWN_SAMPLE_RATE = 48000

/** Mix every audible clip into one stereo buffer spanning [0, durationSeconds].
 *  Returns null when the document has no audible audio. */
export async function mixdownTimelineAudio({
  document,
  durationSeconds,
  urlFor,
  signal
}: {
  document: EditorDocument
  durationSeconds: number
  urlFor: (revisionId: string) => string
  signal?: AbortSignal
}): Promise<AudioBuffer | null> {
  const clips = collectAudioClips(document)
  if (clips.length === 0 || durationSeconds <= 0) return null

  const length = Math.max(1, Math.ceil(durationSeconds * MIXDOWN_SAMPLE_RATE))
  const context = new OfflineAudioContext(2, length, MIXDOWN_SAMPLE_RATE)

  // One Input per distinct revision; disposed before rendering. Prepared
  // pitch-preserve buffers dedupe per run (fresh map — W9 discipline: exports
  // never share decoder state with the live preview).
  const inputs = new Map<string, Input>()
  const sinks = new Map<string, AudioBufferSink>()
  const retimed = new Map<string, Promise<AudioBuffer>>()
  try {
    for (const clip of clips) {
      throwIfAborted(signal)
      if (needsPitchPreserveRetime(clip)) {
        await scheduleRetimedClip(context, clip, retimed, urlFor, durationSeconds, signal)
        continue
      }
      const sink = await getSink(clip, inputs, sinks, urlFor)
      await scheduleClip(context, clip, sink, durationSeconds, signal)
    }
  } finally {
    for (const input of inputs.values()) input.dispose()
  }

  throwIfAborted(signal)
  // OfflineAudioContext rendering itself is not cancellable — bounded by the
  // timeline duration, it completes in seconds even for long films.
  return context.startRendering()
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
}

async function getSink(
  clip: AudioClipPlan,
  inputs: Map<string, Input>,
  sinks: Map<string, AudioBufferSink>,
  urlFor: (revisionId: string) => string
): Promise<AudioBufferSink> {
  const existing = sinks.get(clip.revisionId)
  if (existing) return existing
  let input: Input | null = null
  try {
    input = new Input({ source: new UrlSource(urlFor(clip.revisionId)), formats: ALL_FORMATS })
    const track = await input.getPrimaryAudioTrack()
    if (!track) throw new Error('the media has no audio stream')
    const sink = new AudioBufferSink(track)
    inputs.set(clip.revisionId, input)
    sinks.set(clip.revisionId, sink)
    return sink
  } catch (error) {
    if (input && !inputs.has(clip.revisionId)) input.dispose()
    throw new Error(
      `Audio mixdown failed for clip ${clip.clipId} (revision ${clip.revisionId}): ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
}

/** Pitch-preserve clips: one prepared timeline-domain buffer at rate 1,
 *  envelope via the speed-1 prepared view — the exact realtime-path math.
 *  renderRetimedBuffer throws with the clipId, so a failed prepare fails the
 *  whole mixdown loudly (spec §12). */
async function scheduleRetimedClip(
  context: OfflineAudioContext,
  clip: AudioClipPlan,
  retimed: Map<string, Promise<AudioBuffer>>,
  urlFor: (revisionId: string) => string,
  timelineDuration: number,
  signal?: AbortSignal
): Promise<void> {
  const clipStart = clip.timelineStart
  const clipEnd = Math.min(clip.timelineStart + clip.duration, timelineDuration)
  if (clipEnd <= 0 || clipStart >= timelineDuration) return

  const key = retimeCacheKey(clip, context.sampleRate)
  let pending = retimed.get(key)
  if (!pending) {
    pending = renderRetimedBuffer({ plan: clip, urlFor, sampleRate: context.sampleRate, signal })
    retimed.set(key, pending)
  }
  const buffer = await pending

  const prepared = asPreparedPlan(clip)
  const node = context.createBufferSource()
  node.buffer = buffer
  const clipGain = context.createGain()
  node.connect(clipGain)
  clipGain.connect(context.destination)
  node.start(clipStart)
  applyGainEnvelope({ clip: prepared, clipGain, buffer, timelineTime: clipStart })
  // Hard-stop at the clip's end so the buffer never overruns the trim.
  node.stop(Math.max(clipEnd, 0))
}

async function scheduleClip(
  context: OfflineAudioContext,
  clip: AudioClipPlan,
  sink: AudioBufferSink,
  timelineDuration: number,
  signal?: AbortSignal
): Promise<void> {
  const clipStart = clip.timelineStart
  const clipEnd = Math.min(clip.timelineStart + clip.duration, timelineDuration)
  if (clipEnd <= 0 || clipStart >= timelineDuration) return
  const sourceStart = clip.sourceIn
  const sourceEnd = clip.sourceIn + clip.duration * clip.speed

  // ONE buffer + node per clip. Scheduling a node per decoded packet (~20ms of
  // compressed audio each) put tens of thousands of nodes in the graph for a
  // full film, and the offline render — which touches every node per quantum —
  // ballooned from seconds to tens of minutes at 0% (field hit 2026-08-24).
  const chunks: MixdownChunk[] = []
  for await (const { buffer, timestamp } of sink.buffers(sourceStart, sourceEnd)) {
    throwIfAborted(signal)
    chunks.push({ buffer, timestamp })
  }
  const merged = mergeClipChunks(chunks, sourceStart, sourceEnd, (channels, length, rate) =>
    context.createBuffer(channels, length, rate)
  )
  if (!merged) return

  const node = context.createBufferSource()
  node.buffer = merged
  node.playbackRate.value = clip.speed
  const clipGain = context.createGain()
  node.connect(clipGain)
  clipGain.connect(context.destination)

  // The merged buffer begins exactly at sourceIn, so the only late-start case
  // left is a clip that starts before timeline 0 (same math as the realtime
  // late-start path).
  const startAt = Math.max(0, clipStart)
  const offsetSourceSeconds = (startAt - clipStart) * clip.speed
  if (offsetSourceSeconds >= merged.duration) return
  node.start(startAt, offsetSourceSeconds)
  applyGainEnvelope({
    clip,
    clipGain,
    buffer: merged,
    timelineTime: startAt,
    bufferAlreadyConsumed: offsetSourceSeconds
  })
  // Hard-stop at the clip's end so the buffer never overruns the trim.
  node.stop(Math.max(clipEnd, 0))
}

export interface MixdownChunk {
  /** Decoded audio; AudioBuffer at runtime, any conforming shape in tests. */
  buffer: {
    sampleRate: number
    numberOfChannels: number
    duration: number
    getChannelData: (channel: number) => Float32Array
  }
  /** SOURCE seconds of the chunk's first sample. */
  timestamp: number
}

/**
 * Concatenate decoded packets into one buffer spanning [sourceStart, sourceEnd]
 * in SOURCE time at the source's sample rate. Pure aside from the injected
 * allocator, so the placement math is unit-testable without an AudioContext.
 * The first packet can begin before sourceStart (packet alignment) — those
 * samples are dropped; samples past sourceEnd are clipped by the buffer length.
 * Mono packets duplicate into every output channel (the WebAudio up-mix rule).
 */
export function mergeClipChunks<B extends MixdownChunk['buffer']>(
  chunks: MixdownChunk[],
  sourceStart: number,
  sourceEnd: number,
  createBuffer: (channels: number, length: number, sampleRate: number) => B
): B | null {
  const first = chunks[0]
  if (!first || sourceEnd <= sourceStart) return null
  const sampleRate = first.buffer.sampleRate
  const channels = Math.max(1, ...chunks.map((c) => c.buffer.numberOfChannels))
  const length = Math.max(1, Math.ceil((sourceEnd - sourceStart) * sampleRate))
  const merged = createBuffer(channels, length, sampleRate)

  for (const { buffer, timestamp } of chunks) {
    const offset = Math.round((timestamp - sourceStart) * sampleRate)
    for (let channel = 0; channel < channels; channel += 1) {
      const source = buffer.getChannelData(Math.min(channel, buffer.numberOfChannels - 1))
      const target = merged.getChannelData(channel)
      const from = Math.max(0, -offset)
      const to = Math.min(source.length, target.length - offset)
      if (to <= from) continue
      target.set(source.subarray(from, to), offset + from)
    }
  }
  return merged
}

/** Same math as PreviewAudioManager.applyGainEnvelope, on the offline clock
 *  (context time IS timeline time, so no anchor/latency terms). */
function applyGainEnvelope({
  clip,
  clipGain,
  buffer,
  timelineTime,
  bufferAlreadyConsumed = 0
}: {
  clip: AudioClipPlan
  clipGain: GainNode
  buffer: AudioBuffer
  timelineTime: number
  bufferAlreadyConsumed?: number
}): void {
  const localStart = timelineTime - clip.timelineStart
  // Buffer spans buffer.duration SOURCE seconds = /speed timeline seconds.
  const remainingSourceSeconds = buffer.duration - bufferAlreadyConsumed
  const localEnd = Math.min(localStart + remainingSourceSeconds / clip.speed, clip.duration)
  const gainAt = (local: number): number =>
    clip.volume * audioEnvelopeGain(clip, local, clip.duration)

  const anchor = Math.max(timelineTime, 0)
  clipGain.gain.setValueAtTime(gainAt(localStart), anchor)
  // Ramp targets: every envelope breakpoint inside this buffer's span.
  const breakpoints = [clip.fadeIn, clip.duration - clip.fadeOut, localEnd]
    .filter((local) => local > localStart && local <= localEnd)
    .sort((a, b) => a - b)
  for (const local of breakpoints) {
    const at = timelineTime + (local - localStart)
    if (at <= anchor) continue
    clipGain.gain.linearRampToValueAtTime(gainAt(local), at)
  }
}
