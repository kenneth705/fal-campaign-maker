/**
 * Compositor export (RF-EDIT W9).
 *
 * Ported from OpenCut-classic (MIT) — apps/web/src/services/renderer/
 * scene-exporter.ts, pinned cf5e79e9 — adapted to our engine: frames come
 * from the shared frame-builder (identical lowering to the preview), audio is
 * our offline mixdown, and the output streams through mediabunny's
 * StreamTarget into the exportFile IPC writer instead of an in-RAM
 * BufferTarget (their whole-movie ArrayBuffer would OOM a renderer on long
 * films). See THIRD_PARTY_NOTICES.md.
 *
 * Upstream bugs fixed in the port: the last frame is no longer floor()-dropped;
 * audio gets an audio bitrate (not the video quality tier); cancellation is an
 * AbortSignal checked in-loop (not a starved setInterval poll); progress is
 * throttled; video codec support is probed up front instead of throwing
 * mid-export.
 *
 * The wasm compositor is a global singleton, so the exporter BORROWS the
 * preview engine's compositor via the export handle: preview suspended for
 * the duration, resumed (and re-sized back) in finally.
 */
import {
  AudioBufferSource,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  QUALITY_MEDIUM,
  StreamTarget,
  WebMOutputFormat,
  canEncodeAudio,
  canEncodeVideo,
  type StreamTargetChunk
} from 'mediabunny'
import type { EditorDocument } from '@shared/editor/document'
import { timelineDuration } from '@shared/editor/query'
import { mixdownTimelineAudio } from './audio-mixdown'
import type { CompositorExportHandle } from './export-handle'
import { buildFrame, FrameSources } from './frame-builder'

export type CompositorExportFormat = 'mp4' | 'webm'

export interface CompositorExportSupportAnalysis {
  supported: boolean
  issues: Array<{ reason: string; clipIds: string[] }>
}

/** Compositor-path preflight. The compositor renders exactly what the preview
 *  shows, so unlike the ffmpeg path there is no v2-feature guard here —
 *  placeholders are the only blocker (exported gaps would be unlabeled black). */
export function analyzeCompositorExportSupport(
  document: EditorDocument
): CompositorExportSupportAnalysis {
  const issues: CompositorExportSupportAnalysis['issues'] = []
  const placeholderIds = document.timeline.clips
    .filter((clip) => clip.kind === 'placeholder')
    .map((clip) => `${clip.label} (${clip.id})`)
  if (placeholderIds.length > 0) {
    issues.push({ reason: 'Placeholder clips (no video generated yet)', clipIds: placeholderIds })
  }
  if (timelineDuration(document) <= 0) {
    issues.push({ reason: 'Empty timeline', clipIds: [] })
  }
  return { supported: issues.length === 0, issues }
}

export interface CompositorExportParams {
  document: EditorDocument
  width: number
  height: number
  fps: number
  format: CompositorExportFormat
  placeholders: 'block' | 'gaps'
  handle: CompositorExportHandle
  writable: WritableStream<StreamTargetChunk>
  onProgress: (progress: number) => void
  signal: AbortSignal
}

const AUDIO_PROGRESS_SHARE = 0.08

/** Round, don't floor: a duration of N frames + ε must not drop frame N
 *  (upstream floor() bug), while exactly N frames stays N. */
export function exportFrameCount(durationSeconds: number, fps: number): number {
  return Math.max(1, Math.round(durationSeconds * fps))
}

/** Render + encode the document through the compositor into `writable`.
 *  Throws AbortError on cancellation; the caller owns the file session
 *  (commit on success, abort otherwise). */
