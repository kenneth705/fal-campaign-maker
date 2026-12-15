import { z } from 'zod'

export const projectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  path: z.string(),
  createdAt: z.string(),
  lastOpenedAt: z.string().nullable(),
  actCount: z.number().int().nonnegative(),
  sceneCount: z.number().int().nonnegative(),
  clipCount: z.number().int().nonnegative(),
  durationSeconds: z.number().nonnegative(),
  thumbnailPath: z.string().nullable(),
  /** When set, the project is archived: hidden from the grid, nothing deleted. */
  archivedAt: z.string().nullable()
})

export type ProjectSummary = z.infer<typeof projectSummarySchema>

export const trashEntrySchema = z.object({
  projectId: z.string(),
  name: z.string(),
  slug: z.string(),
  trashedAt: z.string()
})

export type TrashEntry = z.infer<typeof trashEntrySchema>
