/**
 * CDP verification hook for compositor export (RF-EDIT W9) — the export
 * sibling of `window.__compositorEngine` (native save dialogs cannot be
 * driven over CDP, so verification uses the explicit-outputPath contract
 * into an already-authorized directory, e.g. the open project's temp/).
 * Exercises the REAL pipeline end-to-end: exportFileOpen → mixdown →
 * frame loop → StreamTarget IPC writes → commit.
 */
import type { EditorDocument } from '@shared/editor/document'
import { ALL_FORMATS, BlobSource, CanvasSink, Input, type StreamTargetChunk } from 'mediabunny'
import { ipc } from '../../../lib/ipc'
import { getExportHandle } from './export-handle'
import { exportProResScene } from './prores-exporter'
import { exportCompositorScene, type CompositorExportFormat } from './scene-exporter'

export interface CompositorExportDiagnostics {
  exportTo(options: {
    outputPath: string
    format?: CompositorExportFormat | 'prores'
    width?: number
    height?: number
    fps?: number
    placeholders?: 'block' | 'gaps'
    proresProfile?: number
  }): Promise<{ outputPath: string; elapsedMs: number; progressReports: number }>
  /** Demux + sample an exported file (project-contained path) so verification
   *  can compare compositor vs legacy output without filesystem access. */
  probeFile(options: {
    projectId: string
    path: string
    sampleTimes?: number[]
  }): Promise<{
    durationSeconds: number
    video: { codec: string | null; width: number; height: number } | null
    audio: { codec: string | null; channels: number; sampleRate: number } | null
    samples: Array<{ time: number; pixelSum: number; luma: number }>
  }>
}

declare global {
  interface Window {
    __compositorExport?: CompositorExportDiagnostics
  }
}

export function installExportDiagnostics(getDocument: () => EditorDocument): () => void {
  const diagnostics: CompositorExportDiagnostics = {
    exportTo: async ({
      outputPath,
      format = 'mp4',
      width,
      height,
      fps,
      placeholders = 'gaps',
      proresProfile = 3
    }) => {
      const handle = getExportHandle()
      if (!handle) throw new Error('no compositor export handle registered')
      const doc = getDocument()
      if (format === 'prores') {
        const video = {
          width: width ?? doc.settings.width,
          height: height ?? doc.settings.height,
          fps: fps ?? doc.settings.fps,
          proresProfile
        }
        const opened = await ipc.renderPipeOpen({ defaultName: 'diagnostic', outputPath, video })
        if (!opened.pipeId || !opened.outputPath) throw new Error('renderPipeOpen returned null')
        const pipeId = opened.pipeId
        const started = performance.now()
        let progressReports = 0
        try {
          await exportProResScene({
            document: doc,
            width: video.width,
            height: video.height,
            fps: video.fps,
            placeholders,
            handle,
            pipe: {
              writeAudio: async (bytes) =>
                void (await ipc.renderPipeWriteAudio({ pipeId, bytes })),
              start: async () => void (await ipc.renderPipeStart({ pipeId })),
              writeFrame: async (bytes) =>
                void (await ipc.renderPipeWriteFrame({ pipeId, bytes }))
            },
            onProgress: () => {
              progressReports += 1
            },
            signal: new AbortController().signal
          })
          const committed = await ipc.renderPipeCommit({ pipeId })
          return {
            outputPath: committed.outputPath,
            elapsedMs: Math.round(performance.now() - started),
            progressReports
          }
        } catch (error) {
          await ipc.renderPipeAbort({ pipeId }).catch(() => undefined)
          throw error
        }
      }
      const opened = await ipc.exportFileOpen({ defaultName: 'diagnostic', format, outputPath })
      if (!opened.exportId || !opened.outputPath) throw new Error('exportFileOpen returned null')
      const exportId = opened.exportId
      const writable = new WritableStream<StreamTargetChunk>({
        write: async (chunk) => {
          await ipc.exportFileWrite({ exportId, position: chunk.position, bytes: chunk.data })
        }
      })
      const started = performance.now()
      let progressReports = 0
      try {
        await exportCompositorScene({
          document: doc,
          width: width ?? doc.settings.width,
          height: height ?? doc.settings.height,
          fps: fps ?? doc.settings.fps,
          format,
          placeholders,
          handle,
          writable,
          onProgress: () => {
            progressReports += 1
          },
          signal: new AbortController().signal
        })
        const committed = await ipc.exportFileCommit({ exportId })
        return {
          outputPath: committed.outputPath,
          elapsedMs: Math.round(performance.now() - started),
          progressReports
        }
      } catch (error) {
        await ipc.exportFileAbort({ exportId }).catch(() => undefined)
        throw error
      }
    },
    probeFile: async ({ projectId, path, sampleTimes = [] }) => {
      const { data, mimeType } = await ipc.readProjectFileBase64({ projectId, path })
      const binary = atob(data)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      const input = new Input({
        source: new BlobSource(new Blob([bytes], { type: mimeType })),
        formats: ALL_FORMATS
      })
      try {
        const durationSeconds = await input.computeDuration()
        const videoTrack = await input.getPrimaryVideoTrack()
        const audioTrack = await input.getPrimaryAudioTrack()
        const samples: Array<{ time: number; pixelSum: number; luma: number }> = []
        if (videoTrack && sampleTimes.length > 0) {
          const sink = new CanvasSink(videoTrack, { poolSize: 2, fit: 'contain' })
          for (const time of sampleTimes) {
            const wrapped = await sink.getCanvas(time)
            if (!wrapped) continue
            const probe = new OffscreenCanvas(96, 54)
            const ctx = probe.getContext('2d')
            if (!ctx) continue
            ctx.drawImage(wrapped.canvas, 0, 0, 96, 54)
            const rgba = ctx.getImageData(0, 0, 96, 54).data
            let pixelSum = 0
            for (let i = 0; i < rgba.length; i += 4) {
              pixelSum += rgba[i]! + rgba[i + 1]! + rgba[i + 2]!
            }
            samples.push({ time, pixelSum, luma: pixelSum / (96 * 54 * 3 * 255) })
          }
        }
        return {
          durationSeconds,
          video: videoTrack
            ? {
                codec: videoTrack.codec,
                width: videoTrack.displayWidth,
                height: videoTrack.displayHeight
              }
            : null,
          audio: audioTrack
            ? {
                codec: audioTrack.codec,
                channels: audioTrack.numberOfChannels,
                sampleRate: audioTrack.sampleRate
              }
            : null,
          samples
        }
      } finally {
        input.dispose()
      }
    }
  }
  window.__compositorExport = diagnostics
  return () => {
    if (window.__compositorExport === diagnostics) delete window.__compositorExport
  }
}