export async function exportCompositorScene({
  document,
  width,
  height,
  fps,
  format,
  placeholders,
  handle,
  writable,
  onProgress,
  signal
}: CompositorExportParams): Promise<void> {
  const duration = timelineDuration(document)
  if (duration <= 0) throw new Error('Cannot export an empty timeline')
  if (placeholders === 'block') {
    const placeholderClips = document.timeline.clips.filter((c) => c.kind === 'placeholder')
    if (placeholderClips.length > 0) {
      throw new Error(
        `Cannot export with placeholder clips: ${placeholderClips
          .map((c) => `${c.label} (${c.id})`)
          .join(', ')}`
      )
    }
  }
  if (!Number.isFinite(fps) || fps <= 0) throw new Error(`Invalid export fps: ${fps}`)

  // Probe codecs BEFORE any heavy work — a mid-export encoder throw would
  // leave a truncated file (upstream had no video probe at all).
  const videoCodec = format === 'webm' ? 'vp9' : 'avc'
  if (!(await canEncodeVideo(videoCodec, { width, height }))) {
    throw new Error(
      `This system cannot encode ${videoCodec === 'avc' ? 'H.264' : 'VP9'} at ${width}x${height}`
    )
  }
  let audioCodec: 'aac' | 'opus' = format === 'webm' ? 'opus' : 'aac'
  if (audioCodec === 'aac' && !(await canEncodeAudio('aac'))) audioCodec = 'opus'
  if (!(await canEncodeAudio(audioCodec))) {
    throw new Error(`This system cannot encode ${audioCodec} audio`)
  }

  onProgress(0)
  const audioBuffer = await mixdownTimelineAudio({
    document,
    durationSeconds: duration,
    urlFor: handle.playbackUrl,
    signal
  })
  throwIfAborted(signal)
  onProgress(AUDIO_PROGRESS_SHARE)

  handle.suspend()
  const sources = new FrameSources(handle.playbackUrl)
  const output = new Output({
    format: format === 'webm' ? new WebMOutputFormat() : new Mp4OutputFormat(),
    target: new StreamTarget(writable, { chunked: true })
  })
  try {
    const compositor = handle.compositor
    compositor.ensureInitialized({ width, height })
    const canvas = compositor.getCanvas()

    const videoSource = new CanvasSource(canvas, { codec: videoCodec, bitrate: QUALITY_HIGH })
    output.addVideoTrack(videoSource, { frameRate: fps })

    let audioSource: AudioBufferSource | null = null
    if (audioBuffer) {
      audioSource = new AudioBufferSource({ codec: audioCodec, bitrate: QUALITY_MEDIUM })
      output.addAudioTrack(audioSource)
    }

    await output.start()

    if (audioBuffer && audioSource) {
      // The whole mixdown goes in up front (upstream shape) — one buffer, one
      // encode pass; mediabunny interleaves it with video during muxing.
      await audioSource.add(audioBuffer)
      audioSource.close()
      throwIfAborted(signal)
    }

    const frameCount = exportFrameCount(duration, fps)
    let lastReportedStep = -1
    for (let i = 0; i < frameCount; i++) {
      throwIfAborted(signal)
      const time = i / fps
      const built = await buildFrame({ document, time, width, height, sources })
      sources.sweepFrozen(built.plan)
      // render → add must stay in ONE task: a WebGPU canvas clears after
      // present, and CanvasSource.add captures the VideoFrame synchronously
      // before its first await.
      compositor.syncTextures(built.textures)
      compositor.render({ width, height, clear: { color: [0, 0, 0, 1] }, items: built.items })
      const added = videoSource.add(time, 1 / fps)
      await added

      const progress =
        AUDIO_PROGRESS_SHARE + (1 - AUDIO_PROGRESS_SHARE) * ((i + 1) / frameCount) * 0.99
      const step = Math.floor(progress * 200)
      if (step !== lastReportedStep) {
        lastReportedStep = step
        onProgress(progress)
      }
    }

    videoSource.close()
    await output.finalize()
    onProgress(1)
  } catch (error) {
    if (output.state === 'started' || output.state === 'pending') {
      try {
        await output.cancel()
      } catch {
        // the original error wins
      }
    }
    throw error
  } finally {
    sources.clearAll()
    handle.resume()
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError')
}
