import { z } from 'zod'
import { audioPreferenceSchema } from '../domain/audio'
import { referenceEntityTypeSchema } from '../domain/entities'
import { generationDefaultsSchema } from '../domain/hierarchy'
import { mentionDocumentSchema } from '../domain/mention-document'
import { referenceRoleSchema } from '../domain/references'
import { storyboardEntityTagSchema, storyboardImageRoleSchema } from '../domain/storyboard'

// Content packages (.falmmact / .falmmlib): move an act or the reusable
// library between projects. Unlike the whole-project .falmm package (which
// ships the SQLite file verbatim), a content package carries ROWS in a
// versioned manifest — every id is re-minted on import, so the same package
// can be imported into any project any number of times.

export const CONTENT_PACKAGE_FORMAT = 'fal-movie-maker-content' as const
export const CONTENT_PACKAGE_VERSION = 1

const idSchema = z.string().uuid()
// Order keys travel verbatim: they are only ordered relative to siblings that
// travel with them (top-level act keys are re-appended at import).
const orderKeySchema = z.string().min(1)

export const packagedRevisionSchema = z.object({
  id: idSchema,
  version: z.number().int().positive(),
  /** Archive path under media/ (source revision id + original extension). */
  fileKey: z.string().min(1),
  mimeType: z.string().min(1),
  /** sha256 of the file; verified while copying at import. */
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  byteSize: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
  fps: z.number().positive().nullable(),
  hasAudio: z.boolean().nullable(),
  /** Archive path under thumbnails/ when the source revision had one. */
  thumbnailKey: z.string().min(1).nullable(),
  provenance: z.record(z.string(), z.unknown()).nullable()
})

export const packagedAssetSchema = z.object({
  id: idSchema,
  kind: z.enum(['video', 'image', 'audio']),
  displayName: z.string(),
  origin: z.enum(['imported', 'generated', 'recorded', 'rendered']),
  activeRevisionId: idSchema.nullable(),
  revisions: z.array(packagedRevisionSchema).min(1)
})

export const packagedEntitySchema = z.object({
  id: idSchema,
  type: referenceEntityTypeSchema,
  name: z.string().min(1),
  description: z.string(),
  color: z.string().nullable(),
  defaultViewId: idSchema.nullable(),
  views: z.array(
    z.object({
      id: idSchema,
      label: z.string().min(1),
      metadata: z.record(z.string(), z.string()),
      orderKey: orderKeySchema,
      activeRevisionId: idSchema.nullable()
    })
  )
})

export const packagedVoiceSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  description: z.string(),
  activeRevisionId: idSchema.nullable(),
  revisions: z.array(
    z.object({
      id: idSchema,
      version: z.number().int().positive(),
      source: z.enum(['imported', 'recorded', 'designed', 'cloned']),
      /** Asset revision ids (remapped at import). Clone artifacts do NOT
       *  travel — they are endpoint-keyed caches; the target re-clones on
       *  first use, which is existing behavior for a missing artifact. */
      sourceAudioRevisionIds: z.array(idSchema),
      modelFamilyId: z.string().nullable(),
      providerVoiceId: z.string().nullable(),
      designPrompt: z.string().nullable()
    })
  ),
  assignedCharacterIds: z.array(idSchema)
})

export const packagedDialogueScriptSchema = z.object({
  id: idSchema,
  name: z.string(),
  lines: z.array(
    z.object({
      id: idSchema,
      orderKey: orderKeySchema,
      characterId: idSchema.nullable(),
      voiceRevisionId: idSchema.nullable(),
      text: z.string(),
      direction: z.string().nullable()
    })
  )
})

export const packagedSlotSchema = z.object({
  id: idSchema,
  name: z.string(),
  orderKey: orderKeySchema,
  promptDocument: mentionDocumentSchema,
  defaultSettings: generationDefaultsSchema,
  audioPreference: audioPreferenceSchema,
  replacementAudioAssetId: idSchema.nullable(),
  activeAssetRevisionId: idSchema.nullable(),
  activeVideoTakeId: idSchema.nullable(),
  takes: z.array(
    z.object({
      id: idSchema,
      assetRevisionId: idSchema,
      orderKey: orderKeySchema,
      createdAt: z.iso.datetime()
    })
  )
})

