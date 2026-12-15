import { describe, expect, it } from 'vitest'
import type { ProjectSnapshot, ClipSlot } from '@shared/domain/hierarchy'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { EntityWithViews } from '@shared/domain/entities'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { buildGenerationRequest, type BuildContext } from './request-builder'

// referenceScope: 'clip' (storyboard video gen) must drop inherited reference
// IMAGES (project/act/scene style boards) and non-clip-layer mentions while
// keeping their prompt TEXT — style direction travels as text, and only the
// clip's own attachments (storyboard image, its @mentions) upload.

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const ACT_ID = '00000000-0000-4000-8000-000000000002'
const SCENE_ID = '00000000-0000-4000-8000-000000000003'
const SLOT_ID = '00000000-0000-4000-8000-000000000004'
const RABBIT_ID = '00000000-0000-4000-8000-000000000010'
const RABBIT_VIEW_ID = '00000000-0000-4000-8000-000000000011'
const REV_RABBIT = '00000000-0000-4000-8000-000000000012'
const FOX_ID = '00000000-0000-4000-8000-000000000020'
const FOX_VIEW_ID = '00000000-0000-4000-8000-000000000021'
const REV_FOX = '00000000-0000-4000-8000-000000000022'
const REV_STYLE = '00000000-0000-4000-8000-000000000030'
const REV_BOARD = '00000000-0000-4000-8000-000000000031'
const BINDING_STYLE = '00000000-0000-4000-8000-000000000040'
const BINDING_BOARD = '00000000-0000-4000-8000-000000000041'
const FAMILY_ID = '00000000-0000-4000-8000-000000000050'
const SHOP_ID = '00000000-0000-4000-8000-000000000060'
const SHOP_VIEW_ID = '00000000-0000-4000-8000-000000000061'
const REV_SHOP = '00000000-0000-4000-8000-000000000062'

const doc = (nodes: MentionDocument['nodes']): MentionDocument => ({ version: 1, nodes })
const text = (t: string): MentionDocument['nodes'][number] => ({ type: 'text', text: t })

const now = '2026-01-01T00:00:00.000Z'

