import { describe, expect, it } from 'vitest'
import { AppError } from '../ipc/envelope'
import {
  contentPackageManifestSchema,
  CONTENT_PACKAGE_FORMAT,
  CONTENT_PACKAGE_VERSION,
  type ContentPackageManifest
} from './manifest'
import { planContentImport, type TargetIndex } from './import-plan'

// Deterministic uuids: fixture (source) ids count up in one namespace, the
// planner's fresh ids in another — so "no source id survives" is a plain
// string scan.

function sourceId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function freshUuidFactory(): () => string {
  let n = 0
  return () => `11111111-0000-4000-8000-${String(++n).padStart(12, '0')}`
}

const ids = {
  project: sourceId(1),
  videoAsset: sourceId(2),
  videoRevision: sourceId(3),
  imageAsset: sourceId(4),
  imageRevision: sourceId(5),
  entity: sourceId(6),
  view: sourceId(7),
  scene: sourceId(8),
  slot: sourceId(9),
  take: sourceId(10),
  voice: sourceId(11),
  voiceRevision: sourceId(12),
  audioAsset: sourceId(13),
  audioRevision: sourceId(14),
  script: sourceId(15),
  line: sourceId(16)
}

function emptyTarget(): TargetIndex {
  return {
    projectId: sourceId(99),
    revisionsByChecksum: new Map(),
    entitiesByKey: new Map(),
    voicesByKey: new Map(),
    draft: null,
    lastActOrderKey: null,
    lastStoryboardActOrderKey: null
  }
}

const mention = {
  type: 'mention' as const,
  entityType: 'character' as const,
  entityId: ids.entity,
  viewId: ids.view
}

function actManifest(): ContentPackageManifest {
  return contentPackageManifestSchema.parse({
    format: CONTENT_PACKAGE_FORMAT,
    formatVersion: CONTENT_PACKAGE_VERSION,
    kind: 'act',
    appVersion: '0.1.0-test',
    createdAt: '2026-08-21T00:00:00.000Z',
    source: { projectId: ids.project, projectName: 'Source Story' },
    assets: [
      {
        id: ids.videoAsset,
        kind: 'video',
        displayName: 'Opening take',
        origin: 'generated',
        activeRevisionId: ids.videoRevision,
        revisions: [
          {
            id: ids.videoRevision,
            version: 2,
            fileKey: `${ids.videoRevision}.mp4`,
            mimeType: 'video/mp4',
            checksum: 'a'.repeat(64),
            byteSize: 1000,
            width: 1920,
            height: 1080,
            durationSeconds: 4,
            fps: 24,
            hasAudio: true,
            thumbnailKey: `${ids.videoRevision}.png`,
            provenance: { endpointId: 'fal-ai/example' }
          }
        ]
      },
      {
        id: ids.imageAsset,
        kind: 'image',
        displayName: 'Rob — Front',
        origin: 'generated',
        activeRevisionId: ids.imageRevision,
        revisions: [
          {
            id: ids.imageRevision,
            version: 1,
            fileKey: `${ids.imageRevision}.png`,
            mimeType: 'image/png',
            checksum: 'b'.repeat(64),
            byteSize: 500,
            width: 512,
            height: 512,
            durationSeconds: null,
            fps: null,
            hasAudio: null,
            thumbnailKey: null,
            provenance: null
          }
        ]
      }
    ],
    entities: [
      {
        id: ids.entity,
        type: 'character',
        name: 'Rob',
        description: 'A rabbit.',
        color: '#ef4444',
        defaultViewId: ids.view,
        views: [
          {
            id: ids.view,
            label: 'Front',
            metadata: { angle: 'front' },
            orderKey: 'a0',
            activeRevisionId: ids.imageRevision
          }
        ]
      }
    ],
    voices: [],
    dialogueScripts: [],
    act: {
      storyboard: {
        title: 'Act Zero',
        summary: 'The beginning.',
        scenes: [
          {
            title: 'Scene One',
            description: 'It starts.',
            orderKey: 'a0',
            appliedSceneId: ids.scene,
            clips: [
              {
                orderKey: 'a0',
                title: 'Opening',
                videoPrompt: '@Rob hops in',
                imagePrompt: 'A rabbit',
                videoPromptDocument: { version: 1, nodes: [mention] },
                imagePromptDocument: { version: 1, nodes: [{ type: 'text', text: 'A rabbit' }] },
                imageRole: 'first-frame',
                dialogue: 'ROB: Hello.',
                durationSeconds: 4,
                entityTags: [{ name: 'Rob', entityType: 'character', entityId: ids.entity }],
                edited: false,
                imageAssetRevisionId: ids.imageRevision,
                appliedSlotId: ids.slot
              }
            ]
          }
        ]
      },
      applied: {
        act: {
          name: 'Act Zero',
          promptDocument: { version: 1, nodes: [{ type: 'text', text: 'Noir tone' }] },
          defaultSettings: { durationSeconds: 5 }
        },
        scenes: [
          {
            id: ids.scene,
            name: 'Scene One',
            orderKey: 'a0',
            promptDocument: { version: 1, nodes: [] },
            defaultSettings: {},
            slots: [
              {
                id: ids.slot,
                name: 'Opening',
                orderKey: 'a0',
                promptDocument: { version: 1, nodes: [mention, { type: 'text', text: ' hops' }] },
                defaultSettings: {},
                audioPreference: 'model-audio',
                replacementAudioAssetId: null,
                activeAssetRevisionId: ids.imageRevision,
                activeVideoTakeId: ids.take,
                takes: [
                  {
                    id: ids.take,
                    assetRevisionId: ids.videoRevision,
                    orderKey: 'a0',
                    createdAt: '2026-08-20T00:00:00.000Z'
                  }
                ]
              }
            ]
          }
        ]
      },
      referenceBindings: [
        {
          ownerType: 'clip',
          ownerId: ids.slot,
          role: 'character',
          assetRevisionId: ids.imageRevision,
          sourceEntityType: 'character',
          sourceEntityId: ids.entity,
          sourceViewId: ids.view,
          orderKey: 'a0'
        }
      ]
    },
    notes: []
  })
}