export const packagedActSchema = z.object({
  storyboard: z.object({
    title: z.string(),
    summary: z.string(),
    scenes: z.array(
      z.object({
        title: z.string(),
        description: z.string(),
        orderKey: orderKeySchema,
        appliedSceneId: idSchema.nullable(),
        clips: z.array(
          z.object({
            orderKey: orderKeySchema,
            title: z.string(),
            videoPrompt: z.string(),
            imagePrompt: z.string(),
            videoPromptDocument: mentionDocumentSchema,
            imagePromptDocument: mentionDocumentSchema,
            imageRole: storyboardImageRoleSchema,
            dialogue: z.string().nullable(),
            monologue: z.string().nullable().default(null),
            durationSeconds: z.number().positive().nullable(),
            entityTags: z.array(storyboardEntityTagSchema),
            edited: z.boolean(),
            imageAssetRevisionId: idSchema.nullable(),
            appliedSlotId: idSchema.nullable()
          })
        )
      })
    )
  }),
  /** The materialized hierarchy. Null when the source act was never applied. */
  applied: z
    .object({
      act: z.object({
        name: z.string(),
        promptDocument: mentionDocumentSchema,
        defaultSettings: generationDefaultsSchema
      }),
      scenes: z.array(
        z.object({
          id: idSchema,
          name: z.string(),
          orderKey: orderKeySchema,
          promptDocument: mentionDocumentSchema,
          defaultSettings: generationDefaultsSchema,
          slots: z.array(packagedSlotSchema)
        })
      )
    })
    .nullable(),
  referenceBindings: z.array(
    z.object({
      ownerType: z.enum(['act', 'scene', 'clip']),
      ownerId: idSchema,
      role: referenceRoleSchema,
      assetRevisionId: idSchema,
      sourceEntityType: z.union([referenceEntityTypeSchema, z.literal('voice')]).nullable(),
      sourceEntityId: idSchema.nullable(),
      sourceViewId: idSchema.nullable(),
      orderKey: orderKeySchema
    })
  )
})

export const contentPackageManifestSchema = z.object({
  format: z.literal(CONTENT_PACKAGE_FORMAT),
  formatVersion: z.number().int().positive(),
  kind: z.enum(['act', 'library']),
  appVersion: z.string().min(1).max(200),
  createdAt: z.iso.datetime(),
  source: z.object({ projectId: idSchema, projectName: z.string().min(1).max(200) }),
  assets: z.array(packagedAssetSchema),
  entities: z.array(packagedEntitySchema),
  voices: z.array(packagedVoiceSchema),
  dialogueScripts: z.array(packagedDialogueScriptSchema),
  act: packagedActSchema.nullable(),
  /** Export-side notes surfaced verbatim in the import summary. */
  notes: z.array(z.string())
})

export type PackagedRevision = z.infer<typeof packagedRevisionSchema>
export type PackagedAsset = z.infer<typeof packagedAssetSchema>
export type PackagedEntity = z.infer<typeof packagedEntitySchema>
export type PackagedVoice = z.infer<typeof packagedVoiceSchema>
export type PackagedDialogueScript = z.infer<typeof packagedDialogueScriptSchema>
export type PackagedSlot = z.infer<typeof packagedSlotSchema>
export type PackagedAct = z.infer<typeof packagedActSchema>
export type ContentPackageManifest = z.infer<typeof contentPackageManifestSchema>

export const contentImportSummarySchema = z.object({
  kind: z.enum(['act', 'library']),
  sourceProjectName: z.string(),
  actTitle: z.string().nullable(),
  scenes: z.number().int().nonnegative(),
  clips: z.number().int().nonnegative(),
  takes: z.number().int().nonnegative(),
  entitiesCreated: z.number().int().nonnegative(),
  entitiesMatched: z.number().int().nonnegative(),
  voicesCreated: z.number().int().nonnegative(),
  voicesMatched: z.number().int().nonnegative(),
  mediaAssetsCreated: z.number().int().nonnegative(),
  mediaAssetsMatched: z.number().int().nonnegative(),
  dialogueScripts: z.number().int().nonnegative(),
  warnings: z.array(z.string())
})
export type ContentImportSummary = z.infer<typeof contentImportSummarySchema>
