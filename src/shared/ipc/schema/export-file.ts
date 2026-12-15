import { z } from 'zod'

export const exportFileChannels = {
  /** Save dialog + open a positioned-write session. Null exportId = user
   *  cancelled. A non-null outputPath skips the dialog (must already be
   *  authorized — explicit paths skip the dialog but must already be authorized). */
  exportFileOpen: {
    input: z.object({
      defaultName: z.string().min(1).max(255),
      format: z.enum(['mp4', 'webm']),
      outputPath: z.string().nullable()
    }),
    output: z.object({
      exportId: z.string().nullable(),
      outputPath: z.string().nullable()
    })
  },
  /** One positioned write. Chunks may rewrite earlier positions (muxer patches headers). */
  exportFileWrite: {
    input: z.object({
      exportId: z.string(),
      position: z.number().int().nonnegative(),
      bytes: z.instanceof(Uint8Array).refine((b) => b.byteLength <= 64 * 1024 * 1024, {
        message: 'chunk exceeds 64MiB'
      })
    }),
    output: z.object({})
  },
  /** Close + atomically install the finished file at the chosen path. */
  exportFileCommit: {
    input: z.object({ exportId: z.string() }),
    output: z.object({ outputPath: z.string() })
  },
  /** Close + delete the temp file. Idempotent: unknown/already-closed id is a no-op. */
  exportFileAbort: {
    input: z.object({ exportId: z.string() }),
    output: z.object({
      outcome: z.enum(['aborted', 'committed', 'not-found']),
      outputPath: z.string().optional()
    })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
