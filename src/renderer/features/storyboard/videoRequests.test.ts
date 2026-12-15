import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClipSlot, ProjectSnapshot } from '@shared/domain/hierarchy'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { StoryboardEntityTag } from '@shared/domain/storyboard'
import { buildVideoRequestsForSlots, findPromptDrift } from './videoRequests'

const { ipc } = vi.hoisted(() => ({
  ipc: {
    listCharacterVoiceSamples: vi.fn(),
    resolveGenerationEndpoint: vi.fn(),
    getEndpointControls: vi.fn()
  }
}))

vi.mock('../../lib/ipc', () => ({ ipc }))

const ACT_1 = '00000000-0000-4000-8000-000000000001'
const SCENE_1 = '00000000-0000-4000-8000-000000000011'
const SLOT_1 = '00000000-0000-4000-8000-000000000021'
const SLOT_2 = '00000000-0000-4000-8000-000000000022'
const H3 = '00000000-0000-4000-8000-000000000031'
const CHARACTER = '00000000-0000-4000-8000-000000000032'
const CHARACTER_VIEW = '00000000-0000-4000-8000-000000000033'
const CHARACTER_REVISION = '00000000-0000-4000-8000-000000000034'
const LOCATION = '00000000-0000-4000-8000-000000000035'
const LOCATION_VIEW = '00000000-0000-4000-8000-000000000036'
const LOCATION_REVISION = '00000000-0000-4000-8000-000000000037'
const FIRST_REVISION = '00000000-0000-4000-8000-000000000061'
const LAST_REVISION = '00000000-0000-4000-8000-000000000062'
const VOICE_REVISION = '00000000-0000-4000-8000-000000000063'

// The last line of defence before submitting a generation: the prompt that
// reaches fal is slot.promptDocument, several async hops downstream of the
// keystroke. A user who deleted a prompt, typed a new one and hit generate had
// the OLD one sent — so a clip we just committed must agree with its slot.
describe('findPromptDrift', () => {
  const CLIP_1 = '00000000-0000-4000-8000-000000000041'
  const CLIP_2 = '00000000-0000-4000-8000-000000000042'
  const ROB = '00000000-0000-4000-8000-000000000051'

  const doc = (text: string): MentionDocument => ({
    version: 1,
    nodes: [{ type: 'text', text }]
  })

  const clip = (
    id: string,
    slotId: string,
    text: string,
    entityTags: StoryboardEntityTag[] = []
  ) => ({
    id,
    title: `Clip ${id.slice(-1)}`,
    appliedSlotId: slotId,
    videoPromptDocument: doc(text),
    entityTags
  })

  const draftOf = (...clips: ReturnType<typeof clip>[]) => ({
    acts: [{ scenes: [{ clips }] }]
  })

  it('reports nothing when the slot matches the clip', () => {
    const drift = findPromptDrift({
      draft: draftOf(clip(CLIP_1, SLOT_1, 'slow push in')),
      slotById: new Map([[SLOT_1, { promptDocument: doc('slow push in') }]]),
      ownerIds: [CLIP_1]
    })
    expect(drift).toEqual([])
  })

  it('accounts for entity tags appended as mentions, exactly as apply does', () => {
    // The slot document is the clip prompt PLUS a mention per untagged entity.
    // A naive text comparison would report drift on every tagged clip.
    const tagged = clip(CLIP_1, SLOT_1, 'he waits', [
      { name: 'Rob', entityType: 'character' as const, entityId: ROB }
    ])
    const drift = findPromptDrift({
      draft: draftOf(tagged),
      slotById: new Map([
        [
          SLOT_1,
          {
            promptDocument: {
              version: 1 as const,
              nodes: [
                { type: 'text' as const, text: 'he waits' },
                { type: 'text' as const, text: ' ' },
                { type: 'mention' as const, entityType: 'character' as const, entityId: ROB }
              ]
            }
          }
        ]
      ]),
      ownerIds: [CLIP_1]
    })
    expect(drift).toEqual([])
  })

  it('reports the clip when the slot still holds the old prompt', () => {
    const drift = findPromptDrift({
      draft: draftOf(clip(CLIP_1, SLOT_1, 'zoom into the pulse')),
      slotById: new Map([[SLOT_1, { promptDocument: doc('an alleyway at night') }]]),
      ownerIds: [CLIP_1]
    })
    expect(drift).toEqual([{ slotId: SLOT_1, clipTitle: 'Clip 1' }])
  })

  it('ignores clips outside ownerIds', () => {
    // Load-bearing scope: the Gen Space inspector edits a slot's prompt document
    // and never touches the draft clip, so permanent legitimate divergence
    // exists. Unscoped, this guard would block generating those clips forever.
    const drift = findPromptDrift({
      draft: draftOf(
        clip(CLIP_1, SLOT_1, 'edited here'),
        clip(CLIP_2, SLOT_2, 'diverged in Gen Space')
      ),
      slotById: new Map([
        [SLOT_1, { promptDocument: doc('edited here') }],
        [SLOT_2, { promptDocument: doc('something else entirely') }]
      ]),
      ownerIds: [CLIP_1]
    })
    expect(drift).toEqual([])
  })

  it('does nothing when the flush committed nothing', () => {
    const drift = findPromptDrift({
      draft: draftOf(clip(CLIP_1, SLOT_1, 'new')),
      slotById: new Map([[SLOT_1, { promptDocument: doc('old') }]]),
      ownerIds: []
    })
    expect(drift).toEqual([])
  })

  it('skips a clip whose apply was undone (no live slot)', () => {
    const drift = findPromptDrift({
      draft: draftOf(clip(CLIP_1, SLOT_1, 'new')),
      slotById: new Map(),
      ownerIds: [CLIP_1]
    })
    expect(drift).toEqual([])
  })
})

