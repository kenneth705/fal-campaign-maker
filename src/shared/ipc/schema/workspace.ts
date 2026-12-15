import { z } from 'zod'

export const workspaceChannels = {
  // Workspace
  getWorkspaceInfo: {
    input: z.object({}),
    output: z.object({ root: z.string(), isOverride: z.boolean() })
  },
  chooseWorkspaceRoot: {
    input: z.object({}),
    output: z.object({ root: z.string().nullable() })
  },
  revealWorkspace: {
    input: z.object({}),
    output: z.object({})
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
