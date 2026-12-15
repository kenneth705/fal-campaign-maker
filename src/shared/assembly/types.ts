import { z } from 'zod'

const orderedEntitySchema = z.object({
  id: z.string(),
  name: z.string(),
  orderKey: z.string()
})

export const domainOrderSchema = z.object({
  acts: z.array(orderedEntitySchema),
  scenes: z.array(orderedEntitySchema.extend({ actId: z.string() })),
  slots: z.array(
    orderedEntitySchema.extend({
      sceneId: z.string(),
      activeAssetRevisionId: z.string().nullable(),
      activeTakeSentinel: z.string().nullable(),
      plannedDurationSeconds: z.number().positive().nullable().optional(),
      durationSeconds: z.number().positive().nullable()
    })
  )
})

export const assemblyMarkerSchema = z.object({
  id: z.string(),
  kind: z.enum(['act', 'scene']),
  refId: z.string(),
  name: z.string().optional(),
  time: z.number().nonnegative()
})

// Deliberately narrowed from TimelineClip. Unknown editor-owned fields survive in
// the editor document and never enter an assembly operation.
export const assemblyTimelineClipSchema = z
  .object({
    id: z.string(),
    assetPath: z.string(),
    trackIndex: z.number().int().nonnegative(),
    startTime: z.number().nonnegative(),
    duration: z.number().nonnegative(),
    trimStart: z.number().nonnegative(),
    isPlaceholder: z.boolean().optional()
  })
  .loose()

export const editorTimelineViewSchema = z.object({
  timelineId: z.string(),
  clips: z.array(assemblyTimelineClipSchema),
  markers: z.array(assemblyMarkerSchema)
})

export const assemblyBindingSchema = z.object({
  clipSlotId: z.string(),
  timelineItemIds: z.array(z.string()).min(1),
  pinned: z.boolean()
})

export const outputMarkerSchema = assemblyMarkerSchema.extend({ name: z.string() })

export const editorOpSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('insertPlaceholder'),
    slotId: z.string(),
    afterSlotId: z.string().nullable()
  }),
  z.object({
    type: z.literal('insertClip'),
    slotId: z.string(),
    assetPath: z.string(),
    durationSeconds: z.number().positive(),
    afterSlotId: z.string().nullable()
  }),
  z.object({
    type: z.literal('replaceSource'),
    timelineItemIds: z.array(z.string()).min(1),
    assetPath: z.string()
  }),
  z.object({
    type: z.literal('moveGroup'),
    slotId: z.string(),
    afterSlotId: z.string().nullable()
  }),
  z.object({
    type: z.literal('removeItems'),
    timelineItemIds: z.array(z.string()).min(1),
    reason: z.literal('slot-deleted'),
    requiresConfirmation: z.literal(true)
  }),
  z.object({ type: z.literal('setMarkers'), markers: z.array(outputMarkerSchema) })
])

export const domainOpSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('slot.move'),
    slotId: z.string(),
    sceneId: z.string(),
    orderKey: z.string()
  }),
  z.object({
    type: z.literal('createSlotFromDrop'),
    assetPath: z.string(),
    sceneId: z.string(),
    afterSlotId: z.string().nullable()
  })
])

export const bindingOpSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('create'),
    clipSlotId: z.string(),
    timelineItemIds: z.array(z.string()).min(1),
    pinned: z.boolean()
  }),
  z.object({
    type: z.literal('update'),
    clipSlotId: z.string(),
    timelineItemIds: z.array(z.string()).min(1),
    pinned: z.boolean()
  }),
  z.object({ type: z.literal('delete'), clipSlotId: z.string() })
])

export const syncPlanSchema = z.object({
  editorOps: z.array(editorOpSchema),
  domainOps: z.array(domainOpSchema),
  bindingOps: z.array(bindingOpSchema)
})

export type DomainOrder = z.infer<typeof domainOrderSchema>
export type EditorTimelineView = z.infer<typeof editorTimelineViewSchema>
export type Bindings = z.infer<typeof assemblyBindingSchema>[]
export type AssemblyMarker = z.infer<typeof outputMarkerSchema>
export type EditorOp = z.infer<typeof editorOpSchema>
export type DomainOp = z.infer<typeof domainOpSchema>
export type BindingOp = z.infer<typeof bindingOpSchema>
export type SyncPlan = z.infer<typeof syncPlanSchema>