function libraryManifest(): ContentPackageManifest {
  return contentPackageManifestSchema.parse({
    format: CONTENT_PACKAGE_FORMAT,
    formatVersion: CONTENT_PACKAGE_VERSION,
    kind: 'library',
    appVersion: '0.1.0-test',
    createdAt: '2026-08-21T00:00:00.000Z',
    source: { projectId: ids.project, projectName: 'Source Story' },
    assets: [
      {
        id: ids.audioAsset,
        kind: 'audio',
        displayName: 'Rob sample',
        origin: 'imported',
        activeRevisionId: ids.audioRevision,
        revisions: [
          {
            id: ids.audioRevision,
            version: 1,
            fileKey: `${ids.audioRevision}.wav`,
            mimeType: 'audio/wav',
            checksum: 'c'.repeat(64),
            byteSize: 800,
            width: null,
            height: null,
            durationSeconds: 13,
            fps: null,
            hasAudio: true,
            thumbnailKey: null,
            provenance: null
          }
        ]
      }
    ],
    entities: [
      {
        id: ids.entity,
        type: 'character',
        name: 'Rob',
        description: 'A rabbit.',
        color: null,
        defaultViewId: null,
        views: [
          { id: ids.view, label: 'Front', metadata: {}, orderKey: 'a0', activeRevisionId: null }
        ]
      }
    ],
    voices: [
      {
        id: ids.voice,
        name: 'Rob voice',
        description: '',
        activeRevisionId: ids.voiceRevision,
        revisions: [
          {
            id: ids.voiceRevision,
            version: 1,
            source: 'imported',
            sourceAudioRevisionIds: [ids.audioRevision],
            modelFamilyId: null,
            providerVoiceId: null,
            designPrompt: null
          }
        ],
        assignedCharacterIds: [ids.entity]
      }
    ],
    dialogueScripts: [
      {
        id: ids.script,
        name: 'Script',
        lines: [
          {
            id: ids.line,
            orderKey: 'a0',
            characterId: ids.entity,
            voiceRevisionId: ids.voiceRevision,
            text: 'Hello.',
            direction: null
          }
        ]
      }
    ],
    act: null,
    notes: []
  })
}

