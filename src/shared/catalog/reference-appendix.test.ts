import { describe, expect, it } from 'vitest'
import type { ReferenceCandidate } from '../prompting/resolve'
import { referenceLabelStyle } from './reference-labels'
import { referenceAppendixLines } from './reference-appendix'

const candidate = (
  revisionId: string,
  role: 'style' | 'character' | 'general',
  sourceEntityId?: string
): ReferenceCandidate => ({
  binding: {
    id: `binding-${revisionId}`,
    ownerType: 'clip',
    ownerId: 'clip',
    role,
    assetRevisionId: revisionId,
    ...(sourceEntityId ? { sourceEntityType: 'character', sourceEntityId } : {}),
    orderKey: revisionId
  },
  origin: 'binding',
  priority: 0
})

describe('referenceAppendixLines', () => {
  it('labels each unmentioned index once by role and source entity', () => {
    const style = candidate('style', 'style')
    const character = candidate('character', 'character', 'rabbit')
    const general = candidate('general', 'general')
    expect(
      referenceAppendixLines({
        candidates: [style, style, character, general],
        imageIndexByRevision: new Map([
          ['style', 2],
          ['character', 3],
          ['general', 4]
        ]),
        labelStyle: referenceLabelStyle('seedance'),
        entityNameById: new Map([['rabbit', 'Rabbit']]),
        entityDescriptionById: new Map(),
        mentionedRevisionIds: new Set(['character'])
      })
    ).toEqual(['#Image2 is a style reference.', '#Image4 is a visual reference.'])
  })

  it('names known source entities with the family token style', () => {
    expect(
      referenceAppendixLines({
        candidates: [candidate('character', 'character', 'rabbit')],
        imageIndexByRevision: new Map([['character', 3]]),
        labelStyle: referenceLabelStyle('minimax-h3'),
        entityNameById: new Map([['rabbit', 'Rabbit']]),
        entityDescriptionById: new Map(),
        mentionedRevisionIds: new Set()
      })
    ).toEqual(['Image 3 shows Rabbit.'])
  })

  it('carries a mentioned entity description beside its numbered image', () => {
    expect(
      referenceAppendixLines({
        candidates: [candidate('character', 'character', 'rob')],
        imageIndexByRevision: new Map([['character', 2]]),
        labelStyle: referenceLabelStyle('minimax-h3'),
        entityNameById: new Map([['rob', 'Rob']]),
        entityDescriptionById: new Map([['rob', 'red-bearded sailor in a yellow slicker']]),
        mentionedRevisionIds: new Set(['character'])
      })
    ).toEqual(['Image 2 shows Rob: red-bearded sailor in a yellow slicker.'])
  })

  it('keeps mentioned entities with empty descriptions skipped', () => {
    expect(
      referenceAppendixLines({
        candidates: [candidate('character', 'character', 'rob')],
        imageIndexByRevision: new Map([['character', 2]]),
        labelStyle: referenceLabelStyle('minimax-h3'),
        entityNameById: new Map([['rob', 'Rob']]),
        entityDescriptionById: new Map([['rob', '   ']]),
        mentionedRevisionIds: new Set(['character'])
      })
    ).toEqual([])
  })

  it('emits a mentioned entity description only once across multiple views', () => {
    expect(
      referenceAppendixLines({
        candidates: [
          candidate('character-front', 'character', 'rob'),
          candidate('character-side', 'character', 'rob')
        ],
        imageIndexByRevision: new Map([
          ['character-front', 2],
          ['character-side', 3]
        ]),
        labelStyle: referenceLabelStyle('minimax-h3'),
        entityNameById: new Map([['rob', 'Rob']]),
        entityDescriptionById: new Map([['rob', 'red-bearded sailor']]),
        mentionedRevisionIds: new Set(['character-front', 'character-side'])
      })
    ).toEqual(['Image 2 shows Rob: red-bearded sailor.'])
  })

  it('enriches unmentioned entity bindings when a description is available', () => {
    expect(
      referenceAppendixLines({
        candidates: [candidate('character', 'character', 'rob')],
        imageIndexByRevision: new Map([['character', 2]]),
        labelStyle: referenceLabelStyle('minimax-h3'),
        entityNameById: new Map([['rob', 'Rob']]),
        entityDescriptionById: new Map([['rob', 'red-bearded sailor']]),
        mentionedRevisionIds: new Set()
      })
    ).toEqual(['Image 2 shows Rob: red-bearded sailor.'])

    expect(
      referenceAppendixLines({
        candidates: [candidate('character', 'character', 'rob')],
        imageIndexByRevision: new Map([['character', 2]]),
        labelStyle: referenceLabelStyle('minimax-h3'),
        entityNameById: new Map([['rob', 'Rob']]),
        entityDescriptionById: new Map(),
        mentionedRevisionIds: new Set()
      })
    ).toEqual(['Image 2 shows Rob.'])
  })

  it('adds terminal punctuation without doubling an existing period', () => {
    expect(
      referenceAppendixLines({
        candidates: [
          candidate('rob-revision', 'character', 'rob'),
          candidate('sam-revision', 'character', 'sam')
        ],
        imageIndexByRevision: new Map([
          ['rob-revision', 2],
          ['sam-revision', 3]
        ]),
        labelStyle: referenceLabelStyle('minimax-h3'),
        entityNameById: new Map([
          ['rob', 'Rob'],
          ['sam', 'Sam']
        ]),
        entityDescriptionById: new Map([
          ['rob', 'red-bearded sailor.'],
          ['sam', 'naval engineer']
        ]),
        mentionedRevisionIds: new Set(['rob-revision', 'sam-revision'])
      })
    ).toEqual([
      'Image 2 shows Rob: red-bearded sailor.',
      'Image 3 shows Sam: naval engineer.'
    ])
  })
})
