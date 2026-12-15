import { describe, expect, it } from 'vitest'
import type { MentionDocument } from '../domain/mention-document'
import type { ReferenceBinding } from '../domain/references'
import {
  candidatesFromLayers,
  resolveEffectivePrompt,
  resolveEffectiveReferences,
  type EntityLookup,
  type PromptLayerInput,
  type ReferenceCandidate
} from './resolve'

const text = (t: string): MentionDocument => ({ version: 1, nodes: [{ type: 'text', text: t }] })
const empty: MentionDocument = { version: 1, nodes: [] }

const rabbit: EntityLookup = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'character',
  name: 'Rabbit',
  description: 'a cyberpunk rabbit in an orange jacket',
  defaultViewId: 'view-front',
  views: [
    {
      id: 'view-front',
      label: 'Front',
      activeRevisionId: 'rev-front',
      metadata: { angle: 'front' }
    },
    { id: 'view-left', label: 'rabbit-left', activeRevisionId: 'rev-left' },
    { id: 'view-empty', label: 'back', activeRevisionId: null }
  ]
}
const entities = new Map([[rabbit.id, rabbit]])

const layer = (
  ownerType: PromptLayerInput['ownerType'],
  label: string,
  document: MentionDocument
): PromptLayerInput => ({ ownerType, ownerId: `${ownerType}-id`, label, document })

describe('resolveEffectivePrompt', () => {
  it('joins nonempty layers in fixed project→act→scene→clip order with labels', () => {
    const result = resolveEffectivePrompt(
      [
        layer('clip', 'Clip', text('close-up on the mug')),
        layer('project', 'Project', text('cinematic, 35mm')),
        layer('scene', 'Scene: Kitchen', text('morning light')),
        layer('act', 'Act I', text('hopeful mood'))
      ],
      entities
    )
    expect(result.effectivePrompt).toBe(
      '[Project]\ncinematic, 35mm\n\n[Act I]\nhopeful mood\n\n[Scene: Kitchen]\nmorning light\n\n[Clip]\nclose-up on the mug'
    )
    expect(result.layers.map((l) => l.ownerType)).toEqual(['project', 'act', 'scene', 'clip'])
  })

  it('skips empty and whitespace-only layers entirely', () => {
    const result = resolveEffectivePrompt(
      [
        layer('project', 'Project', text('style')),
        layer('act', 'Act', empty),
        layer('scene', 'Scene', text('   ')),
        layer('clip', 'Clip', text('shot'))
      ],
      entities
    )
    expect(result.effectivePrompt).toBe('[Project]\nstyle\n\n[Clip]\nshot')
  })

  it('renders mentions with name, description, and view metadata', () => {
    const doc: MentionDocument = {
      version: 1,
      nodes: [
        { type: 'text', text: 'A shot of ' },
        { type: 'mention', entityType: 'character', entityId: rabbit.id, viewId: 'view-left' },
        { type: 'text', text: ' hopping away.' }
      ]
    }
    const result = resolveEffectivePrompt([layer('clip', 'Clip', doc)], entities)
    expect(result.effectivePrompt).toBe(
      '[Clip]\nA shot of Rabbit (a cyberpunk rabbit in an orange jacket; rabbit-left view) hopping away.'
    )
    expect(result.mentions).toEqual([
      {
        entityType: 'character',
        entityId: rabbit.id,
        entityName: 'Rabbit',
        viewId: 'view-left',
        viewLabel: 'rabbit-left',
        revisionId: 'rev-left'
      }
    ])
  })

  it('resolves a plain mention to the default view and snapshots its revision', () => {
    const doc: MentionDocument = {
      version: 1,
      nodes: [{ type: 'mention', entityType: 'character', entityId: rabbit.id }]
    }
    const result = resolveEffectivePrompt([layer('scene', 'Scene', doc)], entities)
    expect(result.mentions[0]).toMatchObject({ viewId: 'view-front', revisionId: 'rev-front' })
    expect(result.effectivePrompt).toContain('Front view: front')
  })

  it('reports dangling mentions instead of silently dropping them', () => {
    const doc: MentionDocument = {
      version: 1,
      nodes: [
        { type: 'text', text: 'with ' },
        {
          type: 'mention',
          entityType: 'character',
          entityId: '99999999-9999-4999-8999-999999999999'
        }
      ]
    }
    const result = resolveEffectivePrompt([layer('clip', 'Clip', doc)], entities)
    expect(result.danglingMentions).toHaveLength(1)
    expect(result.effectivePrompt).toContain('[missing reference]')
  })

  it('handles a mention view without an image (revisionId null)', () => {
    const doc: MentionDocument = {
      version: 1,
      nodes: [
        { type: 'mention', entityType: 'character', entityId: rabbit.id, viewId: 'view-empty' }
      ]
    }
    const result = resolveEffectivePrompt([layer('clip', 'Clip', doc)], entities)
    expect(result.mentions[0]).toMatchObject({ viewId: 'view-empty', revisionId: null })
  })
})

