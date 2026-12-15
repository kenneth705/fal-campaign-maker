import { z } from 'zod'
import { referenceEntityTypeSchema } from './entities'

// Reference bindings (spec §5.1): additive reference inputs attached to any
// prompt-layer owner. Only clip-level bindings may use first/last-frame,
// source-video, and audio-sample roles. `source-video` (video-to-video input)
// extends the spec enum — spec §7.2 requires reference-video/source-audio
// mappings but §5.1 predates a role that can carry them.

export const referenceRoleSchema = z.enum([
  'style',
  'character',
  'location',
  'general',
  'first-frame',
  'last-frame',
  'source-video',
  'audio-sample'
])
export type ReferenceRole = z.infer<typeof referenceRoleSchema>

export const referenceOwnerTypeSchema = z.enum(['project', 'act', 'scene', 'clip'])
export type ReferenceOwnerType = z.infer<typeof referenceOwnerTypeSchema>

export const referenceBindingSchema = z.object({
  id: z.string().uuid(),
  ownerType: referenceOwnerTypeSchema,
  ownerId: z.string().uuid(),
  role: referenceRoleSchema,
  assetRevisionId: z.string().uuid(),
  sourceEntityType: z.union([referenceEntityTypeSchema, z.literal('voice')]).optional(),
  sourceEntityId: z.string().uuid().optional(),
  sourceViewId: z.string().uuid().optional(),
  orderKey: z.string()
})
export type ReferenceBinding = z.infer<typeof referenceBindingSchema>

/** Roles allowed for a given owner level (spec §6.2). */
export function allowedRolesFor(ownerType: ReferenceOwnerType): ReferenceRole[] {
  return ownerType === 'clip'
    ? [
        'style',
        'character',
        'location',
        'general',
        'first-frame',
        'last-frame',
        'source-video',
        'audio-sample'
      ]
    : ['style', 'character', 'location', 'general']
}

/** The media kind an asset must have to fill a role. */
export function mediaKindForRole(role: ReferenceRole): 'image' | 'video' | 'audio' {
  if (role === 'source-video') return 'video'
  if (role === 'audio-sample') return 'audio'
  return 'image'
}

/** Clip-level roles that map to a single provider input (at most one each). */
export function isSingletonClipRole(role: ReferenceRole): boolean {
  return (
    role === 'first-frame' || role === 'last-frame' || role === 'source-video' || role === 'audio-sample'
  )
}
