import { z } from 'zod'
import { editorDocumentSchema } from '@shared/editor/document'
import { jsonString } from './common'

// The legacy filter-graph render channels (startRender/cancelRender +
// renderEvent) were retired at RF-EDIT W12b — every video render now goes
// through the compositor (exportFile* for mp4/webm, renderPipe* for ProRes).
export const renderChannels = {
  exportPremiereXml: {
    input: z.object({
      projectId: z.string().uuid(),
      documentJson: jsonString(50_000_000, 'documentJson is not valid JSON').pipe(
        editorDocumentSchema
      ),
      sequenceName: z.string().min(1).max(200).optional(),
      options: z
        .object({ placeholders: z.enum(['block', 'skip']).default('block') })
        .default({ placeholders: 'block' })
    }),
    output: z.object({
      folderPath: z.string().nullable(),
      xmlPath: z.string().nullable(),
      copiedFiles: z.number().int().nonnegative(),
      warnings: z.array(z.string()),
      failures: z.array(
        z.object({
          revisionId: z.string(),
          targetRelativePath: z.string(),
          error: z.string()
        })
      )
    })
  },
  getRevisionExportPath: {
    input: z.object({ projectId: z.string().uuid(), revisionId: z.string().uuid() }),
    output: z.object({ absolutePath: z.string() })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
