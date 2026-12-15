import { z } from 'zod'

export const appChannels = {
  resolveCloseRequest: {
    input: z.object({ requestId: z.string().uuid(), saved: z.boolean() }),
    output: z.object({})
  },
  // App
  getAppInfo: {
    input: z.object({}),
    output: z.object({
      version: z.string(),
      isPackaged: z.boolean(),
      platform: z.enum(['darwin', 'win32', 'linux'])
    })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export const appEvents = {
  closeDeferred: { payload: z.object({ message: z.string() }) },
  closeRequested: { payload: z.object({ requestId: z.string().uuid() }) },
  // Placeholder heartbeat used by contract tests; real events (generation
  // queue, render progress, project changes) land with their features.
  appNotice: {
    payload: z.object({ level: z.enum(['info', 'warning', 'error']), message: z.string() })
  }
} as const satisfies Record<string, { payload: z.ZodType }>
