import { describe, expect, it } from 'vitest'
import {
  documentFromPromptText,
  projectCommandSchema,
  promptTextFromDocument,
  resolveEffectiveDefaults
} from './hierarchy'

describe('WP2.1 prompt text encoding', () => {
  it('serializes plain text as a single text node and round-trips empty text', () => {
    expect(JSON.parse(documentFromPromptText('A misty valley'))).toEqual({
      version: 1,
      nodes: [{ type: 'text', text: 'A misty valley' }]
    })
    expect(promptTextFromDocument(documentFromPromptText('A misty valley'))).toBe('A misty valley')
    expect(promptTextFromDocument(documentFromPromptText(''))).toBe('')
  })

  it('concatenates text and renders mentions as stable entity placeholders', () => {
    const entityId = '00000000-0000-4000-8000-000000000001'
    expect(
      promptTextFromDocument(
        JSON.stringify({
          version: 1,
          nodes: [
            { type: 'text', text: 'Follow ' },
            { type: 'mention', entityType: 'character', entityId },
            { type: 'text', text: ' home.' }
          ]
        })
      )
    ).toBe(`Follow @${entityId} home.`)
  })
})

describe('generation-default inheritance', () => {
  it('uses later non-null values while null and absence inherit', () => {
    expect(resolveEffectiveDefaults([])).toEqual({})
    expect(
      resolveEffectiveDefaults([
        { durationSeconds: 5, resolution: '1080p', seedMode: 'random' },
        { durationSeconds: null, fps: 24 },
        {},
        { durationSeconds: 8, fps: null, seedMode: 'fixed', seed: 42 }
      ])
    ).toEqual({
      durationSeconds: 8,
      resolution: '1080p',
      fps: 24,
      seedMode: 'fixed',
      seed: 42
    })
  })

  it('allows every layer to override an inherited value', () => {
    expect(
      resolveEffectiveDefaults([
        { aspectRatio: '16:9' },
        { aspectRatio: '4:3' },
        { aspectRatio: '1:1' },
        { aspectRatio: '9:16' }
      ])
    ).toEqual({ aspectRatio: '9:16' })
  })
})

describe('prop references', () => {
  it('accepts a prop as reference-binding provenance', () => {
    expect(
      projectCommandSchema.parse({
        type: 'ref.add',
        bindingId: '00000000-0000-4000-8000-000000000001',
        ownerType: 'clip',
        ownerId: '00000000-0000-4000-8000-000000000002',
        role: 'general',
        assetRevisionId: '00000000-0000-4000-8000-000000000003',
        sourceEntityType: 'prop',
        sourceEntityId: '00000000-0000-4000-8000-000000000004'
      })
    ).toMatchObject({ type: 'ref.add', sourceEntityType: 'prop' })
  })
})
