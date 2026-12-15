import { describe, expect, it } from 'vitest'
import type { MentionDocument } from './mention-document'
import { fromMentionText, toMentionText, type MentionTarget } from './mention-text'

// Enhance sends a prompt to a text-only model and takes text back. A mention
// that does not survive the round trip silently removes that entity's view
// image from the generation, so these pin the flatten/rematch both ways.

const ROB = '00000000-0000-4000-8000-000000000001'
const SHOP = '00000000-0000-4000-8000-000000000002'
const KEY = '00000000-0000-4000-8000-000000000003'
const ROB_VIEW = '00000000-0000-4000-8000-000000000011'

const targets: MentionTarget[] = [
  { entityType: 'character', entityId: ROB, entityName: 'Rob' },
  { entityType: 'location', entityId: SHOP, entityName: 'Destiny Pawm' },
  { entityType: 'prop', entityId: KEY, entityName: 'Brass Key' },
  // A second entity whose name STARTS with another's, to force longest-match.
  { entityType: 'character', entityId: 'x', entityName: 'Destiny' }
]

const nameOf = (id: string): string | undefined =>
  targets.find((t) => t.entityId === id)?.entityName

describe('mention text round trip', () => {
  const document: MentionDocument = {
    version: 1,
    nodes: [
      { type: 'mention', entityType: 'character', entityId: ROB, viewId: ROB_VIEW },
      { type: 'text', text: ' waits at the counter of ' },
      { type: 'mention', entityType: 'location', entityId: SHOP },
      { type: 'text', text: '.' }
    ]
  }

  it('flattens mentions to @Name', () => {
    expect(toMentionText(document, (m) => nameOf(m.entityId))).toBe(
      '@Rob waits at the counter of @Destiny Pawm.'
    )
  })

  it('rebuilds the same document from the same text', () => {
    const text = toMentionText(document, (m) => nameOf(m.entityId))
    expect(fromMentionText(text, targets, document)).toEqual(document)
  })

  it('round-trips a prop mention as an entity node', () => {
    const propDocument: MentionDocument = {
      version: 1,
      nodes: [
        { type: 'text', text: 'Close-up on ' },
        { type: 'mention', entityType: 'prop', entityId: KEY },
        { type: 'text', text: '.' }
      ]
    }
    const text = toMentionText(propDocument, (mention) => nameOf(mention.entityId))
    expect(text).toBe('Close-up on @Brass Key.')
    expect(fromMentionText(text, targets, propDocument)).toEqual(propDocument)
  })

  it('keeps the view the document used, since the model only sees the name', () => {
    const rebuilt = fromMentionText('@Rob turns.', targets, document)
    expect(rebuilt.nodes[0]).toEqual({
      type: 'mention',
      entityType: 'character',
      entityId: ROB,
      viewId: ROB_VIEW
    })
  })

  it('prefers the longest matching name', () => {
    const rebuilt = fromMentionText('@Destiny Pawm at night', targets)
    expect(rebuilt.nodes[0]).toMatchObject({ entityId: SHOP })
    expect(rebuilt.nodes[1]).toEqual({ type: 'text', text: ' at night' })
  })

  it('survives a model that rewrote the prose around the mentions', () => {
    const rebuilt = fromMentionText(
      'Slow push-in on @Rob, seated inside @Destiny Pawm as the light lifts.',
      targets,
      document
    )
    const mentions = rebuilt.nodes.filter((n) => n.type === 'mention')
    expect(mentions.map((m) => (m as { entityId: string }).entityId)).toEqual([ROB, SHOP])
  })

  it('leaves an unknown @word as plain text rather than inventing a mention', () => {
    expect(fromMentionText('@Nobody enters.', targets)).toEqual({
      version: 1,
      nodes: [{ type: 'text', text: '@Nobody enters.' }]
    })
  })
})
