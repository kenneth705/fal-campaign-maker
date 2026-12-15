import { describe, expect, it } from 'vitest'
import {
  CONTENT_PACKAGE_FORMAT,
  CONTENT_PACKAGE_VERSION,
  contentPackageManifestSchema
} from './manifest'

describe('contentPackageManifestSchema', () => {
  it('defaults monologue to null when an old act package omits it', () => {
    const manifest = contentPackageManifestSchema.parse({
      format: CONTENT_PACKAGE_FORMAT,
      formatVersion: CONTENT_PACKAGE_VERSION,
      kind: 'act',
      appVersion: '0.1.0-test',
      createdAt: '2026-08-30T00:00:00.000Z',
      source: {
        projectId: '00000000-0000-4000-8000-000000000001',
        projectName: 'Old package'
      },
      assets: [],
      entities: [],
      voices: [],
      dialogueScripts: [],
      act: {
        storyboard: {
          title: 'Act One',
          summary: '',
          scenes: [
            {
              title: 'Scene One',
              description: '',
              orderKey: 'a0',
              appliedSceneId: null,
              clips: [
                {
                  orderKey: 'a0',
                  title: 'Opening',
                  videoPrompt: 'Mara watches the rain.',
                  imagePrompt: 'Mara at a rain-streaked window.',
                  videoPromptDocument: { version: 1, nodes: [] },
                  imagePromptDocument: { version: 1, nodes: [] },
                  imageRole: 'first-frame',
                  dialogue: null,
                  durationSeconds: 6,
                  entityTags: [],
                  edited: false,
                  imageAssetRevisionId: null,
                  appliedSlotId: null
                }
              ]
            }
          ]
        },
        applied: null,
        referenceBindings: []
      },
      notes: []
    })

    expect(manifest.act?.storyboard.scenes[0]?.clips[0]?.monologue).toBeNull()
  })
})
