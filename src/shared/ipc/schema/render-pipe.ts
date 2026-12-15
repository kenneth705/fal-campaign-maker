import { z } from 'zod'

const bytesChunk = z.instanceof(Uint8Array).refine((b) => b.byteLength <= 64 * 1024 * 1024, {
  message: 'chunk exceeds 64MiB'
})

/**
 * ProRes render pipe (RF-EDIT W12a): the compositor streams raw RGBA frames
 * to a main-process ffmpeg over stdin. Lifecycle:
 *   open → [writeAudio…] → start → [writeFrame…] → commit | abort
 * writeFrame resolves only when ffmpeg's stdin has drained — that invoke-ack
 * IS the backpressure contract; the renderer never buffers ahead.
 */
export const renderPipeChannels = {
  /** Save dialog (.mov) + create the pipe session. Null pipeId = user
   *  cancelled. A non-null outputPath skips the dialog (must already be
   *  authorized — same contract as exportFileOpen). */
  renderPipeOpen: {
    input: z.object({
      defaultName: z.string().min(1).max(255),
      outputPath: z.string().nullable(),
      video: z.object({
        // 4096² RGBA is exactly the 64MiB frame-chunk cap — larger dimensions
        // would open sessions whose every frame the write schema rejects.
        width: z.number().int().min(16).max(4096),
        height: z.number().int().min(16).max(4096),
        fps: z.number().positive().finite(),
        /** prores_ks -profile:v (0 proxy … 5 4444xq); matches the legacy path. */
        proresProfile: z.number().int().min(0).max(5)
      })
    }),
    output: z.object({
      pipeId: z.string().nullable(),
      outputPath: z.string().nullable()
    })
  },
  /** Append bytes of ONE complete WAV file (header included — ffmpeg reads
   *  sampleRate/channels from it). Only valid before start; omit entirely for
   *  a silent document. */
  renderPipeWriteAudio: {
    input: z.object({ pipeId: z.string(), bytes: bytesChunk }),
    output: z.object({})
  },
  /** Spawn ffmpeg. Audio input is included iff writeAudio was called. */
  renderPipeStart: {
    input: z.object({ pipeId: z.string() }),
    output: z.object({})
  },
  /** One raw RGBA frame (exactly width*height*4 bytes). Resolves when stdin
   *  drained; rejects with ffmpeg's stderr tail if the encoder died. */
  renderPipeWriteFrame: {
    input: z.object({ pipeId: z.string(), bytes: bytesChunk }),
    output: z.object({})
  },
  /** End stdin, await ffmpeg exit 0, atomically install the finished file. */
  renderPipeCommit: {
    input: z.object({ pipeId: z.string() }),
    output: z.object({ outputPath: z.string() })
  },
  /** Kill ffmpeg + delete temps. Idempotent: unknown id is a no-op. */
  renderPipeAbort: {
    input: z.object({ pipeId: z.string() }),
    output: z.object({})
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
