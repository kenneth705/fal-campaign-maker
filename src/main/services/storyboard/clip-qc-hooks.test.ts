import { describe, expect, it, vi } from 'vitest'
import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { EntityLookup } from '@shared/prompting/resolve'
import { StoryboardGeneration } from './generation'
import { SceneCardCoverage } from './scene-cards'

describe('clip QC storyboard hooks', () => {
  it.each([true, false])('restores board and slot together only while the expected attachment remains (%s)', (bindingUnchanged) => {
    const update = vi.fn(() => ({ changes: 1 }))
    const syncAppliedSlotImage = vi.fn()
    const emit = vi.fn()
    const db = {
      transaction: (run: () => boolean) => run(),
      prepare: (sql: string) => ({
        get: () => sql.includes('FROM storyboard_clips') ? {
          image_asset_revision_id: 'landed', image_role: 'first-frame', applied_slot_id: 'slot'
        } : sql.includes('FROM reference_bindings') ? bindingUnchanged || undefined : true,
        run: update
      })
    }
    const generation = new StoryboardGeneration({
      session: { getOpenProjectContext: () => ({ db }) }, emit
    } as never, { draftIdForClip: () => 'draft' } as never,
    { syncAppliedSlotImage } as never, {} as never, () => [], () => ({}))
    expect(generation.restoreClipQcStill('project', 'clip', 'landed', 'best')).toBe(bindingUnchanged)
    expect(update).toHaveBeenCalledTimes(bindingUnchanged ? 1 : 0)
    expect(syncAppliedSlotImage).toHaveBeenCalledTimes(bindingUnchanged ? 1 : 0)
    if (bindingUnchanged) expect(syncAppliedSlotImage).toHaveBeenCalledWith('project', {
      slotId: 'slot', imageRole: 'first-frame', oldRevisionId: 'landed', newRevisionId: 'best'
    })
  })

  it('appends critique after reference labels and carries lineage without mutating the draft', () => {
    const clip = {
      id: 'clip', title: 'A quiet room', imageJobId: null,
      imagePrompt: 'A quiet room.',
      imagePromptDocument: { version: 1, nodes: [{ type: 'text', text: 'A quiet room.' }] },
      entityTags: [{ entityType: 'character', entityId: 'mara', name: 'Mara' }]
    }
    const original = JSON.stringify(clip)
    const submitBatch = vi.fn((requests: SubmitGenerationRequest[]) =>
      requests.map((request) => ({ id: 'job', ownerId: request.ownerId })))
    const generation = new StoryboardGeneration({
      session: {
        getSnapshot: () => ({ project: { defaultSettings: {} } }),
        getOpenProjectContext: () => ({ db: {
          prepare: () => ({ run: vi.fn() }), transaction: (run: () => void) => run()
        } })
      },
      catalog: {
        listFamilies: () => [{ id: 'image-family', enabled: true }],
        resolveEndpointForRequest: () => ({ endpointId: 'image-endpoint', capability: 'image-edit' }),
        getEndpointMapping: () => ({ controls: [
          { control: 'prompt', path: 'prompt', schemaType: 'string' },
          { control: 'referenceImages', path: 'image_urls', schemaType: 'array' }
        ] })
      },
      generation: { submitBatch }
    } as never, {
      getDraft: () => ({ acts: [{ scenes: [{ clips: [clip] }] }] }),
      entityLookups: () => new Map()
    } as never, {} as never, {} as never, () => [{
      id: 'mara', name: 'Mara', type: 'character', description: '', defaultRevisionId: 'portrait'
    }], () => ({}))
    const critique = 'A PREVIOUS ATTEMPT FAILED ART-DIRECTION REVIEW. You must fix:\n- Keep the red coat.'
    generation.generateImages('project', ['clip'], 'image-family', {
      promptAddendum: critique, extraProvenance: { clipQc: { lineageId: 'lineage', attempt: 1 } }
    })
    const request = submitBatch.mock.calls[0]![0][0]!
    expect(request.providerInput['prompt']).toBe(`A quiet room.\n\nImage 1 shows Mara.\n\n${critique}`)
    expect(request.provenance.effectivePrompt).toBe(request.providerInput['prompt'])
    expect(request.provenance.normalizedSettings['clipQc']).toEqual({ lineageId: 'lineage', attempt: 1 })
    expect(JSON.stringify(clip)).toBe(original)
  })

  it('prepends the project style layer and describes each referenced entity once', () => {
    const clip = {
      id: 'clip', title: 'A quiet room', imageJobId: null,
      imagePrompt: 'A quiet room.',
      imagePromptDocument: { version: 1, nodes: [{ type: 'text', text: 'A quiet room.' }] },
      entityTags: [
        { entityType: 'character', entityId: 'mara', name: 'Mara' },
        { entityType: 'location', entityId: 'parlor', name: 'Parlor' }
      ]
    }
    const submitBatch = vi.fn((requests: SubmitGenerationRequest[]) =>
      requests.map((request) => ({ id: 'job', ownerId: request.ownerId })))
    const generation = new StoryboardGeneration({
      session: {
        getSnapshot: () => ({ project: {
          id: 'project',
          defaultSettings: {},
          promptDocument: { version: 1, nodes: [{ type: 'text', text: 'Severe monochrome noir.' }] }
        } }),
        getOpenProjectContext: () => ({ db: {
          prepare: () => ({ run: vi.fn() }), transaction: (run: () => void) => run()
        } })
      },
      catalog: {
        listFamilies: () => [{ id: 'image-family', enabled: true }],
        resolveEndpointForRequest: () => ({ endpointId: 'image-endpoint', capability: 'image-edit' }),
        getEndpointMapping: () => ({ controls: [
          { control: 'prompt', path: 'prompt', schemaType: 'string' },
          { control: 'referenceImages', path: 'image_urls', schemaType: 'array' }
        ] })
      },
      generation: { submitBatch }
    } as never, {
      getDraft: () => ({ acts: [{ scenes: [{ clips: [clip] }] }] }),
      entityLookups: () => new Map()
    } as never, {} as never, {} as never, () => [
      { id: 'mara', name: 'Mara', type: 'character', description: 'red-coated courier with silver hair', defaultRevisionId: 'portrait' },
      { id: 'parlor', name: 'Parlor', type: 'location', description: 'Tiled basement clinic.', defaultRevisionId: 'parlor-view' }
    ], () => ({}))
    generation.generateImages('project', ['clip'], 'image-family')
    const request = submitBatch.mock.calls[0]![0][0]!
    expect(request.providerInput['prompt']).toBe(
      '[Project]\nSevere monochrome noir.\n\n[A quiet room]\nA quiet room.\n\n' +
        'Image 1 shows Mara: red-coated courier with silver hair. ' +
        'Image 2 shows Parlor: Tiled basement clinic.'
    )
    expect(request.provenance.promptLayers).toEqual([
      { ownerType: 'project', ownerId: 'project', renderedText: 'Severe monochrome noir.' }
    ])
  })

  it('uses a prompt override for text and mention views while retaining tagged references and the draft', () => {
    const clip = {
      id: 'clip', title: 'The doorway', imageJobId: null,
      imagePrompt: 'Old plain text.',
      imagePromptDocument: {
        version: 1,
        nodes: [
          { type: 'mention', entityType: 'character', entityId: 'mara' },
          { type: 'text', text: ' waits in the room.' }
        ]
      },
      entityTags: [{ entityType: 'location', entityId: 'room', name: 'Room' }]
    }
    const original = JSON.stringify(clip)
    const override: MentionDocument = {
      version: 1,
      nodes: [
        { type: 'mention', entityType: 'character', entityId: 'rob', viewId: 'rob-side' },
        { type: 'text', text: ' stands outside the open door.' }
      ]
    }
    const lookups = new Map<string, EntityLookup>([
      ['mara', {
        id: 'mara', name: 'Mara', type: 'character', description: '', defaultViewId: 'mara-front',
        views: [{ id: 'mara-front', label: 'Front', activeRevisionId: 'mara-portrait' }]
      }],
      ['rob', {
        id: 'rob', name: 'Rob', type: 'character', description: '', defaultViewId: 'rob-front',
        views: [
          { id: 'rob-front', label: 'Front', activeRevisionId: 'rob-portrait' },
          { id: 'rob-side', label: 'Side', activeRevisionId: 'rob-side-portrait' }
        ]
      }]
    ])
    const submitBatch = vi.fn((requests: SubmitGenerationRequest[]) =>
      requests.map((request) => ({ id: 'job', ownerId: request.ownerId })))
    const update = vi.fn()
    const prepare = vi.fn<(sql: string) => { run: typeof update }>(() => ({ run: update }))
    const generation = new StoryboardGeneration({
      session: {
        getSnapshot: () => ({ project: {
          id: 'project', defaultSettings: {},
          promptDocument: { version: 1, nodes: [{ type: 'text', text: 'Monochrome noir.' }] }
        } }),
        getOpenProjectContext: () => ({ db: {
          prepare, transaction: (run: () => void) => run()
        } })
      },
      catalog: {
        listFamilies: () => [{ id: 'image-family', enabled: true }],
        resolveEndpointForRequest: () => ({ endpointId: 'image-endpoint', capability: 'image-edit' }),
        getEndpointMapping: () => ({ controls: [
          { control: 'prompt', path: 'prompt', schemaType: 'string' },
          { control: 'referenceImages', path: 'image_urls', schemaType: 'array' }
        ] })
      },
      generation: { submitBatch }
    } as never, {
      getDraft: () => ({ acts: [{ scenes: [{ clips: [clip] }] }] }),
      entityLookups: () => lookups
    } as never, {} as never, {} as never, () => [
      { id: 'room', name: 'Room', type: 'location', description: '', defaultRevisionId: 'room-view' },
      { id: 'mara', name: 'Mara', type: 'character', description: '', defaultRevisionId: 'mara-portrait' },
      { id: 'rob', name: 'Rob', type: 'character', description: '', defaultRevisionId: 'rob-portrait' }
    ], () => ({}))

    generation.generateImages('project', ['clip'], 'image-family', {
      promptDocumentOverride: override,
      extraProvenance: { clipQc: { lineageId: 'lineage', attempt: 2, rewrittenPrompt: true } }
    })

    const request = submitBatch.mock.calls[0]![0][0]!
    expect(request.providerInput['prompt']).toBe(
      '[Project]\nMonochrome noir.\n\n[The doorway]\nRob (Side view) stands outside the open door.\n\n' +
        'Image 1 shows Room. Image 2 shows Rob.'
    )
    expect(request.provenance.effectivePrompt).toBe(request.providerInput['prompt'])
    expect(request.provenance.referenceRevisionIds).toEqual(['room-view', 'rob-side-portrait'])
    expect(request.uploads.map(({ revisionId }) => revisionId)).toEqual(['room-view', 'rob-side-portrait'])
    expect(request.provenance.normalizedSettings['clipQc']).toEqual({
      lineageId: 'lineage', attempt: 2, rewrittenPrompt: true
    })
    expect(JSON.stringify(clip)).toBe(original)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare.mock.calls[0]![0]).not.toContain('image_prompt')
  })

  it('resolves the approved master first, then tagged location, character and prop default views', () => {
    const coverage = new SceneCardCoverage({
      session: { getOpenProjectContext: () => ({ db: {} }) },
      entities: { list: () => [{
        entity: { id: 'room', name: 'Room', defaultViewId: 'room-default' },
        views: [
          { id: 'room-default', label: 'Approved room', activeRevisionId: 'room-revision' },
          { id: 'room-other', label: 'Other angle', activeRevisionId: 'other-revision' }
        ]
      }] }
    } as never, {} as never, {} as never, () => [
      { id: 'mara', name: 'Mara', type: 'character', description: '', defaultRevisionId: 'portrait' },
      { id: 'monitor', name: 'Monitor', type: 'prop', description: '', defaultRevisionId: 'monitor-view' },
      { id: 'other', name: 'Other person', type: 'character', description: '', defaultRevisionId: 'other-portrait' }
    ], () => ({}))
    vi.spyOn(coverage, 'getCard').mockReturnValue({
      setups: [{ kind: 'master', approvedRevisionId: 'master-revision' }]
    } as never)
    const references = coverage.continuityReferences('project', 'scene', [
      { entityType: 'location', entityId: 'room', name: 'Room' },
      { entityType: 'character', entityId: 'mara', name: 'Mara' },
      { entityType: 'prop', entityId: 'monitor', name: 'Monitor' }
    ])
    expect(references.map(({ revisionId }) => revisionId)).toEqual([
      'master-revision', 'room-revision', 'portrait', 'monitor-view'
    ])
  })
})
