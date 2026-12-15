/**
 * ProRes export through the render pipe (RF-EDIT W12a).
 *
 * Same skeleton as scene-exporter (shared frame-builder lowering, borrowed
 * compositor, offline mixdown, strictly sequential decode) but the sink is
 * ffmpeg in the main process: raw RGBA readbacks stream over the renderPipe
 * IPC instead of WebCodecs/mediabunny — browsers cannot encode ProRes.
 *
 * Backpressure: every writeFrame invoke resolves only when ffmpeg's stdin has
 * drained, so this loop can never run ahead of the encoder. Readback happens
 * in the SAME task as the render (a WebGPU canvas clears after present —
 * late reads lie; see capture() and the W4 notes).
 */
import type { EditorDocument } from '@shared/editor/document'
import { timelineDuration } from '@shared/editor/query'
import { encodeWavPcm16 } from '@shared/render/wav'
import { mixdownTimelineAudio } from './audio-mixdown'
import type { CompositorExportHandle } from './export-handle'
import { buildFrame, FrameSources } from './frame-builder'
import { exportFrameCount } from './scene-exporter'

/** The renderPipe IPC surface the exporter drives. The caller owns the session
 *  (open before, commit/abort after) — mirroring scene-exporter's contract. */
export interface RenderPipeSink {
  writeAudio(bytes: Uint8Array<ArrayBuffer>): Promise<void>
  start(): Promise<void>
  writeFrame(bytes: Uint8Array<ArrayBuffer>): Promise<void>
}

export interface ProResExportParams {
  document: EditorDocument
  width: number
  height: number
  fps: number
  placeholders: 'block' | 'gaps'
  handle: CompositorExportHandle
  pipe: RenderPipeSink
  onProgress: (progress: number) => void
  signal: AbortSignal
}

const AUDIO_PROGRESS_SHARE = 0.08
const AUDIO_CHUNK_BYTES = 8 * 1024 * 1024

export async function exportProResScene({
  document: doc,
  width,
  height,
  fps,
  placeholders,
  handle,
  pipe,
  onProgress,
  signal
}: ProResExportParams): Promise<void> {
  const duration = timelineDuration(doc)
  if (duration <= 0) throw new Error('Cannot export an empty timeline')
  if (placeholders === 'block') {
    const placeholderClips = doc.timeline.clips.filter((c) => c.kind === 'placeholder')
    if (placeholderClips.length > 0) {
      throw new Error(
        `Cannot export with placeholder clips: ${placeholderClips
          .map((c) => `${c.label} (${c.id})`)
          .join(', ')}`
      )
    }
  }
  if (!Number.isFinite(fps) || fps <= 0) throw new Error(`Invalid export fps: ${fps}`)

  onProgress(0)
  const audioBuffer = await mixdownTimelineAudio({
    document: doc,
    durationSeconds: duration,
    urlFor: handle.playbackUrl,
    signal
  })
  throwIfAborted(signal)
  if (audioBuffer) {
    const channels: Float32Array[] = []
    for (let i = 0; i < audioBuffer.numberOfChannels; i++) {
      channels.push(audioBuffer.getChannelData(i))
    }
    const wav = encodeWavPcm16(channels, audioBuffer.sampleRate)
    for (let offset = 0; offset < wav.byteLength; offset += AUDIO_CHUNK_BYTES) {
      throwIfAborted(signal)
      await abortable(pipe.writeAudio(wav.subarray(offset, offset + AUDIO_CHUNK_BYTES)), signal)
    }
  }
  throwIfAborted(signal)
  await abortable(pipe.start(), signal)
  onProgress(AUDIO_PROGRESS_SHARE)

  handle.suspend()
  const sources = new FrameSources(handle.playbackUrl)
  try {
    const compositor = handle.compositor
    compositor.ensureInitialized({ width, height })
    const canvas = compositor.getCanvas()
    const readback = new OffscreenCanvas(width, height)
    const ctx = readback.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('ProRes readback 2d context unavailable')

    const frameCount = exportFrameCount(duration, fps)
    let lastReportedStep = -1
    for (let i = 0; i < frameCount; i++) {
      throwIfAborted(signal)
      const time = i / fps
      const built = await buildFrame({ document: doc, time, width, height, sources })
      sources.sweepFrozen(built.plan)
      // render → drawImage → getImageData in ONE task (see header comment).
      compositor.syncTextures(built.textures)
      compositor.render({ width, height, clear: { color: [0, 0, 0, 1] }, items: built.items })
      ctx.drawImage(canvas, 0, 0, width, height)
      const rgba = ctx.getImageData(0, 0, width, height)
      await abortable(
        pipe.writeFrame(
          new Uint8Array(
            rgba.data.buffer as ArrayBuffer,
            rgba.data.byteOffset,
            rgba.data.byteLength
          )
        ),
        signal
      )

      const progress =
        AUDIO_PROGRESS_SHARE + (1 - AUDIO_PROGRESS_SHARE) * ((i + 1) / frameCount) * 0.99
      const step = Math.floor(progress * 200)
      if (step !== lastReportedStep) {
        lastReportedStep = step
        onProgress(progress)
      }
    }
    onProgress(1)
  } finally {
    sources.clearAll()
    handle.resume()
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
}

/** Race a pipe invoke against cancellation. A parked writeFrame (ffmpeg not
 *  draining — disk full, wedged encoder) must not make Cancel unresponsive:
 *  the caller's abort path kills ffmpeg, which settles the orphaned invoke;
 *  its late rejection is swallowed here so it never surfaces as unhandled. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => undefined)
      reject(new DOMException('Export cancelled', 'AbortError'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}
