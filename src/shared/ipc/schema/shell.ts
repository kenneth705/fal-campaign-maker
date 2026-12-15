import { z } from 'zod'

export const shellChannels = {
  // Shell
  openExternalUrl: {
    // Allowlist enforced in the handler; unlisted URLs return UNAUTHORIZED_PATH.
    input: z.object({ url: z.string().url() }),
    output: z.object({})
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
