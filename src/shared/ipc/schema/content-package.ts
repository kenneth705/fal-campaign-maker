import { z } from 'zod'
import { contentImportSummarySchema } from '../../content-package/manifest'

// Act/library content packages. Like exportFileOpen, every channel accepts an
// explicit path that skips the native dialog — the dialogs are un-drivable
// from CDP, and verification needs a scriptable route (spec §11 discipline).

export const contentPackageChannels = {
  /** Save an act from the applied board as a .falmmact package. */
  exportActPackage: {
    input: z.object({
      projectId: z.string().uuid(),
      storyboardActId: z.string().uuid(),
      /** Explicit-path contract: skips the save dialog; must already be authorized. */
      outputPath: z.string().min(1).nullable()
    }),
    output: z.object({ path: z.string().nullable(), title: z.string().nullable() })
  },
  /** Save the whole Library (characters/locations/props/voices/media) as .falmmlib. */
  exportLibraryPackage: {
    input: z.object({
      projectId: z.string().uuid(),
      outputPath: z.string().min(1).nullable()
    }),
    output: z.object({ path: z.string().nullable() })
  },
  /** Import a .falmmact or .falmmlib package into the OPEN project. */
  importContentPackage: {
    input: z.object({
      projectId: z.string().uuid(),
      /** Explicit-path contract: skips the open dialog; must already be authorized. */
      inputPath: z.string().min(1).nullable()
    }),
    output: z.object({ summary: contentImportSummarySchema.nullable() })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
