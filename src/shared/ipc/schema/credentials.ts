import { z } from 'zod'

export const credentialsChannels = {
  // Credentials (status only — credential values never cross IPC)
  getFalKeyStatus: {
    input: z.object({}),
    output: z.object({ source: z.enum(['environment', 'keychain', 'missing']) })
  },
  setFalKey: {
    input: z.object({ value: z.string().min(1) }),
    output: z.object({})
  },
  deleteFalKey: {
    input: z.object({}),
    output: z.object({})
  },
  testFalKey: {
    input: z.object({}),
    output: z.object({ ok: z.boolean(), message: z.string() })
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
