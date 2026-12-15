import { z } from 'zod'
import { referenceEntityTypeSchema } from './entities'

// Structured prompt documents (spec §5.1). Mentions are nodes, never raw
// "@Name" strings — renaming an entity updates presentation without breaking
// the binding.

export const mentionNodeSchema = z.object({
  type: z.literal('mention'),
  entityType: referenceEntityTypeSchema,
  entityId: z.string().uuid(),
  viewId: z.string().uuid().optional()
})
export type MentionNode = z.infer<typeof mentionNodeSchema>

export const textNodeSchema = z.object({ type: z.literal('text'), text: z.string() })
export type TextNode = z.infer<typeof textNodeSchema>

export const mentionDocumentSchema = z.object({
  version: z.literal(1),
  nodes: z.array(z.discriminatedUnion('type', [textNodeSchema, mentionNodeSchema]))
})
export type MentionDocument = z.infer<typeof mentionDocumentSchema>

export const EMPTY_DOCUMENT: MentionDocument = { version: 1, nodes: [] }

export function documentIsEmpty(doc: MentionDocument): boolean {
  return doc.nodes.every((n) => n.type === 'text' && n.text.trim() === '')
}

export function documentMentions(doc: MentionDocument): MentionNode[] {
  return doc.nodes.filter((n): n is MentionNode => n.type === 'mention')
}
