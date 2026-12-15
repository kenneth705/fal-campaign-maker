import { z } from 'zod'

const fileDialogFilterSchema = z.object({
  name: z.string().min(1).max(200),
  extensions: z.array(z.string().min(1).max(30)).min(1).max(50)
})

export const editorFileChannels = {
  // Editor host filesystem support. Project reads require containment; dialog
  // selections explicitly authorize only the selected paths/parent directory.
  saveTextFileDialog: {
    input: z.object({
      title: z.string().max(500).optional(),
      defaultName: z.string().max(1000).optional(),
      filters: z.array(fileDialogFilterSchema).max(50).optional(),
      data: z.string().max(50_000_000)
    }),
    output: z.object({ path: z.string().nullable() })
  },
  writeTextFile: {
    input: z.object({ path: z.string(), data: z.string().max(50_000_000) }),
    output: z.object({})
  },
  // Pick ONE text file and return its content (RF-EDIT W8; SRT/ASS import —
  // the renderer has no fs, so selection + read are one round trip).
  openTextFileDialog: {
    input: z.object({
      title: z.string().max(500).optional(),
      filters: z.array(fileDialogFilterSchema).max(50).optional()
    }),
    output: z.object({
      file: z
        .object({
          path: z.string(),
          name: z.string(),
          data: z.string()
        })
        .nullable()
    })
  },
  openFilePathsDialog: {
    input: z.object({
      title: z.string().max(500).optional(),
      filters: z.array(fileDialogFilterSchema).max(50).optional(),
      multi: z.boolean()
    }),
    output: z.object({ paths: z.array(z.string()).nullable() })
  },
  readProjectFileBase64: {
    input: z.object({ projectId: z.string().uuid(), path: z.string() }),
    output: z.object({ data: z.string(), mimeType: z.string() })
  },
  extractFrameByPath: {
    input: z.object({
      projectId: z.string().uuid(),
      path: z.string(),
      seconds: z.number().nonnegative().finite()
    }),
    output: z.object({ path: z.string() })
  },
  revealPath: {
    input: z.object({ path: z.string() }),
    output: z.object({})
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