const slot: ClipSlot = {
  id: SLOT_ID,
  sceneId: SCENE_ID,
  name: 'Clip 1',
  orderKey: 'a0',
  promptText: 'Rabbit walks into the lamp room',
  promptDocument: doc([
    { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
    text(' walks into the lamp room')
  ]),
  defaultSettings: {},
  audioPreference: 'model-audio',
  replacementAudioAssetId: null,
  activeAssetRevisionId: null,
  activeVideoTakeId: null,
  confirmedVideoTakeId: null,
  createdAt: now,
  updatedAt: now
}

const snapshot: ProjectSnapshot = {
  project: {
    id: PROJECT_ID,
    name: 'Test Film',
    promptText: 'Painterly neo-noir style',
    // Project layer carries style text AND a mention (the title-card-rabbit
    // pattern) — clip scope keeps the text, drops the mention's image.
    promptDocument: doc([
      text('Painterly neo-noir style, featuring '),
      { type: 'mention', entityType: 'character', entityId: FOX_ID, viewId: FOX_VIEW_ID }
    ]),
    defaultSettings: {}
  },
  acts: [
    {
      id: ACT_ID,
      projectId: PROJECT_ID,
      name: 'Act 1',
      orderKey: 'a0',
      promptText: '',
      promptDocument: doc([]),
      defaultSettings: {},
      createdAt: now,
      updatedAt: now
    }
  ],
  scenes: [
    {
      id: SCENE_ID,
      actId: ACT_ID,
      name: 'Scene 1',
      orderKey: 'a0',
      promptText: 'The operative reaches the pawn shop.',
      promptDocument: doc([text('The operative reaches the pawn shop.')]),
      defaultSettings: {},
      createdAt: now,
      updatedAt: now
    }
  ],
  clipSlots: [slot],
  assemblyBindings: [],
  referenceBindings: [
    {
      id: BINDING_STYLE,
      ownerType: 'project',
      ownerId: PROJECT_ID,
      role: 'style',
      assetRevisionId: REV_STYLE,
      orderKey: 'a0'
    },
    {
      id: BINDING_BOARD,
      ownerType: 'clip',
      ownerId: SLOT_ID,
      role: 'first-frame',
      assetRevisionId: REV_BOARD,
      orderKey: 'a0'
    }
  ],
  audioPlacements: [],
  dialogueScripts: []
}

const entityWithView = (
  id: string,
  name: string,
  viewId: string,
  revisionId: string,
  type: 'character' | 'location' = 'character',
  description = ''
): EntityWithViews =>
  ({
    entity: { id, type, name, description, defaultViewId: viewId },
    views: [{ id: viewId, label: 'Front', activeRevisionId: revisionId, metadata: {} }]
  }) as unknown as EntityWithViews

const entities = [
  entityWithView(RABBIT_ID, 'Rabbit', RABBIT_VIEW_ID, REV_RABBIT),
  entityWithView(FOX_ID, 'Fox', FOX_VIEW_ID, REV_FOX),
  entityWithView(SHOP_ID, 'Pawn Shop', SHOP_VIEW_ID, REV_SHOP, 'location')
]

/** Clip that @mentions a LOCATION alongside the character. */
const slotMentioningLocation: ClipSlot = {
  ...slot,
  promptDocument: doc([
    { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
    text(' at the counter of '),
    { type: 'mention', entityType: 'location', entityId: SHOP_ID, viewId: SHOP_VIEW_ID }
  ])
}

const buildContext = (referenceScope?: 'all' | 'clip'): BuildContext => ({
  snapshot,
  entities,
  family: { id: FAMILY_ID } as FamilyWithEndpoints,
  endpoint: { endpointId: 'fal-ai/test/image-to-video', capability: 'image-to-video' },
  controls: [
    { control: 'prompt', path: 'prompt', schemaType: 'string' },
    { control: 'firstFrameImage', path: 'image_url', schemaType: 'string' },
    { control: 'referenceImages', path: 'image_urls', schemaType: 'array', maxItems: 4 }
  ],
  mediaKind: 'video',
  slot,
  ...(referenceScope ? { referenceScope } : {}),
  userDocument: null,
  settings: {},
  projectName: 'Test Film'
})

const uploadedRevisions = (uploads: Array<{ revisionId: string }>) =>
  uploads.map((u) => u.revisionId)

describe('buildGenerationRequest referenceScope', () => {
  it("default scope inherits project bindings and every layer's mentions", () => {
    const { request } = buildGenerationRequest(buildContext())
    const revisions = uploadedRevisions(request.uploads)
    expect(revisions).toContain(REV_BOARD)
    expect(revisions).toContain(REV_RABBIT)
    expect(revisions).toContain(REV_STYLE)
    expect(revisions).toContain(REV_FOX)
  })

  it("'clip' scope uploads only the clip's own attachments", () => {
    const { request, omittedReferences } = buildGenerationRequest(buildContext('clip'))
    const revisions = uploadedRevisions(request.uploads)
    expect(revisions).toContain(REV_BOARD)
    expect(revisions).toContain(REV_RABBIT)
    expect(revisions).not.toContain(REV_STYLE)
    expect(revisions).not.toContain(REV_FOX)
    // Excluded, not "omitted for capacity" — no misleading omission count.
    expect(omittedReferences).toBe(0)
  })

  it("'clip' scope keeps project style text but drops act/scene synopses", () => {
    const all = buildGenerationRequest(buildContext()).request.provenance.effectivePrompt
    expect(all).toContain('The operative reaches the pawn shop.')

    const { request } = buildGenerationRequest(buildContext('clip'))
    expect(request.provenance.effectivePrompt).toContain('Painterly neo-noir style')
    expect(request.provenance.effectivePrompt).toContain('walks into the lamp room')
    expect(request.provenance.effectivePrompt).not.toContain('The operative reaches the pawn shop.')
  })

  it('numbers uploaded references and renders mentions as #ImageN', () => {
    // firstFrameImage control exists → REV_BOARD stays dedicated; the Rabbit
    // mention is the only image-array entry → #Image1.
    const { request } = buildGenerationRequest(buildContext('clip'))
    expect(request.provenance.effectivePrompt).toContain('Rabbit (#Image1)')
    expect(request.provenance.effectivePrompt).not.toContain('Start the video on #Image1')
  })

  it('demotes the first frame into the image array on reference-to-video endpoints', () => {
    // Seedance-style endpoint: no firstFrameImage control, one image_urls array.
    const ctx = buildContext('clip')
    ctx.controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string' },
      { control: 'referenceImages', path: 'image_urls', schemaType: 'array', maxItems: 9 }
    ]
    ctx.endpoint = {
      endpointId: 'bytedance/seedance-2.0/reference-to-video',
      capability: 'reference-to-video'
    }
    const { request } = buildGenerationRequest(ctx)
    // Board frame first (#Image1), mention view second (#Image2), all in image_urls.
    expect(request.uploads).toEqual([
      { payloadPath: 'image_urls[]', revisionId: REV_BOARD },
      { payloadPath: 'image_urls[]', revisionId: REV_RABBIT }
    ])
    expect(request.provenance.effectivePrompt).toContain('Rabbit (#Image2)')
    expect(request.provenance.effectivePrompt).toContain(
      'Start the video on #Image1 as the exact opening frame.'
    )
  })

  it('uses the demoted first frame actual array index and omits instructions for overflow', () => {
    const earlierRevision = '00000000-0000-4000-8000-000000000032'
    const earlierBinding = {
      id: '00000000-0000-4000-8000-000000000042',
      ownerType: 'clip' as const,
      ownerId: SLOT_ID,
      role: 'general' as const,
      assetRevisionId: earlierRevision,
      orderKey: '00'
    }
    const ctx = buildContext('clip')
    ctx.controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string' },
      { control: 'referenceImages', path: 'image_urls', schemaType: 'array', maxItems: 9 }
    ]
    ctx.snapshot = {
      ...snapshot,
      referenceBindings: [...snapshot.referenceBindings, earlierBinding]
    }

    const included = buildGenerationRequest(ctx).request.provenance.effectivePrompt
    expect(included).toContain('Start the video on #Image2 as the exact opening frame.')

    ctx.controls[1] = {
      control: 'referenceImages',
      path: 'image_urls',
      schemaType: 'array',
      maxItems: 1
    }
    const omitted = buildGenerationRequest(ctx).request.provenance.effectivePrompt
    expect(omitted).not.toContain('Start the video on')
  })

  it('labels unmentioned style and general references with their real indices', () => {
    const generalRevision = '00000000-0000-4000-8000-000000000033'
    const ctx = buildContext()
    ctx.snapshot = {
      ...snapshot,
      referenceBindings: [
        ...snapshot.referenceBindings,
        {
          id: '00000000-0000-4000-8000-000000000043',
          ownerType: 'project',
          ownerId: PROJECT_ID,
          role: 'general',
          assetRevisionId: generalRevision,
          orderKey: 'b0'
        }
      ]
    }
    const prompt = buildGenerationRequest(ctx).request.provenance.effectivePrompt
    expect(prompt).toContain('#Image3 is a style reference.')
    expect(prompt).toContain('#Image4 is a visual reference.')
  })

  it('addresses references the way the family wants (H3 says "Image N", not #ImageN)', () => {
    // MiniMax H3's reference_image_urls are documented as "referenced in the
    // prompt as Image 1, Image 2" — #ImageN would leave them unbound.
    const ctx = buildContext('clip')
    ctx.family = { id: FAMILY_ID, key: 'minimax-h3' } as FamilyWithEndpoints
    ctx.controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string' },
      {
        control: 'referenceImages',
        path: 'reference_image_urls',
        schemaType: 'array',
        maxItems: 12
      }
    ]
    ctx.endpoint = {
      endpointId: 'minimax/h3/reference-to-video',
      capability: 'reference-to-video'
    }
    const { request } = buildGenerationRequest(ctx)
    expect(request.provenance.effectivePrompt).toContain('Rabbit (Image 2)')
    expect(request.provenance.effectivePrompt).not.toContain('#Image')
    expect(request.provenance.effectivePrompt).toContain(
      'Start the video on Image 1 as the exact opening frame.'
    )
  })
})

