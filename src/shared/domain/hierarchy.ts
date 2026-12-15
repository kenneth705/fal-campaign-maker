import { z } from 'zod'
import { audioPlacementSchema, audioPlacementTargetSchema, audioPreferenceSchema } from './audio'
import { dialogueLineSchema, dialogueScriptWithLinesSchema } from './dialogue'
import { referenceEntityTypeSchema } from './entities'
import { mentionDocumentSchema } from './mention-document'
import { referenceBindingSchema, referenceRoleSchema } from './references'

const idSchema = z.string().uuid()
const timestampSchema = z.iso.datetime()
const orderKeySchema = z
  .string()
  .min(1)
  .regex(/^[0-9A-Za-z]+$/)

export const generationDefaultsSchema = z
  .object({
    videoModelFamilyId: idSchema.nullable().optional(),
    imageModelFamilyId: idSchema.nullable().optional(),
    audioModelFamilyId: idSchema.nullable().optional(),
    durationSeconds: z.number().nullable().optional(),
    resolution: z.string().nullable().optional(),
    aspectRatio: z.string().nullable().optional(),
    fps: z.number().nullable().optional(),
    seedMode: z.enum(['random', 'fixed']).optional(),
    seed: z.number().nullable().optional()
  })
  .strict()

export const actSchema = z.object({
  id: idSchema,
  projectId: idSchema,
  name: z.string(),
  orderKey: orderKeySchema,
  promptText: z.string(),
  promptDocument: mentionDocumentSchema,
  defaultSettings: generationDefaultsSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const sceneSchema = z.object({
  id: idSchema,
  actId: idSchema,
  name: z.string(),
  orderKey: orderKeySchema,
  promptText: z.string(),
  promptDocument: mentionDocumentSchema,
  defaultSettings: generationDefaultsSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const clipSlotSchema = z.object({
  id: idSchema,
  sceneId: idSchema,
  name: z.string(),
  orderKey: orderKeySchema,
  promptText: z.string(),
  promptDocument: mentionDocumentSchema,
  defaultSettings: generationDefaultsSchema,
  audioPreference: audioPreferenceSchema,
  replacementAudioAssetId: idSchema.nullable(),
  activeAssetRevisionId: idSchema.nullable(),
  activeVideoTakeId: idSchema.nullable(),
  /** Last take the user confirmed (reviewed). Differs from activeVideoTakeId
   *  while a regenerated take awaits review — the NEW badge. */
  confirmedVideoTakeId: idSchema.nullable(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const assemblyBindingSnapshotSchema = z.object({
  editorDocumentId: z.string().min(1),
  clipSlotId: idSchema,
  timelineItemIds: z.array(z.string().min(1)).min(1),
  pinned: z.boolean()
})

export const projectSnapshotSchema = z.object({
  project: z.object({
    id: idSchema,
    name: z.string(),
    promptText: z.string(),
    promptDocument: mentionDocumentSchema,
    defaultSettings: generationDefaultsSchema
  }),
  acts: z.array(actSchema),
  scenes: z.array(sceneSchema),
  clipSlots: z.array(clipSlotSchema),
  assemblyBindings: z.array(assemblyBindingSnapshotSchema),
  referenceBindings: z.array(referenceBindingSchema),
  audioPlacements: z.array(audioPlacementSchema),
  dialogueScripts: z.array(dialogueScriptWithLinesSchema)
})

export type Act = z.infer<typeof actSchema>
export type Scene = z.infer<typeof sceneSchema>
export type ClipSlot = z.infer<typeof clipSlotSchema>
export type ProjectSnapshot = z.infer<typeof projectSnapshotSchema>
export type GenerationDefaults = z.infer<typeof generationDefaultsSchema>

/** Resolves project -> act -> scene -> slot defaults; later non-null values win. */
export function resolveEffectiveDefaults(chain: GenerationDefaults[]): GenerationDefaults {
  const resolved: GenerationDefaults = {}
  for (const defaults of chain) {
    for (const [key, value] of Object.entries(defaults) as Array<
      [keyof GenerationDefaults, GenerationDefaults[keyof GenerationDefaults]]
    >) {
      if (value !== null && value !== undefined) {
        Object.assign(resolved, { [key]: value })
      }
    }
  }
  return resolved
}

export function promptTextFromDocument(serializedDocument: string): string {
  const document = mentionDocumentSchema.parse(JSON.parse(serializedDocument) as unknown)
  return document.nodes
    .map((node) => (node.type === 'text' ? node.text : `@${node.entityId}`))
    .join('')
}

export function documentFromPromptText(text: string): string {
  return JSON.stringify({ version: 1, nodes: text ? [{ type: 'text', text }] : [] })
}

export const actRestoreSchema = z.object({
  act: actSchema,
  scenes: z.array(z.object({ scene: sceneSchema, slots: z.array(clipSlotSchema) }))
})

export const sceneRestoreSchema = z.object({ scene: sceneSchema, slots: z.array(clipSlotSchema) })

export const dialogueScriptRestoreSchema = dialogueScriptWithLinesSchema

export const projectCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('act.create'),
    actId: idSchema,
    name: z.string(),
    orderKey: orderKeySchema.optional()
  }),
  z.object({ type: z.literal('act.rename'), actId: idSchema, name: z.string() }),
  z.object({ type: z.literal('act.move'), actId: idSchema, orderKey: orderKeySchema }),
  z.object({ type: z.literal('act.delete'), actId: idSchema }),
  z.object({ type: z.literal('act.restore'), snapshot: actRestoreSchema }),
  z.object({
    type: z.literal('scene.create'),
    sceneId: idSchema,
    actId: idSchema,
    name: z.string(),
    orderKey: orderKeySchema.optional()
  }),
  z.object({ type: z.literal('scene.rename'), sceneId: idSchema, name: z.string() }),
  z.object({
    type: z.literal('scene.move'),
    sceneId: idSchema,
    actId: idSchema,
    orderKey: orderKeySchema
  }),
  z.object({ type: z.literal('scene.delete'), sceneId: idSchema }),
  z.object({ type: z.literal('scene.restore'), snapshot: sceneRestoreSchema }),
  z.object({
    type: z.literal('slot.create'),
    slotId: idSchema,
    sceneId: idSchema,
    name: z.string(),
    orderKey: orderKeySchema.optional()
  }),
  z.object({ type: z.literal('slot.rename'), slotId: idSchema, name: z.string() }),
  z.object({
    type: z.literal('slot.move'),
    slotId: idSchema,
    sceneId: idSchema,
    orderKey: orderKeySchema
  }),
  z.object({ type: z.literal('slot.delete'), slotId: idSchema }),
  z.object({ type: z.literal('slot.restore'), snapshot: clipSlotSchema }),
  z.object({ type: z.literal('slot.setActiveRevision'), slotId: idSchema, revisionId: idSchema }),
  z.object({
    type: z.literal('assembly.bind'),
    editorDocumentId: idSchema,
    clipSlotId: idSchema,
    timelineItemIds: z.array(z.string().min(1)).min(1),
    pinned: z.boolean().optional().default(false)
  }),
  z.object({
    type: z.literal('assembly.unbind'),
    editorDocumentId: idSchema,
    clipSlotId: idSchema
  }),
  z.object({
    type: z.literal('assembly.setPinned'),
    editorDocumentId: idSchema,
    clipSlotId: idSchema,
    pinned: z.boolean()
  }),
  z.object({
    type: z.literal('slot.setAudioPreference'),
    slotId: idSchema,
    preference: audioPreferenceSchema,
    replacementAudioAssetId: idSchema.nullable().optional()
  }),
  z.object({
    type: z.literal('audio.place'),
    placementId: idSchema,
    target: audioPlacementTargetSchema,
    assetId: idSchema,
    orderKey: orderKeySchema.optional()
  }),
  z.object({
    type: z.literal('audio.updatePlacement'),
    placementId: idSchema,
    patch: z.object({
      trimStartSeconds: z.number().nonnegative().optional(),
      trimEndSeconds: z.number().nullable().optional(),
      loop: z.boolean().optional(),
      volume: z.number().min(0).max(1).optional(),
      fadeInSeconds: z.number().nonnegative().optional(),
      fadeOutSeconds: z.number().nonnegative().optional()
    })
  }),
  z.object({ type: z.literal('audio.remove'), placementId: idSchema }),
  z.object({ type: z.literal('audio.restore'), snapshot: audioPlacementSchema }),
  z.object({
    type: z.literal('audioSegment.setCharacter'),
    segmentId: z.string().uuid(),
    characterId: z.string().uuid().nullable()
  }),
  z.object({
    type: z.literal('dialogue.createScript'),
    scriptId: idSchema,
    name: z.string()
  }),
  z.object({ type: z.literal('dialogue.renameScript'), scriptId: idSchema, name: z.string() }),
  z.object({ type: z.literal('dialogue.deleteScript'), scriptId: idSchema }),
  z.object({ type: z.literal('dialogue.restoreScript'), snapshot: dialogueScriptRestoreSchema }),
  z.object({
    type: z.literal('dialogue.addLine'),
    lineId: idSchema,
    scriptId: idSchema,
    characterId: idSchema.optional(),
    voiceRevisionId: idSchema.optional(),
    text: z.string(),
    direction: z.string().optional(),
    orderKey: orderKeySchema.optional()
  }),
  z.object({
    type: z.literal('dialogue.updateLine'),
    lineId: idSchema,
    patch: z.object({
      characterId: idSchema.nullable().optional(),
      voiceRevisionId: idSchema.nullable().optional(),
      text: z.string().optional(),
      direction: z.string().nullable().optional()
    })
  }),
  z.object({ type: z.literal('dialogue.moveLine'), lineId: idSchema, orderKey: orderKeySchema }),
  z.object({ type: z.literal('dialogue.removeLine'), lineId: idSchema }),
  z.object({ type: z.literal('dialogue.restoreLine'), snapshot: dialogueLineSchema }),
  z.object({
    type: z.literal('ref.add'),
    bindingId: idSchema,
    ownerType: z.enum(['project', 'act', 'scene', 'clip']),
    ownerId: idSchema,
    role: referenceRoleSchema,
    assetRevisionId: idSchema,
    sourceEntityType: z.union([referenceEntityTypeSchema, z.literal('voice')]).optional(),
    sourceEntityId: idSchema.optional(),
    sourceViewId: idSchema.optional(),
    orderKey: z.string().optional()
  }),
  z.object({ type: z.literal('ref.remove'), bindingId: idSchema }),
  z.object({ type: z.literal('ref.move'), bindingId: idSchema, orderKey: z.string() }),
  z.object({ type: z.literal('ref.restore'), snapshot: referenceBindingSchema }),
  z.object({
    type: z.literal('layer.setDefaults'),
    ownerType: z.enum(['project', 'act', 'scene', 'slot']),
    ownerId: idSchema,
    defaults: generationDefaultsSchema
  }),
  z.object({
    type: z.literal('layer.setPromptText'),
    ownerType: z.enum(['project', 'act', 'scene', 'slot']),
    ownerId: idSchema,
    text: z.string()
  }),
  z.object({
    type: z.literal('layer.setPromptDocument'),
    ownerType: z.enum(['project', 'act', 'scene', 'slot']),
    ownerId: idSchema,
    document: mentionDocumentSchema
  })
])

export type ActRestore = z.infer<typeof actRestoreSchema>
export type SceneRestore = z.infer<typeof sceneRestoreSchema>
export type ProjectCommand = z.infer<typeof projectCommandSchema>