describe('content package manifest', () => {
  it('round-trips through its schema', () => {
    const manifest = actManifest()
    expect(contentPackageManifestSchema.parse(JSON.parse(JSON.stringify(manifest)))).toEqual(
      manifest
    )
  })
})

describe('planContentImport', () => {
  it('rejects a singleton-role binding on a scene with a loud, identifying message', () => {
    const manifest = actManifest()
    manifest.act!.referenceBindings = [
      {
        ...manifest.act!.referenceBindings[0]!,
        ownerType: 'scene',
        ownerId: ids.scene,
        role: 'first-frame'
      }
    ]

    expect(() =>
      planContentImport(manifest, emptyTarget(), {
        uuid: freshUuidFactory(),
        now: () => '2026-08-21T01:00:00.000Z'
      })
    ).toThrow(new RegExp(`reference binding 1 for scene.*${ids.scene}.*first-frame`))
  })

  it('imports valid scene-level reference roles', () => {
    const manifest = actManifest()
    manifest.act!.referenceBindings = [
      {
        ...manifest.act!.referenceBindings[0]!,
        ownerType: 'scene',
        ownerId: ids.scene,
        role: 'style'
      }
    ]
    const validated = contentPackageManifestSchema.parse(manifest)
    const plan = planContentImport(validated, emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })

    expect(plan.hierarchy?.referenceBindings).toEqual([
      expect.objectContaining({ ownerType: 'scene', role: 'style' })
    ])
  })

  it('never lets a source id survive into the plan (fresh target)', () => {
    const manifest = actManifest()
    const plan = planContentImport(manifest, emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    // Two sanctioned appearances of source ids exist OUTSIDE inserted rows:
    // fileCopies.sourceKey (zip entries are NAMED by source revision ids) and
    // the importedFrom provenance stamp (a historical record). Everything the
    // executor writes into the target database must be free of them.
    const insertedRows = JSON.stringify({
      ...plan,
      fileCopies: [],
      revisions: plan.revisions.map((r) => ({ ...r, provenance: null }))
    })
    for (const [name, id] of Object.entries(ids)) {
      expect(insertedRows.includes(id), `source id "${name}" leaked into the plan`).toBe(false)
    }
    const provenance = JSON.parse(plan.revisions[0]?.provenance ?? '{}') as {
      importedFrom?: { projectId?: string }
    }
    expect(provenance.importedFrom?.projectId).toBe(ids.project)
  })

  it('keeps the plan internally consistent (every reference resolves)', () => {
    const plan = planContentImport(actManifest(), emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    const revisionIds = new Set(plan.revisions.map((r) => r.id))
    const assetIds = new Set(plan.assets.map((a) => a.id))
    const takeIds = new Set(plan.hierarchy?.takes.map((t) => t.id))
    const slotIds = new Set(plan.hierarchy?.slots.map((s) => s.id))

    for (const revision of plan.revisions) expect(assetIds.has(revision.assetId)).toBe(true)
    for (const view of plan.views) expect(view.activeRevisionId === null || revisionIds.has(view.activeRevisionId)).toBe(true)
    const hierarchy = plan.hierarchy
    expect(hierarchy).not.toBeNull()
    for (const take of hierarchy?.takes ?? []) {
      expect(revisionIds.has(take.assetRevisionId)).toBe(true)
      expect(slotIds.has(take.clipSlotId)).toBe(true)
    }
    for (const active of hierarchy?.slotActives ?? []) {
      expect(active.activeVideoTakeId === null || takeIds.has(active.activeVideoTakeId)).toBe(true)
      expect(
        active.activeAssetRevisionId === null || revisionIds.has(active.activeAssetRevisionId)
      ).toBe(true)
    }
    for (const binding of hierarchy?.referenceBindings ?? []) {
      expect(revisionIds.has(binding.assetRevisionId)).toBe(true)
    }
    // Storyboard rows point INTO the new hierarchy.
    const storyboard = plan.storyboard
    expect(storyboard?.act.appliedActId).toBe(hierarchy?.act.id)
    expect(storyboard?.scenes[0]?.appliedSceneId).toBe(hierarchy?.scenes[0]?.id)
    expect(storyboard?.clips[0]?.appliedSlotId).toBe(hierarchy?.slots[0]?.id)
    expect(storyboard?.createDraft).not.toBeNull()
    expect(plan.summary.warnings).toEqual([])
  })

  it('remaps mention nodes (entity AND view pin) inside prompt documents', () => {
    const plan = planContentImport(actManifest(), emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    const slotDoc = JSON.parse(plan.hierarchy?.slots[0]?.promptDocument ?? '{}') as {
      nodes: Array<Record<string, unknown>>
    }
    const node = slotDoc.nodes[0] as { entityId: string; viewId: string }
    expect(node.entityId).toBe(plan.entities[0]?.id)
    expect(node.viewId).toBe(plan.views[0]?.id)
  })

  it('converts mentions of missing entities to text and warns', () => {
    const manifest = actManifest()
    manifest.entities = [] // simulate a package hole
    const plan = planContentImport(manifest, emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    const slotDoc = JSON.parse(plan.hierarchy?.slots[0]?.promptDocument ?? '{}') as {
      nodes: Array<Record<string, unknown>>
    }
    expect(slotDoc.nodes[0]).toEqual({ type: 'text', text: '@missing' })
    expect(plan.summary.warnings.some((w) => w.includes('mentioned entity'))).toBe(true)
  })

  it('adopts checksum-matched media and name-matched entities instead of duplicating', () => {
    const manifest = actManifest()
    const target = emptyTarget()
    const existingVideo = { assetId: sourceId(50), revisionId: sourceId(51) }
    const existingImage = { assetId: sourceId(52), revisionId: sourceId(53) }
    target.revisionsByChecksum.set(`${'a'.repeat(64)}:1000`, existingVideo)
    target.revisionsByChecksum.set(`${'b'.repeat(64)}:500`, existingImage)
    target.entitiesByKey.set('character:rob', {
      entityId: sourceId(54),
      viewsByLabel: new Map([['front', sourceId(55)]]),
      lastViewOrderKey: 'a0'
    })
    const plan = planContentImport(manifest, target, {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    expect(plan.assets).toEqual([])
    expect(plan.fileCopies).toEqual([])
    expect(plan.entities).toEqual([])
    expect(plan.views).toEqual([])
    expect(plan.summary.mediaAssetsMatched).toBe(2)
    expect(plan.summary.entitiesMatched).toBe(1)
    // References resolve to the EXISTING rows.
    expect(plan.hierarchy?.takes[0]?.assetRevisionId).toBe(existingVideo.revisionId)
    expect(plan.hierarchy?.referenceBindings[0]?.assetRevisionId).toBe(existingImage.revisionId)
    expect(plan.hierarchy?.referenceBindings[0]?.sourceEntityId).toBe(sourceId(54))
    expect(plan.hierarchy?.referenceBindings[0]?.sourceViewId).toBe(sourceId(55))
  })

  it('nests source provenance so target json_extract lookups cannot false-match', () => {
    const plan = planContentImport(actManifest(), emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    const video = plan.revisions.find((r) => r.mimeType === 'video/mp4')
    const provenance = JSON.parse(video?.provenance ?? '{}') as Record<string, unknown>
    // Portable endpoint identity stays top-level; everything else nests.
    expect(provenance['endpointId']).toBe('fal-ai/example')
    expect(Object.keys(provenance).sort()).toEqual(['endpointId', 'importedFrom'])
    const importedFrom = provenance['importedFrom'] as { sourceProvenance?: Record<string, unknown> }
    expect(importedFrom.sourceProvenance).toEqual({ endpointId: 'fal-ai/example' })
  })

  it('refuses checksum adoption scattered across different target assets', () => {
    const manifest = actManifest()
    // Give the video asset TWO revisions whose matches live in different target assets.
    const second = { ...manifest.assets[0]!.revisions[0]!, id: sourceId(80), version: 3, checksum: 'd'.repeat(64), fileKey: `${sourceId(80)}.mp4`, thumbnailKey: null }
    manifest.assets[0]!.revisions.push(second)
    const target = emptyTarget()
    target.revisionsByChecksum.set(`${'a'.repeat(64)}:1000`, { assetId: sourceId(81), revisionId: sourceId(82) })
    target.revisionsByChecksum.set(`${'d'.repeat(64)}:1000`, { assetId: sourceId(83), revisionId: sourceId(84) })
    const plan = planContentImport(manifest, target, {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    // The scattered asset is created fresh instead of frankensteined; nothing
    // in this fixture adopts (the image has no checksum match either).
    expect(plan.assets.some((a) => a.displayName === 'Opening take')).toBe(true)
    expect(plan.summary.mediaAssetsMatched).toBe(0)
    const fresh = plan.assets.find((a) => a.displayName === 'Opening take')
    expect(plan.revisions.filter((r) => r.assetId === fresh?.id)).toHaveLength(2)
  })

  it('keeps unvoiced dialogue lines (voiceRevisionId null) intact', () => {
    const manifest = libraryManifest()
    manifest.dialogueScripts[0]!.lines.push({
      id: sourceId(85),
      orderKey: 'a1',
      characterId: null,
      voiceRevisionId: null,
      text: 'Unvoiced.',
      direction: null
    })
    const plan = planContentImport(manifest, emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    expect(plan.dialogue.lines).toHaveLength(2)
    expect(plan.dialogue.lines[1]?.voiceRevisionId).toBeNull()
    expect(plan.summary.warnings).toEqual([])
  })

  it('appends the act after existing acts and joins an applied draft', () => {
    const manifest = actManifest()
    const target = emptyTarget()
    target.draft = { id: sourceId(60), status: 'applied' }
    target.lastActOrderKey = 'm'
    target.lastStoryboardActOrderKey = 'm'
    const plan = planContentImport(manifest, target, {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    expect(plan.storyboard?.createDraft).toBeNull()
    expect(plan.storyboard?.draftId).toBe(sourceId(60))
    expect(plan.hierarchy && plan.hierarchy.act.orderKey > 'm').toBe(true)
    expect(plan.storyboard && plan.storyboard.act.orderKey > 'm').toBe(true)
  })

  it('refuses to import an act while a draft is in review or generating', () => {
    const manifest = actManifest()
    const target = emptyTarget()
    target.draft = { id: sourceId(61), status: 'ready' }
    expect(() =>
      planContentImport(manifest, target, {
        uuid: freshUuidFactory(),
        now: () => '2026-08-21T01:00:00.000Z'
      })
    ).toThrow(AppError)
  })

  it('imports a library package: voices, assignments, dialogue, imported media', () => {
    const plan = planContentImport(libraryManifest(), emptyTarget(), {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    expect(plan.hierarchy).toBeNull()
    expect(plan.storyboard).toBeNull()
    expect(plan.voices).toHaveLength(1)
    expect(plan.voiceRevisions).toHaveLength(1)
    const voiceSourceIds = JSON.parse(plan.voiceRevisions[0]?.sourceAudioRevisionIds ?? '[]') as string[]
    expect(voiceSourceIds).toEqual([plan.revisions[0]?.id])
    expect(plan.voiceAssignments).toEqual([
      { voiceId: plan.voices[0]?.id, characterId: plan.entities[0]?.id }
    ])
    expect(plan.dialogue.lines[0]?.voiceRevisionId).toBe(plan.voiceRevisions[0]?.id)
    expect(plan.dialogue.lines[0]?.characterId).toBe(plan.entities[0]?.id)
    const insertedRows = JSON.stringify({
      ...plan,
      fileCopies: [],
      revisions: plan.revisions.map((r) => ({ ...r, provenance: null }))
    })
    for (const [name, id] of Object.entries(ids)) {
      expect(insertedRows.includes(id), `source id "${name}" leaked into the plan`).toBe(false)
    }
  })

  it('adopts a name-matched voice, mapping revisions by version', () => {
    const manifest = libraryManifest()
    const target = emptyTarget()
    target.voicesByKey.set('rob voice', {
      voiceId: sourceId(70),
      revisionsByVersion: new Map([[1, sourceId(71)]]),
      activeRevisionId: sourceId(71)
    })
    const plan = planContentImport(manifest, target, {
      uuid: freshUuidFactory(),
      now: () => '2026-08-21T01:00:00.000Z'
    })
    expect(plan.voices).toEqual([])
    expect(plan.summary.voicesMatched).toBe(1)
    expect(plan.dialogue.lines[0]?.voiceRevisionId).toBe(sourceId(71))
  })
})
