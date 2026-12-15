import type { MentionDocument, MentionNode } from './mention-document'

/**
 * Round-tripping a prompt document through a text-only model.
 *
 * Mentions are nodes, not "@Name" strings (that is what survives an entity
 * rename), so anything that hands a prompt to an LLM and takes text back has to
 * flatten them out and match them back in. Losing one is not cosmetic: a
 * mention attaches that entity's view image as a generation reference.
 */

export interface MentionTarget {
  entityType: MentionNode['entityType']
  entityId: string
  entityName: string
  viewId?: string
}

/** Renders mentions as `@Name` so a model can carry them through verbatim. */
export function toMentionText(
  document: MentionDocument,
  nameOf: (mention: MentionNode) => string | undefined
): string {
  return document.nodes
    .map((node) => (node.type === 'text' ? node.text : `@${nameOf(node) ?? ''}`))
    .join('')
}

/**
 * Rebuilds a document from text containing `@Name`. Longest name first, so
 * "@Destiny Pawm" is not matched as "@Destiny"; the view of a re-matched
 * mention is preserved from `previous` when the same entity was mentioned
 * before, since the model only ever sees the name.
 */
export function fromMentionText(
  text: string,
  targets: readonly MentionTarget[],
  previous?: MentionDocument
): MentionDocument {
  const viewByEntity = new Map<string, string | undefined>()
  for (const node of previous?.nodes ?? []) {
    if (node.type === 'mention' && !viewByEntity.has(node.entityId)) {
      viewByEntity.set(node.entityId, node.viewId)
    }
  }
  // One target per entity — a mention carries a single name, and the view is
  // recovered from what the document said before rather than guessed.
  const byName = new Map<string, MentionTarget>()
  for (const target of targets) {
    const key = target.entityName.toLowerCase()
    if (!byName.has(key)) byName.set(key, target)
  }
  const names = [...byName.values()].sort((a, b) => b.entityName.length - a.entityName.length)

  const nodes: MentionDocument['nodes'] = []
  let buffer = ''
  let index = 0
  const flush = (): void => {
    if (buffer) nodes.push({ type: 'text', text: buffer })
    buffer = ''
  }

  while (index < text.length) {
    if (text[index] !== '@') {
      buffer += text[index]
      index += 1
      continue
    }
    const rest = text.slice(index + 1)
    const match = names.find((target) =>
      rest.toLowerCase().startsWith(target.entityName.toLowerCase())
    )
    if (!match) {
      buffer += text[index]
      index += 1
      continue
    }
    flush()
    const viewId = viewByEntity.get(match.entityId) ?? match.viewId
    nodes.push({
      type: 'mention',
      entityType: match.entityType,
      entityId: match.entityId,
      ...(viewId ? { viewId } : {})
    })
    index += 1 + match.entityName.length
  }
  flush()
  return { version: 1, nodes }
}
