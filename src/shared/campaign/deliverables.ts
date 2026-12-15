/**
 * Deliverables, placement presets and ratio classes (spec §3.4, §7).
 *
 * A deliverable is ONE output with its own placement identity, file name,
 * approval state and document. Two deliverables that share a ratio class share
 * layout INTENT (the family template) but never their document, overrides or
 * identity (A06).
 */
import { z } from 'zod'

export const mediaKindSchema = z.enum(['static', 'video'])
export type MediaKind = z.infer<typeof mediaKindSchema>

export const ratioClassSchema = z.enum([
  'skyscraper',
  'tall',
  'portrait',
  'square',
  'landscape',
  'banner'
])
export type RatioClass = z.infer<typeof ratioClassSchema>

/** Width / height → layout family. Thresholds bracket the common ad ratios. */
export function ratioClassOf(width: number, height: number): RatioClass {
  const r = width / height
  if (r < 0.42) return 'skyscraper' // 160×600, 300×600 stays portrait-ish
  if (r < 0.7) return 'tall' // 9:16 (0.5625), 2:3
  if (r < 0.9) return 'portrait' // 4:5 (0.8)
  if (r <= 1.12) return 'square' // 1:1, 300×250 (1.2) is landscape
  if (r < 2.6) return 'landscape' // 1.91:1, 16:9
  return 'banner' // 728×90, 320×50, 970×250
}

export function ratioLabel(width: number, height: number): string {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
  const g = gcd(width, height)
  const w = width / g
  const h = height / g
  if (w <= 32 && h <= 32) return `${w}:${h}`
  return `${(width / height).toFixed(2)}:1`
}

export const placementSourceSchema = z.object({
  url: z.string(),
  verified: z.string(), // ISO date the value was read from the source
  note: z.string().optional()
})

export const placementPresetSchema = z.object({
  id: z.string().min(1),
  platform: z.string().min(1),
  placement: z.string().min(1),
  label: z.string().min(1),
  kinds: z.array(mediaKindSchema).min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  /** Minimum accepted, distinct from the recommendation. */
  minWidth: z.number().int().positive().optional(),
  minHeight: z.number().int().positive().optional(),
  formats: z.array(z.string()).default([]),
  maxFileSizeMB: z.number().positive().optional(),
  minDurationSec: z.number().positive().optional(),
  maxDurationSec: z.number().positive().optional(),
  /** Safe-area insets as frame fractions (top, right, bottom, left). */
  safeArea: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  source: placementSourceSchema,
  /** 'verified' = read from primary docs on `source.verified`. */
  status: z.enum(['verified', 'partial', 'custom'])
})
export type PlacementPreset = z.infer<typeof placementPresetSchema>

export const deliverableSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1),
  label: z.string().min(1),
  platform: z.string().min(1),
  placement: z.string().min(1),
  /** Null for user-entered custom sizes. */
  presetId: z.string().nullable(),
  /** Pinned snapshot of the placement rules at selection time. */
  rules: placementPresetSchema,
  kind: mediaKindSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  ratioClass: ratioClassSchema,
  duration: z.number().min(0),
  /** Creative version label ('A', 'B' …) — only when the interview asked for variants. */
  creativeVersion: z.string().min(1).default('A'),
  isMaster: z.boolean().default(false),
  documentId: z.string().min(1),
  sort: z.number().int().default(0)
})
export type Deliverable = z.infer<typeof deliverableSchema>

/** Deterministic export file stem (spec §9). */
export function deliverableFileStem(
  campaignSlug: string,
  d: Pick<Deliverable, 'platform' | 'placement' | 'width' | 'height' | 'creativeVersion' | 'kind'>,
  revision: number,
  language = 'en'
): string {
  const slug = (s: string): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
  return [
    slug(campaignSlug),
    slug(d.creativeVersion),
    slug(d.platform),
    slug(d.placement),
    // Same placement can have a still and a video: the stem must differ.
    d.kind === 'static' ? 'still' : 'video',
    `${d.width}x${d.height}`,
    language,
    `r${String(revision).padStart(4, '0')}`
  ].join('_')
}
