import { z } from 'zod'
import { assetUsageSchema, assetWithRevisionsSchema } from '../../domain/media'

export const mediaChannels = {
  // Media
  registerDroppedPaths: {
    input: z.object({ paths: z.array(z.string()).min(1).max(200) }),
    output: z.object({})
  },
  // Path-based import: used by drag-and-drop (paths resolved via webUtils in
  // preload) and automation; paths are validated in MediaService.
  importMediaPaths: {
    input: z.object({ projectId: z.string().uuid(), paths: z.array(z.string()).min(1).max(200) }),
    output: z.object({
      results: z.array(
        z.object({
          ok: z.boolean(),
          assetId: z.string().uuid().optional(),
          error: z
            .object({ code: z.string(), message: z.string(), details: z.unknown().optional() })
            .optional()
        })
      )
    })
  },
  importMediaDialog: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({
      results: z.array(
        z.object({
          ok: z.boolean(),
          assetId: z.string().uuid().optional(),
          error: z
            .object({ code: z.string(), message: z.string(), details: z.unknown().optional() })
            .optional()
        })
      )
    })
  },
  listAssets: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ assets: z.array(assetWithRevisionsSchema) })
  },
  // Storyboard: upload the user's OWN footage as a take on an applied clip
  // slot. The file imports into Media like any library asset, then the new
  // revision attaches as the slot's ACTIVE take — mirroring how generated
  // takes land from the queue (which is also why this is not an undoable
  // project command; "which take is active" stays reversible via
  // slot.setActiveRevision). Dialog variant opens the native picker in main
  // (imported=false ⇒ the user cancelled); the path variant is the
  // automation/drag-drop entry.
  uploadClipVideoTake: {
    input: z.object({ projectId: z.string().uuid(), clipSlotId: z.string().uuid() }),
    output: z.object({
      imported: z.boolean(),
      takeId: z.string().uuid().optional(),
      assetId: z.string().uuid().optional(),
      revisionId: z.string().uuid().optional(),
      durationSeconds: z.number().optional()
    })
  },
  uploadClipVideoTakePath: {
    input: z.object({
      projectId: z.string().uuid(),
      clipSlotId: z.string().uuid(),
      path: z.string()
    }),
    output: z.object({
      takeId: z.string().uuid(),
      assetId: z.string().uuid(),
      revisionId: z.string().uuid(),
      durationSeconds: z.number().optional()
    })
  },
  listClipTakes: {
    input: z.object({ projectId: z.string().uuid(), clipSlotId: z.string().uuid() }),
    output: z.object({
      takes: z.array(
        z.object({
          id: z.string(),
          clipSlotId: z.string(),
          assetRevisionId: z.string(),
          generationJobId: z.string().nullable(),
          orderKey: z.string(),
          createdAt: z.string(),
          isActive: z.boolean(),
          durationSeconds: z.number().optional(),
          width: z.number().optional(),
          height: z.number().optional(),
          fps: z.number().optional(),
          hasAudio: z.boolean().optional()
        })
      )
    })
  },
  // Filmstrip sprite metadata for a video revision (editor clip visuals);
  // generates the sprite on first call, cached forever by revisionId. The
  // image itself is served at falmm-media://filmstrip/<projectId>/<revisionId>.
  getFilmstrip: {
    input: z.object({ projectId: z.string().uuid(), revisionId: z.string().uuid() }),
    output: z.object({
      tileCount: z.number().int().positive(),
      tileDurationSeconds: z.number().positive(),
      tileWidth: z.number().int().positive(),
      tileHeight: z.number().int().positive()
    })
  },
  resolvePlaybackUrl: {
    input: z.object({ projectId: z.string().uuid(), revisionId: z.string().uuid() }),
    output: z.object({ url: z.string() })
  },
  // Save-dialog export of a revision's media file (e.g. download a character
  // view image for external editing). path is null when the user cancels.
  exportRevisionDialog: {
    input: z.object({
      projectId: z.string().uuid(),
      revisionId: z.string().uuid(),
      suggestedName: z.string().min(1).max(200)
    }),
    output: z.object({ path: z.string().nullable() })
  },
  readRevisionBase64: {
    input: z.object({ projectId: z.string().uuid(), revisionId: z.string().uuid() }),
    output: z.object({ data: z.string(), mimeType: z.string() })
  },
  deleteAsset: {
    input: z.object({ projectId: z.string().uuid(), assetId: z.string().uuid() }),
    output: z.object({})
  },
  listAssetReferences: {
    input: z.object({ projectId: z.string().uuid(), assetId: z.string().uuid() }),
    output: z.object({ references: z.array(assetUsageSchema) })
  },
  extractFrame: {
    input: z.object({
      projectId: z.string().uuid(),
      revisionId: z.string().uuid(),
      seconds: z.number().nonnegative().finite()
    }),
    output: z.object({ assetId: z.string().uuid(), revisionId: z.string().uuid() })
  },
  renameAsset: {
    input: z.object({
      projectId: z.string().uuid(),
      assetId: z.string().uuid(),
      displayName: z.string().min(1).max(500)
    }),
    output: z.object({})
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