// ---------------------------------------------------------------------------

let bindingCounter = 0
const binding = (
  ownerType: ReferenceBinding['ownerType'],
  role: ReferenceBinding['role'],
  revisionId: string,
  orderKey = `k${bindingCounter++}`
): ReferenceBinding => ({
  id: `b-${bindingCounter}`,
  ownerType,
  ownerId: `${ownerType}-id`,
  role,
  assetRevisionId: revisionId,
  orderKey
})

const cap = (
  maxReferences: number,
  opts: Partial<{
    first: boolean
    last: boolean
    sourceVideo: boolean
    sourceAudio: boolean
    unsupported: ReferenceBinding['role'][]
  }> = {}
) => ({
  maxReferences,
  supportsFirstFrame: opts.first ?? true,
  supportsLastFrame: opts.last ?? true,
  supportsSourceVideo: opts.sourceVideo ?? false,
  supportsSourceAudio: opts.sourceAudio ?? false,
  unsupportedRoles: opts.unsupported
})

const ids = (cs: ReferenceCandidate[]) => cs.map((c) => c.binding.assetRevisionId)

describe('resolveEffectiveReferences', () => {
  it('orders clip → scene → act → project, preserving user order within a level', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        { ownerType: 'project', bindings: [binding('project', 'style', 'p1')] },
        {
          ownerType: 'clip',
          bindings: [binding('clip', 'general', 'c1', 'a'), binding('clip', 'general', 'c2', 'b')]
        },
        { ownerType: 'act', bindings: [binding('act', 'style', 'a1')] },
        { ownerType: 'scene', bindings: [binding('scene', 'location', 's1')] }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(10))
    expect(ids(result.submitted)).toEqual(['c1', 'c2', 's1', 'a1', 'p1'])
  })

  it('dedupes identical revisions keeping the highest-priority occurrence', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        { ownerType: 'project', bindings: [binding('project', 'style', 'dup')] },
        { ownerType: 'clip', bindings: [binding('clip', 'style', 'dup')] }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(10))
    expect(ids(result.submitted)).toEqual(['dup'])
    expect(result.submitted[0]?.binding.ownerType).toBe('clip')
  })

  it('reserves first/last frame before filling general capacity', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        {
          ownerType: 'clip',
          bindings: [
            binding('clip', 'first-frame', 'ff'),
            binding('clip', 'last-frame', 'lf'),
            binding('clip', 'general', 'g1'),
            binding('clip', 'general', 'g2')
          ]
        }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(1))
    expect(ids(result.submitted)).toEqual(['ff', 'lf', 'g1'])
    expect(ids(result.omitted)).toEqual(['g2'])
    expect(result.firstFrame?.binding.assetRevisionId).toBe('ff')
  })

  it('diagnoses a scene-owned singleton role instead of silently discarding it', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        { ownerType: 'scene', bindings: [binding('scene', 'first-frame', 'scene-ff')] }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(10, { first: true }))

    expect(result.submitted).toEqual([])
    expect(result.unsupported).toEqual([])
    expect(result.omitted).toEqual([
      expect.objectContaining({
        binding: expect.objectContaining({ assetRevisionId: 'scene-ff' }),
        reason: 'first-frame is a clip-only singleton role and cannot be submitted from a scene owner'
      })
    ])
    expect(result.firstFrame).toBeNull()
  })

  it('truncates by priority when capacity is exceeded and reports omissions', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        { ownerType: 'project', bindings: [binding('project', 'style', 'p1')] },
        { ownerType: 'scene', bindings: [binding('scene', 'general', 's1')] },
        { ownerType: 'clip', bindings: [binding('clip', 'general', 'c1')] }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(2))
    expect(ids(result.submitted)).toEqual(['c1', 's1'])
    expect(ids(result.omitted)).toEqual(['p1'])
  })

  it('never reinterprets first/last frame as general when unsupported — excludes them', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        {
          ownerType: 'clip',
          bindings: [binding('clip', 'first-frame', 'ff'), binding('clip', 'general', 'g1')]
        }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(5, { first: false }))
    expect(ids(result.submitted)).toEqual(['g1'])
    expect(ids(result.unsupported)).toEqual(['ff'])
    expect(result.firstFrame).toBeNull()
  })

  it('excludes unsupported roles entirely (grayed out upstream)', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        {
          ownerType: 'clip',
          bindings: [binding('clip', 'audio-sample', 'au'), binding('clip', 'general', 'g1')]
        }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(5, { unsupported: ['audio-sample'] }))
    expect(ids(result.submitted)).toEqual(['g1'])
    expect(ids(result.unsupported)).toEqual(['au'])
  })

  it('routes source-video and audio-sample to dedicated slots outside image capacity', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        {
          ownerType: 'clip',
          bindings: [
            binding('clip', 'source-video', 'sv'),
            binding('clip', 'audio-sample', 'sa'),
            binding('clip', 'general', 'g1')
          ]
        }
      ]
    })
    const result = resolveEffectiveReferences(
      candidates,
      cap(1, { sourceVideo: true, sourceAudio: true })
    )
    expect(ids(result.submitted)).toEqual(['sv', 'sa', 'g1'])
    expect(result.sourceVideo?.binding.assetRevisionId).toBe('sv')
    expect(result.sourceAudio?.binding.assetRevisionId).toBe('sa')
    expect(result.omitted).toEqual([])
  })

  it('marks source-video/audio-sample unsupported when the endpoint lacks the control', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        {
          ownerType: 'clip',
          bindings: [
            binding('clip', 'source-video', 'sv'),
            binding('clip', 'audio-sample', 'sa'),
            binding('clip', 'general', 'g1')
          ]
        }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(5))
    expect(ids(result.submitted)).toEqual(['g1'])
    expect(ids(result.unsupported).sort()).toEqual(['sa', 'sv'])
    expect(result.sourceVideo).toBeNull()
    expect(result.sourceAudio).toBeNull()
  })

  it('mention-derived references participate at the mention layer priority', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [{ ownerType: 'project', bindings: [binding('project', 'style', 'p1')] }],
      mentionRefs: [
        {
          ownerType: 'clip',
          entityType: 'character',
          entityId: rabbit.id,
          viewId: 'view-front',
          revisionId: 'rev-front'
        }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(1))
    expect(ids(result.submitted)).toEqual(['rev-front'])
    expect(ids(result.omitted)).toEqual(['p1'])
    expect(result.submitted[0]?.binding.role).toBe('character')
  })

  it('maps prop mentions to the existing general reference role', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [],
      mentionRefs: [
        {
          ownerType: 'scene',
          entityType: 'prop',
          entityId: 'prop-id',
          viewId: 'prop-view',
          revisionId: 'prop-revision'
        }
      ]
    })

    expect(candidates[0]?.binding).toMatchObject({
      role: 'general',
      sourceEntityType: 'prop',
      sourceEntityId: 'prop-id'
    })
  })

  it('zero capacity submits only first/last frames', () => {
    const candidates = candidatesFromLayers({
      bindingsByOwner: [
        {
          ownerType: 'clip',
          bindings: [binding('clip', 'first-frame', 'ff'), binding('clip', 'general', 'g1')]
        }
      ]
    })
    const result = resolveEffectiveReferences(candidates, cap(0))
    expect(ids(result.submitted)).toEqual(['ff'])
    expect(ids(result.omitted)).toEqual(['g1'])
  })
})