describe('buildGenerationRequest locked entity descriptions', () => {
  const h3DescriptionContext = (rabbitDescription = '', foxDescription = ''): BuildContext => {
    const ctx = buildContext('clip')
    ctx.entities = [
      entityWithView(
        RABBIT_ID,
        'Rabbit',
        RABBIT_VIEW_ID,
        REV_RABBIT,
        'character',
        rabbitDescription
      ),
      entityWithView(FOX_ID, 'Fox', FOX_VIEW_ID, REV_FOX, 'character', foxDescription),
      entityWithView(SHOP_ID, 'Pawn Shop', SHOP_VIEW_ID, REV_SHOP, 'location')
    ]
    ctx.family = { id: FAMILY_ID, key: 'minimax-h3' } as FamilyWithEndpoints
    ctx.controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string' },
      {
        control: 'referenceImages',
        path: 'reference_image_urls',
        schemaType: 'array',
        maxItems: 12
      }
    ]
    ctx.endpoint = {
      endpointId: 'minimax/h3/reference-to-video',
      capability: 'reference-to-video'
    }
    return ctx
  }

  it('keeps inline image labels terse and carries a description once in the appendix', () => {
    const description = 'small white rabbit in a weathered flight jacket'
    const ctx = h3DescriptionContext(description)
    ctx.userDocument = doc([
      { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
      text(' checks the compass while '),
      { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
      text(' watches the horizon')
    ])

    const prompt = buildGenerationRequest(ctx).request.provenance.effectivePrompt
    expect(prompt).toContain('Rabbit (Image 2)')
    expect(prompt).toContain(`Image 2 shows Rabbit: ${description}.`)
    expect(prompt.split(description).length - 1).toBe(1)
  })

  it('keeps mentioned entities with empty descriptions out of the appendix', () => {
    const prompt = buildGenerationRequest(h3DescriptionContext()).request.provenance.effectivePrompt
    expect(prompt).toContain('Rabbit (Image 2)')
    expect(prompt).not.toContain('shows Rabbit')
  })

  it('carries two mentioned entity descriptions in image-index order', () => {
    const rabbitDescription = 'small white rabbit in a weathered flight jacket'
    const foxDescription = 'tall red fox in a navy peacoat'
    const ctx = h3DescriptionContext(rabbitDescription, foxDescription)
    ctx.userDocument = doc([
      { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
      text(' faces '),
      { type: 'mention', entityType: 'character', entityId: FOX_ID, viewId: FOX_VIEW_ID }
    ])

    const prompt = buildGenerationRequest(ctx).request.provenance.effectivePrompt
    const rabbitLine = `Image 2 shows Rabbit: ${rabbitDescription}.`
    const foxLine = `Image 3 shows Fox: ${foxDescription}.`
    expect(prompt).toContain(rabbitLine)
    expect(prompt).toContain(foxLine)
    expect(prompt.indexOf(rabbitLine)).toBeLessThan(prompt.indexOf(foxLine))
  })

  it('uses the default family token style in description appendix lines', () => {
    const description = 'small white rabbit in a weathered flight jacket'
    const ctx = buildContext('clip')
    ctx.entities = [
      entityWithView(RABBIT_ID, 'Rabbit', RABBIT_VIEW_ID, REV_RABBIT, 'character', description),
      ...entities.slice(1)
    ]

    expect(buildGenerationRequest(ctx).request.provenance.effectivePrompt).toContain(
      `#Image1 shows Rabbit: ${description}.`
    )
  })

  it('does not append a description when a mention receives only a voice token', () => {
    const description = 'small white rabbit in a weathered flight jacket'
    const ctx = h3DescriptionContext(description)
    ctx.controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string' },
      {
        control: 'referenceImages',
        path: 'reference_image_urls',
        schemaType: 'array',
        maxItems: 1
      },
      { control: 'referenceAudio', path: 'reference_audio_urls', schemaType: 'array', maxItems: 3 }
    ]
    ctx.voiceSamplesByCharacterId = new Map([
      [
        RABBIT_ID,
        {
          voiceName: 'Rabbit',
          revisionId: '00000000-0000-4000-8000-000000000063',
          durationSeconds: 3
        }
      ]
    ])
    ctx.dialogueText = 'RABBIT: Follow me.'

    const prompt = buildGenerationRequest(ctx).request.provenance.effectivePrompt
    expect(prompt).toContain('Rabbit (Audio 1)')
    expect(prompt).not.toContain('shows Rabbit')
    expect(prompt).not.toContain(description)
  })
})

// Voice samples of @mentioned characters ride along as reference audio so the
// video model knows what the character sounds like. Only h3 maps such an array
// today; everywhere else the samples must be reported, not silently dropped.
describe('buildGenerationRequest location references', () => {
  // Field-found: an interior counter two-shot was shipped to the video model
  // alongside the pawn shop's EXTERIOR "Main" view, giving it two competing
  // looks. The clip's own still already is the location, in-style.
  const locationContext = (scope?: 'all' | 'clip'): BuildContext => ({
    ...buildContext(scope),
    slot: slotMentioningLocation
  })

  it("drops a mentioned location's view image from video when the clip has its own still", () => {
    const { request, supersededLocations } = buildGenerationRequest(locationContext('clip'))
    const revisions = uploadedRevisions(request.uploads)
    expect(revisions).toContain(REV_BOARD)
    expect(revisions).toContain(REV_RABBIT)
    expect(revisions).not.toContain(REV_SHOP)
    // Reported, not silent.
    expect(supersededLocations).toEqual(['Pawn Shop'])
  })

  it('keeps the location NAME in the prompt, just not as a numbered image', () => {
    const { request } = buildGenerationRequest(locationContext('clip'))
    const prompt = request.provenance.effectivePrompt
    expect(prompt).toContain('Pawn Shop')
    expect(prompt).not.toContain('Pawn Shop (#Image')
    expect(prompt).toContain('Rabbit (#Image1)')
  })

  it('keeps the location image when the clip has NO still to stand in for it', () => {
    const ctx = locationContext('clip')
    ctx.snapshot = {
      ...snapshot,
      referenceBindings: snapshot.referenceBindings.filter((b) => b.id !== BINDING_BOARD)
    }
    const { request, supersededLocations } = buildGenerationRequest(ctx)
    expect(uploadedRevisions(request.uploads)).toContain(REV_SHOP)
    expect(supersededLocations).toEqual([])
  })

  // The montage case: "send every angle of this place". A mention carries one
  // view and a location's view is superseded by the clip's own still, so the only
  // route is explicit per-clip bindings — which must NOT be filtered, because the
  // user asked for them by name rather than them being inferred from a mention.
  it('keeps explicitly attached location views even when the mention is superseded', () => {
    const ctx = locationContext('clip')
    const extra = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2']
    ctx.controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string' },
      { control: 'firstFrameImage', path: 'image_url', schemaType: 'string' },
      { control: 'referenceImages', path: 'image_urls', schemaType: 'array', maxItems: 9 }
    ]
    ctx.snapshot = {
      ...snapshot,
      referenceBindings: [
        ...snapshot.referenceBindings,
        ...extra.map((assetRevisionId, i) => ({
          id: `00000000-0000-4000-8000-0000000000b${i + 1}`,
          ownerType: 'clip' as const,
          ownerId: SLOT_ID,
          role: 'general' as const,
          assetRevisionId,
          orderKey: `b${i}`
        }))
      ]
    }
    const { request, supersededLocations } = buildGenerationRequest(ctx)
    const revisions = uploadedRevisions(request.uploads)
    // Both explicit angles travel…
    expect(revisions).toContain(extra[0])
    expect(revisions).toContain(extra[1])
    // …while the mention-derived default view is still superseded and reported.
    expect(revisions).not.toContain(REV_SHOP)
    expect(supersededLocations).toEqual(['Pawn Shop'])
  })

  it('leaves the Gen Space composer (default scope) untouched', () => {
    const { request, supersededLocations } = buildGenerationRequest(locationContext())
    expect(uploadedRevisions(request.uploads)).toContain(REV_SHOP)
    expect(supersededLocations).toEqual([])
  })
})

