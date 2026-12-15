import { z } from 'zod'

const idSchema = z.string().uuid()
const timestampSchema = z.iso.datetime()
const orderKeySchema = z
  .string()
  .min(1)
  .regex(/^[0-9A-Za-z]+$/)

export const dialogueLineSchema = z.object({
  id: idSchema,
  scriptId: idSchema,
  orderKey: orderKeySchema,
  characterId: idSchema.nullable(),
  voiceRevisionId: idSchema.nullable(),
  text: z.string(),
  direction: z.string().nullable()
})

export const dialogueScriptSchema = z.object({
  id: idSchema,
  projectId: idSchema,
  name: z.string(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
})

export const dialogueScriptWithLinesSchema = z.object({
  script: dialogueScriptSchema,
  lines: z.array(dialogueLineSchema)
})

export type DialogueLine = z.infer<typeof dialogueLineSchema>
export type DialogueScript = z.infer<typeof dialogueScriptSchema>
export type DialogueScriptWithLines = z.infer<typeof dialogueScriptWithLinesSchema>