describe('buildVideoRequestsForSlots transition inputs', () => {
  const now = '2026-01-01T00:00:00.000Z'
  const promptDocument: MentionDocument = {
    version: 1,
    nodes: [{ type: 'text', text: 'Bridge these shots.' }]
  }
  const transitionSlot: ClipSlot = {
    id: SLOT_1,
    sceneId: SCENE_1,
    name: 'Transition',
    orderKey: 'a0',
    promptText: 'Bridge these shots.',
    promptDocument,
    defaultSettings: { videoModelFamilyId: H3, durationSeconds: 5 },
    activeAssetRevisionId: null,
    activeVideoTakeId: null,    confirmedVideoTakeId: null,
    audioPreference: 'model-audio',
    replacementAudioAssetId: null,
    createdAt: now,
    updatedAt: now
  }
  const transitionSnapshot: ProjectSnapshot = {
    project: {
      id: '00000000-0000-4000-8000-000000000099',
      name: 'Transitions',
      promptText: '',
      promptDocument: { version: 1, nodes: [] },
      defaultSettings: {}
    },
    acts: [
      {
        id: ACT_1,
        projectId: '00000000-0000-4000-8000-000000000099',
        name: 'Act',
        orderKey: 'a0',
        promptText: '',
        promptDocument: { version: 1, nodes: [] },
        defaultSettings: {},
        createdAt: now,
        updatedAt: now
      }
    ],
    scenes: [
      {
        id: SCENE_1,
        actId: ACT_1,
        name: 'Scene',
        orderKey: 'a0',
        promptText: '',
        promptDocument: { version: 1, nodes: [] },
        defaultSettings: {},
        createdAt: now,
        updatedAt: now
      }
    ],
    clipSlots: [transitionSlot],
    referenceBindings: [
      {
        id: '00000000-0000-4000-8000-000000000071',
        ownerType: 'clip',
        ownerId: SLOT_1,
        role: 'first-frame',
        assetRevisionId: FIRST_REVISION,
        orderKey: 'a0'
      },
      {
        id: '00000000-0000-4000-8000-000000000072',
        ownerType: 'clip',
        ownerId: SLOT_1,
        role: 'last-frame',
        assetRevisionId: LAST_REVISION,
        orderKey: 'a1'
      }
    ],
    assemblyBindings: [],
    audioPlacements: [],
    dialogueScripts: []
  }
  const families = [
    {
      id: H3,
      key: 'minimax-h3',
      displayName: 'MiniMax H3',
      mediaType: 'video',
      enabled: true,
      favorite: false,
      defaultConcurrency: null,
      promptGuide: null,
      promptGuideCustom: false,      loraConfig: null,
      endpoints: []
    }
  ] satisfies FamilyWithEndpoints[]

  beforeEach(() => {
    vi.clearAllMocks()
    ipc.listCharacterVoiceSamples.mockResolvedValue({ samples: [] })
    ipc.resolveGenerationEndpoint.mockResolvedValue({
      endpointId: 'minimax/h3/image-to-video',
      capability: 'image-to-video'
    })
    ipc.getEndpointControls.mockResolvedValue({
      controls: [
        { control: 'prompt', path: 'prompt', schemaType: 'string', required: true },
        {
          control: 'firstFrameImage',
          path: 'first_frame_image',
          schemaType: 'string',
          required: true
        },
        {
          control: 'lastFrameImage',
          path: 'last_frame_image',
          schemaType: 'string',
          required: true
        }
      ]
    })
  })

  it('resolves a mention-free first+last frame slot with no reference images', async () => {
    const outcome = await buildVideoRequestsForSlots({
      snapshot: transitionSnapshot,
      entities: [],
      families,
      slots: [transitionSlot]
    })
    expect(ipc.resolveGenerationEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: {
          hasFirstFrame: true,
          hasLastFrame: true,
          referenceImageCount: 0,
          hasReferenceVideo: false,
          hasSourceAudio: false
        }
      })
    )
    expect(outcome.requests).toHaveLength(1)
  })

  it('skips loudly when the resolved endpoint cannot take the last frame', async () => {
    ipc.getEndpointControls.mockResolvedValue({
      controls: [
        { control: 'prompt', path: 'prompt', schemaType: 'string', required: true },
        {
          control: 'firstFrameImage',
          path: 'image_url',
          schemaType: 'string',
          required: true
        }
      ]
    })
    const outcome = await buildVideoRequestsForSlots({
      snapshot: transitionSnapshot,
      entities: [],
      families,
      slots: [transitionSlot]
    })
    expect(outcome.requests).toEqual([])
    expect(outcome.skipped[0]?.reason).toContain(
      'cannot take one — nothing was generated'
    )
  })

  it('merges per-slot operation metadata into normalized settings', async () => {
    const outcome = await buildVideoRequestsForSlots({
      snapshot: transitionSnapshot,
      entities: [],
      families,
      slots: [transitionSlot],
      extraProvenanceBySlotId: new Map([
        [SLOT_1, { operation: 'transition', cameraMove: 'push-in', fromSlotId: SLOT_2 }]
      ])
    })
    expect(outcome.requests[0]?.provenance.normalizedSettings).toMatchObject({
      mediaKind: 'video',
      operation: 'transition',
      cameraMove: 'push-in',
      fromSlotId: SLOT_2
    })
  })

  it('threads complete performances and reports their attachment and raised duration', async () => {
    ipc.getEndpointControls.mockResolvedValue({
      controls: [
        { control: 'prompt', path: 'prompt', schemaType: 'string', required: true },
        { control: 'referenceAudio', path: 'reference_audio_urls', schemaType: 'array' },
        { control: 'durationSeconds', path: 'duration', schemaType: 'number' }
      ]
    })
    const performance = {
      revisionId: VOICE_REVISION,
      durationSeconds: 8,
      leadingSeconds: 0.25,
      trailingSeconds: 1.75,
      intervals: [{ speaker: 'Mara', text: 'Stay here.', startSeconds: 0.25, endSeconds: 6.25 }]
    }
    const outcome = await buildVideoRequestsForSlots({
      snapshot: { ...transitionSnapshot, referenceBindings: [] },
      entities: [],
      families,
      slots: [transitionSlot],
      performanceBySlotId: new Map([[SLOT_1, performance]])
    })
    expect(outcome.skipped).toEqual([])
    expect(outcome.requests).toHaveLength(1)
    expect(outcome.requests[0]?.uploads).toEqual([
      { payloadPath: 'reference_audio_urls[]', revisionId: VOICE_REVISION }
    ])
    expect(outcome.requests[0]?.provenance.effectivePrompt).toContain('fully_copy')
    expect(outcome.requests[0]?.provenance.effectivePrompt).toContain('From 0.250 to 6.250')
    expect(outcome.requests[0]?.provenance.normalizedSettings.dialoguePerformance).toEqual({
      revisionId: VOICE_REVISION,
      durationSeconds: 8
    })
    expect(outcome.performanceAttachedCount).toBe(1)
    expect(outcome.performanceNotices).toEqual([
      'Transition: duration raised from 5s to 8s for the complete dialogue performance'
    ])
  })

  it('reports when a prepared performance cannot ride the resolved endpoint', async () => {
    const outcome = await buildVideoRequestsForSlots({
      snapshot: transitionSnapshot,
      entities: [],
      families,
      slots: [transitionSlot],
      performanceBySlotId: new Map([
        [
          SLOT_1,
          {
            revisionId: VOICE_REVISION,
            durationSeconds: 5,
            leadingSeconds: 0.25,
            trailingSeconds: 3.75,
            intervals: [{ speaker: 'Mara', text: 'Go.', startSeconds: 0.25, endSeconds: 1.25 }]
          }
        ]
      ])
    })
    expect(outcome.requests).toHaveLength(1)
    expect(outcome.performanceAttachedCount).toBe(0)
    expect(outcome.performanceNotices).toHaveLength(1)
    expect(outcome.performanceNotices[0]).toContain('Transition:')
    expect(outcome.performanceNotices[0]).toContain('no reference audio')
    expect(outcome.requests[0]?.uploads.map(({ revisionId }) => revisionId)).not.toContain(
      VOICE_REVISION
    )
  })

  it('keeps a monologue-only clip out of dialogueText and voice samples', async () => {
    const monologueOnlyClip = {
      appliedSlotId: SLOT_1,
      dialogue: null,
      monologue: 'MARA: I remember every flooded street.'
    }
    const slot: ClipSlot = {
      ...transitionSlot,
      promptText: 'Mara watches rain gather on the window.',
      promptDocument: {
        version: 1,
        nodes: [
          {
            type: 'mention',
            entityType: 'character',
            entityId: CHARACTER,
            viewId: CHARACTER_VIEW
          },
          { type: 'text', text: ' watches rain gather on the window.' }
        ]
      }
    }
    const snapshot = { ...transitionSnapshot, clipSlots: [slot], referenceBindings: [] }
    const entities = [
      {
        entity: {
          id: CHARACTER,
          type: 'character',
          name: 'Mara',
          description: 'A courier.',
          defaultViewId: CHARACTER_VIEW
        },
        views: [
          {
            id: CHARACTER_VIEW,
            label: 'Main',
            activeRevisionId: CHARACTER_REVISION,
            metadata: {}
          }
        ]
      }
    ] as unknown as Parameters<typeof buildVideoRequestsForSlots>[0]['entities']
    ipc.listCharacterVoiceSamples.mockResolvedValue({
      samples: [
        {
          characterId: CHARACTER,
          voiceName: 'Mara',
          revisionId: VOICE_REVISION,
          durationSeconds: 3
        }
      ]
    })
    ipc.resolveGenerationEndpoint.mockResolvedValue({
      endpointId: 'minimax/h3/reference-to-video',
      capability: 'reference-to-video'
    })
    ipc.getEndpointControls.mockResolvedValue({
      controls: [
        { control: 'prompt', path: 'prompt', schemaType: 'string', required: true },
        { control: 'referenceImages', path: 'image_urls', schemaType: 'array' },
        { control: 'referenceAudio', path: 'reference_audio_urls', schemaType: 'array' }
      ]
    })

    const outcome = await buildVideoRequestsForSlots({
      snapshot,
      entities,
      families,
      slots: [slot],
      dialogueBySlotId: new Map([[SLOT_1, monologueOnlyClip.dialogue]])
    })

    expect(outcome.requests).toHaveLength(1)
    expect(outcome.requests[0]?.uploads.map(({ revisionId }) => revisionId)).not.toContain(
      VOICE_REVISION
    )
    expect(outcome.requests[0]?.provenance.effectivePrompt).not.toContain(
      monologueOnlyClip.monologue
    )
    expect(outcome.voicesDropped[0]?.reason).toContain('nothing is spoken')
  })

  it('keeps a first frame dedicated on an i2v-only family and reports unsupported mentions', async () => {
    const fieldSlot: ClipSlot = {
      ...transitionSlot,
      name: 'H3 Max clip',
      promptText: 'Mara crosses the atrium.',
      promptDocument: {
        version: 1,
        nodes: [
          {
            type: 'mention',
            entityType: 'character',
            entityId: CHARACTER,
            viewId: CHARACTER_VIEW
          },
          { type: 'text', text: ' crosses ' },
          {
            type: 'mention',
            entityType: 'location',
            entityId: LOCATION,
            viewId: LOCATION_VIEW
          }
        ]
      }
    }
    const fieldSnapshot: ProjectSnapshot = {
      ...transitionSnapshot,
      clipSlots: [fieldSlot],
      referenceBindings: [transitionSnapshot.referenceBindings[0]!]
    }
    const fieldEntities = [
      {
        entity: {
          id: CHARACTER,
          type: 'character',
          name: 'Mara',
          description: 'A courier in a red coat.',
          defaultViewId: CHARACTER_VIEW
        },
        views: [
          {
            id: CHARACTER_VIEW,
            label: 'Main',
            activeRevisionId: CHARACTER_REVISION,
            metadata: {}
          }
        ]
      },
      {
        entity: {
          id: LOCATION,
          type: 'location',
          name: 'Atrium',
          description: 'A glass atrium.',
          defaultViewId: LOCATION_VIEW
        },
        views: [
          {
            id: LOCATION_VIEW,
            label: 'Main',
            activeRevisionId: LOCATION_REVISION,
            metadata: {}
          }
        ]
      }
    ] as unknown as Parameters<typeof buildVideoRequestsForSlots>[0]['entities']
    const fieldFamilies = [
      {
        ...families[0]!,
        key: 'minimax-h3-max',
        displayName: 'MiniMax H3 Max',
        endpoints: [
          {
            endpointId: 'minimax/h3-max/image-to-video',
            familyId: H3,
            capability: 'image-to-video',
            status: 'active',
            schemaFingerprint: 'fixture',
            fetchedAt: now,
            hasSchema: true,
            hasMapping: true,
            unmappedRequired: []
          }
        ]
      }
    ] satisfies FamilyWithEndpoints[]
    ipc.resolveGenerationEndpoint.mockResolvedValue({
      endpointId: 'minimax/h3-max/image-to-video',
      capability: 'image-to-video'
    })
    ipc.getEndpointControls.mockResolvedValue({
      controls: [
        { control: 'prompt', path: 'prompt', schemaType: 'string', required: true },
        {
          control: 'firstFrameImage',
          path: 'image_url',
          schemaType: 'string',
          required: false
        }
      ]
    })

    const outcome = await buildVideoRequestsForSlots({
      snapshot: fieldSnapshot,
      entities: fieldEntities,
      families: fieldFamilies,
      slots: [fieldSlot]
    })

    expect(ipc.resolveGenerationEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({
        inputs: expect.objectContaining({
          hasFirstFrame: true,
          referenceImageCount: 1
        })
      })
    )
    expect(outcome.skipped).toEqual([])
    expect(outcome.omittedReferences).toBe(1)
    expect(outcome.supersededLocations).toEqual(['Atrium'])
    expect(outcome.requests).toHaveLength(1)
    expect(outcome.requests[0]).toMatchObject({
      endpointId: 'minimax/h3-max/image-to-video',
      capability: 'image-to-video',
      uploads: [{ payloadPath: 'image_url', revisionId: FIRST_REVISION }]
    })
    expect(outcome.requests[0]?.provenance.effectivePrompt).not.toMatch(
      /(?:#Image|Image )\d+/
    )
  })
})