describe('buildGenerationRequest voice references', () => {
  const REV_VOICE_RABBIT = '00000000-0000-4000-8000-000000000060'
  const REV_VOICE_FOX = '00000000-0000-4000-8000-000000000061'

  const h3Context = (): BuildContext => {
    const ctx = buildContext('clip')
    ctx.family = { id: FAMILY_ID, key: 'minimax-h3' } as FamilyWithEndpoints
    ctx.controls = [
      { control: 'prompt', path: 'prompt', schemaType: 'string' },
      {
        control: 'referenceImages',
        path: 'reference_image_urls',
        schemaType: 'array',
        maxItems: 9
      },
      { control: 'referenceAudio', path: 'reference_audio_urls', schemaType: 'array', maxItems: 3 }
    ]
    ctx.endpoint = { endpointId: 'minimax/h3/reference-to-video', capability: 'reference-to-video' }
    ctx.voiceSamplesByCharacterId = new Map([
      [RABBIT_ID, { voiceName: 'Rabbit', revisionId: REV_VOICE_RABBIT, durationSeconds: 3 }]
    ])
    // A voice sample only travels on a clip that speaks — these tests are about
    // what happens once it qualifies, so give the clip a line.
    ctx.dialogueText = 'RABBIT: We should go.'
    return ctx
  }

  describe('complete dialogue performance', () => {
    const performance = {
      revisionId: '00000000-0000-4000-8000-000000000099',
      durationSeconds: 8,
      leadingSeconds: 0.25,
      trailingSeconds: 1.15,
      intervals: [
        { speaker: 'Fox', text: 'Wait for me.', startSeconds: 0.25, endSeconds: 3.25 },
        { speaker: 'Rabbit', text: 'We should go.', startSeconds: 3.85, endSeconds: 6.85 }
      ]
    }
    const performanceContext = (): BuildContext => ({
      ...h3Context(),
      controls: [
        ...h3Context().controls,
        { control: 'durationSeconds', path: 'duration', schemaType: 'integer' }
      ],
      dialoguePerformance: performance
    })

    it('uploads one complete recording with ordered windows and no per-character audio identity trailer', () => {
      const ctx = performanceContext()
      ctx.voiceSamplesByCharacterId = new Map([
        [RABBIT_ID, { voiceName: 'Rabbit', revisionId: REV_VOICE_RABBIT, durationSeconds: 3 }],
        [FOX_ID, { voiceName: 'Fox', revisionId: REV_VOICE_FOX, durationSeconds: 3 }]
      ])
      const { request, voiceReferences, performanceAttached, performanceWarnings } =
        buildGenerationRequest(ctx)
      expect(request.uploads.filter((u) => u.payloadPath === 'reference_audio_urls[]')).toEqual([
        { payloadPath: 'reference_audio_urls[]', revisionId: performance.revisionId }
      ])
      expect(request.provenance.effectivePrompt).toContain(
        'Audio 1 is the COMPLETE spoken dialogue performance'
      )
      expect(request.provenance.effectivePrompt).toContain('Audio 1: fully_copy')
      expect(request.provenance.effectivePrompt).toContain(
        'From 0.250 to 3.250 seconds Fox says exactly: <d>[English] Wait for me.</d>.'
      )
      expect(request.provenance.effectivePrompt).toContain(
        'From 3.850 to 6.850 seconds Rabbit says exactly:'
      )
      expect(request.provenance.effectivePrompt).toContain(
        'From 6.850 seconds to the end, all mouths stay closed'
      )
      expect(request.provenance.effectivePrompt).toContain(
        'No additional speech, no repetition, no narrator, no inner monologue, no other speaker, and no subtitles. Preserve the supplied audio and silence.'
      )
      expect(request.provenance.effectivePrompt).not.toContain('speaking voice')
      expect(request.provenance.effectivePrompt).not.toContain('Image 2, Audio 1')
      expect(voiceReferences).toEqual({ selected: [], dropped: [] })
      expect(performanceAttached).toBe(true)
      expect(performanceWarnings).toEqual([])
      expect(request.provenance.referenceRevisionIds).toContain(performance.revisionId)
      expect(request.provenance.normalizedSettings.dialoguePerformance).toEqual({
        revisionId: performance.revisionId,
        durationSeconds: 8
      })
    })

    it.each([undefined, 5])(
      'raises and reports a missing or shorter duration (%s)',
      (durationSeconds) => {
        const ctx = performanceContext()
        ctx.settings = { durationSeconds }
        const { request, raisedDurations } = buildGenerationRequest(ctx)
        expect(request.providerInput.duration).toBe(8)
        expect(request.provenance.normalizedSettings.durationSeconds).toBe(8)
        expect(raisedDurations).toEqual([{ fromSeconds: durationSeconds ?? null, toSeconds: 8 }])
        expect(ctx.settings.durationSeconds).toBe(durationSeconds)
      }
    )

    it('preserves an already longer duration without reporting a raise', () => {
      const ctx = performanceContext()
      ctx.settings.durationSeconds = 12
      const { request, raisedDurations } = buildGenerationRequest(ctx)
      expect(request.providerInput.duration).toBe(12)
      expect(raisedDurations).toEqual([])
    })

    it('rounds a constrained duration up so nearest-enum fitting cannot cut off speech', () => {
      const ctx = performanceContext()
      ctx.controls = [
        ...ctx.controls.filter((c) => c.control !== 'durationSeconds'),
        {
          control: 'durationSeconds',
          path: 'duration',
          schemaType: 'string',
          enumValues: ['5', '10']
        }
      ]
      ctx.settings.durationSeconds = 5
      const { request, raisedDurations } = buildGenerationRequest(ctx)
      expect(request.providerInput.duration).toBe('10')
      expect(raisedDurations).toEqual([{ fromSeconds: 5, toSeconds: 10 }])
    })

    it('refuses to silently clamp a performance to a shorter endpoint maximum', () => {
      const ctx = performanceContext()
      ctx.controls = ctx.controls.map((control) =>
        control.control === 'durationSeconds' ? { ...control, maximum: 6 } : control
      )
      expect(() => buildGenerationRequest(ctx)).toThrow('the full recording cannot be preserved')
    })

    it('refuses endpoints whose duration cannot be controlled', () => {
      const ctx = performanceContext()
      ctx.controls = ctx.controls.filter((c) => c.control !== 'durationSeconds')
      expect(() => buildGenerationRequest(ctx)).toThrow(
        'requires an endpoint with a duration control'
      )
    })

    it('uses the family audio label style', () => {
      const ctx = performanceContext()
      ctx.family = { ...ctx.family, key: 'seedance' }
      expect(buildGenerationRequest(ctx).request.provenance.effectivePrompt).toContain(
        '#Audio1: fully_copy'
      )
    })

    it('reports an unsupported track and preserves the old voice-selection outcome', () => {
      const ctx = performanceContext()
      ctx.controls = ctx.controls.filter((c) => c.control !== 'referenceAudio')
      const legacy = buildGenerationRequest({ ...ctx, dialoguePerformance: undefined })
      const outcome = buildGenerationRequest(ctx)
      expect(outcome.request).toEqual(legacy.request)
      expect(outcome.voiceReferences).toEqual(legacy.voiceReferences)
      expect(outcome.voiceReferences.dropped[0]?.reason).toContain('takes no reference audio')
      expect(outcome.performanceAttached).toBe(false)
      expect(outcome.performanceWarnings).toEqual([
        expect.stringContaining('takes no reference audio')
      ])
      expect(outcome.raisedDurations).toEqual([])
    })
  })

  it('uploads the mentioned character’s sample and labels it Audio 1', () => {
    const { request, voiceReferences } = buildGenerationRequest(h3Context())
    expect(request.uploads).toContainEqual({
      payloadPath: 'reference_audio_urls[]',
      revisionId: REV_VOICE_RABBIT
    })
    // Image and audio tokens travel together on the one mention.
    expect(request.provenance.effectivePrompt).toContain('Rabbit (Image 2, Audio 1)')
    expect(request.provenance.effectivePrompt).toContain("Audio 1 is Rabbit's speaking voice")
    expect(voiceReferences.selected).toHaveLength(1)
    // Provenance records what actually went to the model.
    expect(request.provenance.referenceRevisionIds).toContain(REV_VOICE_RABBIT)
  })

  it('reports (never silently drops) samples an endpoint cannot take', () => {
    // Seedance has no audio input at all.
    const ctx = h3Context()
    ctx.controls = ctx.controls.filter((c) => c.control !== 'referenceAudio')
    const { request, voiceReferences } = buildGenerationRequest(ctx)
    expect(request.uploads.map((u) => u.revisionId)).not.toContain(REV_VOICE_RABBIT)
    expect(voiceReferences.selected).toHaveLength(0)
    expect(voiceReferences.dropped[0]?.reason).toContain('takes no reference audio')
    expect(request.provenance.effectivePrompt).not.toContain('Audio 1')
  })

  it('drops a sample outside the 2–15s window with the reason', () => {
    const ctx = h3Context()
    ctx.voiceSamplesByCharacterId = new Map([
      [RABBIT_ID, { voiceName: 'Rabbit', revisionId: REV_VOICE_RABBIT, durationSeconds: 42 }]
    ])
    const { request, voiceReferences } = buildGenerationRequest(ctx)
    expect(request.uploads.map((u) => u.revisionId)).not.toContain(REV_VOICE_RABBIT)
    expect(voiceReferences.dropped[0]?.reason).toContain('longer than the 15s maximum')
  })

  it('only attaches characters the clip actually mentions', () => {
    // Fox is mentioned on the PROJECT layer, which clip scope excludes.
    const ctx = h3Context()
    ctx.voiceSamplesByCharacterId = new Map([
      [RABBIT_ID, { voiceName: 'Rabbit', revisionId: REV_VOICE_RABBIT, durationSeconds: 3 }],
      [FOX_ID, { voiceName: 'Fox', revisionId: REV_VOICE_FOX, durationSeconds: 3 }]
    ])
    const { request } = buildGenerationRequest(ctx)
    const revisions = uploadedRevisions(request.uploads)
    expect(revisions).toContain(REV_VOICE_RABBIT)
    expect(revisions).not.toContain(REV_VOICE_FOX)
  })

  // A voice sample is an INSTRUCTION to the video model, not passive metadata.
  // Field hit: a dolly-zoom onto a face with no dialogue had the character start
  // talking, purely because he was @mentioned in the prompt.
  describe('silent clips', () => {
    it('sends no voice when nothing is spoken, and says why', () => {
      const ctx = h3Context()
      ctx.dialogueText = null
      const { request, voiceReferences } = buildGenerationRequest(ctx)
      expect(uploadedRevisions(request.uploads)).not.toContain(REV_VOICE_RABBIT)
      expect(voiceReferences.selected).toHaveLength(0)
      expect(voiceReferences.dropped[0]?.reason).toContain('nothing is spoken')
      // No dangling reference in the prompt either.
      expect(request.provenance.effectivePrompt).not.toContain('Audio 1')
      expect(request.provenance.effectivePrompt).not.toContain('speaking voice')
    })

    it('treats an empty dialogue field as silent', () => {
      const ctx = h3Context()
      ctx.dialogueText = '   \n  '
      expect(buildGenerationRequest(ctx).voiceReferences.selected).toHaveLength(0)
    })

    it('has no speech or samples for a monologue-only clip', () => {
      const monologue = 'RABBIT: I should never have opened the door.'
      const ctx = h3Context()
      ctx.dialogueText = null
      const { request, voiceReferences } = buildGenerationRequest(ctx)
      expect(voiceReferences.selected).toHaveLength(0)
      expect(uploadedRevisions(request.uploads)).not.toContain(REV_VOICE_RABBIT)
      expect(request.provenance.effectivePrompt).not.toContain(monologue)
    })

    it('sends the voice for <d> spans in the prose, for boards with no dialogue column', () => {
      const ctx = h3Context()
      ctx.dialogueText = null
      // Keep the @Rabbit mention — it is what makes a voice candidate at all.
      ctx.userDocument = doc([
        { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
        text(' turns. <d>We should go.</d>')
      ])
      expect(buildGenerationRequest(ctx).voiceReferences.selected).toHaveLength(1)
    })

    it('drops quoted prose with the actionable reason', () => {
      const ctx = h3Context()
      ctx.dialogueText = null
      ctx.userDocument = doc([
        { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
        text(' whispers: "It is time."')
      ])
      const { request, voiceReferences } = buildGenerationRequest(ctx)
      expect(voiceReferences.selected).toHaveLength(0)
      expect(uploadedRevisions(request.uploads)).not.toContain(REV_VOICE_RABBIT)
      expect(voiceReferences.dropped[0]?.reason).toBe(
        'only quoted prose was found — add a dialogue line or <d>…</d> span to attach voices'
      )
    })

    it('does not read a single quoted word as speech', () => {
      // Signage and titles get quoted too; one word is not a line.
      const ctx = h3Context()
      ctx.dialogueText = null
      ctx.userDocument = doc([
        { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
        text(' passes a neon sign reading "OPEN".')
      ])
      expect(buildGenerationRequest(ctx).voiceReferences.selected).toHaveLength(0)
    })
  })

  describe('who speaks', () => {
    it.each(['Pushti', 'Latoya Comfort', 'Jasmine'])(
      'attaches only %s for a title-case production dialogue line',
      (name) => {
        const ctx = h3Context()
        ctx.entities = ctx.entities.map((item) => ({
          ...item,
          entity: {
            ...item.entity,
            name:
              item.entity.id === RABBIT_ID
                ? name
                : item.entity.id === FOX_ID
                  ? 'Silent Companion'
                  : item.entity.name
          }
        }))
        ctx.userDocument = doc([
          { type: 'mention', entityType: 'character', entityId: RABBIT_ID, viewId: RABBIT_VIEW_ID },
          text(' speaks beside '),
          { type: 'mention', entityType: 'character', entityId: FOX_ID, viewId: FOX_VIEW_ID }
        ])
        ctx.voiceSamplesByCharacterId = new Map([
          [RABBIT_ID, { voiceName: name, revisionId: REV_VOICE_RABBIT, durationSeconds: 3 }],
          [FOX_ID, { voiceName: 'Silent Companion', revisionId: REV_VOICE_FOX, durationSeconds: 3 }]
        ])
        ctx.dialogueText = `Narrator: The harvest continues.\n${name}: Precise picking preserves the leaf and its flavor.`
        const { request, voiceReferences } = buildGenerationRequest(ctx)
        expect(voiceReferences.selected.map((voice) => voice.characterName)).toEqual([name])
        expect(uploadedRevisions(request.uploads)).toContain(REV_VOICE_RABBIT)
        expect(uploadedRevisions(request.uploads)).not.toContain(REV_VOICE_FOX)
        expect(voiceReferences.dropped).toEqual([
          expect.objectContaining({
            candidate: expect.objectContaining({ characterName: 'Silent Companion' }),
            reason: 'they have no dialogue line in this clip'
          })
        ])
      }
    )
    it('sends only the character who has the line', () => {
      const ctx = buildContext()
      ctx.family = { id: FAMILY_ID, key: 'minimax-h3' } as FamilyWithEndpoints
      ctx.controls = [
        { control: 'prompt', path: 'prompt', schemaType: 'string' },
        { control: 'referenceImages', path: 'image_urls', schemaType: 'array', maxItems: 9 },
        {
          control: 'referenceAudio',
          path: 'reference_audio_urls',
          schemaType: 'array',
          maxItems: 3
        }
      ]
      ctx.endpoint = {
        endpointId: 'minimax/h3/reference-to-video',
        capability: 'reference-to-video'
      }
      ctx.voiceSamplesByCharacterId = new Map([
        [RABBIT_ID, { voiceName: 'Rabbit', revisionId: REV_VOICE_RABBIT, durationSeconds: 3 }],
        [FOX_ID, { voiceName: 'Fox', revisionId: REV_VOICE_FOX, durationSeconds: 3 }]
      ])
      // Default scope, so both Rabbit and Fox are mentioned — but only Fox talks.
      ctx.dialogueText = 'FOX: Then run.'
      const { request, voiceReferences } = buildGenerationRequest(ctx)
      const revisions = uploadedRevisions(request.uploads)
      expect(revisions).toContain(REV_VOICE_FOX)
      expect(revisions).not.toContain(REV_VOICE_RABBIT)
      expect(voiceReferences.dropped.map((d) => d.reason)).toContain(
        'they have no dialogue line in this clip'
      )
    })

    it('sends every mentioned character when a genuine speaker cannot be identified', () => {
      // Speaker labels that match nobody must not strip every voice — guessing
      // wrong here would silently remove a voice the user wanted.
      const ctx = h3Context()
      ctx.dialogueText = 'STRANGER: Somewhere else entirely.'
      expect(buildGenerationRequest(ctx).voiceReferences.selected).toHaveLength(1)
    })

    it.each(['NARRATOR', "NARRATOR (CONT'D)", 'V.O.', 'Narrator', 'v.o.'])(
      'drops every voice for reserved %s-only speech and reports the remedy',
      (label) => {
        const ctx = h3Context()
        ctx.dialogueText = `${label}: Somewhere else entirely.`
        const { request, voiceReferences } = buildGenerationRequest(ctx)
        expect(voiceReferences.selected).toHaveLength(0)
        expect(uploadedRevisions(request.uploads)).not.toContain(REV_VOICE_RABBIT)
        expect(voiceReferences.dropped.map((drop) => drop.reason)).toEqual([
          "NARRATOR/V.O. lines are not on-camera speech — move them to the clip's Inner voice field"
        ])
      }
    )

    it('ignores narrator lines while attaching the real speaker in a mixed clip', () => {
      const ctx = h3Context()
      ctx.voiceSamplesByCharacterId = new Map([
        [RABBIT_ID, { voiceName: 'Rabbit', revisionId: REV_VOICE_RABBIT, durationSeconds: 3 }],
        [FOX_ID, { voiceName: 'Fox', revisionId: REV_VOICE_FOX, durationSeconds: 3 }]
      ])
      ctx.referenceScope = 'all'
      ctx.dialogueText = 'NARRATOR: Somewhere else entirely.\nRABBIT: We should go.'
      const { voiceReferences } = buildGenerationRequest(ctx)
      expect(voiceReferences.selected.map((voice) => voice.characterName)).toEqual(['Rabbit'])
      expect(voiceReferences.dropped.map((drop) => drop.candidate.characterName)).toEqual(['Fox'])
    })

    it('matches a speaker label with a parenthetical', () => {
      // Fox is present too, so this can only pass by RECOGNISING "RABBIT (O.S.)"
      // as Rabbit — an unparsed label would fall through to "send everyone" and
      // attach Fox as well.
      const ctx = h3Context()
      ctx.voiceSamplesByCharacterId = new Map([
        [RABBIT_ID, { voiceName: 'Rabbit', revisionId: REV_VOICE_RABBIT, durationSeconds: 3 }],
        [FOX_ID, { voiceName: 'Fox', revisionId: REV_VOICE_FOX, durationSeconds: 3 }]
      ])
      ctx.referenceScope = 'all'
      ctx.dialogueText = 'RABBIT (O.S.): We should go.'
      const { voiceReferences } = buildGenerationRequest(ctx)
      expect(voiceReferences.selected.map((v) => v.characterName)).toEqual(['Rabbit'])
    })
  })
})

describe('buildGenerationRequest custom-LoRA families', () => {
  const loraContext = (): BuildContext => {
    const ctx = buildContext('clip')
    ctx.family = {
      id: FAMILY_ID,
      key: 'custom-lora-noir',
      loraConfig: {
        path: 'https://example.com/weights/noir_step_05000.safetensors',
        scale: 1,
        triggerPhrase: 'noir style.',
        endpoints: { 'reference-to-video': 'minimax/h3/reference-to-video/lora' },
        labelKey: 'minimax-h3'
      }
    } as FamilyWithEndpoints
    ctx.endpoint = {
      endpointId: 'minimax/h3/reference-to-video/lora',
      capability: 'reference-to-video'
    }
    return ctx
  }

  it('replaces the project style layer with the trained trigger phrase', () => {
    const { request } = buildGenerationRequest(loraContext())
    expect(request.provenance.effectivePrompt).toContain('noir style.')
    // The prose style would double-apply the trained look.
    expect(request.provenance.effectivePrompt).not.toContain('Painterly neo-noir style')
    // Clip content is untouched.
    expect(request.provenance.effectivePrompt).toContain('walks into the lamp room')
  })

  it('keeps the real project style for families without a trained trigger', () => {
    const { request } = buildGenerationRequest(buildContext('clip'))
    expect(request.provenance.effectivePrompt).toContain('Painterly neo-noir style')
    expect(request.provenance.effectivePrompt).not.toContain('noir style.')
  })

  it('carries the LoRA weights via extraInputs, without clobbering mapped controls', () => {
    const { request } = buildGenerationRequest(loraContext())
    const loras = request.providerInput['loras'] as Array<{ path: string; scale: number }>
    expect(loras).toHaveLength(1)
    expect(loras[0]!.path).toMatch(/step_05000\.safetensors$/)
    expect(loras[0]!.scale).toBe(1.0)
    // Extras are applied first — the mapped prompt control still lands.
    expect(request.providerInput['prompt']).toContain('noir style.')
  })

  it('uses the BASE model prompt conventions via labelKey (Image N, not #ImageN)', () => {
    const ctx = loraContext()
    const { request } = buildGenerationRequest(ctx)
    // minimax-h3 uses ordinal labels; the custom family key alone would fall
    // back to the #ImageN default and silently regress h3 prompts.
    expect(request.provenance.effectivePrompt).not.toContain('#Image')
  })
})
