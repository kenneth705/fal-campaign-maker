import { z } from 'zod'
import { HEX_COLOR_PATTERN } from '../../domain/character-colors'
import {
  entityViewSchema,
  entityWithViewsSchema,
  referenceEntityTypeSchema
} from '../../domain/entities'
import { generationJobSchema } from '../../domain/jobs'

export const entityChannels = {
  // Characters and locations (ordered semantic views are authoritative)
  listEntities: {
    input: z.object({ projectId: z.string().uuid(), type: referenceEntityTypeSchema }),
    output: z.object({ entities: z.array(entityWithViewsSchema) })
  },
  createEntity: {
    input: z.object({
      projectId: z.string().uuid(),
      type: referenceEntityTypeSchema,
      name: z.string(),
      description: z.string().optional()
    }),
    output: z.object({ entity: entityWithViewsSchema })
  },
  renameEntity: {
    input: z.object({
      projectId: z.string().uuid(),
      entityId: z.string().uuid(),
      name: z.string()
    }),
    output: z.object({})
  },
  setEntityDescription: {
    input: z.object({
      projectId: z.string().uuid(),
      entityId: z.string().uuid(),
      description: z.string()
    }),
    output: z.object({})
  },
  // Display color for timeline tinting; null clears back to the auto palette.
  setEntityColor: {
    input: z.object({
      projectId: z.string().uuid(),
      entityId: z.string().uuid(),
      color: z.string().regex(HEX_COLOR_PATTERN).nullable()
    }),
    output: z.object({})
  },
  deleteEntity: {
    input: z.object({ projectId: z.string().uuid(), entityId: z.string().uuid() }),
    output: z.object({})
  },
  addEntityView: {
    input: z.object({
      projectId: z.string().uuid(),
      entityId: z.string().uuid(),
      label: z.string()
    }),
    output: z.object({ view: entityViewSchema })
  },
  renameEntityView: {
    input: z.object({ projectId: z.string().uuid(), viewId: z.string().uuid(), label: z.string() }),
    output: z.object({})
  },
  moveEntityView: {
    input: z.object({
      projectId: z.string().uuid(),
      viewId: z.string().uuid(),
      orderKey: z.string()
    }),
    output: z.object({})
  },
  setDefaultEntityView: {
    input: z.object({
      projectId: z.string().uuid(),
      entityId: z.string().uuid(),
      viewId: z.string().uuid()
    }),
    output: z.object({})
  },
  deleteEntityView: {
    input: z.object({ projectId: z.string().uuid(), viewId: z.string().uuid() }),
    output: z.object({})
  },
  uploadEntityViewImage: {
    input: z.object({ projectId: z.string().uuid(), viewId: z.string().uuid() }),
    output: z.object({
      imported: z.boolean(),
      viewId: z.string().uuid().optional()
    })
  },
  uploadEntityViewImagePath: {
    input: z.object({ projectId: z.string().uuid(), viewId: z.string().uuid(), path: z.string() }),
    output: z.object({ view: entityViewSchema })
  },
  // Browse-from-media: attach an existing project image to a view as a new take.
  setEntityViewImageFromMedia: {
    input: z.object({
      projectId: z.string().uuid(),
      viewId: z.string().uuid(),
      revisionId: z.string().uuid()
    }),
    output: z.object({ view: entityViewSchema })
  },
  setEntityViewActiveRevision: {
    input: z.object({
      projectId: z.string().uuid(),
      viewId: z.string().uuid(),
      revisionId: z.string().uuid()
    }),
    output: z.object({})
  },
  generateEntityViewImage: {
    input: z.object({
      projectId: z.string().uuid(),
      viewId: z.string().uuid(),
      familyId: z.string().optional(),
      prompt: z.string().optional(),
      styleText: z.string().optional(),
      referenceRevisionId: z.string().uuid().optional(),
      critique: z.string().optional()
    }),
    output: z.object({ job: generationJobSchema })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
